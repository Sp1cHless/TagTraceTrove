import { z } from 'zod';
import { syncSnapshotHeaderSchema, type SyncSnapshotPayload } from './sync.js';

export const SNAPSHOT_BLOCK_PAGE_BYTES = 256 * 1024;
export const SNAPSHOT_BLOCK_TRANSFER_BYTES = 48 * 1024 * 1024;
export const SNAPSHOT_BLOCK_COUNT = 8192;

const hashSchema = z.string().regex(/^[0-9a-f]{64}$/u);
const scope = {
  libraryId: z.string().min(1),
  syncEpoch: z.string().min(1),
  clientId: z.string().min(1).max(200),
  media: z.enum(['none', 'thumbnails']),
};

export const snapshotBlockRequestSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    ...scope,
    kind: z.literal('start'),
    known: z.array(hashSchema).max(SNAPSHOT_BLOCK_COUNT),
    unchanged: z.strictObject({
      payloadHash: hashSchema,
      changeSeq: z.number().int().nonnegative(),
      sqliteSchemaVersion: z.number().int().positive(),
    }).optional(),
  }),
  z.strictObject({
    ...scope,
    kind: z.literal('continue'),
    token: z.string().uuid(),
    offset: z.number().int().positive().max(SNAPSHOT_BLOCK_TRANSFER_BYTES),
  }),
]);

export const snapshotBlockResponseSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('unchanged'),
    payloadHash: hashSchema,
    changeSeq: z.number().int().nonnegative(),
  }),
  z.strictObject({
    kind: z.literal('page'),
    token: z.string().uuid(),
    offset: z.number().int().nonnegative().max(SNAPSHOT_BLOCK_TRANSFER_BYTES),
    chunk: z.string().min(1).max(SNAPSHOT_BLOCK_PAGE_BYTES),
    done: z.boolean(),
  }),
]);

export const snapshotBlockTransferSchema = z.strictObject({
  target: syncSnapshotHeaderSchema,
  fields: z.array(z.strictObject({
    name: z.string().min(1).max(64),
    array: z.boolean(),
    hashes: z.array(hashSchema).max(SNAPSHOT_BLOCK_COUNT),
  })).max(64),
  blocks: z.array(z.tuple([hashSchema, z.string().min(1)])).max(SNAPSHOT_BLOCK_COUNT),
});

export type SnapshotBlockRequest = z.input<typeof snapshotBlockRequestSchema>;
export type SnapshotBlockResponse = z.infer<typeof snapshotBlockResponseSchema>;
export type SnapshotBlockTransfer = z.infer<typeof snapshotBlockTransferSchema>;

// These are the leading numeric sort keys of the corresponding snapshot arrays.
// Keep their input order, including order within a range, for the snapshot checksum.
const rangeKey: Partial<Record<keyof SyncSnapshotPayload, string>> = {
  entries: 'id',
  producers: 'id',
  entryProducers: 'entryId',
  tags: 'id',
  tagGroups: 'id',
  entryTags: 'entryId',
  producerTags: 'id',
  producerTagAssignments: 'producerId',
  entryContents: 'entryId',
  collections: 'id',
  collectionMembers: 'collectionId',
  authorDirectories: 'id',
  authorDirectorySets: 'producerId',
  authorDirectoryEntries: 'directoryId',
  entryUsage: 'entryId',
};

// Textually ordered arrays, such as media references, use row content to choose
// boundaries. Adding an earlier row does not shift every later block.
function isBoundary(row: string): boolean {
  let hash = 2166136261;
  for (let index = 0; index < row.length; index++) {
    hash = Math.imul(hash ^ row.charCodeAt(index), 16777619);
  }
  return (hash & 63) === 0;
}

function arrayBlocks(rows: readonly unknown[], key: string | undefined): string[] {
  const blocks: string[] = [];
  let block: string[] = [];
  let previousRange: number | undefined;
  for (const row of rows) {
    const text = JSON.stringify(row);
    const id: unknown = key === undefined ? undefined : (row as Record<string, unknown>)[key];
    const range = typeof id === 'number' ? Math.floor((id - 1) / 32) : undefined;
    const boundary = range === undefined ? isBoundary(text) : range !== previousRange;
    if (block.length > 0 && boundary) {
      blocks.push(block.join(','));
      block = [];
    }
    block.push(text);
    previousRange = range;
  }
  if (block.length > 0) blocks.push(block.join(','));
  return blocks;
}

export function splitSnapshotPayload(payload: SyncSnapshotPayload) {
  return Object.entries(payload).map(([name, value]) => {
    const array = Array.isArray(value);
    const blocks = array
      ? arrayBlocks(value, rangeKey[name as keyof SyncSnapshotPayload])
      : [JSON.stringify(value)];
    return { name, array, blocks };
  });
}
