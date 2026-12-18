import {
  SNAPSHOT_BLOCK_COUNT, SNAPSHOT_BLOCK_PAGE_BYTES, SNAPSHOT_BLOCK_TRANSFER_BYTES,
  snapshotBlockResponseSchema, snapshotBlockTransferSchema, splitSnapshotPayload, syncSnapshotSchema,
  type SnapshotBlockRequest, type SnapshotBlockResponse, type SyncCapabilities, type SyncSnapshot,
} from '@t3/shared';
import type { SnapshotCandidate } from './snapshot-delta.js';
import { snapshotTextHash, verifyChecksum } from './snapshot-store.js';

export async function fetchBlockSnapshotCandidate(
  fetchPage: (request: SnapshotBlockRequest) => Promise<SnapshotBlockResponse>,
  base: SyncSnapshot,
  capabilities: SyncCapabilities,
  clientId: string,
  media: 'none' | 'thumbnails',
  allowUnchanged: boolean,
  trace?: import('./performance-log.js').PerformanceTrace,
): Promise<SnapshotCandidate | null> {
  trace?.step('blockHashes');
  const { libraryId, syncEpoch } = capabilities;
  const scope = { libraryId, syncEpoch, clientId, media };
  const blockTexts = splitSnapshotPayload(base.payload).flatMap(({ blocks }) => blocks);
  if (blockTexts.length > SNAPSHOT_BLOCK_COUNT) return null;
  const blocks = new Map(await Promise.all(blockTexts.map(async (text) => [await snapshotTextHash(text), text] as const)));
  const previous = allowUnchanged && base.header.changeSeq !== undefined ? {
    payloadHash: await snapshotTextHash(JSON.stringify(base.payload)),
    changeSeq: base.header.changeSeq,
    sqliteSchemaVersion: base.header.sqliteSchemaVersion,
  } : undefined;
  const encoder = new TextEncoder();
  const parts: string[] = [];
  let offset = 0;
  let token: string | undefined;
  for (let pages = 0; pages < 3073; pages++) {
    trace?.page();
    const response = snapshotBlockResponseSchema.parse(await fetchPage(token === undefined
      ? { ...scope, kind: 'start', known: [...blocks.keys()], ...(previous ? { unchanged: previous } : {}) }
      : { ...scope, kind: 'continue', token, offset }));
    trace?.step('checkPage');
    if (response.kind === 'unchanged') {
      if (token !== undefined || !previous || response.payloadHash !== previous.payloadHash || response.changeSeq !== previous.changeSeq) {
        throw new Error('Invalid unchanged snapshot response');
      }
      return { snapshot: base, unchanged: true };
    }
    if (response.offset !== offset || (token !== undefined && response.token !== token)
      || encoder.encode(JSON.stringify(response)).length > SNAPSHOT_BLOCK_PAGE_BYTES) {
      throw new Error('Invalid snapshot block page');
    }
    token = response.token;
    offset += response.chunk.length;
    if (offset > SNAPSHOT_BLOCK_TRANSFER_BYTES) throw new Error('Snapshot block transfer exceeds bound');
    parts.push(response.chunk);
    if (response.done) break;
    if (pages === 3072) throw new Error('Too many snapshot block pages');
  }

  trace?.step('rebuild');
  const text = parts.join('');
  if (encoder.encode(text).length > SNAPSHOT_BLOCK_TRANSFER_BYTES) throw new Error('Snapshot block transfer exceeds bound');
  const { target, fields, blocks: received } = snapshotBlockTransferSchema.parse(JSON.parse(text) as unknown);
  if (target.libraryId !== libraryId || target.syncEpoch !== syncEpoch
    || target.sqliteSchemaVersion !== capabilities.sqliteSchemaVersion || target.snapshotFormatVersion !== capabilities.snapshotFormatVersion
    || target.snapshotSeq <= base.header.snapshotSeq || target.changeSeq === undefined
    || target.changeSeq < (base.header.changeSeq ?? 0)) {
    throw new Error('Invalid snapshot block target');
  }
  for (const [hash, value] of received) {
    if (blocks.has(hash) || await snapshotTextHash(value) !== hash) throw new Error('Snapshot block checksum mismatch');
    blocks.set(hash, value);
  }
  const names = new Set<string>();
  const payload = Object.fromEntries(fields.map(({ name, array, hashes }) => {
    if (names.has(name) || (!array && hashes.length !== 1)) throw new Error('Invalid snapshot block layout');
    names.add(name);
    const values = hashes.map((hash) => {
      const value = blocks.get(hash);
      if (value === undefined) throw new Error('Missing snapshot block');
      return value;
    });
    return [name, JSON.parse(array ? `[${values.join(',')}]` : values[0]!) as unknown];
  }));
  const snapshot = syncSnapshotSchema.parse({ header: target, payload });
  trace?.step('checksum');
  if (!(await verifyChecksum(snapshot, target.checksum))) throw new Error('Snapshot block target checksum mismatch');
  return { snapshot, acknowledgement: { libraryId, syncEpoch, clientId, protocolVersion: 1, cursorSeq: target.changeSeq } };
}
