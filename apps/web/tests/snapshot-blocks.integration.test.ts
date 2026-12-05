import { randomUUID } from 'node:crypto';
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
    const updated = await f.pull();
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

it('refreshes an online save in the background and reuses the installed replay snapshot at reconnect', async () => {
  const f = await fixture();
  try {
    const entry = f.add('Original');
    expect((await f.pull()).ok).toBe(true);
    await f.api.updateEntry(entry.id, { title: 'Saved online' });
    expect(f.state.offlineRefreshRequest).toBe(1);
    await f.synchronize(false);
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
