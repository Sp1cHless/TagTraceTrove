import { createHash, randomUUID } from 'node:crypto';
import {
  SNAPSHOT_BLOCK_COUNT, SNAPSHOT_BLOCK_PAGE_BYTES, SNAPSHOT_BLOCK_TRANSFER_BYTES,
  snapshotBlockRequestSchema, splitSnapshotPayload,
  type SnapshotBlockRequest, type SnapshotBlockResponse, type SnapshotBlockTransfer,
} from '@t3/shared';
import type { T3Database } from '../database/connection.js';
import { buildSyncSnapshotWhenChanged, getSyncIdentity, recordServedSyncCursor, SyncFeedConflict } from './sync-service.js';

interface Transfer {
  scope: string;
  text: string;
  bytes: number;
  cursor: number;
  served: number;
  expires: number;
}

const transfers = new WeakMap<T3Database, Map<string, Transfer>>();
const transferLifetimeMs = 5 * 60 * 1000;
const maxTransfers = 8;

function activeTransfers(db: T3Database): Map<string, Transfer> {
  let active = transfers.get(db);
  if (!active) {
    active = new Map();
    transfers.set(db, active);
  }
  for (const [id, transfer] of active) {
    if (transfer.expires <= Date.now()) active.delete(id);
  }
  return active;
}

function hash(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function transferPage(token: string, text: string, offset: number): Extract<SnapshotBlockResponse, {kind: 'page'}> {
  const page = { kind: 'page' as const, token, offset, chunk: '', done: false };
  const budget = SNAPSHOT_BLOCK_PAGE_BYTES - Buffer.byteLength(JSON.stringify(page)) + 2;
  let start = offset + 1;
  let end = Math.min(text.length, offset + budget);
  // Count the escaped UTF-8 bytes that the paired transport actually receives.
  while (start <= end) {
    const middle = Math.floor((start + end) / 2);
    const chunk = text.slice(offset, middle);
    if (Buffer.byteLength(JSON.stringify(chunk)) <= budget) {
      page.chunk = chunk;
      start = middle + 1;
    } else {
      end = middle - 1;
    }
  }
  page.done = offset + page.chunk.length === text.length;
  return page;
}

export function readSnapshotBlocks(db: T3Database, raw: SnapshotBlockRequest, background = false): SnapshotBlockResponse {
  const input = snapshotBlockRequestSchema.parse(raw);
  const identity = getSyncIdentity(db);
  if (input.libraryId !== identity.libraryId || input.syncEpoch !== identity.syncEpoch) {
    throw new SyncFeedConflict('Snapshot block identity mismatch');
  }
  const scope = JSON.stringify([input.libraryId, input.syncEpoch, input.clientId, input.media]);
  const active = activeTransfers(db);
  if (input.kind === 'continue') {
    const transfer = active.get(input.token);
    if (!transfer || transfer.scope !== scope) throw new SyncFeedConflict('Snapshot block session unavailable');
    if (input.offset > transfer.served || input.offset >= transfer.text.length) throw new SyncFeedConflict('Unserved snapshot block offset');
    const page = transferPage(input.token, transfer.text, input.offset);
    transfer.served = Math.max(transfer.served, page.offset + page.chunk.length);
    if (page.done) recordServedSyncCursor(db, input, transfer.cursor);
    return page;
  }

  const previous = input.unchanged;
  const target = buildSyncSnapshotWhenChanged(db, { media: input.media, background }, (payload, revision) => {
    if (revision.libraryId !== input.libraryId || revision.syncEpoch !== input.syncEpoch) {
      throw new SyncFeedConflict('Snapshot block identity mismatch');
    }
    return previous !== undefined && previous.changeSeq === revision.changeSeq
      && previous.sqliteSchemaVersion === revision.sqliteSchemaVersion
      && previous.payloadHash === hash(JSON.stringify(payload));
  });
  if (target === null && previous !== undefined) {
    return { kind: 'unchanged', payloadHash: previous.payloadHash, changeSeq: previous.changeSeq };
  }
  if (!target || target.header.changeSeq === undefined) throw new Error('Snapshot has no change cursor');

  const known = new Set(input.known);
  const missing = new Map<string, string>();
  let count = 0;
  const fields = splitSnapshotPayload(target.payload).map(({ name, array, blocks }) => {
    count += blocks.length;
    if (count > SNAPSHOT_BLOCK_COUNT) throw new SyncFeedConflict('Snapshot blocks exceed transfer limit');
    return { name, array, hashes: blocks.map((block) => {
      const checksum = hash(block);
      if (!known.has(checksum)) missing.set(checksum, block);
      return checksum;
    }) };
  });
  const transfer: SnapshotBlockTransfer = { target: target.header, fields, blocks: [...missing] };
  const text = JSON.stringify(transfer);
  const bytes = Buffer.byteLength(text);
  if (bytes > SNAPSHOT_BLOCK_TRANSFER_BYTES) throw new SyncFeedConflict('Snapshot blocks exceed transfer limit');
  const token = randomUUID();
  const page = transferPage(token, text, 0);
  if (page.done) {
    recordServedSyncCursor(db, input, target.header.changeSeq);
  } else {
    let retained = [...active.values()].reduce((total, item) => total + item.bytes, 0);
    while (active.size >= maxTransfers || retained + bytes > SNAPSHOT_BLOCK_TRANSFER_BYTES) {
      const oldest = active.keys().next().value!;
      retained -= active.get(oldest)!.bytes;
      active.delete(oldest);
    }
    active.set(token, { scope, text, bytes, cursor: target.header.changeSeq, served: page.chunk.length, expires: Date.now() + transferLifetimeMs });
  }
  return page;
}
