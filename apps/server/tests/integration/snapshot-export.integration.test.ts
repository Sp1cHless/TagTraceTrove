import { expect, it } from 'vitest';
import { createTempFileDatabase } from '../../src/database/testing.js';
import { openDatabase } from '../../src/database/connection.js';
import { applyAllMigrations } from '../../src/database/migrations.js';
import { createEntry } from '../../src/repositories/entry-repository.js';
import { createSnapshotExport } from '../../src/sync/snapshot-export.js';
import { buildSyncSnapshot, buildSyncSnapshotWhenChanged, getSyncIdentity, SyncFeedConflict } from '../../src/sync/sync-service.js';

it('restarts a stale WAL capture after a foreground edit and only advances the sequence once', () => {
  const temp = createTempFileDatabase();
  const db = temp.database;
  const writer = openDatabase(temp.path);
  try {
    applyAllMigrations(db);
    const row = createEntry(db, { type: 'comic', title: 'before' });
    const base = buildSyncSnapshot(db);
    const seen: string[] = [];
    const result = buildSyncSnapshotWhenChanged(db, { background: true }, payload => {
      seen.push(payload.entries[0]!.title);
      if (seen.length === 1) writer.prepare('UPDATE entries SET title=? WHERE id=?').run('after', row.id);
      return false;
    });
    expect(seen).toEqual(['before', 'after']);
    expect(result!.header.snapshotSeq).toBe(base.header.snapshotSeq + 1);
    expect(result!.payload.entries[0]!.title).toBe('after');
    expect(result!.header.changeSeq).toBe(buildSyncSnapshot(db).header.changeSeq);
  } finally { writer.close(); temp.cleanup(); }
});

it('keeps worker pages bound to one frozen export and rejects another client', async () => {
  const temp = createTempFileDatabase();
  const db = temp.database;
  const exporter = createSnapshotExport(temp.path);
  try {
    applyAllMigrations(db);
    db.transaction(() => {
      for (let i = 0; i < 800; i++) createEntry(db, { type: 'comic', title: 'example'.repeat(20) + i });
    })();
    const scope = { ...getSyncIdentity(db), clientId: 'fixture', media: 'none' as const };
    let page = await exporter.read({ ...scope, kind: 'start', known: [] });
    if (page.kind !== 'page' || page.done) throw new Error('Expected multiple pages');
    const token = page.token;
    let text = page.chunk;
    await expect(exporter.read({ ...scope, kind: 'continue', token, offset: text.length, clientId: 'other' }))
      .rejects.toBeInstanceOf(SyncFeedConflict);
    createEntry(db, { type: 'comic', title: 'added between pages' });
    while (!page.done) {
      page = await exporter.read({ ...scope, kind: 'continue', token, offset: text.length });
      if (page.kind !== 'page') throw new Error('Expected continuation');
      text += page.chunk;
    }
    expect(JSON.parse(text).target.counts.entries).toBe(800);
    expect(db.prepare('SELECT COUNT(*) FROM entries').pluck().get()).toBe(801);
  } finally { await exporter.close(); temp.cleanup(); }
}, 20000);
