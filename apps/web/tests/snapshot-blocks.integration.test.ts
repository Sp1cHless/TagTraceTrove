import { randomUUID } from 'node:crypto';
import { performanceReport } from '../src/offline/performance-log.js';
import { IDBFactory } from 'fake-indexeddb';
import { expect, it, vi } from 'vitest';
import { entryPageQueryRequestSchema, SNAPSHOT_BLOCK_PAGE_BYTES } from '@t3/shared';
import { createApiClient } from '../src/api/client.js';
import { createGalleryApi } from '../src/api/gallery.js';
import { createAutomaticOfflineSync } from '../src/offline/automatic-sync.js';
import { createIndexedDbOfflineStore } from '../src/offline/indexeddb-snapshot-store.js';
import { createOfflineAwareGalleryApi, type OfflineApiState } from '../src/offline/offline-api.js';
import { downloadOfflineSnapshot } from '../src/offline/offline-sync.js';
import { readActiveSnapshot } from '../src/offline/snapshot-store.js';

const serverModule = (path: string) => import(/* @vite-ignore */ `../../server/src/${path}.js`);

async function fixture() {
  const { createMigratedMemoryDatabase } = await serverModule('database/testing');
  const { createApiApp } = await serverModule('http/app');
  const { createEntry } = await serverModule('repositories/entry-repository');
  const { createEntryContent } = await serverModule('repositories/entry-content-repository');
  const { buildSyncSnapshot } = await serverModule('sync/sync-service');
  const db = createMigratedMemoryDatabase();
  const store = createIndexedDbOfflineStore({ indexedDB: new IDBFactory() });
  const state: OfflineApiState = { mode: 'online', pendingCount: 0, lastFallbackAt: null };
  const app = createApiApp(db);
  const calls: Array<{ path: string; body: string; bytes: number }> = [];
  const network = {
    beforeReplay: undefined as (() => Promise<void>) | undefined,
    tamper: false,
    legacyServer: false,
    loseContinuation: false,
  };
  const online = createGalleryApi(createApiClient({
    baseUrl: 'http://blocks.test/api/',
    fetchImplementation: async (input, init) => {
      const path = new URL(String(input)).pathname;
      const body = String(init?.body ?? '');
      const call = { path, body, bytes: 0 };
      calls.push(call);
      if (path === '/api/sync/replay') await network.beforeReplay?.();
      if (path === '/api/sync/blocks' && network.loseContinuation && JSON.parse(body).kind === 'continue') {
        throw new TypeError('Disconnected during block transfer');
      }
      const response = await app.request(String(input), init);
      if (network.legacyServer && path === '/api/sync/capabilities') {
        const data = await response.json();
        delete data.featureFlags.snapshotBlocks;
        return Response.json(data);
      }
      if (path === '/api/sync/blocks') {
        const text = await response.text();
        call.bytes = Buffer.byteLength(text);
        const page = JSON.parse(text);
        if (network.tamper && page.kind === 'page') page.chunk = page.chunk.replace('Replace this note', 'Corrupt this note');
        return Response.json(page, { status: response.status });
      }
      return response;
    },
  }));
  const api = createOfflineAwareGalleryApi(online, store, { clientId: 'blocks-phone', randomUUID, state });
  const synchronize = createAutomaticOfflineSync({ api, store, state });
  return {
    db, store, state, online, api, synchronize, calls, network,
    add: (title: string) => createEntry(db, { title, type: 'game' }),
    note: (entryId: number, content: string) => createEntryContent(db, { entryId, contentType: 'Note', content }),
    full: () => buildSyncSnapshot(db, { media: 'none' }),
    pull: () => downloadOfflineSnapshot({ api, store, media: 'none' }),
    close() { store.close(); db.close(); },
  };
}

it('measures online rating creation, detail refresh and individual edits with a saved copy', async () => {
  const f = await fixture();
  try {
    const work = f.add('Rating test');
    const peer = f.add('Same gallery');
    expect((await f.pull()).ok).toBe(true);
    f.calls.length = 0;
    const start = performance.now();
    const slot = await f.api.createEntryRatingSlot(work.id, 'Quality');
    const created = performance.now();
    const detail = await f.api.getEntry(work.id);
    const opened = performance.now();
    expect(detail.ratings).toContainEqual(expect.objectContaining({ slotId: slot.id, stars: null }));
    for (const stars of [4, 2.5, null]) {
      expect(await f.api.setEntryRating(work.id, slot.id, stars)).toMatchObject({ stars });
    }
    const finished = performance.now();
    if (process.env.T3_BASELINE) console.info({ createMs: created-start, readMs: opened-created,
      editsMs: finished-opened, paths: f.calls.map(call => call.path) });
    expect((await f.online.getEntry(peer.id)).ratings).toContainEqual(expect.objectContaining({ slotId: slot.id, stars: null }));
    expect((await f.online.getEntry(work.id)).ratings).toContainEqual(expect.objectContaining({ slotId: slot.id, stars: null }));
    expect(f.state.pendingCount).toBe(0);
  } finally { f.close(); }
});

it('reuses an existing copy without a server baseline, sends only changed blocks and keeps unchanged installs stable', async () => {
  const f = await fixture();
  try {
    let noteId = 0;
    f.db.transaction(() => {
      for (let index = 1; index <= 4400; index++) {
        noteId = f.note(f.add(`Entry ${index}`).id, 'Synthetic content for a saved entry. '.repeat(40)).id;
      }
    })();
    const base = f.full();
    const baselineBytes = Buffer.byteLength(JSON.stringify(base));
    expect(baselineBytes).toBeGreaterThan(8_000_000);
    // Existing app copy, no corresponding server-side legacy baseline.
    await f.store.writeGeneration(1, JSON.stringify(base));
    await f.store.writeMeta('activeGeneration', '1');
    f.db.prepare('UPDATE entry_contents SET content = ? WHERE id = ?').run('Replace this note', noteId);
    f.network.tamper = true;
    expect(await f.pull()).toMatchObject({ ok: false });
    expect((await readActiveSnapshot(f.store))?.generationId).toBe(1);
    expect(f.calls.some(call => call.path.endsWith('/ack'))).toBe(false);

    f.network.tamper = false;
    f.calls.length = 0;
    const captures = vi.spyOn(f.store as Required<Pick<typeof f.store, 'captureSnapshot'>>, 'captureSnapshot');
    const readbacks = vi.spyOn(f.store as Required<Pick<typeof f.store, 'readSharedActive'>>, 'readSharedActive');
    const metaReads = vi.spyOn(f.store, 'readMeta');
    const updated = await f.pull();
    expect(updated).toMatchObject({ ok: true });
    expect(captures).toHaveBeenCalledTimes(1); // conditional baseline
    expect(readbacks).toHaveBeenCalledTimes(1); // installed generation
    expect(await readbacks.mock.results[0]!.value).toMatchObject({generationId: 2});
    readbacks.mockRestore();
    const pendingReads = metaReads.mock.calls.flatMap(([key], index) =>
      key === 'pendingSnapshotAck' ? [metaReads.mock.results[index]!.value] : []);
    expect((await Promise.all(pendingReads)).filter(Boolean)).toHaveLength(1);
    captures.mockRestore();
    metaReads.mockRestore();
    expect(updated.ok && updated.active.snapshot.payload).toEqual(f.full().payload);
    const transfer = f.calls.filter(call => call.path.endsWith('/blocks'));
    expect(transfer).toHaveLength(1);
    expect(transfer[0]!.bytes).toBeLessThan(baselineBytes / 25);
    expect(f.calls.filter(call => call.path.endsWith('/ack'))).toHaveLength(1);
    expect(f.calls.some(call => call.path.endsWith('/snapshot') || call.path.endsWith('/delta'))).toBe(false);

    f.calls.length = 0;
    const counter = f.db.prepare('SELECT snapshot_seq FROM sync_metadata').pluck();
    const seq = counter.get();
    const same = await f.pull();
    expect(same).toMatchObject({ ok: true, status: 'unchanged' });
    expect(same.ok && same.active.generationId).toBe(updated.ok && updated.active.generationId);
    expect(counter.get()).toBe(seq);
    const samples = performanceReport().samples.filter(row => row.operation === 'snapshot').slice(-3);
    expect(samples.map(row => row.outcome)).toEqual(['network', 'updated', 'unchanged']);
    expect(samples[0]?.lastPhase).toBe('rebuild');
    expect(samples[1]).toMatchObject({ pages: 1, phasesMs: { install: expect.any(Number), checksum: expect.any(Number) } });
    expect(samples[2]!.phasesMs).not.toHaveProperty('install');
    expect(JSON.stringify(samples)).not.toContain('Replace this note');
    if (process.env.T3_BASELINE) console.info(JSON.stringify({ baselineBytes, responseBytes: transfer[0]!.bytes, samples }));
    expect(f.calls.filter(call => call.path.startsWith('/api/sync/') && !call.path.endsWith('/capabilities')).map(call => call.path)).toEqual(['/api/sync/blocks']);
  } finally { f.close(); }
}, 30_000);

it('bounds a large Unicode response across pages and keeps the active copy after interruption', async () => {
  const f = await fixture();
  try {
    const entry = f.add('Entry with a long note');
    expect((await f.pull()).ok).toBe(true);
    const before = (await readActiveSnapshot(f.store))!.generationId;
    const content = '字😀"\\'.repeat(95_000);
    f.note(entry.id, content);
    f.network.loseContinuation = true;
    expect(await f.pull()).toMatchObject({ ok: false });
    expect((await readActiveSnapshot(f.store))?.generationId).toBe(before);
    expect(f.calls.some(call => call.path.endsWith('/ack'))).toBe(false);

    f.network.loseContinuation = false;
    f.calls.length = 0;
    const result = await f.pull();
    expect(result.ok && result.active.snapshot.payload.entryContents[0]?.content).toBe(content);
    const pages = f.calls.filter(call => call.path.endsWith('/blocks'));
    expect(pages.length).toBeGreaterThan(1);
    expect(pages.every(page => page.bytes <= SNAPSHOT_BLOCK_PAGE_BYTES)).toBe(true);
    expect(f.calls.at(-1)?.path).toBe('/api/sync/ack');
  } finally { f.close(); }
});

it('detects desktop-only writes via the regular probe and coalesces them into a single offline copy', async () => {
  const f = await fixture();
  try {
    const { createDesktopChangeCheck } = await import('../src/offline/automatic-sync.js');
    const check = createDesktopChangeCheck(f.store);
    const probe = async () => check(await f.api.getSyncCapabilities({ replay: false, cursor: true }));
    const entry = f.add('Initial');
    expect((await f.pull()).ok).toBe(true);
    f.calls.length = 0;
    expect(await probe()).toBe(false);
    expect(f.calls.map(call => call.path)).toEqual(['/api/sync/capabilities']);
    await f.online.updateEntry(entry.id, { title: 'Desktop 1' });
    expect(await probe()).toBe(true);
    await f.online.updateEntry(entry.id, { title: 'Desktop 2' });
    expect(f.state.offlineRefreshRequest ?? 0).toBe(0);
    await f.synchronize(false, true);
    expect(await probe()).toBe(false);
    expect(f.calls.filter(call => call.path.endsWith('/blocks'))).toHaveLength(1);
    await f.api.preferOfflineSnapshot!('disconnect');
    expect((await f.api.getEntry(entry.id)).title).toBe('Desktop 2');
  } finally { f.close(); }
});

it('refreshes a moved tag into the saved copy before going offline', async () => {
  const f = await fixture();
  try {
    const { createSection, createFacet } = await serverModule('repositories/layout-repository');
    const { assignEntryTag } = await serverModule('repositories/entry-tag-repository');
    const work = f.add('Move');
    const section = createSection(f.db, { entryType: 'game', name: 'Basic' });
    const target = createFacet(f.db, { sectionId: section.id, name: 'Series' });
    const tag = assignEntryTag(f.db, { entryId: work.id, facetId: section.defaultFacetId, name: 'Sample' });
    expect((await f.pull()).ok).toBe(true);
    await f.api.getSyncCapabilities({ replay: false });
    await f.api.moveEntryTag(work.id, tag.tagId, target.id);
    expect(f.state.offlineRefreshRequest).toBe(1);
    await f.synchronize(false);
    expect((await readActiveSnapshot(f.store))?.snapshot.payload.entryTags).toContainEqual(
      expect.objectContaining({ entryId: work.id, facetId: target.id, tagId: tag.tagId }));
  } finally { f.close(); }
});

it('refreshes an online save in the background and reuses the installed replay snapshot at reconnect', async () => {
  const f = await fixture();
  try {
    const entry = f.add('Original');
    expect((await f.pull()).ok).toBe(true);
    await f.api.updateEntry(entry.id, { title: 'Saved online' });
    expect(f.state.offlineRefreshRequest).toBe(1);
    await f.synchronize(false);
    expect(f.state.onlineSaveRevision).toBeTruthy();
    expect(f.state.onlineSaveRevision).toBe(f.state.offlineCopyRevision);
    expect((await readActiveSnapshot(f.store))?.snapshot.payload.entries[0]?.title).toBe('Saved online');
    await f.api.preferOfflineSnapshot!('disconnect');
    await f.api.updateEntry(entry.id, { title: 'Edited offline' });
    await f.api.getSyncCapabilities({ replay: false });
    f.calls.length = 0;
    await f.synchronize(true);
    expect(f.state.lastReplayError).toBeNull();
    expect(f.state.pendingCount).toBe(0);
    expect(f.calls.filter(call => call.path.endsWith('/blocks'))).toHaveLength(1);
    expect(f.calls.filter(call => call.path.endsWith('/ack'))).toHaveLength(1);
    expect((await readActiveSnapshot(f.store))?.snapshot.payload.entries[0]?.title).toBe('Edited offline');
  } finally { f.close(); }
});

it('durably accepts another deletion and projects both away while the first replay is held', async () => {
  const f = await fixture();
  let releaseReplay!: () => void;
  const replay = new Promise<void>(resolve => { releaseReplay = resolve; });
  let joined: Promise<void> | undefined;
  try {
    const first = f.add('First to delete');
    const second = f.add('Second to delete');
    f.add('Kept');
    expect((await f.pull()).ok).toBe(true);
    f.network.beforeReplay = () => replay;
    await f.api.deleteEntry(first.id, { deferSync: true });
    await vi.waitFor(() => expect(f.calls.some(call => call.path.endsWith('/replay'))).toBe(true));
    await f.api.deleteEntry(second.id, { deferSync: true });
    expect(f.state.mode).toBe('online');
    expect((await f.store.captureLocalFinalState()).local.deleted).toHaveLength(2);
    const input = entryPageQueryRequestSchema.parse({ entryType: 'game' });
    expect((await f.api.queryEntryPage(input)).items.map(entry => entry.title)).toEqual(['Kept']);
    expect(f.db.prepare('SELECT COUNT(*) FROM entries').pluck().get()).toBe(3);
    joined = f.api.flushOfflineOutbox!();
    releaseReplay();
    await joined;
    await f.api.flushOfflineOutbox!();
    expect(await f.store.list()).toEqual([]);
    expect((await f.store.captureLocalFinalState()).local.deleted).toEqual([]);
    expect(f.db.prepare('SELECT COUNT(*) FROM entries').pluck().get()).toBe(1);
    expect(f.db.prepare('SELECT COUNT(*) FROM sync_operation_receipts').pluck().get()).toBe(2);
  } finally {
    releaseReplay();
    await joined?.catch(() => undefined);
    f.close();
  }
});

it('uses the existing delta on older servers and still serves legacy clients on the new server', async () => {
  const f = await fixture();
  try {
    const entry = f.add('Before');
    expect((await f.pull()).ok).toBe(true);
    f.network.legacyServer = true;
    f.db.prepare('UPDATE entries SET title = ? WHERE id = ?').run('Older server', entry.id);
    f.calls.length = 0;
    expect((await f.pull()).ok).toBe(true);
    expect(f.calls.some(call => call.path.endsWith('/blocks'))).toBe(false);
    expect(f.calls.filter(call => call.path.endsWith('/delta'))).toHaveLength(1);

    f.network.legacyServer = false;
    const oldClient = { ...f.online };
    delete oldClient.fetchSnapshotBlocks;
    f.db.prepare('UPDATE entries SET title = ? WHERE id = ?').run('Older client', entry.id);
    f.calls.length = 0;
    const updated = await downloadOfflineSnapshot({ api: oldClient, store: f.store, media: 'none' });
    expect(updated.ok && updated.active.snapshot.payload.entries[0]?.title).toBe('Older client');
    expect(f.calls.some(call => call.path.endsWith('/blocks'))).toBe(false);
    expect(f.calls.filter(call => call.path.endsWith('/delta'))).toHaveLength(1);
  } finally { f.close(); }
});
