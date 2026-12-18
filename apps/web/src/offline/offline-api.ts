import { startTrace } from './performance-log.js';
import { projectConversion, conversionCascadeOwners, verifyConversionSnapshot } from './entry-multi-author.js';
import { applyCommonTagProjection, bulkTouchesEntry, validateCommonTagReceipt, verifyCommonTagJournal } from './collection-common-tag.js';
import { commonTagCounts, snapshotCommonTagContext, type CollectionCommonTagOperation } from '@t3/shared';
import { snapshotCollectionIdentity, validateCollectionDeleteReceipt, verifyCollectionDeleteJournal, type CollectionDeleteOperation, type CollectionDeleteReceipt } from './collection-delete.js';
import {
  normalizeTag,
  producerSuggestionQuerySchema,
  tagSuggestionQuerySchema,
  COLLECTION_ORDER_SCOPE_UIDS,
  entryContentRecordSchema,
  syncReplayRequestSchema,
  type EntryRecordDto,
  type EntryTagAssignment,
  type RatingRow,
  type SyncEntryMediaOperation,
  type SyncReplayRequest,
  type SyncSnapshot,
  type UpdateProducerRequest,
  type UpdateEntryRequest,
  type UsageInfo,
  type ViewLaterState,
} from '@t3/shared';
import type {
  GalleryApi,
  OfflineEntryCreateRequest,
  PendingOfflineEntryCreate,
  PendingOfflineEntryContentValue,
  PendingOfflineEntryTagValue,
  PendingOfflineEntryTagOptions,
  PendingOfflineEntryAuthorOptions,
} from '../api/gallery.js';
import { ApiError } from '../api/client.js';
import { isOfflineTransportError } from '../api/transport-error.js';
import { createOfflineLibrary, type OfflineLibrary } from './offline-library.js';
import { mediaQueueIdentity, operationQueueIdentity, type MediaOutboxStore, type StagedMediaUpload } from './media-outbox-store.js';
import {
  createPendingSyncOperation,
  operationFingerprint,
  type OutboxStore,
  type PendingSyncOperation,
} from './outbox-store.js';
import { fetchSnapshotCandidate, acknowledgeSnapshotCandidate, retryPendingSnapshotAck } from './snapshot-delta.js';
import { randomUuid } from './random-id.js';
import { mutationQueuePlan, missingForegroundMutationCapabilities, referencedEntityKeys, newlyCreatedRatingSlotUids, referencedRatingSlotUids } from './sync-mutation-plan.js';
import { getClientIdentity, readSnapshotMediaMode } from './client-identity.js';
import { evictEntryMediaRefs } from './offline-media.js';
import { cachedMediaObjectUrls } from './cached-media-object-urls.js';
import { LOCAL_FINAL_STATE_KEY, readLocalFinalState, type LocalFinalStateStore, type LocalMediaIntent, type LocalMediaItem, type LocalFinalState } from './local-final-state.js';
import { matchCachedMediaResponse } from './cached-media-response.js';
import {
  ACTIVE_GENERATION_KEY,
  verifyChecksum,
  applySnapshot,
  readActiveSnapshot as readStoredSnapshot,
  snapshotState,
  type SnapshotStore,
} from './snapshot-store.js';

/** Online remains authoritative. Read calls may fall back to a verified snapshot.
 * Offline mutation allowlist: Entry scalar fields, Entry Content lists, usage,
 * View later, Entry/Author-owned Producer profile and tag data, ratings, and
 * staged manual Entry create. */
export interface OfflineMutationDiagnostic {
  at: string;
  action: 'view' | 'like' | 'view-later-add' | 'view-later-remove'
    | 'producer-view-later-add' | 'producer-view-later-remove' | 'producer-rating-set'
    | 'producer-profile-update' | 'producer-tags-set' | 'rating-set' | 'contents-set'
    | 'rating-layout-set' | 'collection-producer-set' | 'collection-management-set' | 'author-directories-set'
    | 'entry-authors-set' | 'entry-author-by-name' | 'entry-tags-set';
  modeBefore: 'online' | 'offline';
  modeAfter: 'online' | 'offline';
  capability: string | null;
  result: 'running' | 'online-or-noop' | 'queued' | 'error';
  transportClassified: boolean | null;
  errorName: string | null;
  errorMessage: string | null;
}

export interface OfflineApiState {
  verifyOnReconnect?: boolean;
  mode: 'online' | 'offline';
  automaticSyncPhase?: 'syncing' | 'updating' | null;
  lastAutomaticSyncError?: string | null;
  lastAutomaticSyncAt?: string | null;
  offlineRefreshRequest?: number;
  offlineCopyRevision?: string | null;
  onlineSaveRevision?: string | null;
  lastSnapshotSettlement?: { snapshotSeq: number; acknowledgement: boolean; operations: number; media: number };
  lastFallbackAt: string | null;
  connectionPhase?: 'checking' | 'opening-copy' | 'switching' | 'no-copy' | null;
  /** Last uncached IndexedDB generation read + validation + projection (milliseconds). */
  lastLocalLoadMs?: number | null;
  /** Phase timings of the last offline library load, in milliseconds. */
  lastLocalLoadPhases?: Record<string, number> | null;
  pendingCount?: number;
  conflictCount?: number;
  failedCount?: number;
  lastReplayError?: string | null;
  lastCapabilityProbe?: {
    at: string;
    status: 'success' | 'error';
    serverBuild: string | null;
    offlineUsageEvents: boolean | null;
    offlineEntryViewLater: boolean | null;
    offlineEntryRating: boolean | null;
    offlineEntryAuthors?: boolean | null;
    offlinePendingEntryMetadata?: boolean | null;
    offlinePendingEntryAuthors?: boolean | null;
    offlinePendingEntryAuthorCreate?: boolean | null;
    offlineAuthorCreate?: boolean | null;
    offlineEntryTags?: boolean | null;
    offlineEntryContents: boolean | null;
    offlineProducerViewLater: boolean | null;
    offlineProducerRating: boolean | null;
    offlineProducerProfile: boolean | null;
    offlineProducerTags: boolean | null;
    offlineRatingSlotLayout: boolean | null;
    offlineCollectionProducerMembership: boolean | null;
    offlineCollectionManagement: boolean | null;
    offlineAuthorDirectories: boolean | null;
    error: string | null;
  } | null;
  lastSuccessfulCapabilityProbe?: {
    at: string;
    serverBuild: string;
    offlineUsageEvents: boolean;
    offlineEntryViewLater: boolean;
    offlineEntryRating: boolean;
    offlineEntryAuthors?: boolean;
    offlinePendingEntryMetadata?: boolean;
    offlinePendingEntryAuthors?: boolean;
    offlinePendingEntryAuthorCreate?: boolean;
    offlineAuthorCreate?: boolean;
    offlineEntryTags?: boolean;
    offlineEntryContents: boolean;
    offlineProducerViewLater: boolean;
    offlineProducerRating: boolean;
    offlineProducerProfile: boolean;
    offlineProducerTags: boolean;
    offlineRatingSlotLayout: boolean;
    offlineCollectionProducerMembership: boolean;
    offlineCollectionManagement: boolean;
    offlineAuthorDirectories: boolean;
  } | null;
  lastMutationDiagnostic?: OfflineMutationDiagnostic | null;
  /** Incremented after a replay is covered by a newly installed snapshot. */
  lastReplaySnapshotSeq?: number | null;
  reconciledAuthorIds?: Record<string, number>;
  mutationDiagnostics?: OfflineMutationDiagnostic[];
}

import { preparePendingWork, type AtomicPendingWorkStore } from './pending-work-restore.js';

export type OfflineStore = SnapshotStore & Partial<OutboxStore> & Partial<MediaOutboxStore> & Partial<LocalFinalStateStore>;

interface OfflineApiOptions {
  state?: OfflineApiState;
  randomUUID?: () => string;
  clientId?: string;
  nativeTransfers?: { allocateUploadId?():Promise<string>; authorizePreviewCancel?(media:StagedMediaUpload[]):Promise<void>; inspectPreviewCancel?(media:StagedMediaUpload[]):Promise<boolean>; handoff(): Promise<void>; pause(opIds?: string[]): Promise<void>; reconcile(): Promise<unknown>; resume?(): Promise<{active:number;completed:number;held:number;remainingOperations:number;standaloneMedia?:number;foregroundMedia?:number;dependencyHeld?:number;capabilityHeld?:number;foregroundReason?:string}> };
  /** Deadline for safe reads only. Never infer a failed write from elapsed time. */
  onlineReadTimeoutMs?: number;
  fastNavigation?: boolean;
  /**
   * The native shell's currently paired library identity, when running inside
   * one. A local snapshot from a different library must never serve offline:
   * it would show the wrong collection and queue edits against wrong IDs.
   */
  nativeShellLibraryId?: () => Promise<string | null>;
  /** Shown when the fallback above refuses a foreign-library snapshot. */
  fallbackLibraryMismatchMessage?: string;
}

class OfflineReadTimeout extends Error {
  constructor() {
    super('The desktop server did not respond in time');
    this.name = 'OfflineReadTimeout';
  }
}

async function boundedRead<T>(read: () => Promise<T>, timeoutMs: number): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read(),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new OfflineReadTimeout()), timeoutMs);
      }),
    ]);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}


const ENTRY_CREATE_CAPABILITY_KEY = 'capability.offlineEntryCreate';
const ENTRY_INITIAL_CONTENTS_CAPABILITY_KEY = 'capability.offlineEntryInitialContents';
const PENDING_ENTRY_CONTENT_APPEND_CAPABILITY_KEY = 'capability.offlineEntryContentAppend';
const MEDIA_UPLOAD_CAPABILITY_KEY = 'capability.offlineMediaUpload';
const MEDIA_MULTIPLE_PREVIEWS_CAPABILITY_KEY = 'capability.offlineMediaMultiplePreviews';
const USAGE_EVENTS_CAPABILITY_KEY = 'capability.offlineUsageEvents';
const ENTRY_VIEW_LATER_CAPABILITY_KEY = 'capability.offlineEntryViewLater';
const ENTRY_RATING_CAPABILITY_KEY = 'capability.offlineEntryRating';
const ENTRY_AUTHORS_CAPABILITY_KEY = 'capability.offlineEntryAuthors';
const PENDING_ENTRY_AUTHORS_CAPABILITY_KEY = 'capability.offlinePendingEntryAuthors';
const AUTHOR_CREATE_CAPABILITY_KEY = 'capability.offlineAuthorCreate';
const PENDING_ENTRY_TAGS_CAPABILITY_KEY = 'capability.offlinePendingEntryTags';
const ENTRY_TAGS_CAPABILITY_KEY = 'capability.offlineEntryTags';
const ENTRY_TAG_VOCABULARY_CAPABILITY_KEY = 'capability.offlineEntryTagVocabulary';
const ENTRY_CONTENTS_CAPABILITY_KEY = 'capability.offlineEntryContents';
const PRODUCER_VIEW_LATER_CAPABILITY_KEY = 'capability.offlineProducerViewLater';
const PRODUCER_RATING_CAPABILITY_KEY = 'capability.offlineProducerRating';
const PRODUCER_PROFILE_CAPABILITY_KEY = 'capability.offlineProducerProfile';
const PRODUCER_TAGS_CAPABILITY_KEY = 'capability.offlineProducerTags';
const RATING_LAYOUT_CAPABILITY_KEY = 'capability.offlineRatingSlotLayout';
const ENTRY_MEDIA_ORDER_CAPABILITY_KEY = 'capability.offlineEntryMediaOrder';
const COLLECTION_PRODUCER_MEMBERSHIP_CAPABILITY_KEY = 'capability.offlineCollectionProducerMembership';
const GALLERY_ORDER_CAPABILITY_KEY = 'capability.offlineGalleryOrder';
const COLLECTION_MANAGEMENT_CAPABILITY_KEY = 'capability.offlineCollectionManagement';
const AUTHOR_DIRECTORIES_CAPABILITY_KEY = 'capability.offlineAuthorDirectories';
const MAX_STAGED_MEDIA_BYTES = 20 * 1024 * 1024;

const installedProjectionProofs=new Map<string,{libraryId:string;syncEpoch:string;fingerprints:Set<string>}>();
async function readActiveSnapshot(store:SnapshotStore) {
  const active=await readStoredSnapshot(store);
  if(active){
    try{
      const proof=JSON.parse(await store.readMeta('verifiedReplayProjection')??'null') as {checksum?:unknown;operations?:unknown}|null;
      if(proof?.checksum===active.snapshot.header.checksum && Array.isArray(proof.operations) && proof.operations.every(value=>typeof value==='string')){
        installedProjectionProofs.set(active.snapshot.header.checksum,{libraryId:active.snapshot.header.libraryId,syncEpoch:active.snapshot.header.syncEpoch,fingerprints:new Set(proof.operations)});
        if(installedProjectionProofs.size>8)installedProjectionProofs.delete(installedProjectionProofs.keys().next().value!);
      }
    }catch{/* A malformed seal does not grant installed-state authority. */}
  }
  return active;
}
function remainingProjectionOperations(snapshot:SyncSnapshot,operations:PendingSyncOperation[]) {
  const proof=installedProjectionProofs.get(snapshot.header.checksum);
  return proof?.libraryId===snapshot.header.libraryId && proof.syncEpoch===snapshot.header.syncEpoch
    ? operations.filter(row=>!proof.fingerprints.has(operationFingerprint(row))):operations;
}

// A presentation-only negative ID must survive partial replay and app restart.
// Hash the complete stable UUID (not the position in the remaining outbox).
export function localCollectionId(uid: string): number {
  let hash = 0xcbf29ce484222325n;
  for (const char of uid) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(char.charCodeAt(0))) * 0x100000001b3n);
  }
  return -Number(hash % BigInt(Number.MAX_SAFE_INTEGER) + 1n);
}

const collectionReconciliationListeners = new WeakMap<GalleryApi, Set<(ids: ReadonlyMap<number, number>) => void>>();
/** Scoped to one facade; callers must unsubscribe when their view unmounts. */
export function subscribeCollectionReconciliation(
  api: GalleryApi,
  listener: (ids: ReadonlyMap<number, number>) => void,
): () => void {
  const listeners = collectionReconciliationListeners.get(api);
  if (listeners === undefined) return () => undefined;
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
const ALLOWED_MEDIA_TYPES = new Set<StagedMediaUpload['mimeType']>([
  'image/avif',
  'image/gif',
  'image/jpeg',
  'image/png',
  'image/webp',
]);

async function sha256Hex(blob: Blob): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  return [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, '0')).join('');
}

function hasOutbox(store: OfflineStore): store is OfflineStore & OutboxStore {
  return typeof store.enqueue === 'function'
    && typeof store.list === 'function'
    && typeof store.remove === 'function';
}

function hasMediaOutbox(store: OfflineStore): store is OfflineStore & OutboxStore & MediaOutboxStore {
  return hasOutbox(store)
    && typeof (store as OfflineStore).enqueueEntryCreate === 'function'
    && typeof (store as OfflineStore).listMedia === 'function'
    && typeof (store as OfflineStore).updateMedia === 'function'
    && typeof (store as OfflineStore).removeMedia === 'function';
}

function wireFields(operation: PendingSyncOperation): Record<string, unknown> {
  return {
    opId: operation.opId,
    clientId: operation.clientId,
    libraryId: operation.libraryId,
    syncEpoch: operation.syncEpoch,
    entityKind: operation.entityKind,
    entityUid: operation.entityUid,
    operationKind: operation.operationKind,
    baseVersion: operation.baseVersion,
    baseValues: operation.baseValues,
    payload: operation.payload,
    clientCreatedAt: operation.clientCreatedAt,
  };
}

function transportOperation(operation: PendingSyncOperation): SyncReplayRequest {
  return syncReplayRequestSchema.parse(wireFields(operation));
}

/**
 * Media order is not part of the replay union the rest of the overlay parses
 * (it moves files on the server), so it gets its own read of the same outbox.
 */
function parsedMediaOrderOperations(operations: PendingSyncOperation[]): SyncEntryMediaOperation[] {
  return operations.flatMap((operation) => {
    if (operation.operationKind !== 'entry.media.set') return [];
    try {
      const parsed = syncReplayRequestSchema.parse(wireFields(operation));
      return parsed.operationKind === 'entry.media.set' ? [parsed] : [];
    } catch {
      return [];
    }
  });
}

/** Predict the server's positional rename without treating a URL as byte identity.
 * This is used only when creating a NEW successor envelope, never on retries. */
function renamedEntryMediaRefs(entryId: number, refs: string[]): string[] {
  return refs.map((ref, position) => {
    const extension = ref.slice(ref.lastIndexOf('.') + 1);
    const name = position === 0 ? 'cover' : position === 1 ? 'preview' : `preview-${position}`;
    return `/api/assets/entries/${entryId}/${name}.${extension}`;
  });
}

function resolveOfflineAuthorByName(
  snapshot: SyncSnapshot,
  name: string,
): { id: number; name: string; matchedAlias?: string } | null {
  const normalized = normalizeTag(name);
  if (normalized === '') throw new Error('Author name cannot be empty');
  const exact = snapshot.payload.producers.filter((producer) => normalizeTag(producer.name) === normalized);
  const canonicalNames = new Set((snapshot.payload.taxonomyAliases ?? [])
    .filter((alias) => alias.vocabulary === 'producer' && alias.partition === 'authors'
      && alias.normalizedAlias === normalized)
    .map((alias) => alias.normalizedCanonical));
  const candidates = exact.length > 0 ? exact : snapshot.payload.producers.filter((producer) => (
    canonicalNames.has(normalizeTag(producer.name))
  ));
  if (candidates.length > 1) throw new Error('Multiple saved Authors match this name; select one explicitly');
  const candidate = candidates[0];
  if (candidate === undefined) return null;
  return { id: candidate.id, name: candidate.name,
    ...(exact.length === 0 ? { matchedAlias: name } : {}) };
}

function canonicalOfflineAuthorName(snapshot: SyncSnapshot, rawName: string): string {
  let name = rawName.normalize('NFKC').trim().replace(/\s+/gu, ' ');
  const visited = new Set<string>();
  while (!visited.has(normalizeTag(name))) {
    const normalized = normalizeTag(name);
    visited.add(normalized);
    const alias = (snapshot.payload.taxonomyAliases ?? []).find((row) => (
      row.vocabulary === 'producer' && row.partition === 'authors'
      && row.normalizedAlias === normalized && row.normalizedCanonical !== ''
    ));
    if (alias === undefined) break;
    name = alias.canonicalName.normalize('NFKC').trim().replace(/\s+/gu, ' ');
  }
  return name;
}

/** Semantic projection only: never send this view or rewrite a durable envelope. */
function authorIdentityView(operation: SyncReplayRequest): SyncReplayRequest {
  if (operation.operationKind === 'entry.authors.set') return {...operation, entityUid:operation.entityUid.toLowerCase(),
    baseValues:{producerUids:operation.baseValues.producerUids.map(uid=>uid.toLowerCase())},
    payload:{...operation.payload,producerUids:operation.payload.producerUids.map(uid=>uid.toLowerCase()),
      ...(operation.payload.producerCreates ? {producerCreates:operation.payload.producerCreates.map(row=>({...row,producerUid:row.producerUid.toLowerCase()}))} : {})}};
  if (operation.operationKind === 'entry.author.create-and-link') return {...operation,entityUid:operation.entityUid.toLowerCase(),
    baseValues:{producerUids:operation.baseValues.producerUids.map(uid=>uid.toLowerCase())},payload:{...operation.payload,producerUid:operation.payload.producerUid.toLowerCase()}};
  return operation;
}

function parsedEntryOperations(operations: PendingSyncOperation[]): SyncReplayRequest[] {
  return operations.flatMap((operation) => {
    try {
      return [authorIdentityView(transportOperation(operation))];
    } catch {
      return [];
    }
  });
}

type EntryUpdateOperation = Extract<SyncReplayRequest, { operationKind: 'entry.update' }>;
type EntryAuthorsOperation = Extract<SyncReplayRequest, { operationKind: 'entry.authors.set' }>;
type EntryAuthorCreateOperation = Extract<SyncReplayRequest, { operationKind: 'entry.author.create-and-link' }>;
type EntryTagsOperation = Extract<SyncReplayRequest, { operationKind: 'entry.tags.set' }>;
type EntryUsageOperation = Extract<SyncReplayRequest, { operationKind: 'entry.usage' }>;
type EntryViewLaterOperation = Extract<SyncReplayRequest, { operationKind: 'entry.view-later.set' }>;
type EntryRatingOperation = Extract<SyncReplayRequest, { operationKind: 'entry.rating.set' }>;
type EntryContentsOperation = Extract<SyncReplayRequest, { operationKind: 'entry.contents.set' }>;
type EntryContentAppendOperation = Extract<SyncReplayRequest, { operationKind: 'entry.content.append' }>;
type ProducerViewLaterOperation = Extract<SyncReplayRequest, { operationKind: 'producer.view-later.set' }>;
type ProducerRatingOperation = Extract<SyncReplayRequest, { operationKind: 'producer.rating.set' }>;
type ProducerUpdateOperation = Extract<SyncReplayRequest, { operationKind: 'producer.update' }>;
type ProducerTagsOperation = Extract<SyncReplayRequest, { operationKind: 'producer.tags.set' }>;
type AuthorDirectoriesOperation = Extract<SyncReplayRequest, { operationKind: 'author.directories.set' }>;
type RatingLayoutOperation = Extract<SyncReplayRequest, { operationKind: 'rating-layout.slots.set' }>;
type CollectionProducerOperation = Extract<SyncReplayRequest, { operationKind: 'collection.producer.set' }>;
type OfflineCollectionRecord = Awaited<ReturnType<GalleryApi['createCollection']>>;

function findCollectionRecord(
  collections: OfflineCollectionRecord[],
  collectionId: number,
): OfflineCollectionRecord | undefined {
  for (const collection of collections) {
    if (collection.id === collectionId) return collection;
    const nested = findCollectionRecord(collection.children, collectionId);
    if (nested !== undefined) return nested;
  }
  return undefined;
}



function isCollectionManagementOperation(operation: SyncReplayRequest): boolean {
  return operation.operationKind === 'collection.create'
    || operation.operationKind === 'collection.delete'
    || operation.operationKind === 'collection.common-tag.add'
    || operation.operationKind === 'collection.update'
    || operation.operationKind === 'collection.entry.set'
    || operation.operationKind === 'collection.order.set';
}





type SnapshotContentRow = SyncSnapshot['payload']['entryContents'][number];
function compareContentRows(left: SnapshotContentRow, right: SnapshotContentRow): number {
  const bySortOrder = left.sortOrder - right.sortOrder;
  if (bySortOrder !== 0) return bySortOrder;
  const leftLocal = left.id < 0;
  const rightLocal = right.id < 0;
  if (leftLocal !== rightLocal) return leftLocal ? 1 : -1;
  return leftLocal ? Math.abs(left.id) - Math.abs(right.id) : left.id - right.id;
}

function isEntryUpdateOperation(
  operation: SyncReplayRequest,
): operation is EntryUpdateOperation {
  return operation.operationKind === 'entry.update';
}

function isEntryUsageOperation(
  operation: SyncReplayRequest,
): operation is EntryUsageOperation {
  return operation.operationKind === 'entry.usage';
}

function isEntryViewLaterOperation(
  operation: SyncReplayRequest,
): operation is EntryViewLaterOperation {
  return operation.operationKind === 'entry.view-later.set';
}

function isEntryRatingOperation(
  operation: SyncReplayRequest,
): operation is EntryRatingOperation {
  return operation.operationKind === 'entry.rating.set';
}

function isEntryContentsOperation(
  operation: SyncReplayRequest,
): operation is EntryContentsOperation {
  return operation.operationKind === 'entry.contents.set';
}

function isProducerViewLaterOperation(
  operation: SyncReplayRequest,
): operation is ProducerViewLaterOperation {
  return operation.operationKind === 'producer.view-later.set';
}

function isProducerRatingOperation(
  operation: SyncReplayRequest,
): operation is ProducerRatingOperation {
  return operation.operationKind === 'producer.rating.set';
}

function isProducerUpdateOperation(
  operation: SyncReplayRequest,
): operation is ProducerUpdateOperation {
  return operation.operationKind === 'producer.update';
}

function isProducerTagsOperation(
  operation: SyncReplayRequest,
): operation is ProducerTagsOperation {
  return operation.operationKind === 'producer.tags.set';
}

function ratingLayoutVersionDelta(operation: RatingLayoutOperation): number {
  const baseByUid = new Map(operation.baseValues.slots.map((slot) => [slot.syncUid, slot]));
  return operation.payload.slots.filter((slot) => {
    const base = baseByUid.get(slot.syncUid);
    return base === undefined || base.sortOrder !== slot.sortOrder;
  }).length + (operation.payload.deletedSlotUids?.length ?? 0);
}

function authorDirectorySetVersionDelta(operation: AuthorDirectoriesOperation): number {
  const baseDirectories = new Map(operation.baseValues.directories.map((directory) => [directory.syncUid, directory]));
  let delta = operation.payload.directories.filter((directory) => {
    const base = baseDirectories.get(directory.syncUid);
    return base === undefined || base.title !== directory.title
      || base.description !== directory.description || base.sortOrder !== directory.sortOrder;
  }).length;
  const memberships = (directories: AuthorDirectoriesOperation['payload']['directories']) => {
    const values = new Map<string, number>();
    for (const directory of directories) {
      for (const entry of directory.entries) values.set(`${directory.syncUid}\\0${entry.syncUid}`, entry.sortOrder);
    }
    return values;
  };
  const baseMemberships = memberships(operation.baseValues.directories);
  const desiredMemberships = memberships(operation.payload.directories);
  for (const [key, sortOrder] of baseMemberships) {
    const desiredSortOrder = desiredMemberships.get(key);
    if (desiredSortOrder === undefined || desiredSortOrder !== sortOrder) delta += 1;
  }
  for (const key of desiredMemberships.keys()) {
    if (!baseMemberships.has(key)) delta += 1;
  }
  return delta;
}

function producerVersionDelta(operation: SyncReplayRequest): number {
  if (operation.operationKind === 'producer.view-later.set'
    || operation.operationKind === 'producer.rating.set'
    || operation.operationKind === 'producer.update') return 1;
  if (operation.operationKind === 'producer.tags.set') {
    const base = new Set(operation.baseValues.tags.map((tag) => tag.syncUid));
    const desired = new Set(operation.payload.tags.map((tag) => tag.syncUid));
    return [...base].filter((uid) => !desired.has(uid)).length
      + [...desired].filter((uid) => !base.has(uid)).length;
  }
  return 0;
}

function producerReplayVersion(snapshot:SyncSnapshot,operations:PendingSyncOperation[],uid:string):number {
  let version=snapshot.payload.producers.find(row=>row.syncUid?.toLowerCase()===uid.toLowerCase())?.syncVersion??0;
  for(const op of parsedEntryOperations(remainingProjectionOperations(snapshot,operations))){
    if(version===0 && (op.operationKind==='producer.create' && op.entityUid.toLowerCase()===uid.toLowerCase()
      || op.operationKind==='entry.author.create-and-link' && op.payload.producerUid.toLowerCase()===uid.toLowerCase()
      || op.operationKind==='entry.authors.convert-to-multi' && op.payload.targetUid.toLowerCase()===uid.toLowerCase()))version=1;
    else if(op.entityKind==='producer' && op.entityUid.toLowerCase()===uid.toLowerCase())version+=producerVersionDelta(op);
  }
  return version;
}

function entryAuthorsVersionDelta(operation: EntryAuthorsOperation): number {
  const base = new Set(operation.baseValues.producerUids);
  const desired = new Set(operation.payload.producerUids);
  return [...base].filter((uid) => !desired.has(uid)).length
    + [...desired].filter((uid) => !base.has(uid)).length;
}

function entryTagsVersionDelta(operation: EntryTagsOperation): number {
  const identity = (tag: EntryTagsOperation['payload']['tags'][number]) => tag.facetUid === undefined
    ? `id:${tag.facetId}` : `uid:${tag.facetUid.toLowerCase()}`;
  const base = new Map(operation.baseValues.tags.map((tag) => [normalizeTag(tag.name), identity(tag)]));
  const desired = new Map(operation.payload.tags.map((tag) => [normalizeTag(tag.name), identity(tag)]));
  return [...base].filter(([name, facetId]) => !desired.has(name) || desired.get(name) !== facetId).length
    + [...desired.keys()].filter((name) => !base.has(name)).length;
}

function entryVersionDelta(operation: SyncReplayRequest): number {
  if(operation.operationKind==='collection.common-tag.add')return 1;
  if ((operation.operationKind === 'entry.update' || operation.operationKind === 'entry.contents.set')
    && operation.payload.parentCreateOpId !== undefined) return 0;
  if (operation.operationKind === 'entry.author.create-and-link') return operation.payload.parentCreateOpId === undefined ? 1 : 0;
  if (operation.operationKind === 'entry.authors.set') return operation.payload.parentCreateOpId === undefined ? entryAuthorsVersionDelta(operation) : 0;
  if (operation.operationKind === 'entry.tags.set') return operation.payload.parentCreateOpId === undefined ? entryTagsVersionDelta(operation) : 0;
  return advancesEntryVersion(operation) ? 1 : 0;
}

function advancesEntryVersion(operation: SyncReplayRequest): boolean {
  return operation.operationKind === 'entry.update'
    || operation.operationKind === 'entry.usage'
    || operation.operationKind === 'entry.view-later.set'
    || operation.operationKind === 'entry.rating.set'
    || operation.operationKind === 'entry.merge'
    || operation.operationKind === 'entry.contents.set';
}

/**
 * The revisions the server actually adds for a queued op, including pending
 * commands whose own envelopes carry base 0. `entry.view-later.set` is checked
 * for an exact revision match, so its frozen base must count those too, while a
 * pending command's own prediction stays 0 through `entryVersionDelta` above.
 */
function entryServerAdvances(operation: SyncReplayRequest): number {
  if (operation.operationKind === 'collection.common-tag.add') return 1;
  // The conversion replaces the whole Author set with the target: every frozen
  // Author row goes and the target arrives (measured: 2 Authors -> +3).
  if (operation.operationKind === 'entry.authors.convert-to-multi') return operation.baseValues.authors.length + 1;
  if (operation.operationKind === 'entry.create'
    || operation.operationKind === 'entry.update'
    || operation.operationKind === 'entry.contents.set'
    || operation.operationKind === 'entry.content.append'
    || operation.operationKind === 'entry.author.create-and-link') return 1;
  if (operation.operationKind === 'entry.authors.set') return entryAuthorsVersionDelta(operation);
  if (operation.operationKind === 'entry.tags.set') return entryTagsVersionDelta(operation);
  return advancesEntryVersion(operation) ? 1 : 0;
}

/** Count the actual ordered replay, including type-wide commands that update
 * this Entry without owning its envelope. Never add queue advances twice to a
 * projected version, or omit the tag relinks performed by a template. */
function entryReplayVersion(snapshot: SyncSnapshot, operations: PendingSyncOperation[], uid: string): number {
  operations=remainingProjectionOperations(snapshot,operations);
  const owner = uid.toLowerCase();
  let version = snapshot.payload.entries.find(row => row.syncUid?.toLowerCase() === owner)?.syncVersion ?? 0;
  for (const [index, stored] of operations.entries()) {
    if (stored.libraryId !== snapshot.header.libraryId || stored.syncEpoch !== snapshot.header.syncEpoch) continue;
    const op = parsedEntryOperations([stored])[0];
    if (!op) continue;
    if (bulkTouchesEntry(op, uid)) version += entryServerAdvances(op);
    if (op.operationKind !== 'entry.layout-template.apply' && op.operationKind !== 'entry.tag-layout.apply') continue;
    const prior = snapshotWithOverlays(snapshot, operations.slice(0, index));
    const entry = prior.payload.entries.find(row => row.syncUid?.toLowerCase() === owner);
    if (!entry) continue;
    if (op.operationKind === 'entry.layout-template.apply') {
      const type = prior.payload.entryTagLayouts?.find(row => row.syncUid.toLowerCase() === op.entityUid.toLowerCase())?.entryType;
      if (entry.type === type) version += prior.payload.entryTags.filter(row => row.entryId === entry.id).length;
    } else if (entry.type === op.baseValues.entryType && owner !== op.entityUid.toLowerCase()) {
      for (const row of prior.payload.entryTags.filter(row => row.entryId === entry.id)) {
        const tagUid = prior.payload.tags.find(tag => tag.id === row.tagId)?.syncUid?.toLowerCase();
        const facetUid = prior.payload.tagGroups.find(facet => facet.id === row.facetId)?.syncUid?.toLowerCase();
        const target = op.baseValues.assignments.find(assignment => assignment.tagUid.toLowerCase() === tagUid);
        if (target && target.facetUid.toLowerCase() !== facetUid) version += 1;
      }
    }
  }
  return version;
}

function applyEntryPatch<T extends SyncSnapshot['payload']['entries'][number]>(
  entry: T,
  patch: EntryUpdateOperation['payload'],
): T {
  return {
    ...entry,
    ...(patch.title !== undefined ? { title: patch.title } : {}),
    ...(patch.uploadDate !== undefined ? { uploadDate: patch.uploadDate } : {}),
    ...(patch.pageCount !== undefined ? { pageCount: patch.pageCount } : {}),
    ...(patch.durationSeconds !== undefined ? { durationSeconds: patch.durationSeconds } : {}),
  };
}

function serializableTag(tag: EntryTagsOperation['payload']['tags'][number]) {
  return { name: tag.name,
    ...(tag.tagUid === undefined ? {} : { tagUid: tag.tagUid }),
    ...(tag.facetId === undefined ? {} : { facetId: tag.facetId }),
    ...(tag.facetUid === undefined ? {} : { facetUid: tag.facetUid }) };
}

function presentationFacetId(tag: EntryTagsOperation['payload']['tags'][number], groups: SyncSnapshot['payload']['tagGroups']): number {
  if (tag.facetId !== undefined) return tag.facetId;
  const facet = groups.find(row => row.groupKind === 'facet' && row.syncUid?.toLowerCase() === tag.facetUid?.toLowerCase());
  if (!facet) throw new Error('Refresh the offline copy; a stable Facet identity is missing');
  return facet.id;
}

/**
 * The projection is the expensive part of every offline read and every gesture
 * asks for it several times (once per guard, once per helper). One result per
 * (saved copy, queued work) pair is enough, and the key is cheap: the ops are
 * already fingerprinted for the library cache.
 */
const projectionMemo = new WeakMap<SyncSnapshot, {key: string; result: SyncSnapshot}>();
function snapshotWithOverlays(
  snapshot: SyncSnapshot,
  operations: PendingSyncOperation[],
): SyncSnapshot {
  operations=remainingProjectionOperations(snapshot,operations);
  const key = operations.map(operationFingerprint).join('|');
  const cached = projectionMemo.get(snapshot);
  if (cached !== undefined && cached.key === key) return cached.result;
  const result = projectSnapshot(snapshot, operations);
  projectionMemo.set(snapshot, {key, result});
  return result;
}

function projectSnapshot(
  snapshot: SyncSnapshot,
  operations: PendingSyncOperation[],
): SyncSnapshot {
  const conversionIndex = operations.findIndex(row=>row.operationKind==='entry.authors.convert-to-multi');
  if (conversionIndex >= 0) {
    const op = transportOperation(operations[conversionIndex]!);
    if (op.operationKind !== 'entry.authors.convert-to-multi') throw new Error('Invalid conversion');
    const prior = snapshotWithOverlays(snapshot,operations.slice(0,conversionIndex));
    return snapshotWithOverlays(projectConversion(prior,op,localCollectionId(op.payload.targetUid)),operations.slice(conversionIndex+1));
  }
  const mergeIndex = operations.findIndex(row=>row.operationKind==='entry.merge');
  if (mergeIndex >= 0) {
    const op = transportOperation(operations[mergeIndex]!);
    if (op.operationKind !== 'entry.merge') throw new Error('Invalid merge');
    const prior = snapshotWithOverlays(snapshot,operations.slice(0,mergeIndex));
    return snapshotWithOverlays(applyMergeProjection(prior,op),operations.slice(mergeIndex+1));
  }
  const layoutIndex = operations.findIndex(row=>row.operationKind==='entry.tag-layout.set');
  if (layoutIndex >= 0) {
    const op = transportOperation(operations[layoutIndex]!);
    if (op.operationKind !== 'entry.tag-layout.set') throw new Error('Invalid tag layout');
    const prior = snapshotWithOverlays(snapshot,operations.slice(0,layoutIndex));
    return snapshotWithOverlays(applyTagLayoutProjection(prior,op),operations.slice(layoutIndex+1));
  }
  const tagApplyIndex = operations.findIndex(row=>row.operationKind==='entry.tag-layout.apply');
  if (tagApplyIndex >= 0) {
    const op = transportOperation(operations[tagApplyIndex]!);
    if (op.operationKind !== 'entry.tag-layout.apply') throw new Error('Invalid tag layout apply');
    const prior = snapshotWithOverlays(snapshot,operations.slice(0,tagApplyIndex));
    return snapshotWithOverlays(applyTagLayoutApplyProjection(prior,op),operations.slice(tagApplyIndex+1));
  }
  const templateApplyIndex = operations.findIndex(row=>row.operationKind==='entry.layout-template.apply');
  if (templateApplyIndex >= 0) {
    const op = transportOperation(operations[templateApplyIndex]!);
    if (op.operationKind !== 'entry.layout-template.apply') throw new Error('Invalid layout template apply');
    const prior = snapshotWithOverlays(snapshot,operations.slice(0,templateApplyIndex));
    return snapshotWithOverlays(applyLayoutTemplateApplyProjection(prior,op),operations.slice(templateApplyIndex+1));
  }
  // Split the projection at each bulk so later Entry edits see its assignments;
  // no per-Entry queue or vocabulary create is introduced.
  const bulkIndex=operations.findIndex(row=>row.operationKind==='collection.common-tag.add' && syncReplayRequestSchema.safeParse(transportOperation(row)).success);
  if(bulkIndex>=0){
    const prior=snapshotWithOverlays(snapshot,operations.slice(0,bulkIndex));
    const bulk=transportOperation(operations[bulkIndex]!) as CollectionCommonTagOperation;
    return snapshotWithOverlays(applyCommonTagProjection(prior,bulk),operations.slice(bulkIndex+1));
  }
  snapshot = {...snapshot,payload:{...snapshot.payload,
    entries:snapshot.payload.entries.map(row=>({...row,...(row.syncUid ? {syncUid:row.syncUid.toLowerCase()} : {})})),
    producers:snapshot.payload.producers.map(row=>({...row,...(row.syncUid ? {syncUid:row.syncUid.toLowerCase()} : {})}))}};
  const parsed = parsedEntryOperations(operations);
  const collectionDeletes=parsed.filter((row):row is CollectionDeleteOperation=>row.operationKind==='collection.delete');
  const deletedIds = new Set(snapshot.payload.entries.filter(row => parsed.some(op => op.operationKind === 'entry.delete' && op.entityUid === row.syncUid)).map(row => row.id));
  const deletedProducerIds = new Set(snapshot.payload.producers.filter(row=>parsed.some(op=>op.operationKind==='producer.delete' && op.entityUid===row.syncUid)).map(row=>row.id));
  const deletedDirectoryIds = new Set(snapshot.payload.authorDirectories.filter(row=>deletedProducerIds.has(row.producerId)).map(row=>row.id));
  const entryOperations = parsed.filter(isEntryUpdateOperation);
  const entryAuthorRelationOperations = parsed.filter((operation): operation is EntryAuthorsOperation | EntryAuthorCreateOperation => (
    operation.operationKind === 'entry.authors.set' || operation.operationKind === 'entry.author.create-and-link'
  ));
  const entryTagsOperations = parsed.filter((operation): operation is EntryTagsOperation => (
    operation.operationKind === 'entry.tags.set'
  ));
  const usageOperations = parsed.filter(isEntryUsageOperation);
  const viewLaterOperations = parsed.filter(isEntryViewLaterOperation);
  const ratingOperations = parsed.filter(isEntryRatingOperation);
  const contentsOperations = parsed.filter(isEntryContentsOperation);
  const contentAppendOperations = parsed.filter((operation): operation is EntryContentAppendOperation => (
    operation.operationKind === 'entry.content.append'
  ));
  const producerViewLaterOperations = parsed.filter(isProducerViewLaterOperation);
  const producerRatingOperations = parsed.filter(isProducerRatingOperation);
  const producerUpdateOperations = parsed.filter(isProducerUpdateOperation);
  const producerTagsOperations = parsed.filter(isProducerTagsOperation);
  const authorDirectoryOperations = parsed.filter((operation): operation is AuthorDirectoriesOperation => (
    operation.operationKind === 'author.directories.set'
  ));
  const ratingLayoutOperations = parsed.filter((operation): operation is RatingLayoutOperation => (
    operation.operationKind === 'rating-layout.slots.set'
  ));
  const collectionCreateOperations = parsed.filter((operation): operation is Extract<SyncReplayRequest, { operationKind: 'collection.create' }> => (
    operation.operationKind === 'collection.create'
  ));
  const collectionUpdateOperations = parsed.filter((operation): operation is Extract<SyncReplayRequest, { operationKind: 'collection.update' }> => (
    operation.operationKind === 'collection.update'
  ));
  const collectionEntryOperations = parsed.filter((operation): operation is Extract<SyncReplayRequest, { operationKind: 'collection.entry.set' }> => (
    operation.operationKind === 'collection.entry.set'
  ));
  const collectionOrderOperations = parsed.filter((operation): operation is Extract<SyncReplayRequest, { operationKind: 'collection.order.set' }> => (
    operation.operationKind === 'collection.order.set'
  ));
  const collectionProducerOperations = parsed.filter((operation): operation is CollectionProducerOperation => (
    operation.operationKind === 'collection.producer.set'
  ));
  const entryCreateOperations = parsed.filter((operation): operation is Extract<SyncReplayRequest, { operationKind: 'entry.create' }> => (
    operation.operationKind === 'entry.create'
  ));
  const partitionOperations = parsed.filter((op):op is Extract<SyncReplayRequest,{operationKind:'gallery.partition.set'}>=>op.operationKind==='gallery.partition.set');
  const partitionOwners=snapshot.payload.galleryPartitionScopes?.map(scope=>({...scope}));
  for(const creator of entryCreateOperations){
    if(partitionOwners && creator.payload.partitionScopeUid && creator.libraryId===snapshot.header.libraryId && creator.syncEpoch===snapshot.header.syncEpoch && !partitionOwners.some(row=>row.entryType===creator.payload.type || row.syncUid===creator.payload.partitionScopeUid))partitionOwners.push({entryType:creator.payload.type,syncUid:creator.payload.partitionScopeUid,syncVersion:1,nsfw:false});
  }
  const galleryPartitionScopes=partitionOwners?.map(scope=>partitionOperations.filter(op=>op.entityUid===scope.syncUid && op.payload.entryType===scope.entryType).reduce((current,op)=>({...current,nsfw:op.payload.nsfw,syncVersion:op.baseVersion+1}),scope));
  const gallerySettings=[...snapshot.payload.gallerySettings];
  for(const op of partitionOperations){const index=gallerySettings.findIndex(row=>row.entryType===op.payload.entryType);if(index<0)gallerySettings.push(op.payload);else gallerySettings[index]=op.payload;}
  const galleryOrderOperations = parsed.filter((operation): operation is Extract<SyncReplayRequest, {operationKind: 'gallery.order.set'}> => operation.operationKind === 'gallery.order.set');
  const galleryOrder = galleryOrderOperations.reduce((current, operation) => current === undefined ? current : ({
    ...current, syncVersion: operation.baseVersion + 1, orderedTypes: [...operation.payload.orderedTypes],
  }), snapshot.payload.galleryOrder);
  const mediaOrderOperations = parsedMediaOrderOperations(operations);
  if (collectionDeletes.length === 0 && deletedProducerIds.size === 0 && !parsed.some(row => row.operationKind === 'producer.create') && deletedIds.size === 0 && entryOperations.length === 0
    && entryCreateOperations.length === 0
    && mediaOrderOperations.length === 0
    && entryAuthorRelationOperations.length === 0
    && entryTagsOperations.length === 0
    && !parsed.some(operation => operation.operationKind === 'entry.tag.create' || operation.operationKind === 'entry.facet.create')
    && usageOperations.length === 0
    && viewLaterOperations.length === 0
    && ratingOperations.length === 0
    && contentsOperations.length === 0
    && producerViewLaterOperations.length === 0
    && producerRatingOperations.length === 0
    && producerUpdateOperations.length === 0
    && producerTagsOperations.length === 0
    && authorDirectoryOperations.length === 0
    && ratingLayoutOperations.length === 0
    && collectionEntryOperations.length === 0
    && partitionOperations.length === 0
    && galleryOrderOperations.length === 0
    && collectionOrderOperations.length === 0
    && collectionUpdateOperations.length === 0
    && collectionCreateOperations.length === 0
    && collectionProducerOperations.length === 0) return snapshot;

  // Index the queued work by owner once: the per-row scans below were O(rows ×
  // operations), which at this library's size cost a full second per projection
  // (measured on the device: 1098 ms of a 1110 ms load).
  const operationsByOwner = new Map<string, typeof parsed>();
  for (const operation of parsed) {
    const key = operation.entityUid.toLowerCase();
    const list = operationsByOwner.get(key);
    if (list === undefined) operationsByOwner.set(key, [operation]); else list.push(operation);
  }
  const entryPatchesByOwner = new Map<string, EntryUpdateOperation[]>();
  for (const operation of entryOperations) {
    const owner = operation.entityUid.toLowerCase();
    const list = entryPatchesByOwner.get(owner);
    if (list === undefined) entryPatchesByOwner.set(owner, [operation]); else list.push(operation);
  }
  const entries = snapshot.payload.entries.map((entry) => {
    const owner = entry.syncUid?.toLowerCase();
    const patches = owner === undefined ? [] : entryPatchesByOwner.get(owner) ?? [];
    const current=patches.reduce((current, operation) => applyEntryPatch(current, operation.payload), entry);
    const delta=(owner === undefined ? [] : operationsByOwner.get(owner) ?? []).reduce((total,op)=>total+entryVersionDelta(op),0);
    return {...current,...(entry.syncVersion===undefined?{}:{syncVersion:entry.syncVersion+delta})};
  });
  const producerCreates = parsed.filter((row): row is Extract<SyncReplayRequest,{operationKind:'producer.create'}> => row.operationKind === 'producer.create');
  const producerRows = [...snapshot.payload.producers];
  for (const row of producerCreates) {
    if (producerRows.some(owner => owner.syncUid === row.entityUid)) continue;
    const id = localCollectionId(row.entityUid);
    if (producerRows.some(owner => owner.id === id)) throw new Error('Local Author ID collision');
    producerRows.push({id,syncUid:row.entityUid,syncVersion:1,...row.payload,galleryAnchor:null});
  }
  const producerPatchesByOwner = new Map<string, ProducerUpdateOperation[]>();
  for (const operation of producerUpdateOperations) {
    const key = operation.entityUid.toLowerCase();
    const list = producerPatchesByOwner.get(key);
    if (list === undefined) producerPatchesByOwner.set(key, [operation]); else list.push(operation);
  }
  const producers = producerRows.map((producer) => {
    const patches = producer.syncUid === undefined ? [] : producerPatchesByOwner.get(producer.syncUid.toLowerCase()) ?? [];
    return patches.reduce((current, operation) => ({
      ...current,
      ...(operation.payload.name === undefined ? {} : { name: operation.payload.name.trim() }),
      ...(!Object.hasOwn(operation.payload, 'occupation') ? {} : { occupation: operation.payload.occupation ?? null }),
      ...(!Object.hasOwn(operation.payload, 'artworkRef') ? {} : { artworkRef: operation.payload.artworkRef ?? null }),
      ...(!Object.hasOwn(operation.payload, 'content') ? {} : { content: operation.payload.content ?? null }),
      ...(!Object.hasOwn(operation.payload, 'galleryAnchor') ? {} : { galleryAnchor: operation.payload.galleryAnchor ?? null }),
    }), producer);
  });
  // Pending offline creates project as first-class rows with negative local
  // IDs (§27.1 local:<uuid> presentation keys): without them the composer's
  // Entry stays invisible until replay, which reads as a failed create.
  for (const operation of entryCreateOperations) {
    if (entries.some((row) => row.syncUid === operation.entityUid)) continue;
    const localId = localCollectionId(operation.entityUid);
    if (entries.some((row) => row.id === localId)) {
      throw new Error('Local Entry ID collision; cannot safely project this copy');
    }
    entries.push({
      id: localId,
      syncUid: operation.entityUid,
      syncVersion: 0,
      title: operation.payload.title,
      type: operation.payload.type,
      coverRef: null,
      previewRef: null,
      previewRefs: [],
      pageCount: operation.payload.pageCount,
      ...(operation.payload.durationSeconds !== undefined ? { durationSeconds: operation.payload.durationSeconds } : {}),
      uploadDate: operation.payload.uploadDate,
      createdAt: operation.clientCreatedAt,
      updatedAt: operation.clientCreatedAt,
    });
    // The base snapshot never held this row, so the map above skipped its
    // patches: create-then-edit pending saves must land on the projection.
    const pendingPatches = entryOperations.filter((update) => bulkTouchesEntry(update, operation.entityUid));
    const projected = entries.at(-1)!;
    entries.splice(entries.length - 1, 1, pendingPatches.reduce((current, update) => applyEntryPatch(current, update.payload), projected));
  }
  const entryProducers = snapshot.payload.entryProducers.map((relation) => ({ ...relation }));
  const producerIdsByUid = new Map(producers.flatMap((producer) => (
    producer.syncUid === undefined ? [] : [[producer.syncUid, producer.id] as const]
  )));
  for (const operation of entryAuthorRelationOperations) {
    const entry = entries.find((row) => row.syncUid === operation.entityUid);
    if (operation.operationKind === 'entry.author.create-and-link') {
      let producerId = producerIdsByUid.get(operation.payload.producerUid);
      if (producerId === undefined) {
        producerId = localCollectionId(operation.payload.producerUid);
        if (producers.some((row) => row.id === producerId)) {
          throw new Error('Local Author ID collision; cannot safely project this copy');
        }
        const created: SyncSnapshot['payload']['producers'][number] = {
          id: producerId, syncUid: operation.payload.producerUid, syncVersion: 1,
          name: operation.payload.name, occupation: null, artworkRef: null, content: null,galleryAnchor:null,
        };
        // The base snapshot never held this Author, so the patch pass above
        // skipped it: its own profile saves must land on the projection.
        for (const update of producerUpdateOperations) {
          if (update.entityUid.toLowerCase() !== operation.payload.producerUid.toLowerCase()) continue;
          const patch = update.payload;
          if (patch.name !== undefined) created.name = patch.name;
          if (Object.hasOwn(patch, 'occupation')) created.occupation = patch.occupation ?? null;
          if (Object.hasOwn(patch, 'artworkRef')) created.artworkRef = patch.artworkRef ?? null;
          if (Object.hasOwn(patch, 'content')) created.content = patch.content ?? null;
          if (Object.hasOwn(patch, 'galleryAnchor')) created.galleryAnchor = patch.galleryAnchor ?? null;
        }
        producers.push(created);
        producerIdsByUid.set(operation.payload.producerUid, producerId);
      }
      if (entry !== undefined && !entryProducers.some((row) => row.entryId === entry.id && row.producerId === producerId)) {
        entryProducers.push({ entryId: entry.id, producerId });
      }
      continue;
    }
    if (entry === undefined) continue;
    const desiredProducerIds = operation.payload.producerUids.flatMap((uid) => {
      const producerId = producerIdsByUid.get(uid);
      return producerId === undefined ? [] : [producerId];
    });
    if (desiredProducerIds.length !== operation.payload.producerUids.length) continue;
    for (let index = entryProducers.length - 1; index >= 0; index -= 1) {
      if (entryProducers[index]?.entryId === entry.id) entryProducers.splice(index, 1);
    }
    for (const producerId of desiredProducerIds) entryProducers.push({ entryId: entry.id, producerId });
  }
  entryProducers.sort((left, right) => left.entryId - right.entryId || left.producerId - right.producerId);
  const tagGroups = snapshot.payload.tagGroups.map(row => ({ ...row }));
  const tags = snapshot.payload.tags.map((tag) => ({ ...tag }));
  for (const operation of parsed) {
    if (operation.operationKind === 'entry.tag.create' && !tags.some(row => row.syncUid?.toLowerCase() === operation.entityUid.toLowerCase())) {
      tags.push({ id: localCollectionId(operation.entityUid.toLowerCase()), syncUid: operation.entityUid,
        name: operation.payload.name, normalizedName: normalizeTag(operation.payload.name) });
    }
    if (operation.operationKind === 'entry.facet.create' && !tagGroups.some(row => row.syncUid?.toLowerCase() === operation.entityUid.toLowerCase())) {
      const section = tagGroups.find(row => row.syncUid?.toLowerCase() === operation.payload.sectionUid.toLowerCase()
        && row.groupKind === 'section' && row.entryType === operation.payload.entryType);
      if (!section) throw new Error('Refresh the offline copy; the new Facet owning Section is missing');
      // The facet.create replay inserts at sort_order 0 unconditionally; the
      // projection must mirror that or a later layout original freezes a base
      // that never exists on the server.
      tagGroups.push({ id: localCollectionId(operation.entityUid.toLowerCase()), syncUid: operation.entityUid,
        entryType: operation.payload.entryType, name: operation.payload.name, groupKind: 'facet', parentId: section.id,
        sortOrder: 0 });
      // The server trigger journals one insert and bumps the owning layout's
      // version; the projection must match or the next queued layout original
      // freezes a stale base.
      if (snapshot.payload.entryTagLayouts?.length) {
        snapshot = { ...snapshot, payload: { ...snapshot.payload, entryTagLayouts: snapshot.payload.entryTagLayouts.map(row => row.entryType === operation.payload.entryType ? { ...row, syncVersion: row.syncVersion + 1 } : row) } };
      }
    }
  }
  const entryTags = snapshot.payload.entryTags.map((assignment) => ({ ...assignment }));
  const tagIdsByName = new Map(tags.map((tag) => [tag.normalizedName, tag.id]));
  let nextLocalTagId = tags.reduce((maximum, tag) => Math.max(maximum, tag.id), 0) + 1;
  for (const operation of entryTagsOperations) {
    const entry = entries.find((row) => row.syncUid === operation.entityUid);
    if (entry === undefined) continue;
    for (let index = entryTags.length - 1; index >= 0; index -= 1) {
      if (entryTags[index]?.entryId === entry.id) entryTags.splice(index, 1);
    }
    for (const desired of operation.payload.tags) {
      const normalizedName = normalizeTag(desired.name);
      let tagId = tagIdsByName.get(normalizedName);
      if (tagId === undefined) {
        tagId = nextLocalTagId++;
        tagIdsByName.set(normalizedName, tagId);
        tags.push({ id: tagId, name: desired.name, normalizedName });
      }
      const facetId = presentationFacetId(desired, tagGroups);
      entryTags.push({ entryId: entry.id, tagId, facetId });
    }
  }
  const producerTags = snapshot.payload.producerTags.map((tag) => ({ ...tag }));
  const producerTagAssignments = snapshot.payload.producerTagAssignments.map((assignment) => ({ ...assignment }));
  const tagUidToId = new Map(producerTags.flatMap((tag) => (
    tag.syncUid === undefined ? [] : [[tag.syncUid, tag.id] as const]
  )));
  let nextLocalProducerTagId = producerTags.reduce((maximum, tag) => Math.max(maximum, tag.id), 0) + 1;
  for (const operation of producerTagsOperations) {
    const producer = producers.find((row) => row.syncUid === operation.entityUid);
    if (producer === undefined) continue;
    const desiredByUid = new Map(operation.payload.tags.map((tag) => [tag.syncUid, tag]));
    const assignmentUids = new Map(producerTags.flatMap((tag) => (
      tag.syncUid === undefined ? [] : [[tag.id, tag.syncUid] as const]
    )));
    for (let index = producerTagAssignments.length - 1; index >= 0; index -= 1) {
      const assignment = producerTagAssignments[index];
      if (assignment?.producerId !== producer.id) continue;
      const tagUid = assignmentUids.get(assignment.tagId);
      if (tagUid === undefined || !desiredByUid.has(tagUid)) producerTagAssignments.splice(index, 1);
    }
    for (const desired of operation.payload.tags) {
      let tagId = tagUidToId.get(desired.syncUid);
      if (tagId === undefined) {
        tagId = nextLocalProducerTagId;
        nextLocalProducerTagId += 1;
        tagUidToId.set(desired.syncUid, tagId);
        producerTags.push({ id: tagId, syncUid: desired.syncUid, name: desired.name, normalizedName: normalizeTag(desired.name) });
      }
      if (!producerTagAssignments.some((assignment) => assignment.producerId === producer.id && assignment.tagId === tagId)) {
        producerTagAssignments.push({ producerId: producer.id, tagId });
      }
    }
  }
  const authorDirectories = snapshot.payload.authorDirectories.map((directory) => ({ ...directory }));
  const authorDirectorySets = (snapshot.payload.authorDirectorySets ?? []).map((directorySet) => ({ ...directorySet }));
  for (const create of producerCreates) {
    if (create.payload.directorySetUid === undefined) continue;
    const producer = producers.find(row=>row.syncUid===create.entityUid)!;
    const known = authorDirectorySets.find(row=>row.syncUid===create.payload.directorySetUid || row.producerId===producer.id);
    if (known && (known.syncUid!==create.payload.directorySetUid || known.producerId!==producer.id)) throw new Error('Directory seed identity collision');
    if (!known) authorDirectorySets.push({producerId:producer.id,syncUid:create.payload.directorySetUid,syncVersion:1});
  }
  const authorDirectoryEntries = snapshot.payload.authorDirectoryEntries.map((membership) => ({ ...membership }));
  let nextLocalDirectoryId = -1;
  for (const operation of authorDirectoryOperations) {
    const directorySet = authorDirectorySets.find((row) => row.syncUid === operation.entityUid);
    const producer = directorySet === undefined ? undefined : producers.find((row) => row.id === directorySet.producerId);
    if (directorySet === undefined || producer === undefined) continue;
    const existingDirectories = authorDirectories.filter((directory) => directory.producerId === producer.id);
    const directoryIdsByUid = new Map(existingDirectories.flatMap((directory) => (
      directory.syncUid === undefined ? [] : [[directory.syncUid, directory.id] as const]
    )));
    const desiredDirectories = operation.payload.directories.map((directory) => {
      let id = directoryIdsByUid.get(directory.syncUid);
      if (id === undefined) {
        id = nextLocalDirectoryId;
        nextLocalDirectoryId -= 1;
        directoryIdsByUid.set(directory.syncUid, id);
      }
      return {
        id,
        syncUid: directory.syncUid,
        producerId: producer.id,
        title: directory.title,
        description: directory.description,
        sortOrder: directory.sortOrder,
      };
    });
    const entryIdsByUid = new Map(entries.flatMap((entry) => (
      entry.syncUid === undefined ? [] : [[entry.syncUid, entry.id] as const]
    )));
    const desiredMemberships = operation.payload.directories.flatMap((directory) => {
      const directoryId = directoryIdsByUid.get(directory.syncUid);
      if (directoryId === undefined) return [];
      return directory.entries.flatMap((entry) => {
        const entryId = entryIdsByUid.get(entry.syncUid);
        return entryId === undefined ? [] : [{
          directoryId,
          producerId: producer.id,
          entryId,
          sortOrder: entry.sortOrder,
        }];
      });
    });
    for (let index = authorDirectories.length - 1; index >= 0; index -= 1) {
      if (authorDirectories[index]?.producerId === producer.id) authorDirectories.splice(index, 1);
    }
    authorDirectories.push(...desiredDirectories);
    for (let index = authorDirectoryEntries.length - 1; index >= 0; index -= 1) {
      if (authorDirectoryEntries[index]?.producerId === producer.id) authorDirectoryEntries.splice(index, 1);
    }
    authorDirectoryEntries.push(...desiredMemberships);
    directorySet.syncVersion += authorDirectorySetVersionDelta(operation);
  }

  const collections = snapshot.payload.collections.map((collection) => ({ ...collection }));
  const collectionMembers = snapshot.payload.collectionMembers.map((member) => ({ ...member }));
  for (const operation of collectionCreateOperations) {
    if (collections.some((row) => row.syncUid === operation.entityUid)) continue;
    const parent = operation.payload.parentUid === null
      ? undefined
      : collections.find((row) => row.syncUid === operation.payload.parentUid);
    if (operation.payload.parentUid !== null && parent === undefined) continue;
    const parentId = parent?.id ?? null;
    const localId = localCollectionId(operation.entityUid);
    if (collections.some((row) => row.id === localId)) {
      throw new Error('Local Collection ID collision; cannot safely project this copy');
    }
    const sortOrder = collections.filter((row) => row.kind === operation.payload.kind && row.parentId === parentId)
      .reduce((maximum, row) => Math.max(maximum, row.sortOrder), -1) + 1;
    collections.push({
      id: localId,
      syncUid: operation.entityUid,
      syncVersion: 1,
      kind: operation.payload.kind,
      title: operation.payload.title,
      description: operation.payload.description,
      nsfw: operation.payload.nsfw,
      parentId,
      sortOrder,
      galleryType: parent?.galleryType ?? operation.payload.galleryType,
    });
  }
  for (const operation of collectionUpdateOperations) {
    const collection = collections.find((row) => row.syncUid === operation.entityUid);
    if (collection === undefined || collection.syncVersion === undefined) continue;
    if (operation.payload.title !== undefined) collection.title = operation.payload.title;
    if (operation.payload.description !== undefined) collection.description = operation.payload.description;
    if (operation.payload.nsfw !== undefined) collection.nsfw = operation.payload.nsfw;
    collection.syncVersion += 1;
  }
  for (const operation of collectionOrderOperations) {
    const baseByUid = new Map(operation.baseValues.collections.map((row) => [row.syncUid, row]));
    for (const [sortOrder, uid] of operation.payload.orderedCollectionUids.entries()) {
      const collection = collections.find((row) => row.syncUid === uid);
      if (collection === undefined || collection.syncVersion === undefined) continue;
      if (baseByUid.get(uid)?.sortOrder !== sortOrder) {
        collection.sortOrder = sortOrder;
        collection.syncVersion += 1;
      }
    }
  }
  const collectionEntryIdsByUid = new Map(entries.flatMap((entry) => (
    entry.syncUid === undefined ? [] : [[entry.syncUid, entry.id] as const]
  )));
  for (const operation of collectionEntryOperations) {
    const collection = collections.find((row) => row.syncUid === operation.entityUid);
    const entryId = collectionEntryIdsByUid.get(operation.payload.entryUid);
    if (collection === undefined || entryId === undefined || collection.syncVersion === undefined) continue;
    const index = collectionMembers.findIndex((member) => (
      member.collectionId === collection.id && 'entryId' in member && member.entryId === entryId
    ));
    if (operation.payload.present && index < 0) {
      const position = collectionMembers
        .filter((member) => member.collectionId === collection.id)
        .reduce((maximum, member) => Math.max(maximum, member.position), -1) + 1;
      collectionMembers.push({ collectionId: collection.id, entryId, position });
    } else if (!operation.payload.present && index >= 0) {
      collectionMembers.splice(index, 1);
    }
    collection.syncVersion += 1;
  }
  for (const operation of collectionProducerOperations) {
    const collection = collections.find((row) => row.syncUid === operation.entityUid);
    const producer = producers.find((row) => row.syncUid === operation.payload.producerUid);
    if (collection === undefined || producer === undefined || collection.syncVersion === undefined) continue;
    const index = collectionMembers.findIndex((member) => (
      member.collectionId === collection.id && 'producerId' in member && member.producerId === producer.id
    ));
    if (operation.payload.present && index < 0) {
      const position = collectionMembers
        .filter((member) => member.collectionId === collection.id)
        .reduce((maximum, member) => Math.max(maximum, member.position), -1) + 1;
      collectionMembers.push({ collectionId: collection.id, producerId: producer.id, position });
    } else if (!operation.payload.present && index >= 0) {
      collectionMembers.splice(index, 1);
    }
    collection.syncVersion += 1;
  }

  // A queued media order (or deletion) shows up locally the moment it is
  // queued: the copy renders the list the person just arranged.
  for (const operation of mediaOrderOperations) {
    const entry = entries.find((row) => row.syncUid === operation.entityUid);
    if (entry === undefined) continue;
    // The base is the future wire position; the current projection holds the
    // original cached picture. Resolve by the explicitly retained base ordinal.
    const currentRefs = [...(entry.coverRef ? [entry.coverRef] : []), ...entry.previewRefs];
    const visibleRefs = operation.payload.refs.map(ref => currentRefs[operation.baseValues.refs.indexOf(ref)] ?? (/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/u.test(ref) ? ref : undefined))
      .filter((ref): ref is string => ref !== undefined);
    entry.coverRef = visibleRefs[0] ?? null;
    entry.previewRefs = visibleRefs.slice(1);
    entry.previewRef = visibleRefs[1] ?? null;
    if (typeof entry.syncVersion === 'number') entry.syncVersion += 1;
  }
  const entryIdsByUid = new Map(entries.map((entry) => [entry.syncUid, entry.id]));
  const usageByEntryId = new Map(snapshot.payload.entryUsage.map((usage) => [
    usage.entryId,
    { ...usage },
  ]));
  // Pending creates carry their initial state in the create payload itself:
  // zero usage, optional View later. Without zero rows the fresh local Entry
  // reads as usage-less rather than untouched in the grid.
  for (const operation of entryCreateOperations) {
    const entryId = entryIdsByUid.get(operation.entityUid);
    if (entryId === undefined) continue;
    if (!usageByEntryId.has(entryId)) {
      usageByEntryId.set(entryId, { entryId, viewCount: 0, likeCount: 0, lastViewedAt: null });
    }
  }
  for (const operation of usageOperations) {
    const entryId = entryIdsByUid.get(operation.entityUid);
    if (entryId === undefined) continue;
    const current = usageByEntryId.get(entryId) ?? {
      entryId,
      viewCount: 0,
      likeCount: 0,
      lastViewedAt: null,
    };
    if (operation.payload.event === 'view') {
      current.viewCount += 1;
      if (current.lastViewedAt === null || operation.clientCreatedAt > current.lastViewedAt) {
        current.lastViewedAt = operation.clientCreatedAt;
      }
    } else {
      current.likeCount += 1;
    }
    usageByEntryId.set(entryId, current);
  }
  const viewLaterEntries = snapshot.payload.viewLaterEntries.map((membership) => ({ ...membership }));
  let nextViewLaterPosition = viewLaterEntries.reduce(
    (maximum, membership) => Math.max(maximum, membership.position),
    -1,
  ) + 1;
  for (const operation of viewLaterOperations) {
    const entryId = entryIdsByUid.get(operation.entityUid);
    if (entryId === undefined) continue;
    const existingIndex = viewLaterEntries.findIndex((membership) => membership.subjectId === entryId);
    if (operation.payload.present && existingIndex < 0) {
      viewLaterEntries.push({ subjectId: entryId, position: nextViewLaterPosition });
      nextViewLaterPosition += 1;
    } else if (!operation.payload.present && existingIndex >= 0) {
      viewLaterEntries.splice(existingIndex, 1);
    }
  }
  for (const operation of entryCreateOperations) {
    const entryId = entryIdsByUid.get(operation.entityUid);
    if (entryId === undefined || !operation.payload.viewLater) continue;
    if (!viewLaterEntries.some((membership) => membership.subjectId === entryId)) {
      viewLaterEntries.push({ subjectId: entryId, position: nextViewLaterPosition });
      nextViewLaterPosition += 1;
    }
  }
  const viewLaterProducers = snapshot.payload.viewLaterProducers
    .map((membership) => ({ ...membership }))
    .sort((left, right) => left.position - right.position || left.subjectId - right.subjectId);
  for (const operation of producerViewLaterOperations) {
    const producer = producers.find((row) => row.syncUid === operation.entityUid);
    if (producer === undefined) continue;
    const existingIndex = viewLaterProducers.findIndex((membership) => membership.subjectId === producer.id);
    if (operation.payload.present && existingIndex < 0) {
      const nextPosition = viewLaterProducers.reduce(
        (maximum, membership) => Math.max(maximum, membership.position), -1,
      ) + 1;
      viewLaterProducers.push({ subjectId: producer.id, position: nextPosition });
    } else if (!operation.payload.present && existingIndex >= 0) {
      viewLaterProducers.splice(existingIndex, 1);
      viewLaterProducers.forEach((membership, position) => { membership.position = position; });
    }
  }
  const ratingSlots = snapshot.payload.ratingSlots.map((slot) => ({ ...slot }));
  const ratingLayouts = (snapshot.payload.ratingLayouts ?? []).map((layout) => ({ ...layout }));
  let nextLocalRatingSlotId = ratingSlots.reduce((maximum, slot) => Math.max(maximum, slot.id), 0) + 1;
  for (const operation of ratingLayoutOperations) {
    const layout = ratingLayouts.find((row) => row.syncUid === operation.entityUid);
    if (layout === undefined) continue;
    for (const uid of operation.payload.deletedSlotUids ?? []) {
      const index = ratingSlots.findIndex(slot => slot.syncUid === uid && slot.subjectKind === layout.subjectKind && slot.entryType === layout.entryType);
      if (index >= 0) ratingSlots.splice(index, 1);
    }
    for (const desired of operation.payload.slots) {
      const existing = ratingSlots.find((slot) => slot.syncUid === desired.syncUid);
      if (existing !== undefined) {
        existing.sortOrder = desired.sortOrder;
      } else {
        ratingSlots.push({
          id: nextLocalRatingSlotId,
          syncUid: desired.syncUid,
          subjectKind: layout.subjectKind,
          entryType: layout.entryType,
          name: desired.name,
          sortOrder: desired.sortOrder,
        });
        nextLocalRatingSlotId += 1;
      }
    }
    layout.syncVersion += ratingLayoutVersionDelta(operation);
  }
  ratingSlots.sort((left, right) => left.subjectKind.localeCompare(right.subjectKind)
    || left.entryType.localeCompare(right.entryType)
    || left.sortOrder - right.sortOrder
    || left.id - right.id);
  const entryRatingValues = snapshot.payload.entryRatingValues.map((value) => ({ ...value }));
  const ratingSlotIdsByUid = new Map(ratingSlots.flatMap((slot) => (
    slot.syncUid === undefined ? [] : [[slot.syncUid, slot.id] as const]
  )));
  for (const operation of ratingOperations) {
    const entryId = entryIdsByUid.get(operation.entityUid);
    const slotId = ratingSlotIdsByUid.get(operation.payload.slotUid);
    if (entryId === undefined || slotId === undefined) continue;
    const existingIndex = entryRatingValues.findIndex((value) => (
      value.entryId === entryId && value.slotId === slotId
    ));
    const desired = {
      entryId,
      slotId,
      stars: operation.payload.stars,
    };
    if (existingIndex >= 0) entryRatingValues[existingIndex] = desired;
    else entryRatingValues.push(desired);
  }
  for (const operation of entryCreateOperations) {
    const entryId = entryIdsByUid.get(operation.entityUid);
    if (entryId === undefined) continue;
    for (const rating of operation.payload.ratings) {
      const slotId = rating.slotUid === undefined ? rating.slotId : ratingSlotIdsByUid.get(rating.slotUid);
      if (slotId === undefined) continue;
      const existingIndex = entryRatingValues.findIndex((value) => (
        value.entryId === entryId && value.slotId === slotId
      ));
      const desired = {
        entryId,
        slotId,
        stars: rating.stars,
      };
      if (existingIndex >= 0) entryRatingValues[existingIndex] = desired;
      else entryRatingValues.push(desired);
    }
  }
  const producerRatingValues = snapshot.payload.producerRatingValues.map((value) => ({ ...value }));
  for (const operation of producerRatingOperations) {
    const producer = producers.find((row) => row.syncUid === operation.entityUid);
    const slotId = ratingSlotIdsByUid.get(operation.payload.slotUid);
    if (producer === undefined || slotId === undefined) continue;
    const existingIndex = producerRatingValues.findIndex((value) => (
      value.producerId === producer.id && value.slotId === slotId
    ));
    const desired = {
      producerId: producer.id,
      slotId,
      stars: operation.payload.stars,
    };
    if (existingIndex >= 0) producerRatingValues[existingIndex] = desired;
    else producerRatingValues.push(desired);
  }

  const originalContentsByUid = new Map(snapshot.payload.entryContents.flatMap((content) => (
    content.syncUid === undefined ? [] : [[content.syncUid, content] as const]
  )));
  // One deterministic presentation id per Content identity: a counter would
  // hand the same row a different id on the next projection call, so an edit
  // addressed by the id it was just given could no longer find its row.
  const contentIdFor = (syncUid: string): number => originalContentsByUid.get(syncUid)?.id ?? localCollectionId(syncUid);
  const entryContents = snapshot.payload.entryContents.map((content) => ({ ...content }));
  for (const operation of entryCreateOperations) {
    const entryId = entryIdsByUid.get(operation.entityUid);
    if (entryId === undefined) continue;
    for (const desired of operation.payload.contents ?? []) {
      if (entryContents.some((content) => content.syncUid === desired.syncUid)) continue;
      entryContents.push({
        id: contentIdFor(desired.syncUid),
        entryId,
        syncUid: desired.syncUid,
        syncVersion: 1,
        contentType: desired.contentType,
        content: desired.content,
        sortOrder: desired.sortOrder,
      });
    }
  }
  for (const operation of contentsOperations) {
    const entryId = entryIdsByUid.get(operation.entityUid);
    if (entryId === undefined) continue;
    for (let index = entryContents.length - 1; index >= 0; index -= 1) {
      if (entryContents[index]?.entryId === entryId) entryContents.splice(index, 1);
    }
    for (const desired of operation.payload.contents) {
      const original = originalContentsByUid.get(desired.syncUid);
      entryContents.push({
        id: contentIdFor(desired.syncUid),
        entryId,
        syncUid: desired.syncUid,
        syncVersion: original?.syncVersion ?? 1,
        contentType: desired.contentType,
        content: desired.content,
        sortOrder: desired.sortOrder,
      });
    }
  }
  // Content appended to a pending Entry is part of its content like any other:
  // the projection must carry it or the editor reads back a shorter list.
  for (const operation of contentAppendOperations) {
    const entryId = entryIdsByUid.get(operation.entityUid);
    if (entryId === undefined) continue;
    if (entryContents.some(row => row.syncUid === operation.payload.content.syncUid)) continue;
    const nextSortOrder = entryContents.filter(row => row.entryId === entryId)
      .reduce((maximum, row) => Math.max(maximum, row.sortOrder), -1) + 1;
    entryContents.push({
      id: contentIdFor(operation.payload.content.syncUid),
      entryId,
      syncUid: operation.payload.content.syncUid,
      syncVersion: 1,
      contentType: operation.payload.content.contentType,
      content: operation.payload.content.content,
      sortOrder: nextSortOrder,
    });
  }

  const deletedCollectionUids=new Set(collectionDeletes.flatMap(op=>[op.entityUid,...op.baseValues.children.map(row=>row.syncUid)]).map(uid=>uid.toLowerCase()));
  const deletedCollectionIds=new Set(collections.filter(row=>row.syncUid && deletedCollectionUids.has(row.syncUid.toLowerCase())).map(row=>row.id));
  return {
    ...snapshot,
    payload: {
      ...snapshot.payload,
      galleryPartitionScopes, gallerySettings,
      galleryOrder,
      entries: entries.filter(row => !deletedIds.has(row.id)),
      producers:producers.filter(row=>!deletedProducerIds.has(row.id)),
      entryProducers: entryProducers.filter(row => !deletedIds.has(row.entryId) && !deletedProducerIds.has(row.producerId)),
      tags,
      tagGroups,
      entryTags: entryTags.filter(row => !deletedIds.has(row.entryId)),
      producerTags,
      producerTagAssignments:producerTagAssignments.filter(row=>!deletedProducerIds.has(row.producerId)),
      entryContents: entryContents.filter(row => !deletedIds.has(row.entryId)),
      ratingSlots,
      ratingLayouts,
      collections:collections.filter(row=>!deletedCollectionIds.has(row.id)),
      collectionMembers: collectionMembers.filter(row => !deletedCollectionIds.has(row.collectionId) && ('entryId' in row ? !deletedIds.has(row.entryId) : !deletedProducerIds.has(row.producerId))),
      authorDirectories:authorDirectories.filter(row=>!deletedProducerIds.has(row.producerId)),
      authorDirectorySets:authorDirectorySets?.filter(row=>!deletedProducerIds.has(row.producerId)),
      authorDirectoryEntries: authorDirectoryEntries.filter(row => !deletedIds.has(row.entryId) && !deletedDirectoryIds.has(row.directoryId) && !deletedProducerIds.has(row.producerId)),
      entryUsage: [...usageByEntryId.values()].filter(row => !deletedIds.has(row.entryId)).sort((left, right) => left.entryId - right.entryId),
      viewLaterEntries: viewLaterEntries.filter(row => !deletedIds.has(row.subjectId)),
      viewLaterProducers:viewLaterProducers.filter(row=>!deletedProducerIds.has(row.subjectId)),
      entryRatingValues: entryRatingValues.filter(row => !deletedIds.has(row.entryId)),
      producerRatingValues:producerRatingValues.filter(row=>!deletedProducerIds.has(row.producerId)),
    },
  };
}

/** Pure affected-only Author-page merge semantics; the absorbed Entry and its cascade disappear from reads. */
function applyMergeProjection(
  snapshot: SyncSnapshot,
  op: Extract<SyncReplayRequest, { operationKind: 'entry.merge' }>,
): SyncSnapshot {
  // Only the rows this merge touches change, and no row is written in place —
  // a whole-copy clone cost ~190 ms per queued merge on the device.
  const p = { ...snapshot.payload };
  const keep = p.entries.find(row => row.syncUid === op.entityUid);
  const absorb = p.entries.find(row => row.syncUid === op.payload.absorbUid);
  if (!keep || !absorb) throw new Error('Merge owner missing');
  const kept = typeof op.payload.title === 'string' ? { ...keep, title: op.payload.title } : keep;
  p.entries = p.entries.map(row => row.id === kept.id ? kept : row);
  const absorbedContents = p.entryContents.filter(row => row.entryId === absorb.id);
  if (op.payload.copyTags) {
    p.entryTags = [...p.entryTags];
    for (const row of p.entryTags.filter(row => row.entryId === absorb.id)) {
      if (!p.entryTags.some(candidate => candidate.entryId === keep.id && candidate.tagId === row.tagId)) {
        p.entryTags.push({ ...row, entryId: keep.id });
      }
    }
  }
  p.entryProducers = [...p.entryProducers];
  for (const row of p.entryProducers.filter(row => row.entryId === absorb.id)) {
    if (!p.entryProducers.some(candidate => candidate.entryId === keep.id && candidate.producerId === row.producerId)) {
      p.entryProducers.push({ ...row, entryId: keep.id });
    }
  }
  p.entryContents = [...p.entryContents];
  const nextSort = p.entryContents.filter(row => row.entryId === kept.id).reduce((max, row) => Math.max(max, row.sortOrder), -1) + 1;
  op.payload.sources.forEach((source, index) => {
    const copied = absorbedContents.find(row => row.contentType === 'Source URL' && row.content === source.url);
    if (!copied) throw new Error('Merge needs trusted selected sources');
    if (p.entryContents.some(row => row.entryId === kept.id && row.contentType === 'Source URL' && row.content === source.url)) return;
    p.entryContents.push({ ...copied, syncUid: source.contentUid, entryId: kept.id, sortOrder: nextSort + index });
  });
  const deletedId = absorb.id;
  p.entries = p.entries.filter(row => row.id !== deletedId);
  p.entryProducers = p.entryProducers.filter(row => row.entryId !== deletedId);
  p.entryTags = p.entryTags.filter(row => row.entryId !== deletedId);
  p.entryContents = p.entryContents.filter(row => row.entryId !== deletedId);
  p.collectionMembers = p.collectionMembers.filter(row => !('entryId' in row) || row.entryId !== deletedId);
  p.authorDirectoryEntries = p.authorDirectoryEntries.filter(row => row.entryId !== deletedId);
  p.entryUsage = p.entryUsage.filter(row => row.entryId !== deletedId);
  p.viewLaterEntries = p.viewLaterEntries.filter(row => row.subjectId !== deletedId);
  p.entryRatingValues = p.entryRatingValues.filter(row => row.entryId !== deletedId);
  return { ...snapshot, payload: p };
}

/** Per-type tag layout projection: desired section/facet rows replace the type's groups. */
function applyTagLayoutProjection(
  snapshot: SyncSnapshot,
  op: Extract<SyncReplayRequest, { operationKind: 'entry.tag-layout.set' }>,
): SyncSnapshot {
  // Only this type's groups and the layout rows change: copying the whole saved
  // copy here cost ~190 ms per queued layout original on the device (measured),
  // and a queue holding five of them paid it five times per read.
  const p = { ...snapshot.payload };
  let layout = p.entryTagLayouts?.find(row => row.syncUid === op.entityUid);
  if (layout === undefined && op.payload.entryType !== undefined) {
    // Fresh-type original: the layout row materializes with this operation.
    layout = { entryType: op.payload.entryType, syncUid: op.entityUid, syncVersion: 1 };
    p.entryTagLayouts = [...(p.entryTagLayouts ?? []), layout];
  }
  if (layout === undefined) throw new Error('Tag layout owner missing');
  const prior = p.tagGroups.filter(row => row.entryType === layout.entryType);
  const priorByUid = new Map(prior.filter(row => row.syncUid).map(row => [row.syncUid!.toLowerCase(), row]));
  const removedIds = new Set(prior.filter(row => !row.syncUid || !op.payload.groups.some(group => group.syncUid.toLowerCase() === row.syncUid!.toLowerCase())).map(row => row.id));
  const idByUid = new Map<string, number>();
  for (const group of op.payload.groups) {
    const existing = priorByUid.get(group.syncUid.toLowerCase());
    // New groups project under the same deterministic local id the enqueue
    // path returned (localCollectionId), never a throwaway counter.
    idByUid.set(group.syncUid.toLowerCase(), existing?.id ?? localCollectionId(group.syncUid));
  }
  const desired = op.payload.groups.map(group => ({
    id: idByUid.get(group.syncUid.toLowerCase())!,
    entryType: layout.entryType,
    name: group.name,
    groupKind: group.groupKind,
    parentId: group.parentUid === null ? null : idByUid.get(group.parentUid.toLowerCase()) ?? null,
    sortOrder: group.sortOrder,
    syncUid: group.syncUid,
  }));
  p.tagGroups = [...p.tagGroups.filter(row => row.entryType !== layout.entryType), ...desired];
  // Assignments on deleted facets disappear with them, mirroring the server.
  p.entryTags = p.entryTags.filter(row => !removedIds.has(row.facetId));
  // The server bumps the layout version once per row DML; the projection must
  // advance by the same delta so the next queued op freezes the right base.
  const baseByUid = new Map(op.baseValues.groups.map(row => [row.syncUid.toLowerCase(), row]));
  let delta = 0;
  for (const row of op.baseValues.groups) if (!op.payload.groups.some(group => group.syncUid.toLowerCase() === row.syncUid.toLowerCase())) delta += 1;
  for (const group of op.payload.groups) {
    const base = baseByUid.get(group.syncUid.toLowerCase());
    if (!base) delta += 1;
    else if (base.name !== group.name || base.sortOrder !== group.sortOrder || base.parentUid?.toLowerCase() !== group.parentUid?.toLowerCase()) delta += 1;
  }
  if (p.entryTagLayouts?.some(row => row.syncUid === op.entityUid)) {
    p.entryTagLayouts = p.entryTagLayouts.map(row => row.syncUid === op.entityUid ? { ...row, syncVersion: row.syncVersion + delta } : row);
  } else if (op.payload.entryType !== undefined) {
    p.entryTagLayouts = [...(p.entryTagLayouts ?? []), { entryType: op.payload.entryType, syncUid: op.entityUid, syncVersion: 1 + delta }];
  }
  return { ...snapshot, payload: p };
}

/** Apply-tag-layout: peer Entries of the type take the source Entry's placements. */
function applyTagLayoutApplyProjection(
  snapshot: SyncSnapshot,
  op: Extract<SyncReplayRequest, { operationKind: 'entry.tag-layout.apply' }>,
): SyncSnapshot {
  const result = structuredClone(snapshot), p = result.payload;
  const source = p.entries.find(row => row.syncUid === op.entityUid);
  if (!source) throw new Error('Tag layout apply owner missing');
  const peerIds = new Set(p.entries.filter(row => row.type === op.baseValues.entryType && row.syncUid !== op.entityUid).map(row => row.id));
  for (const assignment of op.baseValues.assignments) {
    const tag = p.tags.find(row => row.syncUid?.toLowerCase() === assignment.tagUid.toLowerCase());
    const facet = p.tagGroups.find(row => row.syncUid?.toLowerCase() === assignment.facetUid.toLowerCase());
    if (!tag || !facet) throw new Error('Tag layout apply needs trusted tag and Facet identities');
    for (const row of p.entryTags) {
      if (peerIds.has(row.entryId) && row.tagId === tag.id && row.facetId !== facet.id) row.facetId = facet.id;
    }
  }
  return result;
}

const layoutTemplateNameKey = (sectionName: string, facetName: string) => (
  sectionName.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase() + '\u0000' + facetName.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase()
);

/** Save-as-template: fresh group identities plus the name-keyed assignment relink. */
function applyLayoutTemplateApplyProjection(
  snapshot: SyncSnapshot,
  op: Extract<SyncReplayRequest, { operationKind: 'entry.layout-template.apply' }>,
): SyncSnapshot {
  const result = structuredClone(snapshot), p = result.payload;
  const layout = p.entryTagLayouts?.find(row => row.syncUid === op.entityUid);
  if (!layout) throw new Error('Tag layout owner missing');
  const prior = p.tagGroups.filter(row => row.entryType === layout.entryType);
  const priorByUid = new Map(prior.filter(row => row.syncUid).map(row => [row.syncUid!.toLowerCase(), row]));
  const removedIds = new Set(prior.map(row => row.id));
  const idByUid = new Map<string, number>();
  const nameKeyByOldId = new Map<number, string>();
  for (const group of op.payload.groups) {
    const id = priorByUid.get(group.syncUid.toLowerCase())?.id ?? localCollectionId(group.syncUid);
    idByUid.set(group.syncUid.toLowerCase(), id);
  }
  for (const old of prior) {
    const oldSection = old.parentId === null ? null : prior.find(row => row.id === old.parentId);
    nameKeyByOldId.set(old.id, layoutTemplateNameKey(oldSection?.name ?? '', old.name));
  }
  const desired = op.payload.groups.map(group => ({
    id: idByUid.get(group.syncUid.toLowerCase())!,
    entryType: layout.entryType,
    name: group.name,
    groupKind: group.groupKind,
    parentId: group.parentUid === null ? null : idByUid.get(group.parentUid.toLowerCase()) ?? null,
    sortOrder: group.sortOrder,
    syncUid: group.syncUid,
  }));
  p.tagGroups = [...p.tagGroups.filter(row => row.entryType !== layout.entryType), ...desired];
  // Relink by (section, facet) name key; assignments with no rebuilt spelling
  // go to the first rebuilt default facet, mirroring the server.
  const fallback = op.payload.groups.find(row => row.groupKind === 'facet' && row.name === '');
  const fallbackId = fallback === undefined ? undefined : idByUid.get(fallback.syncUid.toLowerCase());
  const newKeys = new Map<string, number>();
  for (const group of op.payload.groups.filter(row => row.groupKind === 'facet')) {
    const section = op.payload.groups.find(row => row.groupKind === 'section' && row.syncUid.toLowerCase() === group.parentUid?.toLowerCase());
    const key = layoutTemplateNameKey(section?.name ?? '', group.name);
    if (!newKeys.has(key)) newKeys.set(key, idByUid.get(group.syncUid.toLowerCase())!);
  }
  p.entryTags = p.entryTags.map(row => {
    if (!removedIds.has(row.facetId)) return row;
    const key = nameKeyByOldId.get(row.facetId);
    const target = key !== undefined ? newKeys.get(key) : undefined;
    const mapped = target ?? fallbackId;
    return mapped === undefined ? row : { ...row, facetId: mapped };
  });
  // The rebuild journals one version bump per row DML, mirroring 08's delta rule.
  const inserts = op.payload.groups.filter(group => !priorByUid.has(group.syncUid.toLowerCase())).length;
  const deletes = prior.length;
  const sectionRenames = prior.filter(row => row.groupKind === 'section').length;
  p.entryTagLayouts = p.entryTagLayouts?.map(row => row.syncUid === op.entityUid ? { ...row, syncVersion: row.syncVersion + inserts + deletes + sectionRenames } : row);
  return result;
}

type LayoutReplacement = Extract<SyncReplayRequest, {operationKind:'entry.tag-layout.set' | 'entry.layout-template.apply'}>;
type ReplayTagState = Array<{entryUid:string; tags:Array<{name:string; facetUid:string}>}>;

function canonicalLayoutGroups(groups: LayoutReplacement['payload']['groups']) {
  return groups.map(row => ({...row, syncUid:row.syncUid.toLowerCase(), parentUid:row.parentUid?.toLowerCase() ?? null}))
    .sort((a,b) => a.syncUid.localeCompare(b.syncUid));
}

/** Both replacement kinds own the same resource. Fold their accepted commands
 * in queue order; only insertions AFTER the last replacement survive it. */
function finalReplayLayoutGroups(operations: SyncReplayRequest[], uid: string, entryType: string) {
  const replacements = operations.filter((row):row is LayoutReplacement =>
    (row.operationKind === 'entry.tag-layout.set' || row.operationKind === 'entry.layout-template.apply')
    && row.entityUid.toLowerCase() === uid.toLowerCase());
  const last = replacements.at(-1);
  if (!last) return undefined;
  const groups = last.payload.groups.map(row => ({...row}));
  for (const op of operations.slice(operations.indexOf(last) + 1)) {
    if (op.operationKind !== 'entry.facet.create' || op.payload.entryType !== entryType) continue;
    if (!groups.some(row => row.syncUid.toLowerCase() === op.entityUid.toLowerCase())) {
      groups.push({syncUid:op.entityUid, name:op.payload.name, groupKind:'facet', parentUid:op.payload.sectionUid, sortOrder:0});
    }
  }
  return {last, replacements, groups:canonicalLayoutGroups(groups)};
}

function replayTagState(snapshot: SyncSnapshot, entries: Set<string>): ReplayTagState {
  return snapshot.payload.entries.filter(row => row.syncUid && entries.has(row.syncUid.toLowerCase())).map(entry => ({
    entryUid:entry.syncUid!.toLowerCase(),
    tags:snapshot.payload.entryTags.filter(row => row.entryId === entry.id).map(row => {
      const tag = snapshot.payload.tags.find(tagRow => tagRow.id === row.tagId);
      const facet = snapshot.payload.tagGroups.find(group => group.id === row.facetId && group.groupKind === 'facet');
      if (!tag || !facet?.syncUid) throw new Error('The queued tag result has an unresolved Facet');
      return {name:normalizeTag(tag.name), facetUid:facet.syncUid.toLowerCase()};
    }).sort((a,b) => a.name.localeCompare(b.name)),
  }));
}

function isReplayTagState(value: unknown): value is ReplayTagState {
  return Array.isArray(value) && value.every(entry => entry && typeof entry.entryUid === 'string'
    && Array.isArray(entry.tags) && entry.tags.every((tag:unknown) => tag !== null && typeof tag === 'object'
      && typeof (tag as {name?:unknown}).name === 'string' && typeof (tag as {facetUid?:unknown}).facetUid === 'string'));
}

function viewLaterStateFromSnapshot(snapshot: SyncSnapshot): ViewLaterState {  const byPosition = (
    left: SyncSnapshot['payload']['viewLaterEntries'][number],
    right: SyncSnapshot['payload']['viewLaterEntries'][number],
  ) => left.position - right.position || left.subjectId - right.subjectId;
  return {
    entryIds: [...snapshot.payload.viewLaterEntries].sort(byPosition).map((row) => row.subjectId),
    producerIds: [...snapshot.payload.viewLaterProducers].sort(byPosition).map((row) => row.subjectId),
  };
}

function entryRecordFromSnapshot(
  entry: SyncSnapshot['payload']['entries'][number],
  patch: UpdateEntryRequest,
): EntryRecordDto {
  return {
    id: entry.id,
    title: patch.title ?? entry.title,
    type: entry.type,
    coverRef: entry.coverRef,
    previewRef: entry.previewRef,
    previewRefs: entry.previewRefs,
    uploadDate: patch.uploadDate === undefined ? entry.uploadDate : patch.uploadDate,
    pageCount: patch.pageCount === undefined ? entry.pageCount : patch.pageCount,
    ...(patch.durationSeconds !== undefined ? { durationSeconds: patch.durationSeconds } : entry.durationSeconds !== undefined ? { durationSeconds: entry.durationSeconds } : {}),
  };
}

function producerTagValuesFromSnapshot(
  snapshot: SyncSnapshot,
  producerId: number,
): ProducerTagsOperation['payload']['tags'] {
  const tagsById = new Map(snapshot.payload.producerTags.map((tag) => [tag.id, tag]));
  return snapshot.payload.producerTagAssignments
    .filter((assignment) => assignment.producerId === producerId)
    .map((assignment) => {
      const tag = tagsById.get(assignment.tagId);
      if (tag?.syncUid === undefined) {
        throw new Error('Refresh this offline copy before editing Author tags; stable tag identities are missing');
      }
      return { syncUid: tag.syncUid, name: tag.name };
    })
    .sort((left, right) => left.syncUid < right.syncUid ? -1 : 1);
}

function producerDirectoriesFromSnapshot(
  snapshot: SyncSnapshot,
  producerId: number,
): AuthorDirectoriesOperation['payload']['directories'] {
  const entriesById = new Map(snapshot.payload.entries.map((entry) => [entry.id, entry]));
  return snapshot.payload.authorDirectories
    .filter((directory) => directory.producerId === producerId)
    .sort((left, right) => left.sortOrder - right.sortOrder || left.id - right.id)
    .map((directory) => {
      if (directory.syncUid === undefined) {
        throw new Error('Refresh this offline copy before editing Directories; stable identities are missing');
      }
      const entries = snapshot.payload.authorDirectoryEntries
        .filter((membership) => membership.directoryId === directory.id && membership.producerId === producerId)
        .sort((left, right) => left.sortOrder - right.sortOrder || left.entryId - right.entryId)
        .map((membership) => {
          const entry = entriesById.get(membership.entryId);
          if (entry?.syncUid === undefined) {
            throw new Error('Refresh this offline copy before editing Directory membership; stable Entry identities are missing');
          }
          return { syncUid: entry.syncUid, sortOrder: membership.sortOrder };
        });
      return {
        syncUid: directory.syncUid,
        title: directory.title,
        description: directory.description,
        sortOrder: directory.sortOrder,
        entries,
      };
    });
}

function producerRecordFromSnapshot(
  producer: SyncSnapshot['payload']['producers'][number],
): Awaited<ReturnType<GalleryApi['updateAuthor']>> {
  return {
    id: producer.id,
    name: producer.name,
    occupation: producer.occupation,
    artworkRef: producer.artworkRef,
    content: producer.content,
  };
}

export function createOfflineAwareGalleryApi(
  online: GalleryApi,
  store: OfflineStore,
  options: OfflineApiOptions = {},
): GalleryApi {
  let mode: OfflineApiState['mode'] = options.state?.mode ?? 'online';
  let cachedLibraryKey: string | null = null;
  let cachedLibrary: OfflineLibrary | null = null;
  let loadingLibrary: Promise<OfflineLibrary | null> | null = null;
  const stagedObjectUrls = new Map<string, string>();
  let replayPromise: Promise<void> | null = null;
  let entryEditRevision = 0;
  let projectPendingDeletes = false;
  let deletionOwners: { generationId: number; ids: Map<string, number> } | undefined;
  let supportsSnapshotBlocks = false;
  let savedCapabilityReport: string | undefined;
  const randomUUID = options.randomUUID ?? randomUuid;
  let clientId = options.clientId ?? '';
  let identityReady: Promise<void> | undefined;
  function ensureClientIdentity(): Promise<void> {
    return identityReady ??= getClientIdentity(store, options.clientId, randomUUID).then(value => { clientId = value; });
  }
  let pendingRestorePreview: {text:string;identity:string} | null = null;
  const reconciliationListeners = new Set<(ids: ReadonlyMap<number, number>) => void>();

  async function resolveCollectionId(id: number): Promise<{ id: number; pending: boolean }> {
    if (id > 0) return { id, pending: false };
    const active = await readActiveSnapshot(store);
    const authoritative = active?.snapshot.payload.collections.find((row) => (
      row.syncUid !== undefined && localCollectionId(row.syncUid) === id
    ));
    if (authoritative !== undefined) return { id: authoritative.id, pending: false };
    if (hasOutbox(store) && (await store.list()).some((operation) => (
      operation.operationKind === 'collection.create' && localCollectionId(operation.entityUid) === id
    ))) return { id, pending: true };
    throw new Error('Local Collection is no longer available; refresh Collections');
  }

  function setMode(nextMode: OfflineApiState['mode']): void {
    mode = nextMode;
    if (options.state !== undefined) options.state.mode = nextMode;
  }

  function setConnectionPhase(phase: Exclude<OfflineApiState['connectionPhase'], undefined>): void {
    if (options.state !== undefined) options.state.connectionPhase = phase;
  }

  function isOnlineMode(): boolean { return mode === 'online'; }

  function requestOfflineCopyRefresh(): void {
    if (supportsSnapshotBlocks && options.state) options.state.offlineRefreshRequest = (options.state.offlineRefreshRequest ?? 0) + 1;
  }

  /**
   * Whether the stored snapshot belongs to a library other than the one the
   * native shell is currently paired to. Serving such a copy would show the
   * wrong collection and queue edits against the wrong sync identities, so
   * every path that serves the local copy must refuse it — not only the mode
   * switch, whose guard is bypassed by the per-call transport fallback.
   */
  async function localSnapshotLibraryMismatch(): Promise<boolean> {
    if (options.nativeShellLibraryId === undefined) return false;
    const shellLibraryId = await options.nativeShellLibraryId() ?? null;
    if (shellLibraryId === null) return false;
    const active = await readActiveSnapshot(store);
    return active !== null && active.snapshot.header.libraryId !== shellLibraryId;
  }

  function recordFallbackLibraryMismatch(): void {
    if (options.state !== undefined && options.fallbackLibraryMismatchMessage !== undefined) {
      options.state.lastReplayError = options.fallbackLibraryMismatchMessage;
    }
  }

  /** The media refs an Entry holds right now, from the copy or from the server. */
  async function entryMediaRefsOf(entryId: number): Promise<string[]> {
    try {
      const active = await readActiveSnapshot(store);
      const local = active?.snapshot.payload.entries.find((row) => row.id === entryId);
      if (local !== undefined) {
        return [...(local.coverRef === null ? [] : [local.coverRef]), ...local.previewRefs];
      }
      const remote = await online.getEntry(entryId);
      return [...(remote.coverRef === null ? [] : [remote.coverRef]), ...remote.previewRefs];
    } catch {
      return [];
    }
  }

  /**
   * Media keeps positional names, so an edited list reuses URLs for different
   * bytes: after any media write the cached pictures behind the refs it touched
   * are wrong until they are dropped (both the stored bytes and the object URLs
   * built from them). Only those refs are touched — walking the whole cache is
   * what made an edit take seconds on a large library.
   */
  async function forgetEntryMedia(refs: readonly string[]): Promise<void> {
    // A fixture or an embedder may hand in a facade without URL building; a
    // missing address is not a reason to fail the edit that just succeeded.
    const assetUrl = online.assetUrl?.bind(online);
    if (assetUrl === undefined) return;
    await evictEntryMediaRefs(refs, { assetUrl, objectUrls: cachedMediaObjectUrls });
  }

  async function preferOfflineSnapshot(reason: 'startup' | 'disconnect' = 'startup'): Promise<boolean> {
    // The pointer read is cheap; the large snapshot is loaded on demand and
    // shared by parallel home requests. Outbox and capability flags survive.
    const generation = Number(await store.readMeta(ACTIVE_GENERATION_KEY));
    if (!Number.isSafeInteger(generation) || generation <= 0) return false;
    if (await localSnapshotLibraryMismatch()) {
      recordFallbackLibraryMismatch();
      return false;
    }
    setMode('offline');
    // A heartbeat selects the existing copy without starting a read. There may
    // be no further navigation to finish a progress indicator on this page.
    setConnectionPhase(reason === 'disconnect' ? null : 'opening-copy');
    return true;
  }

  async function diagnoseMutation<T>(
    action: NonNullable<OfflineApiState['lastMutationDiagnostic']>['action'],
    capabilityKey: string,
    run: () => Promise<T>,
  ): Promise<T> {
    let capability: string | null = null;
    let beforeCount: number | null = null;
    try {
      capability = await store.readMeta(capabilityKey);
      beforeCount = hasOutbox(store) ? (await store.list()).length : null;
    } catch {
      // Diagnostics must never change mutation behavior.
    }
    const diagnostic: NonNullable<OfflineApiState['lastMutationDiagnostic']> = {
      at: new Date().toISOString(),
      action,
      modeBefore: mode,
      modeAfter: mode,
      capability,
      result: 'running',
      transportClassified: null,
      errorName: null,
      errorMessage: null,
    };
    if (options.state !== undefined) {
      options.state.lastMutationDiagnostic = diagnostic;
      options.state.mutationDiagnostics = [
        ...(options.state.mutationDiagnostics ?? []),
        diagnostic,
      ].slice(-8);
    }
    try {
      const result = await run();
      let afterCount: number | null = null;
      try {
        afterCount = hasOutbox(store) ? (await store.list()).length : null;
      } catch {
        // Keep the successful mutation result even if this diagnostic read fails.
      }
      Object.assign(diagnostic, {
        modeAfter: mode,
        result: beforeCount !== null && afterCount !== null && afterCount > beforeCount
          ? 'queued'
          : 'online-or-noop',
      });
      if (options.state !== undefined) options.state.lastMutationDiagnostic = { ...diagnostic };
      return result;
    } catch (cause) {
      Object.assign(diagnostic, {
        modeAfter: mode,
        result: 'error',
        transportClassified: isOfflineTransportError(cause),
        errorName: cause instanceof Error ? cause.name : typeof cause,
        errorMessage: cause instanceof Error ? cause.message : String(cause),
      });
      if (options.state !== undefined) options.state.lastMutationDiagnostic = { ...diagnostic };
      throw cause;
    }
  }

  function setReplayState(
    pendingCount: number,
    conflictCount = 0,
    failedCount = 0,
    error: string | null = null,
  ): void {
    if (options.state === undefined) return;
    options.state.pendingCount = pendingCount;
    options.state.conflictCount = conflictCount;
    options.state.failedCount = failedCount;
    options.state.lastReplayError = error;
  }

  function setReplayStateFromOperations(
    operations: PendingSyncOperation[],
    fallbackError: string | null = null,
  ): void {
    const pending = operations.filter((operation) => operation.status === 'pending').length;
    const conflicts = operations.filter((operation) => operation.status === 'conflict').length;
    const failures = operations.filter((operation) => operation.status === 'failed').length;
    const storedError = operations.find((operation) => operation.lastError !== null)?.lastError ?? fallbackError;
    setReplayState(pending, conflicts, failures, storedError);
    // Draft reduction may have replaced/cancelled the caller's provisional
    // envelope. Refresh the count from committed state without changing the
    // success of the local edit if diagnostic storage is temporarily busy.
    if(store.captureLocalFinalState)void setReplayStateFromStore(fallbackError).catch(()=>undefined);
  }

  async function setReplayStateFromStore(fallbackError: string | null = null): Promise<void> {
    const operations = await listOperations();
    const media = hasMediaOutbox(store) ? await store.listMedia() : [];
    const local=readLocalFinalState(await store.readMeta(LOCAL_FINAL_STATE_KEY));
    const pendingDeletes = new Set(operations.filter(row => row.operationKind === 'entry.delete' && row.status === 'pending').map(row => row.opId));
    projectPendingDeletes = local.deleted.some(row => !row.compiledOpId || pendingDeletes.has(row.compiledOpId));
    const pending = operations.filter((operation) => operation.status === 'pending').length
      + media.filter((upload) => upload.status === 'pending').length
      + local.media.filter(row=>!row.compiled).length + local.deleted.filter(row=>!row.compiledOpId).length;
    const conflicts = operations.filter((operation) => operation.status === 'conflict').length;
    const failures = operations.filter((operation) => operation.status === 'failed').length
      + media.filter((upload) => upload.status === 'failed').length;
    const storedError = operations.find((operation) => operation.lastError !== null)?.lastError
      ?? media.find((upload) => upload.lastError !== null)?.lastError
      ?? fallbackError;
    setReplayState(pending, conflicts, failures, storedError);
  }

  function invalidateOfflineLibrary(): void {
    cachedLibraryKey = null;
    cachedLibrary = null;
    loadingLibrary = null;
  }

  function rebaseLocalDraftVersions(snapshot:SyncSnapshot|null,rows:PendingSyncOperation[],media:StagedMediaUpload[],local:LocalFinalState) {
    if(!snapshot)return rows;
    return rows.map((row,index)=>{
      if(!local.drafts.includes(row.opId) || row.baseVersion===0 || row.entityKind!=='entry' || row.operationKind==='entry.authors.convert-to-multi')return row;
      const prior=rows.slice(0,index);
      const version=entryReplayVersion(snapshot,prior,row.entityUid)+parsedMediaOrderOperations(prior).filter(op=>op.entityUid===row.entityUid).length
        + media.filter(image=>image.entryUid===row.entityUid && !local.deferredMedia.includes(image.uploadId)).length;
      return {...row,baseVersion:version};
    });
  }

  async function localMediaItemRefs(intent:LocalMediaIntent,entryId:number,snapshot:SyncSnapshot,operations:PendingSyncOperation[]) {
    const compiledOperation=intent.compiled && operations.find(row=>row.opId===intent.compiled!.opId);
    // Renamed paths become usable only after receipt verification installed the
    // matching snapshot. A merely queued command cannot authorize those paths.
    const compiledApplied=compiledOperation && remainingProjectionOperations(snapshot,[compiledOperation]).length===0;
    const compiledRefs=new Map(compiledApplied?intent.compiled!.refs.map(row=>[row.key,row.ref]):[]);
    const refs=new Map<string,string>();
    for(const item of intent.items){
      let ref=compiledRefs.get(item.key);
      if(ref===undefined && item.uploadId){
        ref=stagedObjectUrls.get(item.uploadId);
        if(ref===undefined){
          const raw=await store.readMeta(`localMediaReceipt.${item.uploadId}`);
          if(raw){
            const receipt=JSON.parse(raw) as {entryUid:string;entityId:number;relativeRef:string};
            if(receipt.entryUid!==intent.entryUid || receipt.entityId!==entryId || typeof receipt.relativeRef!=='string')throw new Error('Image receipt belongs to another work');
            ref=receipt.relativeRef;
          }
        }
      }
      ref??=item.ref??undefined;
      if(ref!==undefined)refs.set(item.key,ref);
    }
    return refs;
  }

  async function localMediaContext(entryId:number) {
    if(!store.captureLocalFinalState || !store.editLocalFinalState)throw new Error('Local result storage is unavailable');
    const captured=await store.captureLocalFinalState();
    const active=snapshotState(captured.generationId,captured.snapshot,captured.revision).active;
    if(!active)throw new Error('A saved library is needed for local edits');
    const projected=snapshotWithOverlays(active.snapshot,captured.operations);
    const entry=projected.payload.entries.find(row=>row.id===entryId || row.syncUid && localCollectionId(row.syncUid)===entryId);
    if(!entry?.syncUid)throw new Error('This work is no longer in the local library');
    const saved=active.snapshot.payload.entries.find(row=>row.syncUid===entry.syncUid);
    const visible=(await loadOfflineLibrary())?.getEntry(entry.id);
    if(!visible)throw new Error('This work is no longer in the local library');
    const previous=captured.local.media.find(row=>row.entryUid===entry.syncUid);
    const intent:LocalMediaIntent=previous?structuredClone(previous):{
      entryUid:entry.syncUid,libraryId:active.snapshot.header.libraryId,syncEpoch:active.snapshot.header.syncEpoch,clientId,revision:randomUUID(),
      baselineVersion:saved?.syncVersion??0,baselineRefs:[...(saved?.coverRef?[saved.coverRef]:[]),...(saved?.previewRefs??[])],
      baselineCoverRef:saved?.coverRef??null,baselinePreviewRefs:[...(saved?.previewRefs??[])],items:[],desired:[],
    };
    const current=[...(visible.coverRef?[visible.coverRef]:[]),...visible.previewRefs];
    const itemRefs=await localMediaItemRefs(intent,entry.id,active.snapshot,captured.operations);
    const selected:string[]=[];
    for(const ref of current){
      const image=captured.media.find(row=>ref.includes(`#t3-upload=${row.uploadId}`) || ref.includes(`.${row.uploadId}.`));
      const existing=intent.items.find(item=>image?item.uploadId===image.uploadId:itemRefs.get(item.key)===ref);
      const item:LocalMediaItem=existing??{key:image?`upload:${image.uploadId}`:randomUUID(),ref:image?null:ref,...(image?{uploadId:image.uploadId}:{})};
      if(!existing)intent.items.push(item);selected.push(item.key);
    }
    if(!previous)intent.desired=selected;
    return {captured,active,entry,saved,visible,current,selected,intent,previous};
  }

  async function saveLocalMediaSelection(entryId:number,refs:string[]) {
    const context=await localMediaContext(entryId);
    if(new Set(refs).size!==refs.length || refs.some(ref=>!context.current.includes(ref)))throw new Error('Select images from the current work');
    context.intent.desired=refs.map(ref=>context.selected[context.current.indexOf(ref)]!);
    context.intent.revision=randomUUID();
    await store.editLocalFinalState!({kind:'media',intent:context.intent,expectedRevision:context.previous?.revision??null},rebaseLocalDraftVersions);
    invalidateOfflineLibrary();setMode('offline');await setReplayStateFromStore();
    return (await loadOfflineLibrary())!.getEntry(context.entry.id);
  }

  async function stageLocalImage(entryId:number,kind:'cover'|'preview',file:File) {
    if(!ALLOWED_MEDIA_TYPES.has(file.type as StagedMediaUpload['mimeType']) || file.size<=0 || file.size>MAX_STAGED_MEDIA_BYTES)throw new Error('Unsupported image type or size');
    if(await store.readMeta(MEDIA_UPLOAD_CAPABILITY_KEY)!=='1')throw new Error('This library does not support image synchronization');
    const context=await localMediaContext(entryId);
    const prior=context.captured.media.filter(row=>row.entryUid===context.entry.syncUid);
    const ordinal=kind==='cover'?0:prior.filter(row=>row.kind==='preview').length;
    if(ordinal>31 || ordinal>0 && await store.readMeta(MEDIA_MULTIPLE_PREVIEWS_CAPABILITY_KEY)!=='1')throw new Error('The preview limit has been reached');
    const uploadId=randomUUID();
    const upload:StagedMediaUpload={uploadId,libraryId:context.intent.libraryId,syncEpoch:context.intent.syncEpoch,entryUid:context.entry.syncUid!,kind,ordinal,
      mimeType:file.type as StagedMediaUpload['mimeType'],byteLength:file.size,sha256:await sha256Hex(file),blob:file,status:'pending',lastAttemptAt:null,lastError:null,
      ...(context.saved?{existingEntry:{expectedCoverRef:context.saved.coverRef,expectedPreviewRefs:[...context.saved.previewRefs]},...(kind==='cover' && context.saved.coverRef!==null?{replace:true}:{})}:{})};
    const create=context.captured.operations.find(row=>row.operationKind==='entry.create' && row.entityUid===context.entry.syncUid);
    const deferred=!context.saved && (!create || !context.captured.local.drafts.includes(create.opId));
    const item:LocalMediaItem={key:`upload:${uploadId}`,ref:null,uploadId};context.intent.items.push(item);
    context.intent.desired=kind==='cover'?[item.key,...context.intent.desired.slice(context.visible.coverRef?1:0)]:[...context.intent.desired,item.key];
    context.intent.revision=randomUUID();
    await store.editLocalFinalState!({kind:'media',intent:context.intent,upload,deferred,expectedRevision:context.previous?.revision??null},rebaseLocalDraftVersions);
    invalidateOfflineLibrary();setMode('offline');await setReplayStateFromStore();
    return (await loadOfflineLibrary())!.getEntry(context.entry.id);
  }

  /** Materialize immutable requests only after their predecessors have receipts
   * and an installed, acknowledged baseline. This never blocks local editing. */
  async function compileLocalFinalResults():Promise<boolean> {
    if(!store.captureLocalFinalState || !store.editLocalFinalState || !hasOutbox(store))return false;
    const captured=await store.captureLocalFinalState();
    const active=snapshotState(captured.generationId,captured.snapshot,captured.revision).active;
    if(!active || await store.readMeta('pendingSnapshotAck')!==null)return false;
    let changed=false;
    const extensions:Record<string,string>={'image/png':'png','image/jpeg':'jpg','image/gif':'gif','image/webp':'webp','image/avif':'avif'};
    for(const intent of captured.local.media){
      if(intent.clientId!==clientId || intent.libraryId!==active.snapshot.header.libraryId || intent.syncEpoch!==active.snapshot.header.syncEpoch || intent.compiled)continue;
      const entry=active.snapshot.payload.entries.find(row=>row.syncUid===intent.entryUid);
      if(!entry || captured.operations.some(row=>row.entityUid===intent.entryUid))continue;
      const ownMedia=captured.media.filter(row=>row.entryUid===intent.entryUid);
      const deferred=ownMedia.filter(row=>captured.local.deferredMedia.includes(row.uploadId));
      if(deferred.length && ownMedia.length===deferred.length){
        let cover=entry.coverRef;const previews=[...entry.previewRefs];
        const uploads=deferred.map(row=>{
          const ordinal=row.kind==='cover'?0:previews.length;
          const upload={...row,ordinal,existingEntry:{expectedCoverRef:cover,expectedPreviewRefs:[...previews]},...(row.kind==='cover' && cover!==null?{replace:true}:{replace:undefined})};
          const ref=`/api/assets/entries/${entry.id}/${row.kind==='cover'?'cover':ordinal===0?'preview':`preview-${ordinal+1}`}.${row.uploadId}.${extensions[row.mimeType]}`;
          if(row.kind==='cover')cover=ref;else previews.push(ref);return upload;
        });
        await store.editLocalFinalState({kind:'prepare-media',uploads});changed=true;continue;
      }
      if(ownMedia.length)continue;
      let cover='baselineCoverRef' in intent?intent.baselineCoverRef??null:intent.baselineRefs[0]??null;
      const previews=[...(intent.baselinePreviewRefs??intent.baselineRefs.slice(1))];
      const mapping=new Map(intent.items.filter(item=>!item.uploadId && item.ref!==null).map(item=>[item.key,item.ref!]));
      const uploaded:string[]=[];let ready=true;
      for(const item of intent.items.filter(item=>item.uploadId)){
        const raw=await store.readMeta(`localMediaReceipt.${item.uploadId}`);
        if(!raw){if(intent.desired.includes(item.key))ready=false;continue;}
        const receipt=JSON.parse(raw) as {entryUid:string;kind:'cover'|'preview';relativeRef:string;entityId:number};
        if(receipt.entryUid!==intent.entryUid || receipt.entityId!==entry.id)throw new Error('Image receipt belongs to another work');
        mapping.set(item.key,receipt.relativeRef);uploaded.push(item.uploadId!);
        if(receipt.kind==='cover')cover=receipt.relativeRef;else previews.push(receipt.relativeRef);
      }
      if(!ready)continue;
      const base=[...(cover?[cover]:[]),...previews];
      const desired=intent.desired.map(key=>{const ref=mapping.get(key);if(!ref)throw new Error('A selected local image is not ready');return ref;});
      const actual=[...(entry.coverRef?[entry.coverRef]:[]),...entry.previewRefs];
      if(JSON.stringify(actual)===JSON.stringify(desired) && JSON.stringify(actual)===JSON.stringify(base)){
        await store.editLocalFinalState({kind:'settle-media',entryUid:intent.entryUid,revision:intent.revision});changed=true;continue;
      }
      const operation=createPendingSyncOperation({clientId,libraryId:intent.libraryId,syncEpoch:intent.syncEpoch,entityKind:'entry',entityUid:intent.entryUid,
        operationKind:'entry.media.set',baseVersion:entry.syncVersion!,baseValues:{refs:base},payload:{refs:desired}},{randomUUID});
      syncReplayRequestSchema.parse(wireFields(operation));
      const finalRefs=renamedEntryMediaRefs(entry.id,desired);
      await store.editLocalFinalState({kind:'compile-media',entryUid:intent.entryUid,revision:intent.revision,operation,
        refs:intent.desired.map((key,index)=>({key,ref:finalRefs[index]!})),uploaded});changed=true;
    }
    for(const intent of captured.local.deleted){
      if(intent.clientId!==clientId || intent.libraryId!==active.snapshot.header.libraryId || intent.syncEpoch!==active.snapshot.header.syncEpoch || intent.compiledOpId)continue;
      const entry=active.snapshot.payload.entries.find(row=>row.syncUid===intent.entryUid);
      if(!entry || captured.media.some(row=>row.entryUid===intent.entryUid) || captured.operations.some(row=>row.entityUid===intent.entryUid
        || parsedEntryOperations([row]).some(op=>referencedEntityKeys(op).includes(`entry:${intent.entryUid}`))))continue;
      const operation=createPendingSyncOperation({clientId,libraryId:intent.libraryId,syncEpoch:intent.syncEpoch,entityKind:'entry',entityUid:intent.entryUid,
        operationKind:'entry.delete',baseVersion:entry.syncVersion!,baseValues:{},payload:{}},{randomUUID});
      await store.editLocalFinalState({kind:'compile-delete',entryUid:intent.entryUid,revision:intent.revision,operation});changed=true;
    }
    if(changed)invalidateOfflineLibrary();
    return changed;
  }

  async function listOperations(): Promise<PendingSyncOperation[]> {
    return hasOutbox(store) ? store.list() : [];
  }

  async function loadOfflineLibrary(): Promise<OfflineLibrary | null> {
    if (loadingLibrary !== null) return loadingLibrary;
    const trace = startTrace('projection', 'queued');
    const pending = (async () => {
      const startedAt = performance.now();
      const phases: Record<string, number> = {};
      const mark = (name: string, at: number) => { phases[name] = Math.round(performance.now() - at); };
      let phaseAt = startedAt;
      const generationId = await store.readMeta(ACTIVE_GENERATION_KEY);
      if (generationId === null || generationId === '0') { trace.finish('absent'); return null; }
      const operations = await listOperations();
      const media = hasMediaOutbox(store) ? await store.listMedia() : [];
      const localRaw=await store.readMeta(LOCAL_FINAL_STATE_KEY);
      const local=readLocalFinalState(localRaw);
      mark('queued', phaseAt); phaseAt = performance.now();
      const key = `${generationId}:${operations.map(operationFingerprint).join('|')}:${mediaQueueIdentity(media)}:${localRaw}`;
      if (cachedLibrary !== null && cachedLibraryKey === key) { trace.finish('cached'); return cachedLibrary; }
      trace.step('savedCopy');
      const active = await readActiveSnapshot(store);
      if (active === null) { trace.finish('absent'); return null; }
      trace.step('project');
      mark('savedCopy', phaseAt); phaseAt = performance.now();
      // Receipt-verified candidate identity affects projection, never cleanup.
      let settled: {checksum: string; operations: string[]; media: string[]} | undefined;
      try { settled = JSON.parse(await store.readMeta('verifiedReplayProjection') ?? 'null') ?? undefined; } catch { /* malformed metadata grants nothing */ }
      const covered = settled?.checksum === active.snapshot.header.checksum ? settled : undefined;
      const projectedBase = snapshotWithOverlays(active.snapshot, operations.filter(row => row.clientId === clientId && row.libraryId === active.snapshot.header.libraryId && row.syncEpoch === active.snapshot.header.syncEpoch
        && !covered?.operations.includes(operationFingerprint(row))));
      // Staged media is written onto the projection below, and with no queued
      // work the projection *is* the saved snapshot: take our own copies so a
      // read can never mutate the copy every other reader shares.
      mark('project', phaseAt); phaseAt = performance.now();
      trace.step('stagedMedia');
      const projected = media.length === 0 && local.media.length===0 && local.deleted.length===0 ? projectedBase : {
        ...projectedBase,
        payload: { ...projectedBase.payload, entries: projectedBase.payload.entries.map(entry => ({ ...entry, previewRefs: [...entry.previewRefs] })) },
      };
      // A queued create's staged cover is shown from its own bytes: the work
      // is visible with its picture the moment it is created offline, instead
      // of waiting for the replay to move the file onto the server.
      const liveUploadIds = new Set(media.map(row => row.uploadId));
      for (const [id, ref] of stagedObjectUrls) {
        if (!liveUploadIds.has(id)) { URL.revokeObjectURL(ref.split('#')[0]!); stagedObjectUrls.delete(id); }
      }
      for (const row of [...media].sort((a, b) => a.kind === b.kind ? a.ordinal - b.ordinal : a.kind === 'cover' ? -1 : 1)) {
        if (row.libraryId !== active.snapshot.header.libraryId || row.syncEpoch !== active.snapshot.header.syncEpoch || covered?.media.includes(row.uploadId)) continue;
        const entry = projected.payload.entries.find(entry => entry.syncUid === row.entryUid);
        if (!entry) continue;
        // A snapshot may already contain a committed upload while its ACK is
        // uncertain. Do not project that durable row a second time.
        const existingRefs = [entry.coverRef, ...entry.previewRefs];
        const committed = active.snapshot.payload.entries.find(entry => entry.syncUid === row.entryUid);
        if ([committed?.coverRef, ...(committed?.previewRefs ?? [])].some(ref => ref?.includes(`.${row.uploadId}.`))) continue;
        const selected = existingRefs.find(ref => ref?.includes(`.${row.uploadId}.`));
        const orders = parsedMediaOrderOperations(operations).filter(op => op.entityUid === row.entryUid);
        if (!selected && orders.some(op => op.baseValues.refs.some(ref => ref.includes(`.${row.uploadId}.`)))) continue;
        let ref = stagedObjectUrls.get(row.uploadId);
        if (!ref) { ref = `${URL.createObjectURL(row.blob)}#t3-upload=${row.uploadId}`; stagedObjectUrls.set(row.uploadId, ref); }
        if (selected) {
          if (entry.coverRef === selected) entry.coverRef = ref;
          entry.previewRefs = entry.previewRefs.map(value => value === selected ? ref! : value);
        } else if (row.kind === 'cover') { if (entry.coverRef === null) entry.coverRef = ref; }
        else entry.previewRefs.push(ref);
        entry.previewRef = entry.previewRefs[0] ?? null;
      }
      for(const intent of local.media){
        if(intent.clientId!==clientId || intent.libraryId!==active.snapshot.header.libraryId || intent.syncEpoch!==active.snapshot.header.syncEpoch)continue;
        const entry=projected.payload.entries.find(row=>row.syncUid?.toLowerCase()===intent.entryUid.toLowerCase());
        if(!entry)continue;
        const itemRefs=await localMediaItemRefs(intent,entry.id,active.snapshot,operations);
        const refs=intent.desired.map(key=>{
          const item=intent.items.find(row=>row.key===key);
          if(!item)throw new Error('Local image selection is incomplete');
          return itemRefs.get(key);
        }).filter((ref):ref is string=>ref!==null && ref!==undefined);
        entry.coverRef=refs[0]??null;entry.previewRefs=refs.slice(1);entry.previewRef=entry.previewRefs[0]??null;
      }
      const deleted=new Set(local.deleted.filter(row=>row.clientId===clientId && row.libraryId===active.snapshot.header.libraryId && row.syncEpoch===active.snapshot.header.syncEpoch)
        .flatMap(intent=>projected.payload.entries.filter(row=>row.syncUid?.toLowerCase()===intent.entryUid.toLowerCase()).map(row=>row.id)));
      if(deleted.size){
        const p=projected.payload;
        p.entries=p.entries.filter(row=>!deleted.has(row.id));p.entryProducers=p.entryProducers.filter(row=>!deleted.has(row.entryId));p.entryTags=p.entryTags.filter(row=>!deleted.has(row.entryId));
        p.entryContents=p.entryContents.filter(row=>!deleted.has(row.entryId));p.entryRatingValues=p.entryRatingValues.filter(row=>!deleted.has(row.entryId));p.entryUsage=p.entryUsage.filter(row=>!deleted.has(row.entryId));
        p.viewLaterEntries=p.viewLaterEntries.filter(row=>!deleted.has(row.subjectId));p.collectionMembers=p.collectionMembers.filter(row=>!('entryId' in row) || !deleted.has(row.entryId));
        p.authorDirectoryEntries=p.authorDirectoryEntries.filter(row=>!deleted.has(row.entryId));
      }
      mark('stagedMedia', phaseAt); phaseAt = performance.now();
      trace.step('library');
      const library = createOfflineLibrary(projected);
      trace.finish('built');
      mark('library', phaseAt);
      if (options.state !== undefined) {
        options.state.lastLocalLoadMs = Math.round(performance.now() - startedAt);
        options.state.lastLocalLoadPhases = phases;
      }
      cachedLibraryKey = key;
      cachedLibrary = library;
      return library;
    })();
    loadingLibrary = pending;
    try {
      return await pending;
    } catch (cause) {
      trace.finish('failed');
      throw cause;
    } finally {
      if (loadingLibrary === pending) loadingLibrary = null;
    }
  }

  // Only interactive reads race a saved result. A responsive desktop can
  // legitimately take longer to answer a complex query, so check it first.
  let navigationProbe: Promise<boolean> | undefined;
  function checkDesktop() {
    return navigationProbe ??= online.getSyncCapabilities({ replay: false })
      .then(() => true, () => false).finally(() => { navigationProbe = undefined; });
  }

  async function navigationRead<T>(remote: () => Promise<T>, local: (library: OfflineLibrary) => T) {
    let probeTimer: ReturnType<typeof setTimeout> | undefined;
    let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
    let finished = false;
    let reachable = false;
    const saved = new Promise<{ local: true; value: T }>(resolve => {
      probeTimer = setTimeout(() => {
        void checkDesktop().then(ok => { reachable = ok; });
      }, 350);
      fallbackTimer = setTimeout(async () => {
        if (reachable || finished) return;
        try {
          const library = await loadOfflineLibrary();
          if (!library || finished || reachable || await localSnapshotLibraryMismatch()) return;
          if (finished || reachable) return;
          const value = local(library);
          if (value != null) resolve({ local: true, value });
        } catch {
          // Missing entry, invalid copy or unavailable storage: keep waiting
          // for the original read and its normal error/timeout handling.
        }
      }, 600);
    });
    try {
      return await Promise.race([
        boundedRead(remote, options.onlineReadTimeoutMs ?? 3_000).then(value => ({ local: false, value })),
        saved,
      ]);
    } finally {
      finished = true;
      clearTimeout(probeTimer);
      clearTimeout(fallbackTimer);
    }
  }

  async function withFallback<T>(
    onlineCall: () => Promise<T>,
    offlineCall: (library: OfflineLibrary) => T,
    preferDeletionProjection = true,
    navigation = false,
  ): Promise<T> {
    if (isOnlineMode() && projectPendingDeletes && preferDeletionProjection) {
      const library = await loadOfflineLibrary();
      if (library && !(await localSnapshotLibraryMismatch()) && projectPendingDeletes) return offlineCall(library);
    }
    if (mode === 'offline') {
      try {
        const library = await loadOfflineLibrary();
        if (library !== null) {
          if (await localSnapshotLibraryMismatch()) {
            // The copy no longer belongs to the paired library; do not serve it.
            recordFallbackLibraryMismatch();
            setMode('online');
            setConnectionPhase('no-copy');
          } else {
            // An authoritative probe can finish while the large local copy is
            // opening. Never let an older offline read overwrite that transition.
            if (isOnlineMode()) return withFallback(onlineCall, offlineCall, preferDeletionProjection);
            setConnectionPhase(null);
            return offlineCall(library);
          }
        }
      } catch {
        // IndexedDB can be transiently unavailable; retry the authoritative API.
      }
      setMode('online');
      setConnectionPhase('no-copy');
    }
    try {
      const result = navigation && options.fastNavigation
        ? await navigationRead(onlineCall, offlineCall)
        : { local: false, value: await boundedRead(onlineCall, options.onlineReadTimeoutMs ?? 3_000) };
      if (result.local) {
        setMode('offline');
        if (options.state) options.state.lastFallbackAt = new Date().toISOString();
        setConnectionPhase(null);
        return result.value;
      }
      setMode('online');
      setConnectionPhase(null);
      return result.value;
    } catch (onlineError) {
      // A deadline is safe for reads, never for writes: a late completed write
      // could otherwise be replayed a second time.
      if (!isOfflineTransportError(onlineError) && !(onlineError instanceof OfflineReadTimeout)) {
        throw onlineError;
      }
      setConnectionPhase('switching');
      let library;
      try {
        library = await loadOfflineLibrary();
      } catch {
        setConnectionPhase('no-copy');
        throw onlineError;
      }
      if (library === null || await localSnapshotLibraryMismatch()) {
        // No usable local copy (or one from another library): stay honest and
        // report the failed connection rather than serve the wrong collection.
        if (library !== null) recordFallbackLibraryMismatch();
        setConnectionPhase('no-copy');
        throw onlineError;
      }
      setMode('offline');
      if (options.state !== undefined) options.state.lastFallbackAt = new Date().toISOString();
      setConnectionPhase(null);
      return offlineCall(library);
    }
  }

  async function enqueueEntryUpdate(
    entryId: number,
    input: UpdateEntryRequest,
    transportError: unknown,
  ): Promise<EntryRecordDto> {
    if (!hasOutbox(store)) throw transportError;
    const unsupported = Object.keys(input).some((key) => !['title', 'uploadDate', 'pageCount', 'durationSeconds'].includes(key));
    if (unsupported || Object.keys(input).length === 0) throw transportError;
    const active = await readActiveSnapshot(store);
    const original = active?.snapshot.payload.entries.find((entry) => entry.id === entryId);
    if (active === null || original?.syncUid === undefined || original.syncVersion === undefined) {
      throw transportError;
    }

    const operations = await store.list();
    const parsed = parsedEntryOperations(operations);
    const earlier = parsed
      .filter(isEntryUpdateOperation)
      .filter((operation) => bulkTouchesEntry(operation, original.syncUid));
    const versionAdvances = parsed
      .filter((operation) => bulkTouchesEntry(operation, original.syncUid))
      .reduce((total, operation) => total + entryVersionDelta(operation), 0);
    const current = earlier.reduce((entry, operation) => applyEntryPatch(entry, operation.payload), original);
    if (input.durationSeconds !== undefined && (await store.readMeta('capability.offlineEntryDuration') !== '1' || active.snapshot.header.sqliteSchemaVersion < 38 || current.durationSeconds === undefined)) {
      throw new Error('Refresh this offline copy before editing duration; its original value is unknown');
    }
    const payload = {
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.uploadDate !== undefined ? { uploadDate: input.uploadDate } : {}),
      ...(input.pageCount !== undefined ? { pageCount: input.pageCount } : {}),
      ...(input.durationSeconds !== undefined ? { durationSeconds: input.durationSeconds } : {}),
    };
    const baseValues = {
      ...(input.title !== undefined ? { title: current.title } : {}),
      ...(input.uploadDate !== undefined ? { uploadDate: current.uploadDate } : {}),
      ...(input.pageCount !== undefined ? { pageCount: current.pageCount } : {}),
      ...(input.durationSeconds !== undefined ? { durationSeconds: current.durationSeconds! } : {}),
    };
    const operation = createPendingSyncOperation({
      clientId,
      libraryId: active.snapshot.header.libraryId,
      syncEpoch: active.snapshot.header.syncEpoch,
      entityKind: 'entry',
      entityUid: original.syncUid,
      operationKind: 'entry.update',
      baseVersion: original.syncVersion + versionAdvances,
      baseValues,
      payload,
    }, { randomUUID });
    const normalized = {
      ...operation,
      ...transportOperation(operation),
    } as PendingSyncOperation;
    await enqueueDurably(normalized);
    const pending = await store.list();
    setReplayStateFromOperations(pending);
    invalidateOfflineLibrary();
    if (transportError !== undefined) setMode('offline');
    return entryRecordFromSnapshot(current, input);
  }

  async function enqueueUsageEvent(
    entryId: number,
    event: EntryUsageOperation['payload']['event'],
    transportError?: unknown,
  ): Promise<UsageInfo> {
    if (transportError !== undefined && !isOfflineTransportError(transportError)) throw transportError;
    if (!hasOutbox(store)) throw transportError ?? new Error('Offline usage storage is unavailable');
    if (await store.readMeta(USAGE_EVENTS_CAPABILITY_KEY) !== '1') {
      throw new Error('This offline copy has not enabled offline View and Like events; update it while online');
    }
    const active = await readActiveSnapshot(store);
    const operations = await store.list();
    // A queued create exists only in the projection; its minted uid is what the
    // event must name, and the planner already orders the create first.
    const original = active === null ? undefined : snapshotWithOverlays(active.snapshot, operations).payload.entries.find((entry) => entry.id === entryId);
    if (active === null || original?.syncUid === undefined) {
      throw transportError ?? new Error('Entry is unavailable in the offline copy');
    }

    const operation = createPendingSyncOperation({
      clientId,
      libraryId: active.snapshot.header.libraryId,
      syncEpoch: active.snapshot.header.syncEpoch,
      entityKind: 'entry',
      entityUid: original.syncUid,
      operationKind: 'entry.usage',
      baseVersion: 0,
      baseValues: {},
      payload: { event },
    }, { randomUUID });
    const normalized = {
      ...operation,
      ...transportOperation(operation),
    } as PendingSyncOperation;
    await enqueueDurably(normalized);
    const pending = [...operations, normalized];
    setReplayStateFromOperations(pending);
    invalidateOfflineLibrary();
    setMode('offline');
    const usage = snapshotWithOverlays(active.snapshot, pending).payload.entryUsage
      .find((row) => row.entryId === entryId);
    return usage === undefined
      ? { viewCount: 0, likeCount: 0, lastViewedAt: null }
      : {
          viewCount: usage.viewCount,
          likeCount: usage.likeCount,
          lastViewedAt: usage.lastViewedAt,
        };
  }

  async function enqueueEntryViewLater(
    entryId: number,
    desiredPresent: boolean,
    transportError?: unknown,
  ): Promise<ViewLaterState> {
    if (transportError !== undefined && !isOfflineTransportError(transportError)) throw transportError;
    if (!hasOutbox(store)) throw transportError ?? new Error('Offline View later storage is unavailable');
    if (await store.readMeta(ENTRY_VIEW_LATER_CAPABILITY_KEY) !== '1') {
      throw new Error('This offline copy has not enabled offline View later; update it while online');
    }
    const active = await readActiveSnapshot(store);
    const operations = await store.list();
    // Pending creates project with a negative local id and a minted syncUid;
    // resolving through the overlay is what makes View later reachable on a
    // work that was created offline and not yet replayed.
    const original = active === null ? undefined : snapshotWithOverlays(active.snapshot, operations).payload.entries.find((entry) => entry.id === entryId);
    if (active === null || original?.syncUid === undefined || original.syncVersion === undefined) {
      throw transportError ?? new Error('Entry is unavailable in the offline copy');
    }

    const projectedBefore = snapshotWithOverlays(active.snapshot, operations);
    const present = projectedBefore.payload.viewLaterEntries
      .some((membership) => membership.subjectId === entryId);
    if (present === desiredPresent) return viewLaterStateFromSnapshot(projectedBefore);
    const operation = createPendingSyncOperation({
      clientId,
      libraryId: active.snapshot.header.libraryId,
      syncEpoch: active.snapshot.header.syncEpoch,
      entityKind: 'entry',
      entityUid: original.syncUid,
      operationKind: 'entry.view-later.set',
      baseVersion: entryReplayVersion(active.snapshot, operations, original.syncUid),
      baseValues: { present },
      payload: { present: desiredPresent },
    }, { randomUUID });
    const normalized = {
      ...operation,
      ...transportOperation(operation),
    } as PendingSyncOperation;
    await enqueueDurably(normalized);
    const pending = [...operations, normalized];
    setReplayStateFromOperations(pending);
    invalidateOfflineLibrary();
    setMode('offline');
    return viewLaterStateFromSnapshot(snapshotWithOverlays(active.snapshot, pending));
  }

  async function enqueueDurably(operation: PendingSyncOperation): Promise<void> {
    if (!hasOutbox(store)) throw new Error('Offline mutation storage is unavailable');
    for(const row of (await store.list()).filter(row=>row.operationKind==='entry.authors.convert-to-multi' && row.opId!==operation.opId)) {
      const conversion=transportOperation(row);
      const candidate=transportOperation(operation);
      // The created target Author is the conversion's own product, not one of
      // its owners: a continuation intersecting only through the created uid
      // serializes behind the original instead of being held.
      const created=`producer:${(conversion as Extract<SyncReplayRequest,{operationKind:'entry.authors.convert-to-multi'}>).payload.targetUid.toLowerCase()}`;
      const scope=new Set([`${row.entityKind}:${row.entityUid.toLowerCase()}`,...referencedEntityKeys(conversion)].filter(key=>key.toLowerCase()!==created));
      // The converted Entry itself stays editable for everything that does not
      // touch the Author set the original froze; its other owners stay off
      // limits, and so do the commands that would rewrite that set.
      const convertedEntry=`entry:${row.entityUid.toLowerCase()}`;
      const rewritesAuthors=operation.operationKind==='entry.authors.set' || operation.operationKind==='entry.author.create-and-link'
        || operation.operationKind==='entry.authors.convert-to-multi' || operation.operationKind==='entry.merge';
      const candidateKeys=[`${operation.entityKind}:${operation.entityUid.toLowerCase()}`,...referencedEntityKeys(candidate)].map(key=>key.toLowerCase());
      const touchesFrozenOwner=candidateKeys.some(key=>scope.has(key) && !(key===convertedEntry && !rewritesAuthors));
      if(row.clientId!==operation.clientId || row.libraryId!==operation.libraryId || row.syncEpoch!==operation.syncEpoch || touchesFrozenOwner)throw new Error('Sync the intersecting atomic Author conversion before editing its owners');
    }
    for(const row of (await store.list()).filter(row=>row.operationKind==='entry.merge' && row.opId!==operation.opId)) {
      const merge=transportOperation(row);
      if(merge.operationKind!=='entry.merge')throw new Error('Invalid merge original');
      // Only the absorbed Entry is off limits — it is about to disappear. The
      // kept Entry stays editable: the planner replays that work after the
      // merge and the merge's own revision is a floor, so both settle in order.
      const absorbed=`entry:${merge.payload.absorbUid.toLowerCase()}`;
      const candidate=transportOperation(operation);
      const candidateKeys=[`${operation.entityKind}:${operation.entityUid.toLowerCase()}`,...referencedEntityKeys(candidate)].map(key=>key.toLowerCase());
      const touchesAbsorbed=candidateKeys.includes(absorbed);
      // Two merges over the same pair are not stacked: each one freezes both
      // works, so a second must wait for the first.
      const mergeKeys=new Set([`entry:${merge.entityUid.toLowerCase()}`,absorbed]);
      const stacked=operation.operationKind==='entry.merge' && candidateKeys.some(key=>mergeKeys.has(key));
      if(row.clientId!==operation.clientId || row.libraryId!==operation.libraryId || row.syncEpoch!==operation.syncEpoch || touchesAbsorbed || stacked)throw new Error('This work is being absorbed by a queued merge; let it sync first');
    }
    if ((operation.entityKind === 'entry' || operation.entityKind === 'producer') && (await store.list()).some(row => row.operationKind === `${operation.entityKind}.delete` && bulkTouchesEntry(row, operation.entityUid))) {
      throw new Error('Entry deletion is already queued; retain its original operation before editing');
    }
    // Only NEW envelopes acquire the complete crossqueue Entry revision.
    if (operation.entityKind === 'entry' && operation.operationKind !== 'entry.authors.convert-to-multi' && operation.baseVersion > 0 && hasMediaOutbox(store)) {
      const active = await readActiveSnapshot(store);
      const prior = await store.list();
      const knownOwner = active?.snapshot.payload.entries.some(row => row.syncUid?.toLowerCase() === operation.entityUid.toLowerCase())
        || prior.some(row => row.operationKind === 'entry.create' && row.entityUid.toLowerCase() === operation.entityUid.toLowerCase());
      if (active && knownOwner) {
        const version = entryReplayVersion(active.snapshot, prior, operation.entityUid)
          + parsedMediaOrderOperations(prior).filter(row=>row.entityUid===operation.entityUid).length;
        const control=readLocalFinalState(await store.readMeta(LOCAL_FINAL_STATE_KEY));
        const media = (await store.listMedia()).filter(row=>row.entryUid===operation.entityUid && !control.deferredMedia.includes(row.uploadId));
        operation = {...operation,baseVersion:version+media.length};
      }
    }
    if(store.editLocalFinalState)await store.editLocalFinalState({kind:'operation',operation,editable:mode==='offline' && operation.lastAttemptAt===null},rebaseLocalDraftVersions);
    else await store.enqueue(operation);
    if (operation.entityKind === 'entry') entryEditRevision++;
    // Durable canonical commit precedes the retry mirror. Native failure must never
    // report a failed mutation or invite a second submit with a new UUID.
    try { await options.nativeTransfers?.handoff(); } catch { /* unchanged foreground retry remains available */ }
  }

  async function enqueueProducerViewLater(
    producerId: number,
    desiredPresent: boolean,
    transportError?: unknown,
  ): Promise<ViewLaterState> {
    if (transportError !== undefined && !isOfflineTransportError(transportError)) throw transportError;
    if (!hasOutbox(store)) throw transportError ?? new Error('Offline Producer View later storage is unavailable');
    if (await store.readMeta(PRODUCER_VIEW_LATER_CAPABILITY_KEY) !== '1') {
      throw new Error('This offline copy has not enabled offline Producer View later; update it while online');
    }
    const active = await readActiveSnapshot(store);
    const localCreates = await listOperations();
    const original = active === null ? undefined : snapshotWithOverlays(active.snapshot, localCreates).payload.producers.find((producer) => producer.id === producerId);
    if (active === null || original?.syncUid === undefined || original.syncVersion === undefined) {
      throw transportError ?? new Error('Producer is unavailable in the offline copy or is missing stable identity/version; update it while online');
    }

    const operations = await store.list();
    const projectedBefore = snapshotWithOverlays(active.snapshot, operations);
    const present = projectedBefore.payload.viewLaterProducers
      .some((membership) => membership.subjectId === producerId);
    if (present === desiredPresent) return viewLaterStateFromSnapshot(projectedBefore);
    const nextBaseVersion = producerReplayVersion(active.snapshot,operations,original.syncUid);
    const operation = createPendingSyncOperation({
      clientId,
      libraryId: active.snapshot.header.libraryId,
      syncEpoch: active.snapshot.header.syncEpoch,
      entityKind: 'producer',
      entityUid: original.syncUid,
      operationKind: 'producer.view-later.set',
      baseVersion: nextBaseVersion,
      baseValues: { present },
      payload: { present: desiredPresent },
    }, { randomUUID });
    const normalized = {
      ...operation,
      ...transportOperation(operation),
    } as PendingSyncOperation;
    await enqueueDurably(normalized);
    const pending = [...operations, normalized];
    setReplayStateFromOperations(pending);
    invalidateOfflineLibrary();
    setMode('offline');
    return viewLaterStateFromSnapshot(snapshotWithOverlays(active.snapshot, pending));
  }

  async function enqueueProducerRating(
    producerId: number,
    slotId: number,
    desiredStars: number | null,
    transportError?: unknown,
  ): Promise<RatingRow> {
    if (transportError !== undefined && !isOfflineTransportError(transportError)) throw transportError;
    if (!hasOutbox(store)) throw transportError ?? new Error('Offline Producer rating storage is unavailable');
    if (await store.readMeta(PRODUCER_RATING_CAPABILITY_KEY) !== '1') {
      throw new Error('This offline copy has not enabled offline Author ratings; update it while online');
    }
    const active = await readActiveSnapshot(store);
    const localCreates = await listOperations();
    const original = active === null ? undefined : snapshotWithOverlays(active.snapshot, localCreates).payload.producers.find((producer) => producer.id === producerId);
    if (active === null || original?.syncUid === undefined || original.syncVersion === undefined) {
      throw transportError ?? new Error('Author is unavailable in the offline copy or is missing stable identity/version; update it while online');
    }
    const operations = await store.list();
    const projectedBefore = snapshotWithOverlays(active.snapshot, operations);
    const slot = projectedBefore.payload.ratingSlots.find((candidate) => (
      candidate.id === slotId && (candidate.subjectKind === 'producer' || candidate.subjectKind === 'author_self')
      && candidate.entryType === createOfflineLibrary(projectedBefore).getAuthor(producerId).galleryType
    ));
    if (slot?.subjectKind === 'author_self' && await store.readMeta('capability.offlineAuthorSelfRatings') !== '1') throw new Error('Refresh this offline copy to enable Author self ratings');
    if (slot?.syncUid === undefined) {
      throw new Error('Author rating slot is unavailable in this offline copy; update it while online');
    }

    const currentStars = projectedBefore.payload.producerRatingValues.find((value) => (
      value.producerId === producerId && value.slotId === slotId
    ))?.stars ?? null;
    if (currentStars === desiredStars) return { slotId, name: slot.name, stars: desiredStars };
    const nextBaseVersion = producerReplayVersion(active.snapshot,operations,original.syncUid);
    const operation = createPendingSyncOperation({
      clientId,
      libraryId: active.snapshot.header.libraryId,
      syncEpoch: active.snapshot.header.syncEpoch,
      entityKind: 'producer',
      entityUid: original.syncUid,
      operationKind: 'producer.rating.set',
      baseVersion: nextBaseVersion,
      baseValues: { slotUid: slot.syncUid, stars: currentStars },
      payload: { slotUid: slot.syncUid, stars: desiredStars, ...(slot.subjectKind === 'author_self' ? { subjectKind: 'author_self' as const } : {}) },
    }, { randomUUID });
    const normalized = {
      ...operation,
      ...transportOperation(operation),
    } as PendingSyncOperation;
    await enqueueDurably(normalized);
    const pending = [...operations, normalized];
    setReplayStateFromOperations(pending);
    invalidateOfflineLibrary();
    setMode('offline');
    return { slotId, name: slot.name, stars: desiredStars };
  }

  async function enqueueProducerProfileUpdate(
    authorId: number,
    input: UpdateProducerRequest & { galleryAnchor?: string },
    transportError?: unknown,
  ): Promise<Awaited<ReturnType<GalleryApi['updateAuthor']>>> {
    if (transportError !== undefined && !isOfflineTransportError(transportError)) throw transportError;
    if (!hasOutbox(store)) throw transportError ?? new Error('Offline Author profile storage is unavailable');
    if (await store.readMeta(PRODUCER_PROFILE_CAPABILITY_KEY) !== '1') {
      throw new Error('This offline copy has not enabled offline Author profile editing; update it while online');
    }
    const active = await readActiveSnapshot(store);
    const existingRows = hasOutbox(store) ? await store.list() : [];
    // An Author created offline arrives either as a standalone create or as the
    // target of an Entry's create-and-link, so both must be overlaid before the
    // frozen identity is read.
    const original = active === null ? undefined : snapshotWithOverlays(active.snapshot, existingRows).payload.producers.find((producer) => producer.id === authorId);
    if (active === null || original?.syncUid === undefined || original.syncVersion === undefined) {
      throw transportError ?? new Error('Author is unavailable in the offline copy or is missing stable identity/version');
    }
    const operations = await store.list();
    const projected = snapshotWithOverlays(active.snapshot, operations);
    const current = projected.payload.producers.find((producer) => producer.id === authorId);
    if (current === undefined) throw new Error('Author is unavailable in the offline copy');

    const payload: Record<string, string | null> = {};
    if (input.galleryAnchor !== undefined) {
      if (await store.readMeta('capability.offlineAuthorSelfRatings') !== '1') throw new Error('Update this offline copy to enable Gallery anchor edits');
      if (current.galleryAnchor === undefined || active.snapshot.header.sqliteSchemaVersion < 39) throw new Error('Refresh this offline copy before editing the Gallery anchor');
      if (!input.galleryAnchor.trim()) throw new Error('Cannot anchor an author to an empty Gallery');
      if (input.galleryAnchor.trim() !== current.galleryAnchor) payload.galleryAnchor = input.galleryAnchor.trim();
    }
    if (input.name !== undefined && input.name.trim() !== current.name) payload.name = input.name.trim();
    if (Object.hasOwn(input, 'occupation') && (input.occupation ?? null) !== current.occupation) {
      payload.occupation = input.occupation ?? null;
    }
    if (Object.hasOwn(input, 'artworkRef') && (input.artworkRef ?? null) !== current.artworkRef) {
      payload.artworkRef = input.artworkRef ?? null;
    }
    if (Object.hasOwn(input, 'content') && (input.content ?? null) !== current.content) {
      payload.content = input.content ?? null;
    }
    if (Object.keys(payload).length === 0) return producerRecordFromSnapshot(current);

    const baseValues = {
      ...(payload.name === undefined ? {} : { name: current.name }),
      ...(!Object.hasOwn(payload, 'occupation') ? {} : { occupation: current.occupation }),
      ...(!Object.hasOwn(payload, 'artworkRef') ? {} : { artworkRef: current.artworkRef }),
      ...(!Object.hasOwn(payload, 'content') ? {} : { content: current.content }),
      ...(!Object.hasOwn(payload, 'galleryAnchor') ? {} : { galleryAnchor: current.galleryAnchor! }),
    };
    const operation = createPendingSyncOperation({
      clientId,
      libraryId: active.snapshot.header.libraryId,
      syncEpoch: active.snapshot.header.syncEpoch,
      entityKind: 'producer',
      entityUid: original.syncUid,
      operationKind: 'producer.update',
      baseVersion: producerReplayVersion(active.snapshot,operations,original.syncUid),
      baseValues,
      payload,
    }, { randomUUID });
    const normalized = { ...operation, ...transportOperation(operation) } as PendingSyncOperation;
    await enqueueDurably(normalized);
    const pending = [...operations, normalized];
    setReplayStateFromOperations(pending);
    invalidateOfflineLibrary();
    setMode('offline');
    const updated = snapshotWithOverlays(active.snapshot, pending).payload.producers.find((producer) => producer.id === authorId);
    if (updated === undefined) throw new Error('Author profile could not be updated in the offline copy');
    return producerRecordFromSnapshot(updated);
  }

  async function enqueueProducerTags(
    authorId: number,
    mutate: (tags: ProducerTagsOperation['payload']['tags'], snapshot: SyncSnapshot) => ProducerTagsOperation['payload']['tags'],
    transportError?: unknown,
  ): Promise<void> {
    if (transportError !== undefined && !isOfflineTransportError(transportError)) throw transportError;
    if (!hasOutbox(store)) throw transportError ?? new Error('Offline Author tag storage is unavailable');
    if (await store.readMeta(PRODUCER_TAGS_CAPABILITY_KEY) !== '1') {
      throw new Error('This offline copy has not enabled offline Author tag editing; update it while online');
    }
    const active = await readActiveSnapshot(store);
    const localCreates = await listOperations();
    const original = active === null ? undefined : snapshotWithOverlays(active.snapshot, localCreates).payload.producers.find((producer) => producer.id === authorId);
    if (active === null || original?.syncUid === undefined || original.syncVersion === undefined) {
      throw transportError ?? new Error('Author is unavailable in the offline copy or is missing stable identity/version');
    }
    const operations = await store.list();
    const projected = snapshotWithOverlays(active.snapshot, operations);
    const baseTags = producerTagValuesFromSnapshot(projected, authorId);
    const desiredTags = mutate(baseTags, projected).map((tag) => {
      const name = tag.name.normalize('NFKC').trim().replace(/\s+/gu, ' ');
      if (name === '' || normalizeTag(name) === '') throw new Error('Author tag name cannot be empty');
      return { syncUid: tag.syncUid, name };
    }).sort((left, right) => left.syncUid < right.syncUid ? -1 : 1);
    if (JSON.stringify(baseTags) === JSON.stringify(desiredTags)) return;
    const operation = createPendingSyncOperation({
      clientId,
      libraryId: active.snapshot.header.libraryId,
      syncEpoch: active.snapshot.header.syncEpoch,
      entityKind: 'producer',
      entityUid: original.syncUid,
      operationKind: 'producer.tags.set',
      baseVersion: producerReplayVersion(active.snapshot,operations,original.syncUid),
      baseValues: { tags: baseTags },
      payload: { tags: desiredTags },
    }, { randomUUID });
    const normalized = { ...operation, ...transportOperation(operation) } as PendingSyncOperation;
    await enqueueDurably(normalized);
    const pending = [...operations, normalized];
    setReplayStateFromOperations(pending);
    invalidateOfflineLibrary();
    setMode('offline');
  }

  let entryRatingDeletionStaging: Promise<void> | null = null;

  async function enqueueRatingSlotLayout(
    subjectKind: 'entry' | 'producer' | 'author_self',
    subjectId: number,
    mutate: (slots: RatingLayoutOperation['payload']['slots'], snapshot: SyncSnapshot) => RatingLayoutOperation['payload']['slots'],
    transportError?: unknown,
  ): Promise<SyncSnapshot> {
    if (transportError !== undefined && !isOfflineTransportError(transportError)) throw transportError;
    if (!hasOutbox(store)) throw transportError ?? new Error('Offline rating slot layout storage is unavailable');
    if (await store.readMeta(RATING_LAYOUT_CAPABILITY_KEY) !== '1') {
      throw new Error('This offline copy has not enabled offline rating-slot editing; update it while online');
    }
    if (subjectKind === 'author_self' && await store.readMeta('capability.offlineAuthorSelfRatings') !== '1') throw new Error('Refresh this offline copy to enable Author self ratings');
    const active = await readActiveSnapshot(store);
    if (active === null) throw transportError ?? new Error('Rating slot layout is unavailable in the offline copy');
    const operations = await store.list();
    const projected = snapshotWithOverlays(active.snapshot, operations);
    // The two author classes hang off the Author's Gallery, the Entry class off the work's own type.
    const entryType = subjectKind === 'entry'
      ? projected.payload.entries.find((entry) => entry.id === subjectId)?.type ?? null
      : createOfflineLibrary(projected).getAuthor(subjectId).galleryType;
    if (entryType === null) {
      throw new Error(`Cannot edit ${subjectKind} rating slots without a Gallery type`);
    }
    const layout = projected.payload.ratingLayouts?.find((row) => (
      row.subjectKind === subjectKind && row.entryType === entryType
    ));
    if (layout?.syncUid === undefined || layout.syncVersion === undefined) {
      throw new Error('Refresh this offline copy before editing rating slots; stable layout identity/version is missing');
    }
    const currentSlots = projected.payload.ratingSlots
      .filter((slot) => slot.subjectKind === subjectKind && slot.entryType === entryType)
      .sort((left, right) => left.sortOrder - right.sortOrder || left.id - right.id)
      .map((slot) => {
        if (slot.syncUid === undefined) {
          throw new Error('Refresh this offline copy before editing rating slots; stable slot identities are missing');
        }
        return { syncUid: slot.syncUid, name: slot.name, sortOrder: slot.sortOrder };
      });
    const desiredSlots = mutate(currentSlots, projected)
      .sort((left, right) => left.sortOrder - right.sortOrder || left.syncUid.localeCompare(right.syncUid));
    if (JSON.stringify(currentSlots) === JSON.stringify(desiredSlots)) return projected;
    if (currentSlots.some(slot => !desiredSlots.some(row => row.syncUid === slot.syncUid)) && await store.readMeta('capability.offlineRatingSlotDelete') !== '1') throw new Error('Update this offline copy to enable rating dimension deletion');

    const operation = createPendingSyncOperation({
      clientId,
      libraryId: active.snapshot.header.libraryId,
      syncEpoch: active.snapshot.header.syncEpoch,
      entityKind: 'rating_layout',
      entityUid: layout.syncUid,
      operationKind: 'rating-layout.slots.set',
      baseVersion: layout.syncVersion,
      baseValues: { slots: currentSlots },
      payload: { slots: desiredSlots, ...(subjectKind === 'author_self' ? { subjectKind } : {}),
        ...(currentSlots.some(slot => !desiredSlots.some(row => row.syncUid === slot.syncUid)) ? { deletedSlotUids: currentSlots.filter(slot => !desiredSlots.some(row => row.syncUid === slot.syncUid)).map(slot => slot.syncUid) } : {}),
      },
    }, { randomUUID });
    const normalized = { ...operation, ...transportOperation(operation) } as PendingSyncOperation;
    await enqueueDurably(normalized);
    const pending = [...operations, normalized];
    setReplayStateFromOperations(pending);
    invalidateOfflineLibrary();
    setMode('offline');
    return snapshotWithOverlays(active.snapshot, pending);
  }

  async function enqueueCollectionCreate(
    input: Parameters<GalleryApi['createCollection']>[0],
    transportError?: unknown,
  ): Promise<OfflineCollectionRecord> {
    if (transportError !== undefined && !isOfflineTransportError(transportError)) throw transportError;
    if (!hasOutbox(store)) throw transportError ?? new Error('Offline Collection storage is unavailable');
    if (await store.readMeta(COLLECTION_MANAGEMENT_CAPABILITY_KEY) !== '1') {
      throw new Error('This offline copy has not enabled offline Collection management; update it while online');
    }
    const active = await readActiveSnapshot(store);
    if (active === null) throw transportError ?? new Error('Download an offline copy before creating Collections');
    const title = input.title.trim();
    if (title === '') throw new Error('Collection title cannot be empty');
    const operations = await store.list();
    const projected = snapshotWithOverlays(active.snapshot, operations);
    const parent = input.parentId === undefined
      ? undefined
      : projected.payload.collections.find((row) => row.id === input.parentId);
    if (input.parentId !== undefined && (parent === undefined || parent.kind !== 'entry' || parent.parentId !== null)) {
      throw new Error('Only top-level Entry Collections can contain subcollections');
    }
    if (input.kind === 'producer' && parent !== undefined) {
      throw new Error('Author Collections cannot contain subcollections');
    }
    if (input.parentId !== undefined && parent?.syncUid === undefined) {
      throw new Error('Refresh this offline copy before creating a nested Collection; its parent identity is missing');
    }
    const entityUid = randomUUID();
    const operation = createPendingSyncOperation({
      clientId,
      libraryId: active.snapshot.header.libraryId,
      syncEpoch: active.snapshot.header.syncEpoch,
      entityKind: 'collection',
      entityUid,
      operationKind: 'collection.create',
      baseVersion: 0,
      baseValues: {},
      payload: {
        kind: input.kind,
        title,
        description: input.description ?? '',
        nsfw: false,
        parentUid: parent?.syncUid ?? null,
        galleryType: input.kind === 'entry' ? (parent?.galleryType ?? input.galleryType ?? null) : null,
      },
    }, { randomUUID });
    const normalized = { ...operation, ...transportOperation(operation) } as PendingSyncOperation;
    await enqueueDurably(normalized);
    const pending = [...operations, normalized];
    setReplayStateFromOperations(pending);
    invalidateOfflineLibrary();
    setMode('offline');
    const updated = snapshotWithOverlays(active.snapshot, pending);
    const created = updated.payload.collections.find((row) => row.syncUid === entityUid);
    const record = created === undefined ? undefined
      : findCollectionRecord(createOfflineLibrary(updated).listCollections(input.kind, true), created.id);
    if (record === undefined) throw new Error('Collection could not be added to the offline copy');
    return record;
  }

  async function enqueueCollectionMetadata(
    collectionId: number,
    input: Parameters<GalleryApi['updateCollection']>[1],
    desiredNsfw?: boolean,
    transportError?: unknown,
  ): Promise<OfflineCollectionRecord> {
    if (transportError !== undefined && !isOfflineTransportError(transportError)) throw transportError;
    if (!hasOutbox(store)) throw transportError ?? new Error('Offline Collection storage is unavailable');
    if (await store.readMeta(COLLECTION_MANAGEMENT_CAPABILITY_KEY) !== '1') {
      throw new Error('This offline copy has not enabled offline Collection management; update it while online');
    }
    const active = await readActiveSnapshot(store);
    if (active === null) throw transportError ?? new Error('Collection is unavailable in the offline copy');
    const operations = await store.list();
    const projected = snapshotWithOverlays(active.snapshot, operations);
    const current = projected.payload.collections.find((row) => row.id === collectionId);
    if (current?.syncUid === undefined || current.syncVersion === undefined) {
      throw transportError ?? new Error('Collection is unavailable or missing stable identity/version; update it while online');
    }
    const baseValues: { title?: string; description?: string; nsfw?: boolean } = {};
    const payload: { title?: string; description?: string; nsfw?: boolean } = {};
    if (input.title !== undefined) {
      const title = input.title.trim();
      if (title === '') throw new Error('Collection title cannot be empty');
      if (title !== current.title) {
        baseValues.title = current.title;
        payload.title = title;
      }
    }
    if (input.description !== undefined && input.description !== current.description) {
      baseValues.description = current.description;
      payload.description = input.description;
    }
    if (desiredNsfw !== undefined && desiredNsfw !== current.nsfw) {
      baseValues.nsfw = current.nsfw;
      payload.nsfw = desiredNsfw;
    }
    const records = createOfflineLibrary(projected).listCollections(current.kind, true);
    if (Object.keys(payload).length === 0) {
      const record = findCollectionRecord(records, collectionId);
      if (record !== undefined) return record;
      throw new Error('Collection is unavailable in the offline copy');
    }
    const operation = createPendingSyncOperation({
      clientId,
      libraryId: active.snapshot.header.libraryId,
      syncEpoch: active.snapshot.header.syncEpoch,
      entityKind: 'collection',
      entityUid: current.syncUid,
      operationKind: 'collection.update',
      baseVersion: current.syncVersion,
      baseValues,
      payload,
    }, { randomUUID });
    const normalized = { ...operation, ...transportOperation(operation) } as PendingSyncOperation;
    await enqueueDurably(normalized);
    const pending = [...operations, normalized];
    setReplayStateFromOperations(pending);
    invalidateOfflineLibrary();
    setMode('offline');
    const updated = snapshotWithOverlays(active.snapshot, pending);
    const record = findCollectionRecord(createOfflineLibrary(updated).listCollections(current.kind, true), collectionId);
    if (record === undefined) throw new Error('Collection could not be updated in the offline copy');
    return record;
  }

  async function enqueueCollectionEntryMembership(
    collectionId: number,
    entryId: number,
    desiredPresent: boolean,
    transportError?: unknown,
  ): Promise<void> {
    if (transportError !== undefined && !isOfflineTransportError(transportError)) throw transportError;
    if (!hasOutbox(store)) throw transportError ?? new Error('Offline Collection membership storage is unavailable');
    if (await store.readMeta(COLLECTION_MANAGEMENT_CAPABILITY_KEY) !== '1') {
      throw new Error('This offline copy has not enabled offline Collection management; update it while online');
    }
    const active = await readActiveSnapshot(store);
    if (active === null) throw transportError ?? new Error('Collection membership is unavailable in the offline copy');
    const operations = await store.list();
    const projected = snapshotWithOverlays(active.snapshot, operations);
    const collection = projected.payload.collections.find((row) => row.id === collectionId);
    const entry = projected.payload.entries.find((row) => row.id === entryId);
    if (collection?.syncUid === undefined || collection.syncVersion === undefined || entry?.syncUid === undefined) {
      throw transportError ?? new Error('Collection or Entry is unavailable or missing stable identity/version');
    }
    if (collection.kind !== 'entry') throw new Error('This Collection does not accept Entry members');
    const present = projected.payload.collectionMembers.some((member) => (
      member.collectionId === collectionId && 'entryId' in member && member.entryId === entryId
    ));
    if (present === desiredPresent) return;
    const operation = createPendingSyncOperation({
      clientId,
      libraryId: active.snapshot.header.libraryId,
      syncEpoch: active.snapshot.header.syncEpoch,
      entityKind: 'collection',
      entityUid: collection.syncUid,
      operationKind: 'collection.entry.set',
      baseVersion: collection.syncVersion,
      baseValues: { entryUid: entry.syncUid, present },
      payload: { entryUid: entry.syncUid, present: desiredPresent },
    }, { randomUUID });
    const normalized = { ...operation, ...transportOperation(operation) } as PendingSyncOperation;
    await enqueueDurably(normalized);
    const pending = [...operations, normalized];
    setReplayStateFromOperations(pending);
    invalidateOfflineLibrary();
    setMode('offline');
  }

  async function enqueueGalleryOrder(orderedTypes: string[], transportError?: unknown): Promise<void> {
    if (transportError !== undefined && !isOfflineTransportError(transportError)) throw transportError;
    if (!hasOutbox(store)) throw transportError ?? new Error('Offline Gallery order storage is unavailable');
    if (await store.readMeta(GALLERY_ORDER_CAPABILITY_KEY) !== '1' || await store.readMeta('capability.offlineMutations') !== '1') {
      throw new Error('Update this offline copy online to enable Gallery ordering');
    }
    const active = await readActiveSnapshot(store);
    if (active === null) throw new Error('No offline copy available');
    const operations = await store.list();
    const projected = snapshotWithOverlays(active.snapshot, operations);
    const scope = projected.payload.galleryOrder;
    if (!scope) throw new Error('Refresh this legacy offline copy before reordering Galleries');
    const current = createOfflineLibrary(projected).listGalleries().map(row => row.type);
    if (orderedTypes.length !== current.length || new Set(orderedTypes).size !== current.length || current.some(type => !orderedTypes.includes(type))) {
      throw new Error('Gallery order must include every Gallery, including hidden Galleries, exactly once');
    }
    if (JSON.stringify(current) === JSON.stringify(orderedTypes)) return;
    const operation = createPendingSyncOperation({ clientId, libraryId: active.snapshot.header.libraryId,
      syncEpoch: active.snapshot.header.syncEpoch, entityKind: 'gallery_order', entityUid: scope.syncUid,
      operationKind: 'gallery.order.set', baseVersion: scope.syncVersion,
      baseValues: { orderedTypes: current }, payload: { orderedTypes: [...orderedTypes] },
    }, { randomUUID });
    const normalized = { ...operation, ...transportOperation(operation) } as PendingSyncOperation;
    await enqueueDurably(normalized);
    setReplayStateFromOperations([...operations, normalized]);
    invalidateOfflineLibrary(); setMode('offline');
  }

  async function enqueueCollectionOrder(
    kind: 'entry' | 'producer',
    orderedCollectionIds: number[],
    transportError?: unknown,
  ): Promise<void> {
    if (transportError !== undefined && !isOfflineTransportError(transportError)) throw transportError;
    if (!hasOutbox(store)) throw transportError ?? new Error('Offline Collection ordering storage is unavailable');
    if (await store.readMeta(COLLECTION_MANAGEMENT_CAPABILITY_KEY) !== '1') {
      throw new Error('This offline copy has not enabled offline Collection management; update it while online');
    }
    const active = await readActiveSnapshot(store);
    if (active === null) throw transportError ?? new Error('Collection ordering is unavailable in the offline copy');
    const operations = await store.list();
    const projected = snapshotWithOverlays(active.snapshot, operations);
    const current = projected.payload.collections
      .filter((row) => row.kind === kind && row.parentId === null)
      .sort((left, right) => left.sortOrder - right.sortOrder || left.id - right.id);
    if (orderedCollectionIds.length !== current.length
      || new Set(orderedCollectionIds).size !== current.length
      || orderedCollectionIds.some((id) => !current.some((row) => row.id === id))) {
      throw new Error('Collection order must contain every top-level Collection of this kind exactly once');
    }
    const baseValues = current.map((row) => {
      if (row.syncUid === undefined || row.syncVersion === undefined) {
        throw new Error('Refresh this offline copy before reordering Collections; stable identity/version is missing');
      }
      return { syncUid: row.syncUid, syncVersion: row.syncVersion, sortOrder: row.sortOrder };
    });
    const byId = new Map(current.map((row) => [row.id, row]));
    const orderedCollectionUids = orderedCollectionIds.map((id) => {
      const row = byId.get(id);
      if (row?.syncUid === undefined) throw new Error('Collection order does not match this offline copy');
      return row.syncUid;
    });
    if (baseValues.map((row) => row.syncUid).every((uid, index) => uid === orderedCollectionUids[index])) return;
    const operation = createPendingSyncOperation({
      clientId,
      libraryId: active.snapshot.header.libraryId,
      syncEpoch: active.snapshot.header.syncEpoch,
      entityKind: 'collection_order',
      entityUid: COLLECTION_ORDER_SCOPE_UIDS[kind],
      operationKind: 'collection.order.set',
      baseVersion: baseValues.reduce((total, row) => total + row.syncVersion, 0),
      baseValues: { kind, collections: baseValues },
      payload: { kind, orderedCollectionUids },
    }, { randomUUID });
    const normalized = { ...operation, ...transportOperation(operation) } as PendingSyncOperation;
    await enqueueDurably(normalized);
    const pending = [...operations, normalized];
    setReplayStateFromOperations(pending);
    invalidateOfflineLibrary();
    setMode('offline');
  }

  async function enqueueCollectionProducerMembership(
    collectionId: number,
    producerId: number,
    desiredPresent: boolean,
    transportError?: unknown,
  ): Promise<void> {
    if (transportError !== undefined && !isOfflineTransportError(transportError)) throw transportError;
    if (!hasOutbox(store)) throw transportError ?? new Error('Offline Collection membership storage is unavailable');
    if (await store.readMeta(COLLECTION_PRODUCER_MEMBERSHIP_CAPABILITY_KEY) !== '1') {
      throw new Error('This offline copy has not enabled offline Collection membership editing; update it while online');
    }
    const active = await readActiveSnapshot(store);
    if (active === null) throw transportError ?? new Error('Collection or Author is unavailable in the offline copy');
    const operations = await store.list();
    const projected = snapshotWithOverlays(active.snapshot, operations);
    // A conversion-created target Author exists only in the projected queue
    // state until the original settles; the raw snapshot must not be the
    // membership authority for it.
    const producer = projected.payload.producers.find((row) => row.id === producerId);
    if (producer?.syncUid === undefined) {
      throw transportError ?? new Error('Author is unavailable or missing stable identity; update it while online');
    }
    const current = projected.payload.collections.find((row) => row.id === collectionId);
    if (current?.syncUid === undefined || current.syncVersion === undefined) {
      throw transportError ?? new Error('Collection is unavailable or missing stable identity/version; update it while online');
    }
    if (current.kind !== 'producer') throw new Error('This Collection does not accept Author members');
    const present = projected.payload.collectionMembers.some((member) => (
      member.collectionId === collectionId && 'producerId' in member && member.producerId === producerId
    ));
    if (present === desiredPresent) return;
    const operation = createPendingSyncOperation({
      clientId,
      libraryId: active.snapshot.header.libraryId,
      syncEpoch: active.snapshot.header.syncEpoch,
      entityKind: 'collection',
      entityUid: current.syncUid,
      operationKind: 'collection.producer.set',
      baseVersion: current.syncVersion,
      baseValues: { producerUid: producer.syncUid, present },
      payload: { producerUid: producer.syncUid, present: desiredPresent },
    }, { randomUUID });
    const normalized = { ...operation, ...transportOperation(operation) } as PendingSyncOperation;
    await enqueueDurably(normalized);
    const pending = [...operations, normalized];
    setReplayStateFromOperations(pending);
    invalidateOfflineLibrary();
    setMode('offline');
  }

  async function enqueueEntryMerge(
    input: import('@t3/shared').MergeAuthorEntriesRequest,
    transportError?: unknown,
  ): Promise<import('@t3/shared').MergeAuthorEntriesResponse> {
    if (transportError !== undefined && !isOfflineTransportError(transportError)) throw transportError;
    if (!hasOutbox(store)) throw transportError ?? new Error('Entry merge needs a durable local queue');
    if (await store.readMeta('capability.offlineMutations') !== '1' || await store.readMeta('capability.offlineEntryMerge') !== '1') {
      throw new Error('Entry merge is not available under offline; update this copy online');
    }
    const active = await readActiveSnapshot(store);
    if (active === null) throw transportError ?? new Error('Entry merge needs a trusted saved copy');
    const operations = await store.list();
    const projected = snapshotWithOverlays(active.snapshot, operations);
    const keep = projected.payload.entries.find(row => row.id === input.keepEntryId);
    const absorb = projected.payload.entries.find(row => row.id === input.absorbEntryId);
    if (keep?.syncUid === undefined || keep.syncVersion === undefined || absorb?.syncUid === undefined || absorb.syncVersion === undefined) {
      throw new Error('Entry merge needs server-synced Entries with stable identity; refresh this offline copy');
    }
    if (keep.type !== absorb.type) throw new Error('Entry merge requires both works to use the same Gallery');
    const keepUid = keep.syncUid.toLowerCase(), absorbUid = absorb.syncUid.toLowerCase();
    // Either Entry may carry queued work — merging two works that were created
    // offline is the ordinary case here. The planner replays every command on
    // both Entries first, so each frozen revision is the projected one plus what
    // those commands will add.
    const advances = (uid: string) => parsedEntryOperations(operations)
      .filter(row => bulkTouchesEntry(row, uid))
      .reduce((total, row) => total + entryServerAdvances(row), 0);
    // The absorbed work's images are never copied and it is about to disappear.
    // They are left staged (cancelling the merge must not lose them) and cleaned
    // up only once the merge has actually landed.
    const available = projected.payload.entryContents
      .filter(row => row.entryId === absorb.id && row.contentType === 'Source URL')
      .map(row => ({ row, url: row.content }));
    const selected = input.sourceUrls.map(url => {
      const match = available.find(candidate => candidate.url === url);
      if (!match?.row.syncUid) throw new Error('Selected source URL does not belong to the absorbed Entry');
      return { url, contentUid: match.row.syncUid };
    });
    const operation = createPendingSyncOperation({
      clientId, libraryId: active.snapshot.header.libraryId, syncEpoch: active.snapshot.header.syncEpoch,
      entityKind: 'entry', entityUid: keep.syncUid, operationKind: 'entry.merge',
      baseVersion: keep.syncVersion + advances(keepUid), baseValues: { absorbVersion: absorb.syncVersion + advances(absorbUid) },
      payload: { absorbUid: absorb.syncUid, copyTags: input.copyTags, ...(input.title ? { title: input.title } : {}), sources: selected },
    }, { randomUUID });
    const normalized = { ...operation, ...transportOperation(operation) } as PendingSyncOperation;
    await enqueueDurably(normalized);
    const pending = [...operations, normalized];
    setReplayStateFromOperations(pending);
    invalidateOfflineLibrary();
    setMode('offline');
    return {
      keptEntryId: keep.id, absorbedEntryId: absorb.id,
      copiedTagCount: input.copyTags ? projected.payload.entryTags.filter(row => row.entryId === absorb.id).length : 0,
      copiedSourceCount: selected.length,
      sources: offlineEntrySources(projected, keep.id),
      mediaCleanupFailed: false,
    };
  }

  type TagLayoutGroupValues = Extract<SyncReplayRequest, { operationKind: 'entry.tag-layout.set' }>['payload']['groups'][number];

  /** The local:<uid> presentation key of a queued Entry create, or null for a saved row. */
  async function pendingEntryLocalKey(entryId: number): Promise<string | null> {
    if (entryId >= 0) return null;
    const active = await readActiveSnapshot(store);
    if (!active) return null;
    const create = (await listOperations()).find(row => row.operationKind === 'entry.create' && row.entityKind === 'entry'
      && row.clientId === clientId && row.libraryId === active.snapshot.header.libraryId && row.syncEpoch === active.snapshot.header.syncEpoch
      && localCollectionId(row.entityUid) === entryId);
    return create === undefined ? null : `local:${create.entityUid}`;
  }

  async function projectedPendingEntry(entryId: number) {
    const active = await readActiveSnapshot(store);
    if (!active) return undefined;
    return snapshotWithOverlays(active.snapshot, await listOperations()).payload.entries.find(row => row.id === entryId);
  }

  async function resolveTagGroup(groupId: number): Promise<{ entryType: string; syncUid: string }> {
    const active = await readActiveSnapshot(store);
    if (!active) throw new Error('Tag layout editing needs a trusted saved copy');
    const projected = snapshotWithOverlays(active.snapshot, await listOperations());
    const group = projected.payload.tagGroups.find(row => row.id === groupId);
    if (!group?.syncUid) throw new Error('The tag group is not available in the offline copy; refresh it while online');
    return { entryType: group.entryType, syncUid: group.syncUid };
  }

  async function enqueueTagLayout(
    entryType: string,
    mutate: (groups: TagLayoutGroupValues[], projected: SyncSnapshot) => TagLayoutGroupValues[],
    transportError?: unknown,
  ): Promise<void> {    if (transportError !== undefined && !isOfflineTransportError(transportError)) throw transportError;
    if (!hasOutbox(store)) throw transportError ?? new Error('Offline Tag layout storage is unavailable');
    if (await store.readMeta('capability.offlineMutations') !== '1' || await store.readMeta('capability.offlineEntryTagLayout') !== '1') {
      throw new Error('Tag layout editing is not available under offline; update this copy online');
    }
    const active = await readActiveSnapshot(store);
    if (active === null) throw transportError ?? new Error('Tag layout editing needs a trusted saved copy');
    const operations = await store.list();
    const projected = snapshotWithOverlays(active.snapshot, operations);
    const layout = projected.payload.entryTagLayouts?.find(row => row.entryType === entryType);
    // A fresh Gallery type has never had a Section, so no layout row exists:
    // the first layout original mints the identity at version 1 over an empty
    // base, mirroring what the online first-create trigger materializes.
    const fresh = layout === undefined;
    if (fresh && projected.payload.tagGroups.some(row => row.entryType === entryType)) {
      throw new Error('Refresh this offline copy before editing the tag layout; a group is missing stable identity');
    }
    const current = projected.payload.tagGroups
      .filter(row => row.entryType === entryType)
      .map(row => {
        if (!row.syncUid) throw new Error('Refresh this offline copy before editing the tag layout; a group is missing stable identity');
        const parent = row.parentId === null ? null : projected.payload.tagGroups.find(candidate => candidate.id === row.parentId && candidate.entryType === entryType);
        if (row.parentId !== null && !parent?.syncUid) throw new Error('Refresh this offline copy before editing the tag layout; a section is missing stable identity');
        return { syncUid: row.syncUid, name: row.name, groupKind: row.groupKind, parentUid: parent?.syncUid ?? null, sortOrder: row.sortOrder };
      });
    if (fresh && current.length !== 0) throw new Error('Refresh this offline copy before editing the tag layout; a group is missing stable identity');
    const desired = mutate(current, projected);
    const key = (row: TagLayoutGroupValues) => JSON.stringify([row.syncUid.toLowerCase(), row.name, row.groupKind, row.parentUid?.toLowerCase() ?? null, row.sortOrder]);
    if (current.length === desired.length && [...current].map(key).sort().join() === [...desired].map(key).sort().join()) return;
    const layoutUid = layout?.syncUid ?? randomUUID();
    const operation = createPendingSyncOperation({
      clientId, libraryId: active.snapshot.header.libraryId, syncEpoch: active.snapshot.header.syncEpoch,
      entityKind: 'entry_tag_layout', entityUid: layoutUid, operationKind: 'entry.tag-layout.set',
      baseVersion: layout?.syncVersion ?? 1, baseValues: { groups: current },
      payload: { groups: desired, ...(fresh ? { entryType } : {}) },
    }, { randomUUID });
    const normalized = { ...operation, ...transportOperation(operation) } as PendingSyncOperation;
    await enqueueDurably(normalized);
    setReplayStateFromOperations([...operations, normalized]);
    invalidateOfflineLibrary();
    setMode('offline');
  }

  async function enqueueEntryTagLayoutApply(entryId: number, transportError?: unknown): Promise<import('@t3/shared').TagLayoutApplyResponse> {
    if (transportError !== undefined && !isOfflineTransportError(transportError)) throw transportError;
    if (!hasOutbox(store)) throw transportError ?? new Error('Tag layout apply needs a durable local queue');
    if (await store.readMeta('capability.offlineMutations') !== '1' || await store.readMeta('capability.offlineEntryTagLayout') !== '1') {
      throw new Error('Tag layout apply is not available under offline; update this copy online');
    }
    const active = await readActiveSnapshot(store);
    if (active === null) throw transportError ?? new Error('Tag layout apply needs a trusted saved copy');
    const operations = await store.list();
    const projected = snapshotWithOverlays(active.snapshot, operations);
    const source = projected.payload.entries.find(row => row.id === entryId);
    if (!source?.syncUid || source.syncVersion === undefined) {
      throw new Error('Tag layout apply needs a server-synced source Entry; refresh this offline copy');
    }
    const assignments = projected.payload.entryTags
      .filter(row => row.entryId === entryId)
      .map(row => {
        const tag = projected.payload.tags.find(candidate => candidate.id === row.tagId);
        const facet = projected.payload.tagGroups.find(candidate => candidate.id === row.facetId);
        if (!tag?.syncUid || !facet?.syncUid) throw new Error('Refresh this offline copy; an assignment is missing stable identity');
        return { tagUid: tag.syncUid, facetUid: facet.syncUid };
      });
    if (assignments.length === 0) {
      return { entryType: source.type, entriesAffected: 0, tagsMoved: 0, entriesScanned: Math.max(0, projected.payload.entries.filter(row => row.type === source.type).length - 1), backupPath: null, foreignKeyCheckPass: true, doctorPass: true, doctorIssues: [], templateFiles: null };
    }
    const operation = createPendingSyncOperation({
      clientId, libraryId: active.snapshot.header.libraryId, syncEpoch: active.snapshot.header.syncEpoch,
      entityKind: 'entry', entityUid: source.syncUid, operationKind: 'entry.tag-layout.apply',
      // The server checks this against the source Entry's exact revision, and a
      // queued Entry starts at 0 — so the frozen base counts every queued op
      // that will advance it first (the create itself is one).
      baseVersion: entryReplayVersion(active.snapshot, operations, source.syncUid),
      baseValues: { entryType: source.type, assignments }, payload: {},
    }, { randomUUID });
    const normalized = { ...operation, ...transportOperation(operation) } as PendingSyncOperation;
    await enqueueDurably(normalized);
    setReplayStateFromOperations([...operations, normalized]);
    invalidateOfflineLibrary();
    setMode('offline');
    const targets = new Map(assignments.map(row => [row.tagUid.toLowerCase(), row.facetUid.toLowerCase()]));
    const changedEntries = new Set<number>();
    let tagsMoved = 0;
    for (const row of projected.payload.entryTags) {
      if (row.entryId === source.id || !projected.payload.entries.some(entry => entry.id === row.entryId && entry.type === source.type)) continue;
      const tagUid = projected.payload.tags.find(tag => tag.id === row.tagId)?.syncUid?.toLowerCase();
      const facetUid = projected.payload.tagGroups.find(facet => facet.id === row.facetId)?.syncUid?.toLowerCase();
      const target = tagUid === undefined ? undefined : targets.get(tagUid);
      if (target !== undefined && target !== facetUid) { changedEntries.add(row.entryId); tagsMoved += 1; }
    }
    return { entryType: source.type, entriesAffected: changedEntries.size, tagsMoved, entriesScanned: Math.max(0, projected.payload.entries.filter(row => row.type === source.type).length - 1), backupPath: null, foreignKeyCheckPass: true, doctorPass: true, doctorIssues: [], templateFiles: null };
  }

  async function enqueueLayoutTemplateApply(entryId: number, transportError?: unknown): Promise<import('@t3/shared').LayoutTemplateApplyResponse> {
    if (transportError !== undefined && !isOfflineTransportError(transportError)) throw transportError;
    if (!hasOutbox(store)) throw transportError ?? new Error('Layout template apply needs a durable local queue');
    if (await store.readMeta('capability.offlineMutations') !== '1' || await store.readMeta('capability.offlineEntryTagLayout') !== '1') {
      throw new Error('Layout template apply is not available under offline; update this copy online');
    }
    const active = await readActiveSnapshot(store);
    if (active === null) throw transportError ?? new Error('Layout template apply needs a trusted saved copy');
    const operations = await store.list();
    const projected = snapshotWithOverlays(active.snapshot, operations);
    const source = projected.payload.entries.find(row => row.id === entryId);
    if (!source) throw new Error('The open Entry is not available in the offline copy');
    const layout = projected.payload.entryTagLayouts?.find(row => row.entryType === source.type);
    if (!layout) throw new Error('Refresh this offline copy; the tag layout is missing stable identity');
    const current = projected.payload.tagGroups
      .filter(row => row.entryType === source.type)
      .map(row => {
        if (!row.syncUid) throw new Error('Refresh this offline copy before applying the layout; a group is missing stable identity');
        const parent = row.parentId === null ? null : projected.payload.tagGroups.find(candidate => candidate.id === row.parentId && candidate.entryType === source.type);
        if (row.parentId !== null && !parent?.syncUid) throw new Error('Refresh this offline copy before applying the layout; a section is missing stable identity');
        return { syncUid: row.syncUid, name: row.name, groupKind: row.groupKind, parentUid: parent?.syncUid ?? null, sortOrder: row.sortOrder };
      });
    // Rebuild with fresh identities: facet spellings deduplicate per Section,
    // keeping the first occurrence, exactly like the server rebuild.
    const desired: Array<{ syncUid: string; name: string; groupKind: 'section' | 'facet'; parentUid: string | null; sortOrder: number }> = [];
    for (const section of current.filter(row => row.groupKind === 'section')) {
      const sectionUid = randomUUID();
      desired.push({ syncUid: sectionUid, name: section.name, groupKind: 'section', parentUid: null, sortOrder: section.sortOrder });
      const seenFacets = new Set<string>();
      for (const facet of current.filter(row => row.groupKind === 'facet' && row.parentUid?.toLowerCase() === section.syncUid.toLowerCase())) {
        const key = facet.name === '' ? '' : facet.name.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
        if (key !== '' && seenFacets.has(key)) continue;
        seenFacets.add(key);
        desired.push({ syncUid: randomUUID(), name: facet.name, groupKind: 'facet', parentUid: sectionUid, sortOrder: facet.sortOrder });
      }
    }
    const entriesAffected = projected.payload.entries.filter(row => row.type === source.type).length;
    const operation = createPendingSyncOperation({
      clientId, libraryId: active.snapshot.header.libraryId, syncEpoch: active.snapshot.header.syncEpoch,
      entityKind: 'entry_tag_layout', entityUid: layout.syncUid, operationKind: 'entry.layout-template.apply',
      baseVersion: layout.syncVersion, baseValues: { groups: current }, payload: { groups: desired },
    }, { randomUUID });
    const normalized = { ...operation, ...transportOperation(operation) } as PendingSyncOperation;
    await enqueueDurably(normalized);
    setReplayStateFromOperations([...operations, normalized]);
    invalidateOfflineLibrary();
    setMode('offline');
    const relinkedIds = new Set(current.filter(row => row.groupKind === 'facet').map(row => row.syncUid.toLowerCase()));
    const tagsRelinked = projected.payload.entryTags.filter(row => {
      const facet = projected.payload.tagGroups.find(candidate => candidate.id === row.facetId && candidate.entryType === source.type);
      return facet !== undefined && relinkedIds.has(facet.syncUid!.toLowerCase());
    }).length;
    return {
      entryType: source.type, entriesAffected, tagsRelinked, orphansMoved: 0,
      sectionsRecreated: current.filter(row => row.groupKind === 'section').length,
      backupPath: null, foreignKeyCheckPass: true, doctorPass: true, doctorIssues: [], templateFiles: null,
    };
  }

  function offlineEntrySources(snapshot: SyncSnapshot, entryId: number): import('@t3/shared').EntrySourceRecordDto[] {    // Offline source classification stays host-scoped: the known-site registry
    // lives server-side, and the merge flow only selects by URL.
    const seen = new Set<string>();
    const records: import('@t3/shared').EntrySourceRecordDto[] = [];
    for (const row of snapshot.payload.entryContents.filter(row => row.entryId === entryId).sort((left, right) => left.sortOrder - right.sortOrder)) {
      for (const match of row.content.match(/https?:\/\/[^\s"'<>]+/gu) ?? []) {
        const url = match.replace(/[)\].,]+$/u, '');
        if (!/^https?:\/\//iu.test(url) || seen.has(`${entryId}\u0000${url}`)) continue;
        seen.add(`${entryId}\u0000${url}`);
        let host = url;
        try { host = new URL(url).hostname.toLowerCase(); } catch { continue; }
        records.push({ entryId, contentId: row.id, sourceKey: `host:${host}`, sourceName: host, host, url });
      }
    }
    return records;
  }

  async function enqueueAuthorDirectories(
    authorId: number,
    mutate: (
      directories: AuthorDirectoriesOperation['payload']['directories'],
      snapshot: SyncSnapshot,
    ) => AuthorDirectoriesOperation['payload']['directories'],
    transportError?: unknown,
  ): Promise<SyncSnapshot> {
    if (transportError !== undefined && !isOfflineTransportError(transportError)) throw transportError;
    if (!hasOutbox(store)) throw transportError ?? new Error('Offline Directory storage is unavailable');
    if (await store.readMeta(AUTHOR_DIRECTORIES_CAPABILITY_KEY) !== '1') {
      throw new Error('This offline copy has not enabled offline Author Directory editing; update it while online');
    }
    const active = await readActiveSnapshot(store);
    const original = active === null ? undefined : snapshotWithOverlays(active.snapshot,(await store.list()).filter(row=>row.operationKind==='producer.create' && row.clientId===clientId && row.libraryId===active.snapshot.header.libraryId && row.syncEpoch===active.snapshot.header.syncEpoch)).payload.producers.find((producer) => producer.id === authorId);
    if (active === null || original === undefined) {
      throw transportError ?? new Error('Author is unavailable in the offline copy');
    }
    const operations = await store.list();
    const projected = snapshotWithOverlays(active.snapshot, operations);
    const directorySet = projected.payload.authorDirectorySets?.find((row) => row.producerId === authorId);
    if (directorySet?.syncUid === undefined || directorySet.syncVersion === undefined) {
      throw new Error('Refresh this offline copy before editing Directories; stable Directory-set identity/version is missing');
    }
    const creator = operations.find(row=>row.operationKind==='producer.create' && row.entityUid===original.syncUid && row.payload.directorySetUid===directorySet.syncUid && row.clientId===clientId && row.libraryId===active.snapshot.header.libraryId && row.syncEpoch===active.snapshot.header.syncEpoch);
    if (creator && (creator.status!=='pending' || await store.readMeta('capability.offlineStandaloneAuthorDirectorySeed')!=='1')) throw new Error('Directory editing is not available under offline; refresh metadata or reconcile the original Author create');
    const baseDirectories = producerDirectoriesFromSnapshot(projected, authorId);
    const desiredDirectories = mutate(baseDirectories, projected);
    if (JSON.stringify(baseDirectories) === JSON.stringify(desiredDirectories)) return projected;
    const operation = createPendingSyncOperation({
      clientId,
      libraryId: active.snapshot.header.libraryId,
      syncEpoch: active.snapshot.header.syncEpoch,
      entityKind: 'author_directory_set',
      entityUid: directorySet.syncUid,
      operationKind: 'author.directories.set',
      baseVersion: directorySet.syncVersion,
      baseValues: { directories: baseDirectories },
      payload: { directories: desiredDirectories, ...(creator ? {producerCreates:[{producerUid:creator.entityUid,createOpId:creator.opId}]} : {}) },
    }, { randomUUID });
    const normalized = { ...operation, ...transportOperation(operation) } as PendingSyncOperation;
    await enqueueDurably(normalized);
    const pending = [...operations, normalized];
    setReplayStateFromOperations(pending);
    invalidateOfflineLibrary();
    setMode('offline');
    return snapshotWithOverlays(active.snapshot, pending);
  }

  async function enqueueEntryAuthorCreate(
    entryId: number,
    rawName: string,
    transportError?: unknown,
  ) {
    const active = await readActiveSnapshot(store);
    if (active === null) throw transportError ?? new Error('Offline Author catalog is unavailable');
    if (!hasOutbox(store)) throw transportError ?? new Error('Offline Author Outbox is unavailable');
    if (await store.readMeta(ENTRY_AUTHORS_CAPABILITY_KEY) !== '1'
      || await store.readMeta(AUTHOR_CREATE_CAPABILITY_KEY) !== '1') {
      throw new Error('Refresh this offline copy against a server with offline Author creation before adding Authors');
    }
    const pending = await store.list();
    const projected = snapshotWithOverlays(active.snapshot, pending);
    const entry = projected.payload.entries.find((row) => row.id === entryId);
    if (entry?.syncUid === undefined || entry.syncVersion === undefined) {
      throw new Error('Refresh this offline copy before adding Authors; stable Entry identity is missing');
    }
    const name = rawName.normalize('NFKC').trim().replace(/\s+/gu, ' ');
    if (!name) throw new Error('Author name cannot be empty');
    const producerUids = projected.payload.entryProducers
      .filter((row) => row.entryId === entryId)
      .map((row) => projected.payload.producers.find((producer) => producer.id === row.producerId)?.syncUid)
      .filter((uid): uid is string => uid !== undefined).sort();
    const producerUid = randomUUID();
    const operation = createPendingSyncOperation({
      clientId, libraryId: active.snapshot.header.libraryId,
      syncEpoch: active.snapshot.header.syncEpoch, entityKind: 'entry', entityUid: entry.syncUid,
      operationKind: 'entry.author.create-and-link',
      baseVersion: entry.syncVersion + parsedEntryOperations(pending)
        .filter((row) => row.entityKind === 'entry' && bulkTouchesEntry(row, entry.syncUid))
        .reduce((total, row) => total + entryVersionDelta(row), 0),
      baseValues: { producerUids }, payload: { producerUid, name },
    }, { randomUUID });
    const normalized = { ...operation, ...transportOperation(operation) } as PendingSyncOperation;
    await enqueueDurably(normalized);
    setReplayStateFromOperations([...pending, normalized]);
    invalidateOfflineLibrary();
    setMode('offline');
    return { entryId, producerId: localCollectionId(producerUid), producerName: name, created: true };
  }

  async function enqueueEntryAuthors(
    entryId: number,
    authorId: number,
    present: boolean,
    transportError?: unknown,
  ): Promise<void> {
    if (transportError !== undefined && !isOfflineTransportError(transportError)) throw transportError;
    if (!hasOutbox(store)) throw transportError ?? new Error('Offline Author-link storage is unavailable');
    if (await store.readMeta(ENTRY_AUTHORS_CAPABILITY_KEY) !== '1') {
      throw new Error('This offline copy has not enabled offline Entry-Author editing; update it while online');
    }
    const active = await readActiveSnapshot(store);
    const original = active?.snapshot.payload.entries.find((entry) => entry.id === entryId);
    if (active === null || original?.syncUid === undefined || original.syncVersion === undefined) {
      throw new Error('Offline Author-link editing requires a server-synced Entry in the active offline copy');
    }
    const operations = await store.list();
    const parsed = parsedEntryOperations(operations);
    const projected = snapshotWithOverlays(active.snapshot, operations.filter(row => row.clientId === clientId && row.libraryId === active.snapshot.header.libraryId && row.syncEpoch === active.snapshot.header.syncEpoch));
    const author = projected.payload.producers.find((producer) => producer.id === authorId);
    if (author?.syncUid === undefined) {
      throw new Error('Author is unavailable in the offline copy; refresh it while online before linking');
    }
    const currentRelations = projected.payload.entryProducers
      .filter((relation) => relation.entryId === entryId);
    if (present && authorId < 0 && !currentRelations.some((relation) => relation.producerId === authorId)
      && await store.readMeta('capability.offlineCrossEntryPendingAuthors') !== '1') {
      throw new Error('Sync the newly created Author before linking it to another Entry');
    }
    const linkedAuthors = currentRelations.map((relation) => (
      projected.payload.producers.find((row) => row.id === relation.producerId)
    ));
    const baseProducerUids = linkedAuthors
      .flatMap((row) => row?.syncUid === undefined ? [] : [row.syncUid]).sort();
    if (baseProducerUids.length !== currentRelations.length) {
      throw new Error('Refresh this offline copy before editing Authors; a linked Author is missing its stable identity');
    }
    const desired = new Set(baseProducerUids);
    if (present) desired.add(author.syncUid);
    else desired.delete(author.syncUid);
    const desiredProducerUids = [...desired].sort();
    if (JSON.stringify(baseProducerUids) === JSON.stringify(desiredProducerUids)) return;

    const priorVersionAdvances = parsed
      .filter((operation) => operation.entityKind === 'entry' && bulkTouchesEntry(operation, original.syncUid))
      .reduce((count, operation) => count + entryVersionDelta(operation), 0);
    const operation = createPendingSyncOperation({
      clientId,
      libraryId: active.snapshot.header.libraryId,
      syncEpoch: active.snapshot.header.syncEpoch,
      entityKind: 'entry',
      entityUid: original.syncUid,
      operationKind: 'entry.authors.set',
      baseVersion: original.syncVersion + priorVersionAdvances,
      baseValues: { producerUids: baseProducerUids },
      payload: { producerUids: desiredProducerUids, ...await producerCreationDependencies(active.snapshot, operations, [...baseProducerUids,...desiredProducerUids], original.syncUid) },
    }, { randomUUID });
    const normalized = { ...operation, ...transportOperation(operation) } as PendingSyncOperation;
    await enqueueDurably(normalized);
    const pending = [...operations, normalized];
    setReplayStateFromOperations(pending);
    invalidateOfflineLibrary();
    setMode('offline');
  }

  function reconciledFacetId(id: number, snapshot: SyncSnapshot, operations: PendingSyncOperation[]): number {
    if (id >= 0 || snapshot.payload.tagGroups.some(row => row.id === id)) return id;
    const source = parsedEntryOperations(operations).find(row => row.operationKind === 'entry.facet.create' && localCollectionId(row.entityUid.toLowerCase()) === id);
    if (!source || source.operationKind !== 'entry.facet.create') return id;
    const section = snapshot.payload.tagGroups.find(row => row.syncUid?.toLowerCase() === source.payload.sectionUid.toLowerCase());
    return snapshot.payload.tagGroups.find(row => row.groupKind === 'facet' && row.entryType === source.payload.entryType && row.parentId === section?.id
      && (row.syncUid?.toLowerCase() === source.entityUid.toLowerCase() || row.name === source.payload.name))?.id ?? id;
  }

  /**
   * A Facet is addressed by its stable uid unless it is a settled row of the
   * saved copy. Probing for a specific queued creator missed the default Facet
   * of an offline-created Section, whose id is local and whose uid is the only
   * identity the server can resolve.
   */
  function facetTransportIdentity(
    facetId: number,
    projected: SyncSnapshot,
    raw: SyncSnapshot | undefined,
    operations: PendingSyncOperation[],
  ): {facetId: number} | {facetUid: string} {
    const facet = projected.payload.tagGroups.find(row => row.id === facetId);
    if (raw === undefined) {
      const facetCreate = operations.find(row => row.operationKind === 'entry.facet.create' && row.entityUid.toLowerCase() === facet?.syncUid?.toLowerCase());
      return facetCreate ? { facetUid: facetCreate.entityUid } : { facetId };
    }
    if (raw.payload.tagGroups.some(row => row.id === facetId)) return { facetId };
    return facet?.syncUid === undefined ? { facetId } : { facetUid: facet.syncUid };
  }

  function stableTagValues(values: EntryTagsOperation['payload']['tags'], snapshot: SyncSnapshot, operations: PendingSyncOperation[], raw?: SyncSnapshot): EntryTagsOperation['payload']['tags'] {
    return values.map(value => {
      const tag = snapshot.payload.tags.find(row => normalizeTag(row.name) === normalizeTag(value.name));
      const source = operations.find(row => row.operationKind === 'entry.tag.create' && (row.entityUid.toLowerCase() === tag?.syncUid?.toLowerCase() || normalizeTag(String(row.payload.name)) === normalizeTag(value.name)));
      return { name: value.name, ...(source ? { tagUid: source.entityUid } : {}), ...facetTransportIdentity(value.facetId!, snapshot, raw, operations) };
    });
  }

  function tagCreationDependencies(values: EntryTagsOperation['payload']['tags'], operations: PendingSyncOperation[], snapshot: SyncSnapshot) {
    const tagCreates: Array<{tagUid: string; createOpId: string}> = [];
    for (const value of values) {
      if (!value.tagUid || tagCreates.some(row => row.tagUid.toLowerCase() === value.tagUid!.toLowerCase())) continue;
      const source = operations.find(row => row.operationKind === 'entry.tag.create' && row.entityKind === 'entry_tag'
        && row.entityUid.toLowerCase() === value.tagUid!.toLowerCase() && row.clientId === clientId
        && row.libraryId === snapshot.header.libraryId && row.syncEpoch === snapshot.header.syncEpoch);
      if(!source && operations.some(row=>row.operationKind==='collection.common-tag.add' && row.payload.tagUid===value.tagUid && row.status==='pending' && row.clientId===clientId && row.libraryId===snapshot.header.libraryId && row.syncEpoch===snapshot.header.syncEpoch))continue;
      if (!source || source.status !== 'pending') throw new Error('Pending Tag source is missing or blocked; refresh and retry');
      tagCreates.push({ tagUid: value.tagUid, createOpId: source.opId });
    }
    const facetCreates: Array<{ facetUid: string; createOpId: string }> = [];
    for (const value of values) {
      if (!value.facetUid || facetCreates.some(row => row.facetUid.toLowerCase() === value.facetUid!.toLowerCase())) continue;
      const source = operations.find(row => row.operationKind === 'entry.facet.create' && row.entityKind === 'entry_facet'
        && row.entityUid.toLowerCase() === value.facetUid!.toLowerCase() && row.clientId === clientId
        && row.libraryId === snapshot.header.libraryId && row.syncEpoch === snapshot.header.syncEpoch);
      if (source === undefined) {
        const owner = operations.find(row => row.clientId === clientId && row.libraryId === snapshot.header.libraryId
          && row.syncEpoch === snapshot.header.syncEpoch
          && (row.operationKind === 'entry.tag-layout.set' || row.operationKind === 'entry.layout-template.apply')
          && (transportOperation(row) as Extract<SyncReplayRequest, {operationKind:'entry.tag-layout.set' | 'entry.layout-template.apply'}>).payload.groups
            .some(group => group.groupKind === 'facet' && group.syncUid.toLowerCase() === value.facetUid!.toLowerCase()));
        if (owner?.status === 'pending') continue;
        const saved = snapshot.payload.tagGroups.some(row => row.groupKind === 'facet' && row.syncUid?.toLowerCase() === value.facetUid!.toLowerCase());
        if (saved && owner === undefined) continue;
        throw new Error('The selected Facet has no active local creation');
      }
      if (source.status !== 'pending') throw new Error('The selected Facet creation is blocked');
      facetCreates.push({ facetUid: value.facetUid, createOpId: source.opId });
    }
    return { ...(tagCreates.length ? { tagCreates } : {}), ...(facetCreates.length ? { facetCreates } : {}) };
  }

  // A successful probe establishes reachability, not that the desktop has
  // received this card's changes. Keep its read and write paths together
  // until the acknowledged operations leave the durable queue.
  async function hasUnsettledDetail(entryId: number, operations?: PendingSyncOperation[]): Promise<boolean> {
    if (entryId < 0 || !hasOutbox(store)) return false;
    const rows = (operations ?? await store.list()).filter(row => row.clientId === clientId
      && (row.operationKind === 'entry.update' || row.operationKind === 'entry.rating.set'
        || row.operationKind === 'entry.contents.set' || row.operationKind === 'entry.tags.set'));
    if (!rows.length) return false;
    const active = await readActiveSnapshot(store);
    const uid = active?.snapshot.payload.entries.find(entry => entry.id === entryId)?.syncUid;
    return !!active && !!uid && rows.some(row => row.entityUid.toLowerCase() === uid.toLowerCase()
      && row.libraryId === active.snapshot.header.libraryId && row.syncEpoch === active.snapshot.header.syncEpoch)
      && !(await localSnapshotLibraryMismatch());
  }

  async function hasQueuedEntryTags(entryId: number, operations?: PendingSyncOperation[]): Promise<boolean> {
    if (!hasOutbox(store)) return false;
    const queued = (operations ?? await store.list()).filter(row => row.operationKind === 'entry.tags.set' && row.clientId === clientId);
    if (queued.length === 0) return false;
    const active = await readActiveSnapshot(store);
    const uid = active?.snapshot.payload.entries.find(row => row.id === entryId)?.syncUid;
    return uid !== undefined && queued.some(row => row.entityUid.toLowerCase() === uid.toLowerCase()
      && row.libraryId === active!.snapshot.header.libraryId && row.syncEpoch === active!.snapshot.header.syncEpoch);
  }

  async function hasStagedTag(name: string): Promise<boolean> {
    if (!hasOutbox(store)) return false;
    const active = await readActiveSnapshot(store);
    if (!active) return false;
    return (await store.list()).some(row => row.operationKind === 'entry.tag.create'
      && row.clientId === clientId && row.libraryId === active.snapshot.header.libraryId && row.syncEpoch === active.snapshot.header.syncEpoch
      && normalizeTag(String(row.payload.name)) === normalizeTag(name));
  }

  // Restored from the previously delivered v40 bundle (offline Tag write result).
  async function offlineAssignedTag(entryId: number, input: { facetId: number; name: string }): Promise<EntryTagAssignment | null> {
    try {
      const facet = (await loadOfflineLibrary())?.getEntry(entryId)?.sections
        .flatMap(section => section.facets).find(row => row.id === input.facetId);
      if (facet === undefined) return null;
      const normalized = normalizeTag(input.name);
      const tag = facet.tags.find(row => normalizeTag(row.name) === normalized);
      return tag === undefined ? null : {
        tagId: tag.id, name: tag.name, normalizedName: normalizeTag(tag.name), facetId: facet.id,
      };
    } catch { return null; }
  }

  async function enqueueEntryTags(
    entryId: number,
    mutate: (tags: EntryTagsOperation['payload']['tags'], snapshot: SyncSnapshot) => EntryTagsOperation['payload']['tags'],
    transportError?: unknown,
  ): Promise<void> {
    if (transportError !== undefined && !isOfflineTransportError(transportError)) throw transportError;
    if (!hasOutbox(store)) throw transportError ?? new Error('Offline Entry Tag storage is unavailable');
    if (await store.readMeta(ENTRY_TAGS_CAPABILITY_KEY) !== '1') throw new Error('This offline copy has not enabled offline Entry Tag editing; update it while online');
    const active = await readActiveSnapshot(store);
    const original = active?.snapshot.payload.entries.find(row => row.id === entryId);
    if (!active || original?.syncUid === undefined || original.syncVersion === undefined) throw new Error('Offline Entry Tag editing requires a server-synced Entry');
    let operations = await store.list();
    if (operations.some(row => row.entityUid.toLowerCase() === original.syncUid!.toLowerCase() && row.status !== 'pending')) throw new Error('Entry Tag editing is blocked');
    let projected = snapshotWithOverlays(active.snapshot, operations);
    const currentTags = projected.payload.entryTags.filter(row => row.entryId === entryId).map(assignment => {
      const tag = projected.payload.tags.find(row => row.id === assignment.tagId);
      if (!tag) throw new Error('An assigned Entry Tag is missing from the offline catalog');
      return { name: tag.name, facetId: assignment.facetId };
    }).sort((a, b) => normalizeTag(a.name).localeCompare(normalizeTag(b.name)));
    const desired = mutate(currentTags, projected).map(tag => ({ ...serializableTag(tag), ...(tag.facetId === undefined ? {} : { facetId: reconciledFacetId(tag.facetId, projected, operations) }), name: tag.name.normalize('NFKC').trim().replace(/\s+/gu, ' ') }))
      .sort((a, b) => normalizeTag(a.name).localeCompare(normalizeTag(b.name)));
    if (new Set(desired.map(tag => normalizeTag(tag.name))).size !== desired.length) throw new Error('An Entry Tag can only be assigned to one Facet');
    for (const tag of desired) {
      const facet = projected.payload.tagGroups.find(row => row.id === tag.facetId);
      if (!tag.name || facet?.groupKind !== 'facet' || facet.entryType !== original.type) throw new Error('The selected Facet is not available for this Entry');
    }
    if (JSON.stringify(currentTags) === JSON.stringify(desired)) return;
    for (const tag of desired) {
      if (!projected.payload.tags.some(row => normalizeTag(row.name) === normalizeTag(tag.name))) {
        tag.name = await ensureOfflineEntryTag(active.snapshot, operations, tag.name);
        operations = await store.list(); projected = snapshotWithOverlays(active.snapshot, operations);
      }
    }
    const base = stableTagValues(currentTags, projected, operations, active.snapshot);
    const target = stableTagValues(desired, projected, operations, active.snapshot);
    const version = original.syncVersion + parsedEntryOperations(operations)
      .filter(row => row.entityKind === 'entry' && row.entityUid.toLowerCase() === original.syncUid!.toLowerCase())
      .reduce((count, row) => count + entryVersionDelta(row), 0);
    const operation = createPendingSyncOperation({ clientId, libraryId: active.snapshot.header.libraryId, syncEpoch: active.snapshot.header.syncEpoch,
      entityKind: 'entry', entityUid: original.syncUid, operationKind: 'entry.tags.set', baseVersion: version,
      baseValues: { tags: base.map(serializableTag) }, payload: { tags: target.map(serializableTag), ...tagCreationDependencies([...base, ...target], operations, active.snapshot) } }, { randomUUID });
    const normalized = { ...operation, ...transportOperation(operation) } as PendingSyncOperation;
    await enqueueDurably(normalized); setReplayStateFromOperations([...operations, normalized]); invalidateOfflineLibrary(); setMode('offline');
  }

  async function enqueueEntryRating(
    entryId: number,
    slotId: number,
    desiredStars: number | null,
    transportError?: unknown,
  ): Promise<RatingRow> {
    if (transportError !== undefined && !isOfflineTransportError(transportError)) throw transportError;
    if (!hasOutbox(store)) throw transportError ?? new Error('Offline rating storage is unavailable');
    if (await store.readMeta(ENTRY_RATING_CAPABILITY_KEY) !== '1') {
      throw new Error('This offline copy has not enabled offline Entry ratings; update it while online');
    }
    const active = await readActiveSnapshot(store);
    const operations = await store.list();
    // As with View later: a queued create's rating must resolve through the
    // projection so the op names the minted uid and chains after the create.
    const original = active === null ? undefined : snapshotWithOverlays(active.snapshot, operations).payload.entries.find((entry) => entry.id === entryId);
    if (active === null || original?.syncUid === undefined || original.syncVersion === undefined) {
      throw transportError ?? new Error('Entry is unavailable in the offline copy');
    }
    const parsed = parsedEntryOperations(operations);
    const projectedBefore = snapshotWithOverlays(active.snapshot, operations);
    const slot = projectedBefore.payload.ratingSlots.find((candidate) => (
      candidate.id === slotId
      && candidate.subjectKind === 'entry'
      && candidate.entryType === original.type
    ));
    if (slot?.syncUid === undefined) {
      throw new Error('Rating slot is unavailable in this offline copy; update it while online');
    }

    const currentStars = projectedBefore.payload.entryRatingValues.find((value) => (
      value.entryId === entryId && value.slotId === slotId
    ))?.stars ?? null;
    if (currentStars === desiredStars) {
      return { slotId, name: slot.name, stars: desiredStars };
    }
    const versionAdvances = parsed
      .filter((operation) => bulkTouchesEntry(operation, original.syncUid))
      .reduce((total, operation) => total + entryServerAdvances(operation), 0);
    const operation = createPendingSyncOperation({
      clientId,
      libraryId: active.snapshot.header.libraryId,
      syncEpoch: active.snapshot.header.syncEpoch,
      entityKind: 'entry',
      entityUid: original.syncUid,
      operationKind: 'entry.rating.set',
      baseVersion: original.syncVersion + versionAdvances,
      baseValues: { slotUid: slot.syncUid, stars: currentStars },
      payload: { slotUid: slot.syncUid, stars: desiredStars },
    }, { randomUUID });
    const normalized = {
      ...operation,
      ...transportOperation(operation),
    } as PendingSyncOperation;
    await enqueueDurably(normalized);
    const pending = [...operations, normalized];
    setReplayStateFromOperations(pending);
    invalidateOfflineLibrary();
    if (transportError !== undefined) setMode('offline');
    return { slotId, name: slot.name, stars: desiredStars };
  }

  async function enqueueEntryContents(
    entryId: number,
    mutate: (contents: SyncSnapshot['payload']['entryContents']) => SyncSnapshot['payload']['entryContents'],
    transportError?: unknown,
  ): Promise<SyncSnapshot['payload']['entryContents']> {
    if (transportError !== undefined && !isOfflineTransportError(transportError)) throw transportError;
    if (!hasOutbox(store)) throw transportError ?? new Error('Offline Entry Content storage is unavailable');
    if (await store.readMeta(ENTRY_CONTENTS_CAPABILITY_KEY) !== '1') {
      throw new Error('This offline copy has not enabled offline Entry Content editing; update it while online');
    }
    const active = await readActiveSnapshot(store);
    const original = active?.snapshot.payload.entries.find((entry) => entry.id === entryId);
    if (active === null || original?.syncUid === undefined || original.syncVersion === undefined) {
      throw transportError ?? new Error('Entry is unavailable in the offline copy');
    }
    const operations = await store.list();
    const parsed = parsedEntryOperations(operations);
    const before = snapshotWithOverlays(active.snapshot, operations).payload.entryContents
      .filter((content) => content.entryId === entryId)
      .sort(compareContentRows);
    if (before.some((content) => content.syncUid === undefined)) {
      throw new Error('Refresh this offline copy before editing Entry Content; stable Content identities are missing');
    }
    const desired = mutate(before).sort(compareContentRows);
    const toValue = (content: SyncSnapshot['payload']['entryContents'][number]) => ({
      syncUid: content.syncUid!,
      contentType: content.contentType,
      content: content.content,
      sortOrder: content.sortOrder,
    });
    const baseContents = before.map(toValue);
    const desiredContents = desired.map(toValue);
    if (JSON.stringify(baseContents) === JSON.stringify(desiredContents)) return before;

    const versionAdvances = parsed
      .filter((operation) => bulkTouchesEntry(operation, original.syncUid))
      .reduce((total, operation) => total + entryVersionDelta(operation), 0);
    const operation = createPendingSyncOperation({
      clientId,
      libraryId: active.snapshot.header.libraryId,
      syncEpoch: active.snapshot.header.syncEpoch,
      entityKind: 'entry',
      entityUid: original.syncUid,
      operationKind: 'entry.contents.set',
      baseVersion: original.syncVersion + versionAdvances,
      baseValues: { contents: baseContents },
      payload: { contents: desiredContents },
    }, { randomUUID });
    const normalized = { ...operation, ...transportOperation(operation) } as PendingSyncOperation;
    await enqueueDurably(normalized);
    const pending = [...operations, normalized];
    setReplayStateFromOperations(pending);
    invalidateOfflineLibrary();
    setMode('offline');
    return snapshotWithOverlays(active.snapshot, pending).payload.entryContents
      .filter((content) => content.entryId === entryId)
      .sort(compareContentRows);
  }

  /**
   * A queued Entry's Content cannot ride the ordinary versioned path: it has no
   * server row yet, so edits go through the same desired-set command the
   * dedicated pending Content editor uses.
   */
  async function enqueuePendingContentSet(
    entryId: number,
    mutate: (contents: SyncSnapshot['payload']['entryContents']) => SyncSnapshot['payload']['entryContents'],
  ): Promise<SyncSnapshot['payload']['entryContents']> {
    const localKey = await pendingEntryLocalKey(entryId);
    if (localKey === null) throw new Error('The pending Entry is not available in the offline copy');
    const active = await readActiveSnapshot(store);
    const rows = (active ? snapshotWithOverlays(active.snapshot, await listOperations()).payload.entryContents : [])
      .filter(row => row.entryId === entryId);
    await enqueueOfflinePendingEntryContents(localKey,
      mutate(rows).map(row => ({ syncUid: row.syncUid!, contentType: row.contentType, content: row.content, sortOrder: row.sortOrder })));
    invalidateOfflineLibrary();
    const refreshed = await readActiveSnapshot(store);
    return (refreshed ? snapshotWithOverlays(refreshed.snapshot, await listOperations()).payload.entryContents : [])
      .filter(row => row.entryId === entryId);
  }

  async function getProjectedContent(contentId: number): Promise<
    SyncSnapshot['payload']['entryContents'][number] | null
  > {    const active = await readActiveSnapshot(store);
    if (active === null) return null;
    const operations = await listOperations();
    return snapshotWithOverlays(active.snapshot, operations).payload.entryContents
      .find((content) => content.id === contentId) ?? null;
  }

  function toEntryContentRecord(content: SyncSnapshot['payload']['entryContents'][number]):
    ReturnType<typeof entryContentRecordSchema.parse> {
    return {
      id: content.id,
      entryId: content.entryId,
      contentType: content.contentType,
      content: content.content,
      sortOrder: content.sortOrder,
    };
  }

  async function hasQueuedEntryContents(entryId: number): Promise<boolean> {
    if (!hasOutbox(store)) return false;
    const active = await readActiveSnapshot(store);
    const entryUid = active?.snapshot.payload.entries.find((entry) => entry.id === entryId)?.syncUid;
    if (entryUid === undefined) return false;
    return (await store.list()).some((stored) => {
      try {
        const operation = transportOperation(stored);
        return operation.entityUid === entryUid && operation.operationKind === 'entry.contents.set';
      } catch {
        return false;
      }
    });
  }

  async function enqueueOfflineEntryCreate(
    input: OfflineEntryCreateRequest,
    transportError?: unknown,
  ): Promise<{ localKey: string }> {
    if (transportError !== undefined && !isOfflineTransportError(transportError)) throw transportError;
    if (!hasMediaOutbox(store)) throw new Error('Offline create storage is unavailable');
    const active = await readActiveSnapshot(store);
    if (active === null) throw new Error('Entry creation is not available under offline without a verified copy');
    const preset = input.presetCreateOperation !== undefined && input.presetCreateOperation.operationKind === 'entry.create'
      ? input.presetCreateOperation : undefined;
    if (preset !== undefined && (preset.libraryId !== active.snapshot.header.libraryId || preset.syncEpoch !== active.snapshot.header.syncEpoch)) {
      throw new Error('This offline copy belongs to a different library revision; refresh it while online');
    }
    if (await store.readMeta(ENTRY_CREATE_CAPABILITY_KEY) !== '1') {
      throw new Error('Entry creation is not available under offline; update this copy while online');
    }
    if (((input.contents?.length ?? 0) > 0 || (preset !== undefined && (preset.payload.contents?.length ?? 0) > 0))
      && await store.readMeta(ENTRY_INITIAL_CONTENTS_CAPABILITY_KEY) !== '1') {
      throw new Error('Initial Content on an offline Entry is not supported by this server; update the offline copy while online');
    }
    const title = (preset === undefined ? input.title : preset.payload.title).trim();
    const type = (preset === undefined ? input.type : preset.payload.type).trim();
    if (title.length === 0 || type.length === 0) throw new Error('Title and Gallery are required');
    if (!active.snapshot.payload.entries.some((entry) => entry.type === type)
      && (await store.readMeta('capability.offlineEntryNewType') !== '1'
        || await store.readMeta('capability.offlineMutations') !== '1')) {
      throw new Error('New Gallery creation is not available under offline; update this copy while online');
    }
    const previews = input.previewFiles ?? (input.previewFile === null ? [] : [input.previewFile]);
    if (previews.length > 32) throw new Error('Offline Entries can stage at most 32 previews');
    if (previews.length > 1 && await store.readMeta(MEDIA_MULTIPLE_PREVIEWS_CAPABILITY_KEY) !== '1') {
      throw new Error('Multiple previews are not supported by this desktop server; keep this draft and update the offline copy');
    }
    const files = [
      ...(input.coverFile === null ? [] : [{ kind: 'cover' as const, ordinal: 0, file: input.coverFile }]),
      ...previews.map((file, ordinal) => ({ kind: 'preview' as const, ordinal, file })),
    ];
    if (files.length > 0 && await store.readMeta(MEDIA_UPLOAD_CAPABILITY_KEY) !== '1') {
      throw new Error('This offline copy has not enabled staged media upload; update it while online');
    }
    const requiredBytes = files.reduce((total, { file }) => total + file.size, 0);
    try {
      const estimate = await globalThis.navigator?.storage?.estimate();
      if (estimate?.quota !== undefined && estimate.usage !== undefined
        && estimate.quota - estimate.usage < Math.ceil(requiredBytes * 1.1)) {
        throw new Error('Not enough browser storage to stage these offline images');
      }
    } catch (cause) {
      if (cause instanceof Error && cause.message.startsWith('Not enough browser storage')) throw cause;
      // Storage estimation is advisory and is absent on some PWA engines. The
      // multi-store IndexedDB transaction remains the durability boundary.
    }
    const operations = await store.list();
    const ratings = preset === undefined ? await (async () => {
    const parsed = parsedEntryOperations(operations);
    const projected = snapshotWithOverlays(active.snapshot, operations);
    const useStableRatingUids = await store.readMeta(RATING_LAYOUT_CAPABILITY_KEY) === '1';
    const pendingRatingSlotUids = new Set(parsed.flatMap((operation) => newlyCreatedRatingSlotUids(operation)));
    return input.ratings.map((rating) => {
      const slot = projected.payload.ratingSlots.find((candidate) => (
        candidate.id === rating.slotId && candidate.subjectKind === 'entry' && candidate.entryType === type
      ));
      if (slot === undefined) throw new Error('Rating slot is unavailable in the offline copy');
      if (useStableRatingUids) {
        if (slot.syncUid === undefined) {
          throw new Error('Refresh this offline copy before creating a rated Entry; stable rating slot identity is missing');
        }
        return { slotUid: slot.syncUid, stars: rating.stars };
      }
      if (slot.syncUid !== undefined && pendingRatingSlotUids.has(slot.syncUid)) {
        throw new Error('The server does not currently support offline rating-slot creation');
      }
      return { slotId: rating.slotId, stars: rating.stars };
    });
    })() : preset.payload.ratings.map(rating => rating.slotUid === undefined
      ? { slotId: rating.slotId!, stars: rating.stars } : { slotUid: rating.slotUid, stars: rating.stars });
    const partitionScopeUid = preset===undefined && active.snapshot.payload.galleryPartitionScopes!==undefined
      && !active.snapshot.payload.galleryPartitionScopes.some(row=>row.entryType===type)
      && !operations.some(row=>row.operationKind==='entry.create' && row.payload.type===type)
      && await store.readMeta('capability.offlineGalleryPartitionOrigins')==='1' ? randomUUID() : undefined;
    const entityUid = preset === undefined ? input.syncUid ?? randomUUID() : preset.entityUid;
    const operation: PendingSyncOperation = preset === undefined ? createPendingSyncOperation({
      clientId,
      libraryId: active.snapshot.header.libraryId,
      syncEpoch: active.snapshot.header.syncEpoch,
      entityKind: 'entry',
      entityUid,
      operationKind: 'entry.create',
      baseVersion: 0,
      baseValues: {},
      payload: {
        title,
        type,
        ...(partitionScopeUid===undefined ? {} : {partitionScopeUid}),
        uploadDate: input.uploadDate,
        pageCount: input.pageCount,
        ...(input.durationSeconds !== undefined ? { durationSeconds: input.durationSeconds } : {}),
        ratings: ratings,
        viewLater: input.viewLater,
        ...(input.contents === undefined ? {} : { contents: input.contents.map((row, sortOrder) => ({
          syncUid: randomUUID(), contentType: row.contentType.trim(), content: row.content.trim(), sortOrder,
        })) }),
      },
    }, { randomUUID }) : {
      clientId: preset.clientId, libraryId: preset.libraryId, syncEpoch: preset.syncEpoch,
      entityKind: 'entry', entityUid: preset.entityUid, operationKind: 'entry.create',
      baseVersion: 0, baseValues: {}, opId: preset.opId, clientCreatedAt: preset.clientCreatedAt,
      payload: {
        title: preset.payload.title, type: preset.payload.type,
        uploadDate: preset.payload.uploadDate, pageCount: preset.payload.pageCount,
        ...(preset.payload.durationSeconds !== undefined ? { durationSeconds: preset.payload.durationSeconds } : {}),
        ratings, viewLater: preset.payload.viewLater,
        ...(preset.payload.contents === undefined ? {} : { contents: preset.payload.contents.map(row => ({
          syncUid: row.syncUid, contentType: row.contentType, content: row.content, sortOrder: row.sortOrder,
        })) }),
      },
      status: 'pending', lastAttemptAt: null, lastError: null,
    };
    const normalized = {
      ...operation,
      ...transportOperation(operation),
    } as PendingSyncOperation;
    const media: StagedMediaUpload[] = [];
    for (const { kind, ordinal, file } of files) {
      if (!ALLOWED_MEDIA_TYPES.has(file.type as StagedMediaUpload['mimeType'])) {
        throw new Error(`Unsupported offline image type: ${file.type || 'unknown'}`);
      }
      if (file.size <= 0 || file.size > MAX_STAGED_MEDIA_BYTES) {
        throw new Error('Offline images must be between 1 byte and 20 MB');
      }
      media.push({
        uploadId: randomUUID(),
        libraryId: normalized.libraryId,
        syncEpoch: normalized.syncEpoch,
        entryUid: entityUid,
        kind,
        ordinal,
        mimeType: file.type as StagedMediaUpload['mimeType'],
        byteLength: file.size,
        sha256: await sha256Hex(file),
        blob: file,
        status: 'pending',
        lastAttemptAt: null,
        lastError: null,
      });
    }
    if ((await missingForegroundMutationCapabilities(transportOperation(normalized), key => store.readMeta(key))).length) throw new Error('Entry creation is not available under offline: required capability unavailable');
    if(store.editLocalFinalState)await store.editLocalFinalState({kind:'create',operation:normalized,media});
    else await store.enqueueEntryCreate(normalized, media);
    // Native is a retry mirror, never the commit authority. Failure cannot invite resubmission.
    try { await options.nativeTransfers?.handoff(); } catch { /* foreground exact retry remains available */ }
    // The Outbox+media transaction is the commit boundary. A later status read
    // must never turn a durable create into a reported failure that invites a
    // second submit with a new identity.
    invalidateOfflineLibrary();
    setMode('offline');
    try {
      await setReplayStateFromStore();
    } catch (cause) {
      setReplayStateFromOperations([...operations, normalized]);
      if (options.state !== undefined) {
        options.state.lastReplayError = `Offline Entry saved, but pending status could not be refreshed: ${cause instanceof Error ? cause.message : String(cause)}`;
      }
    }
    return { localKey: `local:${entityUid}` };
  }

  function pendingContentValues(parent: SyncReplayRequest, snapshot: SyncSnapshot, operations: PendingSyncOperation[]): PendingOfflineEntryContentValue[] {
    if (parent.operationKind !== 'entry.create') throw new Error('Invalid pending create');
    const owner = snapshot.payload.entries.find(row => row.syncUid === parent.entityUid);
    let contents: PendingOfflineEntryContentValue[] = owner
      ? snapshot.payload.entryContents.filter(row => row.entryId === owner.id).map(({syncUid, contentType, content, sortOrder}) => ({syncUid: syncUid!, contentType, content, sortOrder}))
      : (parent.payload.contents ?? []).map((row, sortOrder) => ({...row, sortOrder}));
    for (const row of operations) {
      if (row.entityKind !== 'entry' || row.entityUid !== parent.entityUid || row.clientId !== parent.clientId
        || row.libraryId !== parent.libraryId || row.syncEpoch !== parent.syncEpoch || row.payload.parentCreateOpId !== parent.opId) continue;
      const op = transportOperation(row);
      if (op.operationKind === 'entry.contents.set') contents = op.payload.contents.map(row => ({...row}));
      if (op.operationKind === 'entry.content.append' && !contents.some(row => row.syncUid === op.payload.content.syncUid)) {
        contents.push({...op.payload.content, sortOrder: Math.max(-1, ...contents.map(row => row.sortOrder)) + 1});
      }
    }
    return contents.sort((a,b) => a.sortOrder-b.sortOrder || a.syncUid.localeCompare(b.syncUid));
  }

  async function pendingContentContext(localKey: string) {
    if (!hasOutbox(store)) throw new Error('Offline Content storage is unavailable');
    if (await store.readMeta('capability.offlinePendingEntryContents') !== '1') throw new Error('Pending Entry Contents are not supported');
    if (!/^local:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(localKey)) throw new Error('A pending local Entry key is required');
    const active = await readActiveSnapshot(store);
    if (!active) throw new Error('Download an offline copy first');
    const operations = await store.list();
    const parent = operations.find(row => row.entityKind === 'entry' && row.operationKind === 'entry.create'
      && row.entityUid.toLowerCase() === localKey.slice(6).toLowerCase() && row.clientId === clientId
      && row.libraryId === active.snapshot.header.libraryId && row.syncEpoch === active.snapshot.header.syncEpoch);
    if (!parent) throw new Error('Pending local Entry was not found');
    if (operations.some(row => row.entityKind === 'entry' && row.entityUid === parent.entityUid && row.clientId === clientId
      && row.libraryId === parent.libraryId && row.syncEpoch === parent.syncEpoch && row.status !== 'pending')) throw new Error('Pending Entry is blocked');
    return {parent, operations, contents: pendingContentValues(transportOperation(parent), active.snapshot, operations)};
  }

  async function getPendingOfflineEntryContentOptions(localKey: string) {
    const context = await pendingContentContext(localKey);
    return {contents: context.contents};
  }

  async function enqueueOfflinePendingEntryContents(localKey: string, desired: PendingOfflineEntryContentValue[]): Promise<void> {
    const context = await pendingContentContext(localKey);
    if (!hasOutbox(store)) throw new Error('Offline Content storage is unavailable');
    const contents = desired.map(row => ({...row, syncUid: row.syncUid.toLowerCase()}))
      .sort((a,b) => a.sortOrder-b.sortOrder || a.syncUid.localeCompare(b.syncUid));
    if (contents.some(row => !context.contents.some(base => base.syncUid.toLowerCase() === row.syncUid))) throw new Error('Select an existing pending Content');
    if (new Set(contents.map(row => row.syncUid)).size !== contents.length) throw new Error('Duplicate Content');
    if (JSON.stringify(contents) === JSON.stringify(context.contents)) return;
    const operation = createPendingSyncOperation({clientId, libraryId: context.parent.libraryId, syncEpoch: context.parent.syncEpoch,
      entityKind: 'entry', entityUid: context.parent.entityUid, operationKind: 'entry.contents.set', baseVersion: 0,
      baseValues: {contents: context.contents.map(row => ({...row}))}, payload: {parentCreateOpId: context.parent.opId, contents}}, {randomUUID});
    const normalized = {...operation, ...transportOperation(operation)} as PendingSyncOperation;
    await enqueueDurably(normalized);
    invalidateOfflineLibrary(); setMode('offline');
    try { await setReplayStateFromStore(); } catch (cause) {
      setReplayStateFromOperations([...context.operations, normalized]);
      if (options.state) options.state.lastReplayError = `Pending Contents saved, but status could not be refreshed: ${String(cause)}`;
    }
  }

  async function enqueueOfflinePendingEntryContent(
    localKey: string, row: { contentType: string; content: string },
  ): Promise<void> {
    if (!hasOutbox(store)) throw new Error('Offline Content storage is unavailable');
    if (await store.readMeta(PENDING_ENTRY_CONTENT_APPEND_CAPABILITY_KEY) !== '1') {
      throw new Error('Offline pending Entry Content append is not supported by this server');
    }
    const active = await readActiveSnapshot(store);
    if (active === null) throw new Error('Download an offline copy before appending Content');
    if (!/^local:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(localKey)) {
      throw new Error('A pending local Entry key is required');
    }
    const entityUid = localKey.slice(6);
    const operations = await store.list();
    const create = operations.find((stored) => stored.operationKind === 'entry.create'
      && stored.entityUid === entityUid && stored.clientId === clientId
      && stored.libraryId === active.snapshot.header.libraryId
      && stored.syncEpoch === active.snapshot.header.syncEpoch);
    if (create === undefined) throw new Error('Pending local Entry was not found in this offline copy');
    if (create.status !== 'pending') throw new Error('Pending Entry create is blocked');
    if (transportOperation(create).operationKind !== 'entry.create') throw new Error('Invalid pending Entry create');
    if (operations.some((candidate) => candidate.entityUid === entityUid
      && candidate.clientId === clientId && candidate.libraryId === create.libraryId
      && candidate.syncEpoch === create.syncEpoch && candidate.status !== 'pending')) {
      throw new Error('Pending Entry Content append is blocked by an earlier failure');
    }
    const operation = createPendingSyncOperation({
      clientId, libraryId: create.libraryId, syncEpoch: create.syncEpoch,
      entityKind: 'entry', entityUid, operationKind: 'entry.content.append',
      baseVersion: 0, baseValues: {},
      payload: { parentCreateOpId: create.opId, content: {
        syncUid: randomUUID(), contentType: row.contentType.trim(), content: row.content.trim(),
      } },
    }, { randomUUID });
    await enqueueDurably({ ...operation, ...transportOperation(operation) } as PendingSyncOperation);
    await setReplayStateFromStore();
    invalidateOfflineLibrary();
    setMode('offline');
  }

  function pendingOwnerSnapshotTags(snapshot: SyncSnapshot, entityUid: string): PendingOfflineEntryTagValue[] {
    const owner = snapshot.payload.entries.find(entry => entry.syncUid === entityUid);
    if (!owner) return [];
    return snapshot.payload.entryTags.filter(row => row.entryId === owner.id).flatMap(row => {
      const tag = snapshot.payload.tags.find(candidate => candidate.id === row.tagId);
      return tag ? [{ name: tag.name, facetId: row.facetId }] : [];
    }).sort((a, b) => normalizeTag(a.name).localeCompare(normalizeTag(b.name)));
  }

  async function pendingTagContext(localKey: string) {
    if (!hasOutbox(store)) throw new Error('Offline Tag storage is unavailable');
    if (await store.readMeta(PENDING_ENTRY_TAGS_CAPABILITY_KEY) !== '1') {
      throw new Error('Offline pending Entry Tags are not supported by this server');
    }
    if (!/^local:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(localKey)) {
      throw new Error('A pending local Entry key is required');
    }
    const active = await readActiveSnapshot(store);
    if (!active) throw new Error('Download an offline copy before editing Tags');
    const operations = await store.list();
    const parent = operations.find(row => row.operationKind === 'entry.create'
      && row.entityUid === localKey.slice(6) && row.clientId === clientId
      && row.libraryId === active.snapshot.header.libraryId && row.syncEpoch === active.snapshot.header.syncEpoch);
    if (!parent) throw new Error('Pending local Entry was not found');
    const create = transportOperation(parent);
    if (create.operationKind !== 'entry.create') throw new Error('Invalid pending create');
    const siblings = operations.filter(row => row.entityUid === parent.entityUid
      && row.clientId === clientId && row.libraryId === parent.libraryId && row.syncEpoch === parent.syncEpoch);
    if (siblings.some(row => row.status !== 'pending')) throw new Error('Pending Entry is blocked');
    const projected = snapshotWithOverlays(active.snapshot, operations);
    const facets = projected.payload.tagGroups.filter(row => row.groupKind === 'facet'
      && row.entryType === create.payload.type && projected.payload.tagGroups.some(section =>
        section.id === row.parentId && section.groupKind === 'section' && section.entryType === create.payload.type));
    // A type-wide layout/template can move these assignments after the last
    // tags.set. Freeze the state the editor actually sees, keeping originals
    // immutable and expressing rebuilt Facets by their current stable uid.
    const tags = pendingOwnerSnapshotTags(projected, parent.entityUid);
    const transportTags = stableTagValues(tags, projected, operations, active.snapshot);
    return { operations, parent, facets, snapshot: projected, raw: active.snapshot, transportTags,
      tags };
  }

  async function getPendingOfflineEntryTagOptions(localKey: string): Promise<PendingOfflineEntryTagOptions> {
    const context = await pendingTagContext(localKey);
    return { ...(await store.readMeta('capability.offlineEntryFacetCreate') === '1' && context.snapshot.header.sqliteSchemaVersion >= 34 ? {
      canCreateFacet: true,
      sections: context.snapshot.payload.tagGroups.filter(row => row.groupKind === 'section' && row.entryType === context.parent.payload.type && row.syncUid !== undefined).map(row => ({ id: row.id, name: row.name })),
    } : {}), ...(await store.readMeta(ENTRY_TAG_VOCABULARY_CAPABILITY_KEY) === '1' && await store.readMeta('capability.offlinePendingEntryTagCreation') === '1' && context.snapshot.header.sqliteSchemaVersion >= 34 ? { canCreateTag: true } : {}), facets: context.facets.map(({ id, name, parentId }) => ({ id,
      name: name.trim() ? name : context.snapshot.payload.tagGroups.find(section => section.id === parentId)?.name ?? '' })),
      tags: context.tags.map(row => ({ ...row })),
      availableTags: context.snapshot.payload.tags.map(({ id, name }) => ({ id, name })) };
  }

  async function enqueueOfflineFacet(input: { sectionId: number; name: string }): Promise<void> {
    if (!hasOutbox(store) || await store.readMeta('capability.offlineEntryFacetCreate') !== '1') throw new Error('Offline new Facets are not supported; update the offline copy while online');
    const active = await readActiveSnapshot(store);
    if (!active || active.snapshot.header.sqliteSchemaVersion < 34) throw new Error('Download an updated offline copy before creating a Facet');
    // A Section queued inside a layout original exists only in the projected
    // state; its minted syncUid is stable, so the Facet can hang off it.
    const projectedGroups = snapshotWithOverlays(active.snapshot, await store.list()).payload.tagGroups;
    const section = projectedGroups.find(row => row.id === input.sectionId && row.groupKind === 'section');
    const layout = active.snapshot.payload.entryTagLayouts?.find(row => row.entryType === section?.entryType)
      ?? (section === undefined ? undefined : { entryType: section.entryType, syncUid: '', syncVersion: 1 });
    if (!section?.syncUid || !layout) throw new Error('Save this Section online and update the offline copy before creating a Facet');
    const name = input.name.trim();
    if (!name) throw new Error('Facet name cannot be empty');
    const operations = await store.list();
    const existing = snapshotWithOverlays(active.snapshot, operations).payload.tagGroups.find(row => row.parentId === section.id && row.groupKind === 'facet' && row.name === name);
    if (existing) return;
    const operation = createPendingSyncOperation({ clientId, libraryId: active.snapshot.header.libraryId, syncEpoch: active.snapshot.header.syncEpoch,
      entityKind: 'entry_facet', entityUid: randomUUID(), operationKind: 'entry.facet.create', baseVersion: layout.syncVersion,
      baseValues: { entryType: section.entryType, sectionUid: section.syncUid }, payload: { entryType: section.entryType, sectionUid: section.syncUid, name } }, { randomUUID });
    const normalized = { ...operation, ...transportOperation(operation) } as PendingSyncOperation;
    await enqueueDurably(normalized); invalidateOfflineLibrary(); setMode('offline'); setReplayStateFromOperations([...operations, normalized]);
  }

  async function ensureOfflineEntryTag(snapshot: SyncSnapshot, operations: PendingSyncOperation[], name: string): Promise<string> {
    if (!hasOutbox(store) || await store.readMeta(ENTRY_TAG_VOCABULARY_CAPABILITY_KEY) !== '1') {
      throw new Error('Offline new Entry Tags are not supported; update the offline copy while online');
    }
    if (snapshot.header.sqliteSchemaVersion < 34) throw new Error('Offline new Tags are not supported by this saved copy');
    const cleaned = name.normalize('NFKC').trim().replace(/\s+/gu, ' ');
    if (!cleaned) throw new Error('Entry Tag name cannot be empty');
    const alias = snapshot.payload.taxonomyAliases?.find(row => row.vocabulary === 'entry'
      && row.normalizedAlias === normalizeTag(cleaned) && row.normalizedCanonical !== '');
    const canonical = alias?.canonicalName ?? cleaned;
    const existing = snapshotWithOverlays(snapshot, operations).payload.tags.find(row => normalizeTag(row.name) === normalizeTag(canonical));
    if (existing) return existing.name;
    const operation = createPendingSyncOperation({ clientId, libraryId: snapshot.header.libraryId,
      syncEpoch: snapshot.header.syncEpoch, entityKind: 'entry_tag', entityUid: randomUUID(),
      operationKind: 'entry.tag.create', baseVersion: 0, baseValues: {}, payload: { name: canonical } }, { randomUUID });
    await enqueueDurably({ ...operation, ...transportOperation(operation) } as PendingSyncOperation);
    invalidateOfflineLibrary(); setMode('offline');
    return canonical;
  }

  async function enqueueOfflinePendingEntryTagCreate(localKey: string, name: string, facetId: number): Promise<void> {
    const context = await pendingTagContext(localKey);
    facetId = reconciledFacetId(facetId, context.snapshot, context.operations);
    if (!context.facets.some(row => row.id === facetId)) throw new Error('Select an existing saved Facet');
    if (await store.readMeta('capability.offlinePendingEntryTagCreation') !== '1') throw new Error('Offline pending new Tags are not supported');
    const canonical = await ensureOfflineEntryTag(context.snapshot, context.operations, name);
    await enqueueOfflinePendingEntryTags(localKey, [...context.tags.filter(row => normalizeTag(row.name) !== normalizeTag(canonical)), { name: canonical, facetId }]);
  }

  async function enqueueOfflinePendingEntryTags(localKey: string, tags: PendingOfflineEntryTagValue[]): Promise<void> {
    const context = await pendingTagContext(localKey);
    if (!hasOutbox(store)) throw new Error('Offline Tag storage is unavailable');
    const desired = tags.map(tag => {
      tag = { ...tag, facetId: reconciledFacetId(tag.facetId, context.snapshot, context.operations) };
      const canonical = context.snapshot.payload.tags.find(row => normalizeTag(row.name) === normalizeTag(tag.name));
      if (!canonical) throw new Error('Select an existing saved Tag');
      if (!context.facets.some(row => row.id === tag.facetId)) throw new Error('Select a Facet of the same Entry type');
      return { name: canonical.name, facetId: tag.facetId };
    }).sort((a, b) => normalizeTag(a.name).localeCompare(normalizeTag(b.name)));
    if (new Set(desired.map(row => normalizeTag(row.name))).size !== desired.length) throw new Error('Duplicate Tag');
    if (JSON.stringify(desired) === JSON.stringify(context.tags)) return;
    const transportDesired = stableTagValues(desired, context.snapshot, context.operations, context.raw);
    const dependencies = tagCreationDependencies([...context.transportTags, ...transportDesired], context.operations, context.raw);
    const operation = createPendingSyncOperation({
      clientId, libraryId: context.parent.libraryId, syncEpoch: context.parent.syncEpoch,
      entityKind: 'entry', entityUid: context.parent.entityUid, operationKind: 'entry.tags.set',
      baseVersion: 0, baseValues: { tags: context.transportTags.map(serializableTag) },
      payload: { parentCreateOpId: context.parent.opId, tags: transportDesired.map(serializableTag), ...dependencies },
    }, { randomUUID });
    const normalized = { ...operation, ...transportOperation(operation) } as PendingSyncOperation;
    await enqueueDurably(normalized);
    invalidateOfflineLibrary();
    setMode('offline');
    try { await setReplayStateFromStore(); }
    catch (cause) {
      setReplayStateFromOperations([...context.operations, normalized]);
      if (options.state !== undefined) options.state.lastReplayError = `Pending Tags saved, but pending status could not be refreshed: ${cause instanceof Error ? cause.message : String(cause)}`;
    }
  }

  function pendingOwnerSnapshotAuthors(snapshot: SyncSnapshot, entityUid: string): string[] {
    const owner = snapshot.payload.entries.find(row => row.syncUid?.toLowerCase() === entityUid.toLowerCase());
    return owner ? snapshot.payload.entryProducers.filter(row => row.entryId === owner.id)
      .flatMap(row => snapshot.payload.producers.find(producer => producer.id === row.producerId)?.syncUid ?? [])
      .map(uid => uid.toLowerCase()).sort() : [];
  }

  async function producerCreationDependencies(snapshot: SyncSnapshot, operations: PendingSyncOperation[], uids: string[], ownerUid: string) {
    const sources = parsedEntryOperations(operations.filter(row => row.clientId === clientId && row.libraryId === snapshot.header.libraryId && row.syncEpoch === snapshot.header.syncEpoch));
    const dependencies = sources.flatMap(row => {
      const producerUid = row.operationKind === 'producer.create' ? row.entityUid : row.operationKind === 'entry.author.create-and-link' && row.entityUid !== ownerUid.toLowerCase() ? row.payload.producerUid : undefined;
      return producerUid && uids.map(uid=>uid.toLowerCase()).includes(producerUid) ? [{opId:row.opId,producerUid}] : [];
    });
    if (dependencies.length && await store.readMeta('capability.offlineCrossEntryPendingAuthors') !== '1') throw new Error('Cross-Entry pending Authors are not supported');
    if (dependencies.some(source => operations.find(row => row.opId === source.opId)?.status !== 'pending')) throw new Error('Pending Author source is blocked');
    return dependencies.length ? {producerCreates: dependencies.map(row => ({producerUid:row.producerUid,createOpId:row.opId}))} : {};
  }

  async function pendingAuthorContext(localKey: string) {
    if (!hasOutbox(store)) throw new Error('Offline Author storage is unavailable');
    if (await store.readMeta(PENDING_ENTRY_AUTHORS_CAPABILITY_KEY) !== '1') {
      throw new Error('Offline pending Entry Authors are not supported by this server');
    }
    if (!/^local:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(localKey)) {
      throw new Error('A pending local Entry key is required');
    }
    const active = await readActiveSnapshot(store);
    if (!active) throw new Error('Download an offline copy before editing Authors');
    const operations = await store.list();
    const parent = operations.find(row => row.operationKind === 'entry.create'
      && row.entityUid.toLowerCase() === localKey.slice(6).toLowerCase() && row.clientId === clientId
      && row.libraryId === active.snapshot.header.libraryId && row.syncEpoch === active.snapshot.header.syncEpoch);
    if (!parent) throw new Error('Pending local Entry was not found');
    const create = transportOperation(parent);
    if (create.operationKind !== 'entry.create') throw new Error('Invalid pending create');
    const siblings = operations.filter(row => row.entityUid === parent.entityUid && row.clientId === clientId
      && row.libraryId === parent.libraryId && row.syncEpoch === parent.syncEpoch);
    if (siblings.some(row => row.status !== 'pending')) throw new Error('Pending Entry is blocked');
    const authors = parsedEntryOperations(siblings).filter((row): row is EntryAuthorsOperation | EntryAuthorCreateOperation =>
      (row.operationKind === 'entry.authors.set' || row.operationKind === 'entry.author.create-and-link') && row.payload.parentCreateOpId === parent.opId);
    let producerUids = pendingOwnerSnapshotAuthors(active.snapshot, parent.entityUid);
    const available = active.snapshot.payload.producers.flatMap(row => row.syncUid && row.id > 0 ? [{producerUid: row.syncUid.toLowerCase(), name: row.name}] : []);
    for (const row of authors) {
      if (row.operationKind === 'entry.authors.set') producerUids = [...row.payload.producerUids];
      else {
        const author = {producerUid: row.payload.producerUid.toLowerCase(), name: row.payload.name};
        if (!available.some(value => value.producerUid === author.producerUid)) available.push(author);
        producerUids = [...new Set([...producerUids, author.producerUid])].sort();
      }
    }
    if (await store.readMeta('capability.offlineCrossEntryPendingAuthors') === '1') {
      for (const source of parsedEntryOperations(operations.filter(row => row.clientId === clientId && row.libraryId === parent.libraryId && row.syncEpoch === parent.syncEpoch && row.status === 'pending'))) {
        if (source.operationKind !== 'entry.author.create-and-link') continue;
        const author = {producerUid:source.payload.producerUid, name:source.payload.name};
        if (!available.some(row => row.producerUid === author.producerUid)) available.push(author);
      }
    }
    return { operations, parent, snapshot: active.snapshot, producerUids, available };
  }

  async function getPendingOfflineEntryAuthorOptions(localKey: string): Promise<PendingOfflineEntryAuthorOptions> {
    const context = await pendingAuthorContext(localKey);
    return { authors: context.available, ...(await store.readMeta('capability.offlinePendingEntryAuthorCreate') === '1' ? {canCreateAuthor: true} : {}) };
  }

  async function enqueueOfflinePendingEntryAuthorCreate(localKey: string, rawName: string) {
    const context = await pendingAuthorContext(localKey);
    if (!hasOutbox(store)) throw new Error('Offline Author storage is unavailable');
    if (await store.readMeta('capability.offlinePendingEntryAuthorCreate') !== '1') throw new Error('Pending Author creation is not supported');
    const name = rawName.normalize('NFKC').trim().replace(/\s+/gu, ' ');
    if (!normalizeTag(name)) throw new Error('Author name cannot be empty');
    if (resolveOfflineAuthorByName(context.snapshot, name) || context.available.some(row => normalizeTag(row.name) === normalizeTag(name))
      || normalizeTag(canonicalOfflineAuthorName(context.snapshot, name)) !== normalizeTag(name)) throw new Error('Author name or alias already exists; select explicitly');
    const author = {producerUid: randomUUID(), name};
    const operation = createPendingSyncOperation({clientId, libraryId: context.parent.libraryId, syncEpoch: context.parent.syncEpoch,
      entityKind: 'entry', entityUid: context.parent.entityUid, operationKind: 'entry.author.create-and-link', baseVersion: 0,
      baseValues: {producerUids: context.producerUids}, payload: {parentCreateOpId: context.parent.opId, ...author}}, {randomUUID});
    const normalized = {...operation, ...transportOperation(operation)} as PendingSyncOperation;
    await enqueueDurably(normalized);
    invalidateOfflineLibrary(); setMode('offline');
    try { await setReplayStateFromStore(); } catch (cause) {
      setReplayStateFromOperations([...context.operations, normalized]);
      if (options.state) options.state.lastReplayError = `Pending Author saved, but status could not be refreshed: ${String(cause)}`;
    }
    return author;
  }

  async function enqueueOfflinePendingEntryAuthors(localKey: string, producerUids: string[]): Promise<void> {
    const context = await pendingAuthorContext(localKey);
    if (!hasOutbox(store)) throw new Error('Offline Author storage is unavailable');
    const desired = producerUids.map(uid => {
      const producer = context.available.find(row => row.producerUid === uid.toLowerCase());
      if (!producer) throw new Error('Select an existing saved Author');
      return producer.producerUid;
    }).sort();
    if (new Set(desired).size !== desired.length) throw new Error('Duplicate Author');
    if (JSON.stringify(desired) === JSON.stringify([...context.producerUids].sort())) return;
    const operation = createPendingSyncOperation({ clientId, libraryId: context.parent.libraryId,
      syncEpoch: context.parent.syncEpoch, entityKind: 'entry', entityUid: context.parent.entityUid,
      operationKind: 'entry.authors.set', baseVersion: 0, baseValues: { producerUids: context.producerUids },
      payload: { parentCreateOpId: context.parent.opId, producerUids: desired, ...await producerCreationDependencies(context.snapshot, context.operations, [...context.producerUids,...desired], context.parent.entityUid) },
    }, { randomUUID });
    const normalized = { ...operation, ...transportOperation(operation) } as PendingSyncOperation;
    await enqueueDurably(normalized);
    invalidateOfflineLibrary();
    setMode('offline');
    try { await setReplayStateFromStore(); }
    catch (cause) {
      setReplayStateFromOperations([...context.operations, normalized]);
      if (options.state !== undefined) options.state.lastReplayError = `Pending Authors saved, but pending status could not be refreshed: ${cause instanceof Error ? cause.message : String(cause)}`;
    }
  }

  function pendingMetadataValues(parent: SyncReplayRequest, snapshot: SyncSnapshot, operations: PendingSyncOperation[]) {
    if (parent.operationKind !== 'entry.create') throw new Error('Invalid pending create');
    const owner = snapshot.payload.entries.find(row => row.syncUid === parent.entityUid);
    const values = { title: owner?.title ?? parent.payload.title,
      uploadDate: owner ? owner.uploadDate : parent.payload.uploadDate,
      pageCount: owner ? owner.pageCount : parent.payload.pageCount,
      ...(owner?.durationSeconds !== undefined ? { durationSeconds: owner.durationSeconds } : parent.payload.durationSeconds !== undefined ? { durationSeconds: parent.payload.durationSeconds } : {}),
    };
    for (const row of operations) {
      if (row.clientId !== parent.clientId || row.libraryId !== parent.libraryId || row.syncEpoch !== parent.syncEpoch
        || row.entityKind !== 'entry' || row.entityUid !== parent.entityUid) continue;
      const op = transportOperation(row);
      if (op.operationKind === 'entry.update' && op.payload.parentCreateOpId === parent.opId) {
        for (const key of ['title', 'uploadDate', 'pageCount', 'durationSeconds'] as const) {
          if (Object.hasOwn(op.payload, key)) Object.assign(values, { [key]: op.payload[key] });
        }
      }
    }
    return values;
  }

  async function enqueueOfflinePendingEntryMetadata(localKey: string,
    values: { title: string; uploadDate: string | null; pageCount: number | null; durationSeconds?: number | null }): Promise<void> {
    if (!hasOutbox(store)) throw new Error('Offline metadata storage is unavailable');
    if (await store.readMeta('capability.offlinePendingEntryMetadata') !== '1') throw new Error('Pending Entry metadata is not supported');
    if (values.durationSeconds !== undefined && await store.readMeta('capability.offlineEntryDuration') !== '1') throw new Error('Update this offline copy to enable duration edits');
    if (!/^local:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(localKey)) throw new Error('A pending local Entry key is required');
    const active = await readActiveSnapshot(store);
    if (!active) throw new Error('Download an offline copy first');
    const operations = await store.list();
    const parent = operations.find(row => row.entityKind === 'entry' && row.operationKind === 'entry.create'
      && row.entityUid.toLowerCase() === localKey.slice(6).toLowerCase() && row.clientId === clientId
      && row.libraryId === active.snapshot.header.libraryId && row.syncEpoch === active.snapshot.header.syncEpoch);
    if (!parent) throw new Error('Pending local Entry was not found');
    if (operations.some(row => row.entityKind === 'entry' && row.entityUid === parent.entityUid && row.clientId === clientId
      && row.libraryId === parent.libraryId && row.syncEpoch === parent.syncEpoch && row.status !== 'pending')) throw new Error('Pending Entry is blocked');
    const baseline = pendingMetadataValues(transportOperation(parent), active.snapshot, operations);
    const payload: Record<string, string | number | null> = { parentCreateOpId: parent.opId }, baseValues: Record<string, string | number | null> = {};
    for (const key of ['title', 'uploadDate', 'pageCount', 'durationSeconds'] as const) {
      if (key === 'durationSeconds' && values.durationSeconds === undefined) continue;
      if (key === 'durationSeconds' && baseline.durationSeconds === undefined) throw new Error('Refresh this offline copy before editing duration; its original value is unknown');
      if (values[key] !== baseline[key]) { payload[key] = values[key]!; baseValues[key] = baseline[key]!; }
    }
    if (Object.keys(baseValues).length === 0) return;
    const operation = createPendingSyncOperation({ clientId, libraryId: parent.libraryId, syncEpoch: parent.syncEpoch,
      entityKind: 'entry', entityUid: parent.entityUid, operationKind: 'entry.update', baseVersion: 0, baseValues, payload }, { randomUUID });
    const normalized = { ...operation, ...transportOperation(operation) } as PendingSyncOperation;
    await enqueueDurably(normalized);
    invalidateOfflineLibrary(); setMode('offline');
    try { await setReplayStateFromStore(); } catch (cause) {
      setReplayStateFromOperations([...operations, normalized]);
      if (options.state) options.state.lastReplayError = `Pending metadata saved, but status could not be refreshed: ${String(cause)}`;
    }
  }

  async function listPendingOfflineEntryCreates(): Promise<PendingOfflineEntryCreate[]> {
    if (!hasOutbox(store)) return [];
    const operations = await store.list();
    const storedByOpId = new Map(operations.map((stored) => [stored.opId, stored]));
    const appends = parsedEntryOperations(operations).filter((operation) => operation.operationKind === 'entry.content.append');
    const active = await readActiveSnapshot(store);
    const contentEnabled = active !== null && await store.readMeta('capability.offlinePendingEntryContents') === '1';
    const metadataEnabled = active !== null && await store.readMeta('capability.offlinePendingEntryMetadata') === '1';
    const authorEnabled = active !== null && await store.readMeta(PENDING_ENTRY_AUTHORS_CAPABILITY_KEY) === '1';
    const tagEnabled = active !== null && await store.readMeta(PENDING_ENTRY_TAGS_CAPABILITY_KEY) === '1';
    const appendEnabled = active !== null && await store.readMeta(PENDING_ENTRY_CONTENT_APPEND_CAPABILITY_KEY) === '1';
    return operations.flatMap((stored) => {
      try {
        const operation = transportOperation(stored);
        if (operation.operationKind !== 'entry.create') return [];
        return [{
          localKey: `local:${operation.entityUid}` as const,
          ...(() => {
            const sameIdentity = active !== null && stored.clientId === clientId && stored.libraryId === active.snapshot.header.libraryId
              && stored.syncEpoch === active.snapshot.header.syncEpoch;
            const edits = operations.filter(row => row.entityKind === 'entry' && bulkTouchesEntry(row, operation.entityUid)
              && row.clientId === stored.clientId && row.libraryId === stored.libraryId && row.syncEpoch === stored.syncEpoch
              && row.operationKind === 'entry.update' && row.payload.parentCreateOpId === operation.opId);
            const last = edits.at(-1);
            return { ...(sameIdentity ? pendingMetadataValues(operation, active!.snapshot, operations) : {title:operation.payload.title,uploadDate:operation.payload.uploadDate,pageCount:operation.payload.pageCount}),
              ...(metadataEnabled || last ? { canEditMetadata: metadataEnabled && sameIdentity && stored.status === 'pending'
                && !operations.some(row => row.entityKind === 'entry' && bulkTouchesEntry(row, operation.entityUid) && row.clientId === clientId
                  && row.libraryId === stored.libraryId && row.syncEpoch === stored.syncEpoch && row.status !== 'pending'),
                ...(last ? { metadataEditStatus: last.status, metadataEditError: last.lastError ?? null } : {}) } : {}) };
          })(),
          type: operation.payload.type,

          status: stored.status,
          ...(stored.lastError ? { lastError: stored.lastError } : {}),
          ...(() => {
            const siblings = operations.filter(row => bulkTouchesEntry(row, operation.entityUid)
              && row.clientId === clientId && row.libraryId === operation.libraryId && row.syncEpoch === operation.syncEpoch);
            const tagEdits = siblings.filter(row => row.operationKind === 'entry.tags.set'
              && (row.payload as { parentCreateOpId?: string }).parentCreateOpId === operation.opId);
            if (!tagEnabled && tagEdits.length === 0) return {};
            const last = tagEdits.at(-1);
            const sameSnapshotIdentity = active !== null && stored.libraryId === active.snapshot.header.libraryId
              && stored.syncEpoch === active.snapshot.header.syncEpoch;
            return { tags: last ? (transportOperation(last) as EntryTagsOperation).payload.tags
              : sameSnapshotIdentity ? pendingOwnerSnapshotTags(active!.snapshot, operation.entityUid) : [],
              ...(last ? { tagEditStatus: last.status, tagEditError: last.lastError ?? null } : {}),
              canEditTags: tagEnabled && stored.status === 'pending'
                && stored.clientId === clientId && stored.libraryId === active?.snapshot.header.libraryId
                && stored.syncEpoch === active?.snapshot.header.syncEpoch
                && !siblings.some(row => row.status !== 'pending') };
          })(),
          ...(() => {
            const siblings = operations.filter(row => bulkTouchesEntry(row, operation.entityUid) && row.clientId === clientId
              && row.libraryId === operation.libraryId && row.syncEpoch === operation.syncEpoch);
            const edits = siblings.filter(row => (row.operationKind === 'entry.authors.set' || row.operationKind === 'entry.author.create-and-link')
              && row.payload.parentCreateOpId === operation.opId);
            if (!authorEnabled && edits.length === 0) return {};
            const last = edits.at(-1);
            const sameIdentity = active !== null && stored.clientId === clientId
              && stored.libraryId === active.snapshot.header.libraryId && stored.syncEpoch === active.snapshot.header.syncEpoch;
            let uids = sameIdentity ? pendingOwnerSnapshotAuthors(active!.snapshot, operation.entityUid) : [];
            for (const edit of edits) {
              const row = transportOperation(edit);
              if (row.operationKind === 'entry.authors.set') uids = row.payload.producerUids;
              if (row.operationKind === 'entry.author.create-and-link') uids = [...new Set([...uids, row.payload.producerUid])].sort();
            }
            return { authors: uids.map(producerUid => ({ producerUid,
              name: active?.snapshot.payload.producers.find(row => row.syncUid === producerUid)?.name
                ?? operations.find(row => row.clientId === clientId && row.libraryId === operation.libraryId && row.syncEpoch === operation.syncEpoch && row.operationKind === 'entry.author.create-and-link' && row.payload.producerUid === producerUid)?.payload.name as string ?? producerUid })),
              ...(last ? { authorStatus: last.status, authorLastError: last.lastError ?? null } : {}),
              canEditAuthors: authorEnabled && sameIdentity && stored.status === 'pending'
                && !siblings.some(row => row.status !== 'pending') };
          })(),
          ...(() => {
            const siblings = operations.filter(row => row.entityKind === 'entry' && bulkTouchesEntry(row, operation.entityUid)
              && row.clientId === stored.clientId && row.libraryId === stored.libraryId && row.syncEpoch === stored.syncEpoch);
            const edits = siblings.filter(row => row.operationKind === 'entry.contents.set' && row.payload.parentCreateOpId === operation.opId);
            if (!contentEnabled && edits.length === 0) return {};
            const last = edits.at(-1);
            return {canEditContents: contentEnabled && stored.status === 'pending' && stored.clientId === clientId
              && stored.libraryId === active?.snapshot.header.libraryId && stored.syncEpoch === active?.snapshot.header.syncEpoch
              && !siblings.some(row => row.status !== 'pending'),
              ...(last ? {contentEditStatus: last.status, contentEditError: last.lastError ?? null} : {})};
          })(),
          canAppendContent: appendEnabled && stored.status === 'pending'
            && stored.clientId === clientId
            && stored.libraryId === active?.snapshot.header.libraryId
            && stored.syncEpoch === active?.snapshot.header.syncEpoch
            && !operations.some((candidate) => candidate.entityUid === operation.entityUid
              && candidate.clientId === clientId && candidate.libraryId === operation.libraryId
              && candidate.syncEpoch === operation.syncEpoch && candidate.status !== 'pending'),
          ...(operation.payload.contents === undefined && !appends.some((append) => append.entityUid === operation.entityUid) ? {} : {
            contents: [
              ...(operation.payload.contents ?? []).map(({ contentType, content }) => ({ contentType, content })),
              ...appends.filter((append) => append.entityUid === operation.entityUid && append.payload.parentCreateOpId === operation.opId)
                .map((append) => {
                  const child = storedByOpId.get(append.opId)!;
                  return { contentType: append.payload.content.contentType, content: append.payload.content.content,
                    status: child.status, ...(child.lastError ? { lastError: child.lastError } : {}) };
                }),
            ],
          }),
          ...((contentEnabled || operations.some(row => row.operationKind === 'entry.contents.set' && row.payload.parentCreateOpId === operation.opId))
            && active && stored.clientId === clientId && stored.libraryId === active.snapshot.header.libraryId && stored.syncEpoch === active.snapshot.header.syncEpoch
            ? {contents: pendingContentValues(operation, active.snapshot, operations)} : {}),
        }];
      } catch {
        return [];
      }
    });
  }

  async function settleUncachedRatingDeletion(
    stored: PendingSyncOperation,
    receipt: { opId: string; resourceVersion: number; serverSeq: number },
  ): Promise<void> {
    if (!hasOutbox(store) || !online.getEntryRatingLayoutSettlement) throw new Error('Entry rating layout needs own journal support');
    const operation = transportOperation(stored);
    if (operation.operationKind !== 'rating-layout.slots.set' || operation.payload.deletedSlotUids?.length !== 1
      || operation.clientId !== clientId || receipt.opId !== operation.opId
      || receipt.resourceVersion !== operation.baseVersion + ratingLayoutVersionDelta(operation)
      || !Number.isSafeInteger(receipt.serverSeq) || receipt.serverSeq <= 0) {
      throw new Error('Entry rating layout receipt identity/revision mismatch');
    }
    const proof = await online.getEntryRatingLayoutSettlement(operation.entityUid, operation.opId);
    if (proof.libraryId !== operation.libraryId || proof.syncEpoch !== operation.syncEpoch) {
      throw new Error('Foreign Entry rating layout identity');
    }
    // The exact retry receipt and its immutable journal prove this command was
    // committed, even after later online edits. With no saved copy there is no
    // local projection to refresh and no snapshot cursor to acknowledge.
    const journal = proof.predecessor;
    if (!journal || journal.opId !== operation.opId || journal.entityUid !== operation.entityUid
      || journal.serverSeq !== receipt.serverSeq || journal.resourceVersion !== receipt.resourceVersion
      || journal.subjectKind !== 'entry' || typeof journal.entryType !== 'string') {
      throw new Error('Entry rating layout own receipt/journal disagrees');
    }
    const current = (await store.list()).find(row => row.opId === stored.opId);
    if (current && operationFingerprint(current) !== operationFingerprint(stored)) {
      throw new Error('Entry rating layout original changed during settlement');
    }
    await store.removeApplied([stored.opId]);
    await options.nativeTransfers?.reconcile();
    invalidateOfflineLibrary();
    await setReplayStateFromStore();
  }

  async function replayPendingOperations(reconcileConnected = false,localPasses=4): Promise<void> {
    if (replayPromise !== null) return replayPromise;
    const editAtStart = entryEditRevision;
    let retryNewEdit = false;
    replayPromise = (async () => {
      if (!hasOutbox(store) || online.replaySyncOperation === undefined) return;
      await ensureClientIdentity();
      // Quiesce the native mirror; typed unchanged retries remain the only receipt authority.
      await options.nativeTransfers?.pause();
      await options.nativeTransfers?.reconcile();
      if (await store.readMeta('pendingSnapshotAck') !== null) {
        await retryPendingSnapshotAck(online, store, await online.getSyncCapabilities(), clientId);
      }
      await compileLocalFinalResults();
      const boundary=store.captureLocalFinalState?await store.captureLocalFinalState(true):undefined;
      const operations = boundary?.operations ?? await store.list();
      const mediaBeforeReplay = boundary?.media ?? (hasMediaOutbox(store) ? await store.listMedia() : []);
      const multiplePreviewEntryUids = new Set(mediaBeforeReplay
        .filter((upload) => upload.kind === 'preview' && upload.ordinal > 0)
        .map((upload) => upload.entryUid));
      const supportsMultiplePreviews = multiplePreviewEntryUids.size === 0
        || await store.readMeta(MEDIA_MULTIPLE_PREVIEWS_CAPABILITY_KEY) === '1';
      await setReplayStateFromStore();
      if (operations.length === 0 && mediaBeforeReplay.length === 0) return;
      const replayBase = boundary?snapshotState(boundary.generationId,boundary.snapshot,boundary.revision):store.captureSnapshot ? await store.captureSnapshot() : undefined;
      const activeBeforeReplay = replayBase ? replayBase.active : await readActiveSnapshot(store);
      const appliedOperations: SyncReplayRequest[] = [];
      const collectionDeleteReceipts=new Map<string,CollectionDeleteReceipt>();
      const commonTagReceipts=new Map<string,Extract<import('@t3/shared').SyncReplayResult,{status:'applied'}>>();
      const causalReceipts=new Map<string,Extract<import('@t3/shared').SyncReplayResult,{status:'applied'}>>();
      const entryDeleteReceipts = new Map<string, {entityId:number; resourceVersion:number; serverSeq:number}>();
      const producerDeleteReceipts = new Map<string, {entityId:number; resourceVersion:number; serverSeq:number}>();
      const appliedReceipts = new Map<string, {entityId:number | undefined; resourceVersion:number; serverSeq:number}>();
      const appliedMetadataOwnerIds = new Map<string, number>();
      const appliedProducerIds = new Map<string, number>();
      const appliedTagIds = new Map<string, number>();
      const appliedFacetIds = new Map<string, number>();
      const appliedTagOwnerIds = new Map<string, number>();
      const appliedContentOwnerIds = new Map<string, number>();
      const appliedMedia: StagedMediaUpload[] = [];
      const mediaReceipts = new Map<string, import('@t3/shared').SyncMediaUploadResult>();
      const deletionProofs = new Map<string, {entityId:number; refs:string[]; originals:Array<{sourceRef:string; sha256:string}|null>}>();
      const deletionReceipts = new Map<string, {entityId:number; resourceVersion:number}>();
      // Capture original cached bytes BEFORE replay can rename positional files.
      // Persist separately from the immutable request, so response/ACK loss cannot
      // turn a reused filename into evidence of the original picture's identity.
      const ownerBytes = new Map<string, Map<string, {sourceRef:string; sha256:string}>>();
      for (const operation of parsedMediaOrderOperations(operations)) {
        if (mediaBeforeReplay.some(row=>row.entryUid===operation.entityUid)) continue;
        const key = `mediaOrderOriginalBytes:${operation.opId}`;
        const fingerprint = operationFingerprint(operations.find(row=>row.opId===operation.opId)!);
        const saved = await store.readMeta(key);
        let proof: {entityId:number; refs:string[]; originals:Array<{sourceRef:string; sha256:string}|null>} | undefined;
        if (saved) {
          const value = JSON.parse(saved) as {fingerprint:string; proof:typeof proof};
          if (value.fingerprint === fingerprint) proof = value.proof;
        }
        if (!proof) {
          const owner = activeBeforeReplay?.snapshot.payload.entries.find(row=>row.syncUid===operation.entityUid);
          if (!owner) continue;
          let bytes = ownerBytes.get(operation.entityUid);
          if (!bytes) {
            bytes = new Map();
            for (const ref of [...(owner.coverRef ? [owner.coverRef] : []), ...owner.previewRefs]) {
              const response = await matchCachedMediaResponse(online.assetUrl(ref));
              if (response) bytes.set(ref, {sourceRef:ref, sha256:await sha256Hex(await response.blob())});
            }
          }
          proof = {entityId:owner.id, refs:renamedEntryMediaRefs(owner.id, operation.payload.refs),
            originals:operation.payload.refs.map(ref=>bytes.get(ref) ?? null)};
          await store.writeMeta(key, JSON.stringify({fingerprint, proof}));
        }
        deletionProofs.set(operation.opId, proof);
        ownerBytes.set(operation.entityUid, new Map(proof.refs.flatMap((ref,i)=>proof!.originals[i] ? [[ref,proof!.originals[i]!] as const] : [])));
      }
      let maxAppliedServerSeq = -1;
      // A Directory-set is an independent revision owner, never the Producer UID.
      // Only a verified snapshot may establish its owned scope. Keep that typed
      // foreground proof bound to the exact envelope through an absent-owner ACK retry.
      const directoryScopes = new Map<string, {producerUid:string;producerId:number}>();
      for (const row of operations) {
        if (row.operationKind !== 'author.directories.set') continue;
        const fingerprint = operationFingerprint(row);
        const key = 'authorDirectoryScope.' + row.opId;
        const baseline = activeBeforeReplay?.snapshot;
        const active = baseline ? snapshotWithOverlays(baseline,operations.filter(source=>source.operationKind==='producer.create' && source.clientId===row.clientId && source.libraryId===row.libraryId && source.syncEpoch===row.syncEpoch)) : undefined;
        const set = active?.payload.authorDirectorySets?.find(set => set.syncUid === row.entityUid);
        const producer = active?.payload.producers.find(producer => producer.id === set?.producerId);
        if (set && producer?.syncUid && active?.header.libraryId === row.libraryId && active.header.syncEpoch === row.syncEpoch) {
          const scope = {producerUid:producer.syncUid,producerId:producer.id};
          directoryScopes.set(row.opId,scope);
          await store.writeMeta(key,JSON.stringify({fingerprint,scope}));
        } else {
          const saved = await store.readMeta(key);
          if (saved) {
            try {
              const value = JSON.parse(saved) as {fingerprint:string;scope:{producerUid:string;producerId:number}};
              if (value.fingerprint === fingerprint && typeof value.scope.producerUid === 'string'
                && Number.isSafeInteger(value.scope.producerId) && value.scope.producerId > 0) directoryScopes.set(row.opId,value.scope);
            } catch { /* Unknown scope remains held; native raw JSON is not authority. */ }
          }
        }
      }
      const replayPlan = mutationQueuePlan(operations,new Map([...directoryScopes].map(([id,scope])=>[id,`producer:${scope.producerUid}`])));
      const blockedEntities = new Set<string>();
      const blockedRatingSlotUids = new Set<string>();
      let replayError: string | null = null;
      let attemptedOpId: string | null = null;
      let attemptedUploadId: string | null = null;
      try {
        for (const stored of operations) {
          if (stored.status === 'pending' && !blockedEntities.has(`entry:${stored.entityUid.toLowerCase()}`) && stored.entityKind === 'entry' && stored.baseVersion > 0) {
            const ownerOperations = operations.filter(row=>row.entityKind==='entry' && row.entityUid===stored.entityUid);
            const floor = Math.min(activeBeforeReplay?.snapshot.payload.entries.find(row=>row.syncUid===stored.entityUid)?.syncVersion ?? stored.baseVersion,
              ...ownerOperations.filter(row=>row.baseVersion>0).map(row=>row.baseVersion));
            const earlier = operations.slice(0,operations.indexOf(stored)).filter(row=>row.entityKind==='entry' && row.entityUid===stored.entityUid);
            const advances = parsedEntryOperations(earlier).reduce((total,row)=>total+entryVersionDelta(row),0) + parsedMediaOrderOperations(earlier).length;
            const count = Math.max(0,stored.baseVersion-floor-advances);
            const required = new Set(mediaBeforeReplay.filter(row=>row.entryUid===stored.entityUid && row.existingEntry)
              .sort((a,b)=>a.kind===b.kind ? a.ordinal-b.ordinal : a.kind==='cover' ? -1 : 1).slice(0,count).map(row=>row.uploadId));
            await replayMediaUploads(required);
            if ([...required].some(id=>!appliedMedia.some(row=>row.uploadId===id))) {
              blockedEntities.add(`entry:${stored.entityUid.toLowerCase()}`);
              replayError ??= 'An earlier media dependency is held; Entry edits remain queued'; continue;
            }
          }
          if (stored.status === 'pending' && !blockedEntities.has(`entry:${stored.entityUid.toLowerCase()}`) && stored.operationKind === 'entry.media.set') {
            const operation = transportOperation(stored);
            if (operation.operationKind === 'entry.media.set') {
              const required = new Set(mediaBeforeReplay.filter(row => operation.baseValues.refs.some(ref => ref.includes(`.${row.uploadId}.`))).map(row => row.uploadId));
              await replayMediaUploads(required);
              if ([...required].some(id => !appliedMedia.some(row => row.uploadId === id))) {
                blockedEntities.add(`entry:${stored.entityUid.toLowerCase()}`);
                replayError ??= 'An earlier media dependency is held; Entry edits remain queued';
                continue;
              }
            }
          }
          const entityKey = replayPlan.get(stored.opId)?.ownerKey ?? `${stored.entityKind}:${stored.entityUid.toLowerCase()}`;
          if (stored.status !== 'pending') {
            blockedEntities.add(entityKey);
            replayError ??= stored.lastError;
            try {
              const blockedOperation = transportOperation(stored);
              for (const key of referencedEntityKeys(blockedOperation)) blockedEntities.add(key);
              for (const uid of newlyCreatedRatingSlotUids(blockedOperation)) blockedRatingSlotUids.add(uid);
            } catch {
              // Leave unrecognized persisted operations blocked without guessing dependencies.
            }
            continue;
          }
          if (blockedEntities.has(entityKey)) {
            try {
              for (const uid of newlyCreatedRatingSlotUids(transportOperation(stored))) blockedRatingSlotUids.add(uid);
            } catch {
              // The owning entity is already blocked; no best-effort parsing is needed.
            }
            continue;
          }
          let operation: SyncReplayRequest;
          try {
            operation = transportOperation(stored);
          } catch {
            // An envelope this build can no longer express (for example one queued
            // by another app version) must neither be sent nor silently dropped,
            // and it must not stop unrelated Entries from syncing.
            replayError = 'Invalid offline operation: this version cannot send it';
            await store.update(stored.opId, { status: 'failed', lastError: replayError });
            blockedEntities.add(entityKey);
            continue;
          }
          if (operation.operationKind === 'entry.authors.set' && operation.payload.producerCreates !== undefined
            && (await store.readMeta('capability.offlineCrossEntryPendingAuthors') !== '1' || operation.payload.producerCreates.some(dep => !appliedOperations.some(row => row.opId.toLowerCase() === dep.createOpId.toLowerCase())))) {
            replayError ??= 'A pending Author dependency is held; linked Entries remain queued';
            blockedEntities.add(entityKey); continue;
          }
          if ((operation.operationKind === 'entry.tag.create' && await store.readMeta(ENTRY_TAG_VOCABULARY_CAPABILITY_KEY) !== '1')
            || (operation.operationKind === 'entry.facet.create' && await store.readMeta('capability.offlineEntryFacetCreate') !== '1')
            || (operation.operationKind === 'entry.tags.set' && ((operation.payload.tagCreates?.length &&
              (await store.readMeta(ENTRY_TAG_VOCABULARY_CAPABILITY_KEY) !== '1'
                || (operation.payload.parentCreateOpId !== undefined && await store.readMeta('capability.offlinePendingEntryTagCreation') !== '1')
                || operation.payload.tagCreates.some(dep => !appliedOperations.some(row => row.operationKind === 'entry.tag.create' && row.opId.toLowerCase() === dep.createOpId.toLowerCase()))))
              || (operation.payload.facetCreates?.length && (await store.readMeta('capability.offlineEntryFacetCreate') !== '1'
                || operation.payload.facetCreates.some(dep => !appliedOperations.some(row => row.operationKind === 'entry.facet.create' && row.opId.toLowerCase() === dep.createOpId.toLowerCase()))))))) {
            replayError ??= 'A pending Tag or Facet dependency is held; dependent edits remain queued';
            blockedEntities.add(entityKey); continue;
          }
          const entityDependencies = referencedEntityKeys(operation);
          if (entityDependencies.some((key) => blockedEntities.has(key))) {
            replayError ??= 'A dependency could not sync; dependent Collection changes remain queued';
            blockedEntities.add(entityKey);
            for (const key of entityDependencies) blockedEntities.add(key);
            continue;
          }
          const slotDependencies = referencedRatingSlotUids(operation);
          if (slotDependencies.some((uid) => blockedRatingSlotUids.has(uid))) {
            replayError ??= 'A pending rating slot could not sync; dependent ratings remain queued';
            blockedEntities.add(entityKey);
            continue;
          }
          if (operation.operationKind === 'rating-layout.slots.set'
            && await store.readMeta(RATING_LAYOUT_CAPABILITY_KEY) !== '1') {
            replayError ??= 'The server does not currently support offline rating-slot layouts';
            for (const uid of newlyCreatedRatingSlotUids(operation)) blockedRatingSlotUids.add(uid);
            blockedEntities.add(entityKey);
            continue;
          }
          if (isCollectionManagementOperation(operation)
            && await store.readMeta(COLLECTION_MANAGEMENT_CAPABILITY_KEY) !== '1') {
            replayError ??= 'The server does not currently support offline Collection management';
            blockedEntities.add(entityKey);
            for (const key of entityDependencies) blockedEntities.add(key);
            continue;
          }
          if (operation.operationKind === 'collection.producer.set'
            && await store.readMeta(COLLECTION_PRODUCER_MEMBERSHIP_CAPABILITY_KEY) !== '1') {
            replayError ??= 'The server does not currently support offline Collection Author membership';
            blockedEntities.add(entityKey);
            continue;
          }
          if (operation.operationKind === 'entry.author.create-and-link'
            && (await store.readMeta(AUTHOR_CREATE_CAPABILITY_KEY) !== '1'
              || (operation.payload.parentCreateOpId !== undefined && await store.readMeta('capability.offlinePendingEntryAuthorCreate') !== '1'))) {
            replayError ??= 'The server does not currently support offline Author creation';
            blockedEntities.add(entityKey);
            continue;
          }
          const createdType = operation.operationKind === 'entry.create' ? operation.payload.type : undefined;
          if (operation.operationKind === 'entry.create'
            && !activeBeforeReplay?.snapshot.payload.entries.some(entry => entry.type === createdType)
            && await store.readMeta('capability.offlineEntryNewType') !== '1') {
            replayError ??= 'New Gallery creation is not available under offline; original remains queued';
            blockedEntities.add(entityKey);
            continue;
          }
          if (operation.operationKind === 'entry.create'
            && multiplePreviewEntryUids.has(operation.entityUid) && !supportsMultiplePreviews) {
            replayError ??= 'The server does not currently support multiple offline previews; this create remains queued';
            blockedEntities.add(entityKey);
            continue;
          }
          if (operation.operationKind === 'entry.create' && operation.payload.contents?.length
            && await store.readMeta(ENTRY_INITIAL_CONTENTS_CAPABILITY_KEY) !== '1') {
            replayError ??= 'The server does not currently support initial Content in offline Entry creation';
            blockedEntities.add(entityKey);
            continue;
          }
          if (operation.operationKind === 'entry.update' && operation.payload.parentCreateOpId !== undefined
            && await store.readMeta('capability.offlinePendingEntryMetadata') !== '1') {
            replayError ??= 'The server does not currently support pending Entry metadata';
            blockedEntities.add(entityKey);
            continue;
          }
          if (operation.operationKind === 'entry.contents.set' && operation.payload.parentCreateOpId !== undefined
            && await store.readMeta('capability.offlinePendingEntryContents') !== '1') {
            replayError ??= 'The server does not currently support pending Entry Contents';
            blockedEntities.add(entityKey);
            continue;
          }
          if (operation.operationKind === 'entry.content.append'
            && await store.readMeta(PENDING_ENTRY_CONTENT_APPEND_CAPABILITY_KEY) !== '1') {
            replayError ??= 'The server does not currently support pending Entry Content append';
            blockedEntities.add(entityKey);
            continue;
          }
          if (operation.operationKind === 'entry.tags.set' && operation.payload.parentCreateOpId !== undefined
            && await store.readMeta(PENDING_ENTRY_TAGS_CAPABILITY_KEY) !== '1') {
            replayError ??= 'The server does not currently support pending Entry Tags';
            blockedEntities.add(entityKey);
            continue;
          }
          if (operation.operationKind === 'entry.tags.set'
            && await store.readMeta(ENTRY_TAGS_CAPABILITY_KEY) !== '1') {
            replayError ??= 'The server does not currently support offline Entry Tag editing';
            blockedEntities.add(entityKey);
            continue;
          }
          if (operation.operationKind === 'entry.authors.set' && operation.payload.parentCreateOpId !== undefined
            && await store.readMeta(PENDING_ENTRY_AUTHORS_CAPABILITY_KEY) !== '1') {
            replayError ??= 'The server does not currently support pending Entry Authors';
            blockedEntities.add(entityKey);
            continue;
          }
          if (operation.operationKind === 'entry.authors.set'
            && await store.readMeta(ENTRY_AUTHORS_CAPABILITY_KEY) !== '1') {
            replayError ??= 'The server does not currently support offline Entry-Author editing';
            blockedEntities.add(entityKey);
            continue;
          }
          if (operation.operationKind === 'author.directories.set'
            && await store.readMeta(AUTHOR_DIRECTORIES_CAPABILITY_KEY) !== '1') {
            replayError ??= 'The server does not currently support offline Author Directories';
            blockedEntities.add(entityKey);
            continue;
          }
          if (operation.operationKind === 'producer.view-later.set'
            && await store.readMeta(PRODUCER_VIEW_LATER_CAPABILITY_KEY) !== '1') {
            replayError ??= 'The server does not currently support offline Producer View later';
            blockedEntities.add(entityKey);
            continue;
          }
          if (operation.operationKind === 'producer.rating.set'
            && await store.readMeta(PRODUCER_RATING_CAPABILITY_KEY) !== '1') {
            replayError ??= 'The server does not currently support offline Author ratings';
            blockedEntities.add(entityKey);
            continue;
          }
          if (operation.operationKind === 'producer.update'
            && await store.readMeta(PRODUCER_PROFILE_CAPABILITY_KEY) !== '1') {
            replayError ??= 'The server does not currently support offline Author profile editing';
            blockedEntities.add(entityKey);
            continue;
          }
          if (operation.operationKind === 'producer.tags.set'
            && await store.readMeta(PRODUCER_TAGS_CAPABILITY_KEY) !== '1') {
            replayError ??= 'The server does not currently support offline Author tag editing';
            blockedEntities.add(entityKey);
            continue;
          }
          const plan = replayPlan.get(stored.opId);
          const missingFlags=await missingForegroundMutationCapabilities(operation,key=>store.readMeta(key));
          // Absent explicit predecessors can already be covered by the verified
          // snapshot; retain the established typed proof checks above. Present
          // predecessors must settle in this same ordered foreground replay.
          const unsettled=plan?.dependencies.some(id=>operations.some(row=>row.opId.toLowerCase()===id.toLowerCase()) && !appliedOperations.some(row=>row.opId.toLowerCase()===id.toLowerCase()));
          if(missingFlags.length || unsettled || (operation.operationKind === 'author.directories.set' && !directoryScopes.has(operation.opId))) {
            replayError ??= missingFlags.length ? `Current required capability unavailable: ${missingFlags.join(', ')}` : 'A dependency is held; original work remains queued';
            blockedEntities.add(entityKey);continue;
          }
          if(operation.operationKind==='entry.authors.convert-to-multi' && activeBeforeReplay && (activeBeforeReplay.snapshot.header.libraryId!==operation.libraryId || activeBeforeReplay.snapshot.header.syncEpoch!==operation.syncEpoch || !(await verifyChecksum(activeBeforeReplay.snapshot,activeBeforeReplay.snapshot.header.checksum)))){
            replayError ??= 'Conversion retains original without trusted same-library active copy';blockedEntities.add(entityKey);continue;
          }
          if(operation.operationKind==='entry.authors.convert-to-multi' && (!reconcileConnected || !activeBeforeReplay) && await store.readMeta('connectedConversion.'+stored.opId)!==null){
            attemptedOpId=stored.opId;await sendConnectedConversion(stored);attemptedOpId=null;continue;
          }
          attemptedOpId = stored.opId;
          await store.update(stored.opId, {
            lastAttemptAt: new Date().toISOString(),
            lastError: null,
          });
          let result: Awaited<ReturnType<NonNullable<GalleryApi['replaySyncOperation']>>>;
          try {
            result = await online.replaySyncOperation(operation);
          } catch (cause) {
            // The server *answered* — a refusal for this payload alone. It must
            // fail by itself: rethrowing here aborted the whole replay, so one
            // unacceptable original left every later operation queued forever
            // (measured on the device: 66 pending, none attempted again).
            if (!(cause instanceof ApiError) || cause.status < 400 || cause.status >= 500) throw cause;
            replayError = cause.message;
            await store.update(stored.opId, { status: 'failed', lastError: replayError });
            for (const key of entityDependencies) blockedEntities.add(key);
            blockedEntities.add(entityKey);
            attemptedOpId = null;
            continue;
          }
          operation = authorIdentityView(operation);
          if (result.status === 'applied') {
            if (result.opId.toLowerCase() !== operation.opId.toLowerCase()) throw new Error('Replay receipt identity mismatch');
            causalReceipts.set(operation.opId,result);
            if(operation.operationKind==='collection.common-tag.add'){validateCommonTagReceipt(operation,result);commonTagReceipts.set(operation.opId,result);}
            if (operation.operationKind === 'collection.delete') {
              validateCollectionDeleteReceipt(operation,result);collectionDeleteReceipts.set(operation.entityUid,result);
            }
            if (operation.operationKind === 'producer.delete') {
              if (result.entityId === undefined || result.resourceVersion !== operation.baseVersion + 1 || result.serverSeq <= 0) throw new Error('Author delete receipt identity/version is invalid');
              const original = activeBeforeReplay?.snapshot.payload.producers.find(row => row.syncUid === operation.entityUid);
              if (original && original.id !== result.entityId) throw new Error('Author delete receipt has a different owner');
              producerDeleteReceipts.set(operation.entityUid, {entityId:result.entityId,resourceVersion:result.resourceVersion,serverSeq:result.serverSeq});
            }
            if (operation.operationKind === 'entry.delete') {
              if (result.entityId === undefined || result.resourceVersion !== operation.baseVersion + 1 || result.serverSeq <= 0) throw new Error('Entry delete receipt identity/version is invalid');
              const original = activeBeforeReplay?.snapshot.payload.entries.find(row => row.syncUid === operation.entityUid);
              if (original && original.id !== result.entityId) throw new Error('Entry delete receipt has a different owner');
              entryDeleteReceipts.set(operation.entityUid, {entityId:result.entityId,resourceVersion:result.resourceVersion,serverSeq:result.serverSeq});
            }
            if (operation.operationKind === 'entry.media.set' && deletionProofs.has(operation.opId)) {
              if (result.opId !== operation.opId || result.entityId === undefined) throw new Error('Media order receipt has invalid owner identity');
              deletionReceipts.set(operation.opId, {entityId:result.entityId, resourceVersion:result.resourceVersion});
            }
            if (operation.operationKind === 'entry.facet.create') {
              if (result.opId.toLowerCase() !== operation.opId.toLowerCase() || !Number.isSafeInteger(result.entityId) || result.entityId! <= 0) throw new Error('Facet receipt has invalid identity');
              appliedFacetIds.set(operation.entityUid.toLowerCase(), result.entityId!);
            }
            if (operation.operationKind === 'entry.tag.create') {
              if (result.opId.toLowerCase() !== operation.opId.toLowerCase() || !Number.isSafeInteger(result.entityId) || result.entityId! <= 0) throw new Error('Tag receipt has invalid identity');
              appliedTagIds.set(operation.entityUid.toLowerCase(), result.entityId!);
            }
            if (operation.operationKind === 'entry.tags.set') {
              const ownerId = result.entityId ?? (operation.payload.parentCreateOpId === undefined
                ? activeBeforeReplay?.snapshot.payload.entries.find(row => row.syncUid?.toLowerCase() === operation.entityUid.toLowerCase())?.id : undefined);
              if (ownerId === undefined) throw new Error('Tag receipt has no Entry owner identity');
              appliedTagOwnerIds.set(operation.entityUid.toLowerCase(), ownerId);
            }
            if (operation.operationKind === 'entry.create' || operation.operationKind === 'entry.content.append'
              || (operation.operationKind === 'entry.contents.set' && operation.payload.parentCreateOpId !== undefined)) {
              if (result.entityId === undefined) throw new Error('Pending Content receipt has no owner identity');
              const previous = appliedContentOwnerIds.get(operation.entityUid);
              if (previous !== undefined && previous !== result.entityId) throw new Error('Pending Content receipts disagree on owner identity');
              appliedContentOwnerIds.set(operation.entityUid, result.entityId);
            }
            if (operation.operationKind === 'entry.authors.set' && operation.payload.producerCreates !== undefined) {
              if (result.entityId === undefined) throw new Error('Cross-Entry Author receipt has no owner identity');
              appliedContentOwnerIds.set(operation.entityUid, result.entityId);
            }
            if (operation.operationKind === 'entry.update' && operation.payload.parentCreateOpId !== undefined) {
              if (result.entityId === undefined) throw new Error('Pending metadata receipt has no owner identity');
              appliedMetadataOwnerIds.set(operation.entityUid, result.entityId);
            }
            if (operation.operationKind === 'entry.author.create-and-link') {
              const sourceOwner = activeBeforeReplay?.snapshot.payload.entries.find(row => row.syncUid?.toLowerCase() === operation.entityUid.toLowerCase());
              if (sourceOwner) appliedContentOwnerIds.set(operation.entityUid, sourceOwner.id);
              if (result.entityId === undefined && operation.payload.parentCreateOpId !== undefined) throw new Error('Author receipt has no Producer identity');
              if (result.entityId !== undefined) appliedProducerIds.set(operation.payload.producerUid, result.entityId);
            }
            if (operation.operationKind === 'rating-layout.slots.set' && operation.payload.deletedSlotUids?.length === 1) {
              causalReceipts.set(operation.opId, result);
            }
            appliedReceipts.set(operation.opId, {entityId:result.entityId, resourceVersion:result.resourceVersion, serverSeq:result.serverSeq});
            appliedOperations.push(operation);
            maxAppliedServerSeq = Math.max(maxAppliedServerSeq, result.serverSeq);
            attemptedOpId = null;
            continue;
          }
          if (result.status === 'conflict') {
            replayError = 'An offline edit conflicts with a newer server value';
            await store.update(stored.opId, { status: 'conflict', lastError: replayError });
          } else if (result.status === 'resnapshot-required') {
            replayError = 'The library changed and the offline edit needs review';
            await store.update(stored.opId, { status: 'conflict', lastError: replayError });
          } else {
            replayError = result.detail;
            await store.update(stored.opId, { status: 'failed', lastError: replayError });
          }
          for (const key of entityDependencies) blockedEntities.add(key);
          for (const uid of newlyCreatedRatingSlotUids(operation)) blockedRatingSlotUids.add(uid);
          blockedEntities.add(entityKey);
          attemptedOpId = null;
        }

        await replayMediaUploads();

        async function replayMediaUploads(required?: Set<string>): Promise<void> {
          if (!hasMediaOutbox(store) || online.uploadSyncMedia === undefined) return;
          const readyEntryUids = new Set(
            activeBeforeReplay?.snapshot.payload.entries.map((entry) => entry.syncUid) ?? [],
          );
          const mergedAway = new Set(appliedOperations
            .filter(operation => operation.operationKind === 'entry.merge')
            .map(operation => operation.payload.absorbUid.toLowerCase()));
          for (const operation of appliedOperations) {
            if (operation.operationKind !== 'entry.create' || mergedAway.has(operation.entityUid.toLowerCase())) continue;
            readyEntryUids.add(operation.entityUid);
          }
          const blockedCoverOwners = new Set(mediaBeforeReplay.filter(row => row.kind === 'cover' && row.status === 'failed').map(row => row.entryUid));
          const blockedPreviewOrdinals = new Map<string, number>();
          for (const upload of mediaBeforeReplay) {
            if (upload.kind === 'preview' && upload.status === 'failed') {
              blockedPreviewOrdinals.set(upload.entryUid,
                Math.min(upload.ordinal, blockedPreviewOrdinals.get(upload.entryUid) ?? Infinity));
            }
          }
          const orderedMedia = [...mediaBeforeReplay].sort((a, b) => (
            a.entryUid.localeCompare(b.entryUid)
            || (a.kind === b.kind ? a.ordinal - b.ordinal : a.kind === 'cover' ? -1 : 1)
          ));
          const supportsExistingMedia = !orderedMedia.some(row => row.existingEntry) || (await online.getSyncCapabilities()).featureFlags?.existingEntryMedia === true;
          for (const upload of orderedMedia) {
            if ((required && !required.has(upload.uploadId)) || appliedMedia.some(row => row.uploadId === upload.uploadId)) continue;
            if (blockedEntities.has(`entry:${upload.entryUid.toLowerCase()}`)) continue;
            if (upload.existingEntry && !supportsExistingMedia) { replayError ??= 'Existing Entry media remains queued: server capability unavailable'; continue; }
            if (multiplePreviewEntryUids.has(upload.entryUid) && !supportsMultiplePreviews) {
              replayError ??= 'The server does not currently support multiple offline previews; media remains queued';
              continue;
            }
            if (upload.kind === 'preview' && blockedCoverOwners.has(upload.entryUid)) {
              replayError ??= 'An earlier Cover failed; previews remain queued'; continue;
            }
            if (upload.kind === 'preview'
              && upload.ordinal > (blockedPreviewOrdinals.get(upload.entryUid) ?? Infinity)) {
              replayError ??= 'An earlier Preview failed; later previews remain queued';
              continue;
            }
            if (boundary?.local.deferredMedia.includes(upload.uploadId) || upload.status !== 'pending' || !readyEntryUids.has(upload.entryUid)) continue;
            attemptedUploadId = upload.uploadId;
            await store.updateMedia(upload.uploadId, {
              lastAttemptAt: new Date().toISOString(),
              lastError: null,
            });
            try {
              const result = await online.uploadSyncMedia(upload.uploadId, {
                libraryId: upload.libraryId,
                syncEpoch: upload.syncEpoch,
                entryUid: upload.entryUid,
                kind: upload.kind,
                ordinal: upload.ordinal,
                mimeType: upload.mimeType,
                byteLength: upload.byteLength,
                sha256: upload.sha256,
                ...(upload.existingEntry ? {existingEntry:upload.existingEntry} : {}),
                ...(upload.replace ? {replace:true as const} : {}),
              }, upload.blob);
              if (upload.existingEntry && result.uploadId !== upload.uploadId) throw new Error('Media receipt upload identity mismatch');
              mediaReceipts.set(upload.uploadId,result);
              if(store.editLocalFinalState)await store.writeMeta(`localMediaReceipt.${upload.uploadId}`,JSON.stringify({entryUid:upload.entryUid,kind:upload.kind,...result}));
              appliedMedia.push(upload);
              maxAppliedServerSeq = Math.max(maxAppliedServerSeq, result.serverSeq);
              attemptedUploadId = null;
            } catch (cause) {
              // The server answered: it refused these bytes (a bad image, a
              // conflict, or an internal error for this payload). Retrying the
              // identical bytes is pointless, and rethrowing here aborted the
              // whole replay — one unacceptable image left every later upload
              // and operation queued forever (measured on the device: the
              // queue sat at 8 pending, nothing failed, nothing attempted).
              // Mark this row failed so it is visible and discardable, and let
              // the rest of the queue proceed. Only a transport failure — where
              // the server never answered — stays queued for the next attempt.
              if (!(cause instanceof ApiError)) throw cause;
              replayError = cause.message;
              await store.updateMedia(upload.uploadId, { status: 'failed', lastError: replayError });
              blockedEntities.add(`entry:${upload.entryUid.toLowerCase()}`);
              if (upload.kind === 'cover') blockedCoverOwners.add(upload.entryUid);
              else blockedPreviewOrdinals.set(upload.entryUid, upload.ordinal);
              attemptedUploadId = null;
              continue;
            }
          }
        }

        if (appliedOperations.length > 0 || appliedMedia.length > 0) {
          if (!activeBeforeReplay && appliedMedia.length === 0
            && appliedOperations.every(operation => operation.operationKind === 'entry.authors.convert-to-multi' || operation.operationKind === 'gallery.partition.set' || (operation.operationKind === 'rating-layout.slots.set' && operation.payload.deletedSlotUids?.length === 1))) {
            for (const operation of appliedOperations) {
              if (operation.operationKind === 'rating-layout.slots.set') {
                await settleUncachedRatingDeletion(operations.find(row => row.opId === operation.opId)!, causalReceipts.get(operation.opId)!);
              }
            }
            // Other no-copy commands still require their own settlement proof.
            setMode('online');
            return;
          }
          // Freeze the complete tag result before installing a new generation.
          // ACK/response-loss retries must use this same receipt-bound expected
          // state, not reapply old numeric Facet ids to the installed result.
          let expectedReplayTags: ReplayTagState | undefined;
          if (activeBeforeReplay && appliedOperations.some(op => op.operationKind === 'entry.layout-template.apply' || op.operationKind === 'entry.tag-layout.apply')) {
            const originals = operations.filter(row => appliedOperations.some(op => op.opId === row.opId));
            const fingerprints = originals.map(operationFingerprint);
            const proofKey = 'compoundTagReplayExpectation';
            try {
              const saved = JSON.parse(await store.readMeta(proofKey) ?? 'null') as {fingerprints?:unknown; tags?:unknown} | null;
              if (saved && JSON.stringify(saved.fingerprints) === JSON.stringify(fingerprints) && isReplayTagState(saved.tags)) expectedReplayTags = saved.tags;
            } catch { /* Malformed local proof grants no settlement. */ }
            if (expectedReplayTags === undefined) {
              const projected = snapshotWithOverlays(activeBeforeReplay.snapshot, originals);
              const types = new Set(appliedOperations.flatMap(op => op.operationKind === 'entry.tag-layout.apply' ? [op.baseValues.entryType]
                : op.operationKind === 'entry.layout-template.apply' ? projected.payload.entryTagLayouts?.filter(row => row.syncUid.toLowerCase() === op.entityUid.toLowerCase()).map(row => row.entryType) ?? [] : []));
              const owners = new Set(appliedOperations.filter(op => op.operationKind === 'entry.tags.set').map(op => op.entityUid.toLowerCase()));
              for (const entry of projected.payload.entries) if (entry.syncUid && types.has(entry.type)) owners.add(entry.syncUid.toLowerCase());
              expectedReplayTags = replayTagState(projected, owners);
              await store.writeMeta(proofKey, JSON.stringify({fingerprints, tags:expectedReplayTags}));
            }
          }
          const first = appliedOperations[0];
          const canAcknowledge = (online.fetchSnapshotDelta || online.fetchSnapshotBlocks) && online.ackSnapshotDelta;
          let candidate = store.captureSnapshot && store.installSnapshot && store.compareSnapshotMeta && canAcknowledge
            ? await fetchSnapshotCandidate(online, activeBeforeReplay, await online.getSyncCapabilities(), clientId, await readSnapshotMediaMode(store))
            : { snapshot: await online.fetchSyncSnapshot() };
          // A full fallback registers a fresh server baseline. Reacquire its
          // install-bound ACK for every replay kind, including tag-layout apply.
          if (!candidate.acknowledgement && canAcknowledge) {
            candidate = await fetchSnapshotCandidate(online, { generationId: 0, snapshot: candidate.snapshot }, await online.getSyncCapabilities(), clientId, await readSnapshotMediaMode(store));
          }
          const snapshot = candidate.snapshot;
          if (options.state) options.state.lastSnapshotSettlement = {
            snapshotSeq: snapshot.header.snapshotSeq, acknowledgement: candidate.acknowledgement !== undefined,
            operations: appliedOperations.length, media: appliedMedia.length,
          };
          for (const operation of appliedOperations) {
            if (operation.operationKind !== 'entry.authors.convert-to-multi') continue;
            const receipt = causalReceipts.get(operation.opId)!;
            if (!candidate.acknowledgement || !online.fetchSyncChanges) throw new Error('Conversion needs durable ACK and own journal');
            verifyConversionSnapshot(snapshot,operation,receipt);
            const proofKey='conversionProof.'+operation.opId;
            const proof=JSON.stringify({receipt,fingerprint:operationFingerprint(operations.find(row=>row.opId===operation.opId)!)});
            if (await store.readMeta(proofKey)!==proof) {
              const journal=receipt.conversionJournal!;
              if (journal.length===0) {
                // Target-alone no-op: the server wrote no canonical journal;
                // verifyConversionSnapshot already bound the empty journal to
                // an original that declared the target alone.
                await store.writeMeta(proofKey,proof);
              } else {
                let cursor=journal[0]!.seq-1;
                const actual:typeof journal=[];
                while(cursor<receipt.serverSeq){const page=await online.fetchSyncChanges({libraryId:operation.libraryId,syncEpoch:operation.syncEpoch,protocolVersion:candidate.acknowledgement.protocolVersion,clientId,afterSeq:cursor,limit:200});
                  actual.push(...page.changes.filter(row=>row.seq<=receipt.serverSeq));if(page.nextSeq<=cursor)throw new Error('Conversion journal is incomplete');cursor=page.nextSeq;}
                if(JSON.stringify(actual)!==JSON.stringify(journal))throw new Error('Conversion needs exact same-operation cascade journal');
                await store.writeMeta(proofKey,proof);
              }
            }
          }
          for (const operation of appliedOperations) {
            if (operation.operationKind !== 'entry.merge') continue;
            const receipt = causalReceipts.get(operation.opId)!;
            if (!candidate.acknowledgement || !online.fetchSyncChanges) throw new Error('Entry merge needs durable ACK and own journal');
            const merge=receipt.merge;
            const journal=receipt.mergeJournal;
            const keep=snapshot.payload.entries.find(row=>row.syncUid===operation.entityUid);
            const absorbedGone=!snapshot.payload.entries.some(row=>row.syncUid===operation.payload.absorbUid);
            // The server copy generates its own Content identity; the frozen
            // uid only names the projected row until settlement.
            const copiedSources=operation.payload.sources.every(source=>snapshot.payload.entryContents.some(row=>row.entryId===keep?.id&&row.contentType==='Source URL'&&row.content===source.url));
            const copiedTags=!operation.payload.copyTags||snapshot.payload.entryTags.some(row=>row.entryId===keep?.id);
            // A later queued command on the kept Entry legitimately bumps it past
            // the merge's own revision, so the revision is a floor.
            if(!merge || !journal?.length || !absorbedGone || !keep || (keep.syncVersion ?? 0) < receipt.resourceVersion || !copiedSources || !copiedTags)throw new Error('Merge snapshot lacks exact absorbed identity, revision and copied proof');
            if(typeof operation.payload.title==='string' && keep.title!==operation.payload.title)throw new Error('Merge snapshot lacks exact absorbed identity, revision and copied proof');
            const proofKey='entryMergeProof.'+operation.opId;
            const proof=JSON.stringify({receipt,fingerprint:operationFingerprint(operations.find(row=>row.opId===operation.opId)!)});
            if (await store.readMeta(proofKey)!==proof) {
              let cursor=journal[0]!.seq-1;
              const actual:typeof journal=[];
              while(cursor<receipt.serverSeq){const page=await online.fetchSyncChanges({libraryId:operation.libraryId,syncEpoch:operation.syncEpoch,protocolVersion:candidate.acknowledgement.protocolVersion,clientId,afterSeq:cursor,limit:200});
                actual.push(...page.changes.filter(row=>row.seq<=receipt.serverSeq));if(page.nextSeq<=cursor)throw new Error('Merge journal is incomplete');cursor=page.nextSeq;}
              if(JSON.stringify(actual)!==JSON.stringify(journal))throw new Error('Merge needs exact same-operation cascade journal');
              await store.writeMeta(proofKey,proof);
            }
            // The absorbed work is gone for good, so its staged images are too.
            if (hasMediaOutbox(store)) {
              for (const upload of (await store.listMedia()).filter(row => row.entryUid.toLowerCase() === operation.payload.absorbUid.toLowerCase())) {
                await store.removeMedia(upload.uploadId);
              }
            }
          }
          {
            // Layout edits and template rebuilds are one chronological resource
            // chain. Later accepted commands may consume an earlier identity.
            const layoutOps = new Map<string, LayoutReplacement[]>();
            for (const operation of appliedOperations) {
              if (operation.operationKind !== 'entry.tag-layout.set' && operation.operationKind !== 'entry.layout-template.apply') continue;
              const list = layoutOps.get(operation.entityUid.toLowerCase()) ?? [];
              list.push(operation);
              layoutOps.set(operation.entityUid.toLowerCase(), list);
            }
            for (const [uid, list] of layoutOps) {
              if (!candidate.acknowledgement) throw new Error('Tag layout settlement needs durable ACK');
              // Non-layout queued kinds (a staged facet.create) also bump the
              // layout version between originals, so the chain is monotonic
              // rather than exact; the settled snapshot anchors the end state.
              for (let index = 0; index < list.length - 1; index += 1) {
                if (causalReceipts.get(list[index]!.opId)!.resourceVersion > list[index + 1]!.baseVersion) {
                  throw new Error('Tag layout receipts do not chain onto the next frozen base');
                }
              }
              const last = list.at(-1)!;
              const receipt = causalReceipts.get(last.opId)!;
              const layout = snapshot.payload.entryTagLayouts?.find(row => row.syncUid.toLowerCase() === uid);
              const type = layout?.entryType;
              const actual = canonicalLayoutGroups(snapshot.payload.tagGroups.filter(row => row.entryType === type && row.syncUid).map(row => {
                const parent = row.parentId === null ? null : snapshot.payload.tagGroups.find(candidateRow => candidateRow.id === row.parentId && candidateRow.entryType === type);
                return { syncUid: row.syncUid!, name: row.name, groupKind: row.groupKind, parentUid: parent?.syncUid ?? null, sortOrder: row.sortOrder };
              }));
              const expected = type === undefined ? undefined : finalReplayLayoutGroups(appliedOperations, uid, type);
              if (!layout || !expected || layout.syncVersion < receipt.resourceVersion || JSON.stringify(actual) !== JSON.stringify(expected.groups)) {
                throw new Error('Tag layout snapshot lacks exact applied groups and revision');
              }
              for (const operation of list) {
                const opReceipt = causalReceipts.get(operation.opId)!;
                const proofKey=(operation.operationKind === 'entry.layout-template.apply' ? 'layoutTemplateProof.' : 'tagLayoutProof.')+operation.opId;
                const proof=JSON.stringify({receipt:opReceipt,fingerprint:operationFingerprint(operations.find(row=>row.opId===operation.opId)!)});
                if (await store.readMeta(proofKey)!==proof) await store.writeMeta(proofKey,proof);
              }
            }
          }
          for (const operation of appliedOperations) {
            if (operation.operationKind !== 'entry.tag-layout.apply') continue;
            const receipt = causalReceipts.get(operation.opId)!;
            if (!candidate.acknowledgement) throw new Error(`Tag layout apply settlement needs durable ACK (snapshot ${snapshot.header.snapshotSeq})`);
            if (!expectedReplayTags) throw new Error('Tag layout apply settlement lacks its ordered tag result');
            const proofKey='tagLayoutApplyProof.'+operation.opId;
            const proof=JSON.stringify({receipt,fingerprint:operationFingerprint(operations.find(row=>row.opId===operation.opId)!)});
            if (await store.readMeta(proofKey)!==proof) await store.writeMeta(proofKey,proof);
          }
          if (expectedReplayTags) {
            const actual = replayTagState(snapshot, new Set(expectedReplayTags.map(row => row.entryUid)));
            if (JSON.stringify(actual.sort((a,b) => a.entryUid.localeCompare(b.entryUid))) !== JSON.stringify([...expectedReplayTags].sort((a,b) => a.entryUid.localeCompare(b.entryUid)))) {
              throw new Error('Snapshot refresh failed: the ordered tag/layout result is missing');
            }
          }
          const partitionWrites=appliedOperations.filter((op):op is Extract<SyncReplayRequest,{operationKind:'gallery.partition.set'}>=>op.operationKind==='gallery.partition.set');
          for(const op of partitionWrites){
            const receipt=appliedReceipts.get(op.opId);
            const last=partitionWrites.filter(row=>row.entityUid===op.entityUid).at(-1)!;
            const owner=snapshot.payload.galleryPartitionScopes?.find(row=>row.syncUid===op.entityUid && row.entryType===op.payload.entryType);
            if(!receipt || receipt.resourceVersion!==op.baseVersion+1 || receipt.serverSeq<=0 || !candidate.acknowledgement || !online.fetchSyncChanges || snapshot.header.libraryId!==op.libraryId || snapshot.header.syncEpoch!==op.syncEpoch || (snapshot.header.changeSeq??-1)<receipt.serverSeq || !owner || owner.syncVersion<receipt.resourceVersion || owner.nsfw!==last.payload.nsfw || (snapshot.payload.gallerySettings.find(row=>row.entryType===owner.entryType)?.nsfw??false)!==last.payload.nsfw)throw new Error('Partition cleanup needs own identity/revision/value/cursor and durable ACK');
            const original=operations.find(row=>row.opId===op.opId)!;
            const proofKey='galleryPartitionProof.'+op.opId;
            const proof=JSON.stringify({receipt,fingerprint:operationFingerprint(original)});
            if(await store.readMeta(proofKey)===proof)continue;
            const journal=await online.fetchSyncChanges({libraryId:op.libraryId,syncEpoch:op.syncEpoch,protocolVersion:candidate.acknowledgement.protocolVersion,clientId,afterSeq:receipt.serverSeq-1,limit:1});
            const row=journal.changes.find(row=>row.seq===receipt.serverSeq);
            if(!row || row.entityKind!=='gallery_partition' || row.entityUid!==op.entityUid || row.resourceVersion!==receipt.resourceVersion || row.changeKind!=='update' || JSON.stringify(row.record)!==JSON.stringify({entryType:op.payload.entryType,nsfw:op.payload.nsfw}))throw new Error('Partition cleanup needs its exact canonical owner journal');
            await store.writeMeta(proofKey,proof);
          }
          for(const [opId,receipt] of commonTagReceipts){
            const operation=appliedOperations.find((row):row is CollectionCommonTagOperation=>row.operationKind==='collection.common-tag.add' && row.opId===opId)!;
            if(!candidate.acknowledgement)throw new Error('Common-tag cleanup needs durable ACK');
            validateCommonTagReceipt(operation,receipt);
            const proofKey='collectionCommonTagProof.'+opId;
            const proof=JSON.stringify({receipt,fingerprint:operationFingerprint(operations.find(row=>row.opId===opId)!)});
            if(await store.readMeta(proofKey)!==proof){await verifyCommonTagJournal(online,operation,receipt,snapshot,candidate.acknowledgement.protocolVersion,clientId,appliedOperations,causalReceipts);await store.writeMeta(proofKey,proof);}
          }
          for (const [uid,receipt] of collectionDeleteReceipts) {
            const operation=appliedOperations.find((row):row is CollectionDeleteOperation=>row.operationKind==='collection.delete' && row.entityUid===uid)!;
            if (!candidate.acknowledgement) throw new Error('Collection deletion needs durable ACK support');
            validateCollectionDeleteReceipt(operation,receipt);
            if (snapshot.header.libraryId!==operation.libraryId || snapshot.header.syncEpoch!==operation.syncEpoch || (snapshot.header.changeSeq??-1)<receipt.serverSeq
              || receipt.collectionDeleteJournal!.some(owner=>snapshot.payload.collections.some(row=>row.id===owner.id || row.syncUid?.toLowerCase()===owner.syncUid.toLowerCase()))) throw new Error('Collection deletion needs verified owned absence/cursor');
            const proofKey='collectionDeleteProof.'+operation.opId;
            const proof=JSON.stringify({receipt,fingerprint:operationFingerprint(operations.find(row=>row.opId===operation.opId)!)});
            if (await store.readMeta(proofKey)!==proof) {
              await verifyCollectionDeleteJournal(online,operation,receipt,snapshot,candidate.acknowledgement.protocolVersion,clientId);
              await store.writeMeta(proofKey,proof);
            }
            for (const prior of appliedOperations) {
              if (prior===operation || prior.entityKind!=='collection') continue;
              const owned=receipt.collectionDeleteJournal!.find(row=>row.syncUid.toLowerCase()===prior.entityUid.toLowerCase());
              if (!owned) continue;
              const ownReceipt=appliedReceipts.get(prior.opId);
              if (!ownReceipt || ((prior.operationKind==='collection.create' || ownReceipt.entityId!==undefined) && ownReceipt.entityId!==owned.id) || ownReceipt.resourceVersion<prior.baseVersion || ownReceipt.serverSeq<=0 || appliedOperations.indexOf(prior)>=appliedOperations.indexOf(operation) || ownReceipt.serverSeq>=owned.serverSeq || ownReceipt.resourceVersion>=owned.resourceVersion) throw new Error('Collection deletion cannot settle a noncausal predecessor');
            }
          }
          for (const [uid, receipt] of entryDeleteReceipts) {
            const operation = appliedOperations.find(row => row.operationKind === 'entry.delete' && row.entityUid === uid)!;
            if (snapshot.payload.entries.some(row => row.syncUid === uid || row.id === receipt.entityId)
              || snapshot.header.libraryId !== operation.libraryId || snapshot.header.syncEpoch !== operation.syncEpoch
              || (snapshot.header.changeSeq ?? -1) < receipt.serverSeq || !online.fetchSyncChanges || !candidate.acknowledgement) throw new Error('Entry deletion needs verified absence, cursor coverage and durable ACK support');
            const proofKey = 'entryDeleteProof.' + operation.opId;
            const proofIdentity = JSON.stringify({receipt,fingerprint:operationFingerprint(operations.find(row => row.opId === operation.opId)!)});
            // Previously verified foreground journal proof remains valid after ACK
            // advances the feed cursor beyond this immutable deletion.
            if (await store.readMeta(proofKey) === proofIdentity) continue;
            const proof = await online.fetchSyncChanges({libraryId:operation.libraryId,syncEpoch:operation.syncEpoch,
              protocolVersion:candidate.acknowledgement.protocolVersion,clientId,afterSeq:receipt.serverSeq-1,limit:1});
            if (!proof.changes.some(row => row.seq === receipt.serverSeq && row.entityKind === 'entry' && row.entityUid.toLowerCase() === uid.toLowerCase()
              && row.changeKind === 'delete' && row.resourceVersion === receipt.resourceVersion && row.record === null)) throw new Error('Entry deletion needs an authoritative matching delete tombstone journal');
            await store.writeMeta(proofKey, proofIdentity);
          }
          for (const [uid, receipt] of producerDeleteReceipts) {
            const operation = appliedOperations.find(row => row.operationKind === 'producer.delete' && row.entityUid === uid)!;
            if (snapshot.payload.producers.some(row => row.syncUid === uid || row.id === receipt.entityId)
              || snapshot.header.libraryId !== operation.libraryId || snapshot.header.syncEpoch !== operation.syncEpoch
              || (snapshot.header.changeSeq ?? -1) < receipt.serverSeq || !online.fetchSyncChanges || !candidate.acknowledgement) throw new Error('Author deletion needs verified absence, cursor coverage and durable ACK support');
            const proofKey = 'producerDeleteProof.' + operation.opId;
            const proofIdentity = JSON.stringify({receipt,fingerprint:operationFingerprint(operations.find(row => row.opId === operation.opId)!)});
            // Previously verified foreground journal proof remains valid after ACK
            // advances the feed cursor beyond this immutable deletion.
            if (await store.readMeta(proofKey) === proofIdentity) continue;
            const proof = await online.fetchSyncChanges({libraryId:operation.libraryId,syncEpoch:operation.syncEpoch,
              protocolVersion:candidate.acknowledgement.protocolVersion,clientId,afterSeq:receipt.serverSeq-1,limit:1});
            if (!proof.changes.some(row => row.seq === receipt.serverSeq && row.entityKind === 'producer' && row.entityUid.toLowerCase() === uid.toLowerCase()
              && row.changeKind === 'delete' && row.resourceVersion === receipt.resourceVersion && row.record === null)) throw new Error('Author deletion needs an authoritative matching delete tombstone journal');
            await store.writeMeta(proofKey, proofIdentity);
          }
          // Only matching journal/absence/cursor proof above can authorize a
          // predecessor whose receipt causally precedes the final delete.
          const settledBeforeDelete = (operation: SyncReplayRequest): boolean => {
            const deletion = entryDeleteReceipts.get(operation.entityUid);
            if (!deletion || operation.entityKind !== 'entry' || operation.operationKind === 'entry.delete') return false;
            const receipt = appliedReceipts.get(operation.opId);
            const last = appliedOperations.findIndex(row => row.operationKind === 'entry.delete' && bulkTouchesEntry(row, operation.entityUid));
            if (!receipt || appliedOperations.indexOf(operation) >= last || receipt.serverSeq >= deletion.serverSeq
              || receipt.resourceVersion >= deletion.resourceVersion) throw new Error('Entry deletion cannot settle a noncausal predecessor');
            return true;
          };
          // An absorbed Entry's own commands settle into the kept one, so its
          // owner-scoped proofs below must be read against the merged result.
          const mergeOperations = appliedOperations.filter(row => row.operationKind === 'entry.merge');
          const absorbedUids = new Set(mergeOperations.map(row => row.payload.absorbUid.toLowerCase()));
          const mergedKeepUids = new Set(mergeOperations.map(row => row.entityUid.toLowerCase()));
          const containsAll = (actual: string[], desired: string[]) => desired.every(value => actual.includes(value));
          const settledBeforeProducerDelete = (operation: SyncReplayRequest): boolean => {
            if (operation.entityKind !== 'producer' || operation.operationKind === 'producer.delete') return false;
            const deletion = producerDeleteReceipts.get(operation.entityUid);
            if (!deletion) return false;
            const receipt = appliedReceipts.get(operation.opId);
            const last = appliedOperations.findIndex(row => row.operationKind === 'producer.delete' && bulkTouchesEntry(row, operation.entityUid));
            const original = operations.find(row => row.opId === operation.opId);
            const ownerId = receipt?.entityId ?? activeBeforeReplay?.snapshot.payload.producers.find(row => row.syncUid === operation.entityUid)?.id;
            if (!original || original.entityKind !== 'producer' || original.entityUid !== operation.entityUid
              || original.libraryId !== operation.libraryId || original.syncEpoch !== operation.syncEpoch
              || !receipt || (ownerId !== undefined && ownerId !== deletion.entityId) || appliedOperations.indexOf(operation) >= last
              || receipt.serverSeq <= 0 || receipt.serverSeq >= deletion.serverSeq
              || receipt.resourceVersion < operation.baseVersion || receipt.resourceVersion >= deletion.resourceVersion) {
              throw new Error('Author deletion cannot settle a foreign or noncausal predecessor');
            }
            return true;
          };
          // Every removed Producer write needs its own original receipt, not just
          // the last folded value. Delete journal/absence/cursor were verified above.
          for (const operation of appliedOperations) settledBeforeProducerDelete(operation);
          for (const operation of appliedOperations) {
            if (operation.operationKind !== 'author.directories.set') continue;
            const scope = directoryScopes.get(operation.opId);
            const receipt = appliedReceipts.get(operation.opId);
            const original = operations.find(row => row.opId === operation.opId);
            if (!scope || !receipt || !original || original.entityUid !== operation.entityUid
              || original.libraryId !== operation.libraryId || original.syncEpoch !== operation.syncEpoch
              || receipt.resourceVersion < operation.baseVersion || receipt.serverSeq <= 0) throw new Error('Directory settlement needs its original receipt and trusted owned scope');
            const deletion = producerDeleteReceipts.get(scope.producerUid);
            if (deletion) {
              const last = appliedOperations.findIndex(row => row.operationKind === 'producer.delete' && row.entityUid === scope.producerUid);
              // Compare versions only within Directory-set; cross-owner causality is serverSeq.
              if (scope.producerId !== deletion.entityId || appliedOperations.indexOf(operation) >= last
                || receipt.serverSeq >= deletion.serverSeq
                || snapshot.payload.authorDirectorySets?.some(row => row.syncUid === operation.entityUid || row.producerId === scope.producerId)
                || snapshot.payload.authorDirectories.some(row => row.producerId === scope.producerId)) throw new Error('Author deletion cannot settle a foreign or noncausal Directory predecessor');
            } else {
              const set = snapshot.payload.authorDirectorySets?.find(row => row.syncUid === operation.entityUid);
              const later = appliedOperations.some(row => row.operationKind === 'author.directories.set' && bulkTouchesEntry(row, operation.entityUid) && appliedOperations.indexOf(row) > appliedOperations.indexOf(operation));
              const desired = operation.payload.directories.map(directory => ({...directory,entries:directory.entries.filter(entry => {
                const deleted = entryDeleteReceipts.get(entry.syncUid);
                if (!deleted) return true;
                const last = appliedOperations.findIndex(row => row.operationKind === 'entry.delete' && bulkTouchesEntry(row, entry.syncUid));
                if (appliedOperations.indexOf(operation) >= last || receipt.serverSeq >= deleted.serverSeq) throw new Error('Entry deletion cannot settle a noncausal Directory membership');
                return false;
              })}));
              const scopeOwner = snapshot.payload.producers.find(row=>row.syncUid===scope.producerUid);
              if (!set || set.producerId !== scopeOwner?.id || set.syncVersion < receipt.resourceVersion
                || (!later && JSON.stringify(producerDirectoriesFromSnapshot(snapshot,set.producerId)) !== JSON.stringify(desired))) throw new Error('Snapshot refresh failed: Directory final owner/value is missing');
            }
          }
          // Verify the final extension timeline before publishing or ACKing a candidate.
          // Cursor coverage alone does not prove the new nullable fields or rating class.
          const profiles = new Map<string,Record<string,unknown>>();
          for (const op of appliedOperations) if (op.operationKind === 'producer.create' || op.operationKind === 'producer.update') {
            const {directorySetUid,...profile} = op.payload as typeof op.payload & {directorySetUid?:string}; void directorySetUid;
            profiles.set(op.entityUid,{...profiles.get(op.entityUid),...profile});
          }
          for (const [uid,desired] of profiles) {
            const writes = appliedOperations.filter(row => row.entityUid === uid && (row.operationKind === 'producer.create' || row.operationKind === 'producer.update'));
            if (writes.length && writes.every(settledBeforeProducerDelete)) continue;
            const owner = snapshot.payload.producers.find(row => row.syncUid === uid);
            const create = appliedOperations.find(row => row.operationKind === 'producer.create' && row.entityUid === uid);
            if (!owner || (create && owner.id !== appliedReceipts.get(create.opId)?.entityId)
              || Object.entries(desired).some(([key,value]) => Reflect.get(owner,key) !== value)) throw new Error('Snapshot refresh failed: standalone Author profile/identity is missing');
          }
          for (const op of appliedOperations) if (op.operationKind==='producer.create' && op.payload.directorySetUid!==undefined && !settledBeforeProducerDelete(op)) {
            const owner=snapshot.payload.producers.find(row=>row.syncUid===op.entityUid);
            if (!owner || !snapshot.payload.authorDirectorySets?.some(set=>set.producerId===owner.id && set.syncUid===op.payload.directorySetUid)) throw new Error('Snapshot refresh failed: independent Directory seed identity is missing');
          }
          const durations = new Map<string, number | null>();
          const anchors = new Map<string, string | null>();
          const selfValues = new Map<string, ProducerRatingOperation>();
          const layouts = new Map<string, RatingLayoutOperation>();
          for (const operation of appliedOperations) {
            if ((operation.operationKind === 'entry.create' || operation.operationKind === 'entry.update') && operation.payload.durationSeconds !== undefined) durations.set(operation.entityUid, operation.payload.durationSeconds);
            if (operation.operationKind === 'producer.update' && operation.payload.galleryAnchor !== undefined) anchors.set(operation.entityUid, operation.payload.galleryAnchor);
            if (operation.operationKind === 'producer.rating.set') selfValues.set(`${operation.entityUid}:${operation.payload.slotUid}`, operation);
            if (operation.operationKind === 'rating-layout.slots.set') layouts.set(operation.entityUid, operation);
          }
          for (const [uid, desired] of durations) {
            const writes = appliedOperations.filter(row => row.entityUid === uid && (row.operationKind === 'entry.update' || row.operationKind === 'entry.create') && row.payload.durationSeconds !== undefined);
            if (writes.length > 0 && writes.every(settledBeforeDelete)) continue;
            const owner = snapshot.payload.entries.find(row => row.syncUid === uid);
            const original = activeBeforeReplay?.snapshot.payload.entries.find(row => row.syncUid === uid);
            if (!owner || (original && owner.id !== original.id) || owner.durationSeconds !== desired) throw new Error('Snapshot refresh failed: duration final value or owner is missing');
          }
          for (const [uid, desired] of anchors) {
            const writes = appliedOperations.filter(row => row.entityUid === uid && row.operationKind === 'producer.update' && row.payload.galleryAnchor !== undefined);
            if (writes.length && writes.every(settledBeforeProducerDelete)) continue;
            const owner = snapshot.payload.producers.find(row => row.syncUid === uid);
            const original = activeBeforeReplay?.snapshot.payload.producers.find(row => row.syncUid === uid);
            if (!owner || (original && owner.id !== original.id) || owner.galleryAnchor !== desired) throw new Error('Snapshot refresh failed: stored Author anchor is missing');
          }
          for (const operation of selfValues.values()) {
            if (settledBeforeProducerDelete(operation)) continue;
            const owner = snapshot.payload.producers.find(row => row.syncUid === operation.entityUid);
            const slot = snapshot.payload.ratingSlots.find(row => row.syncUid === operation.payload.slotUid);
            const original = activeBeforeReplay?.snapshot.payload.producers.find(row => row.syncUid === operation.entityUid);
            const deleted = [...layouts.values()].some(layout => layout.payload.deletedSlotUids?.includes(operation.payload.slotUid));
            if (deleted && !slot) continue;
            if (!owner || (original && owner.id !== original.id) || !slot || slot.subjectKind !== (operation.payload.subjectKind ?? 'producer')
              || (snapshot.payload.producerRatingValues.find(row => row.producerId === owner.id && row.slotId === slot.id)?.stars ?? null) !== operation.payload.stars) throw new Error('Snapshot refresh failed: Author rating class/value is missing');
          }
          for (const operation of layouts.values()) {
            const layout = snapshot.payload.ratingLayouts?.find(row => row.syncUid === operation.entityUid);
            const original = activeBeforeReplay?.snapshot.payload.ratingLayouts?.find(row => row.syncUid === operation.entityUid);
            const kind = operation.payload.subjectKind ?? original?.subjectKind;
            if (!layout || !kind || (layout.syncVersion < (appliedReceipts.get(operation.opId)?.resourceVersion ?? Number.MAX_SAFE_INTEGER)) || layout.subjectKind !== kind || (original && layout.entryType !== original.entryType)
              || operation.payload.slots.some(slot => !snapshot.payload.ratingSlots.some(row => row.syncUid === slot.syncUid && row.subjectKind === kind && row.entryType === layout.entryType && row.name === slot.name && row.sortOrder === slot.sortOrder))
              || operation.payload.deletedSlotUids?.some(uid => snapshot.payload.ratingSlots.some(row => row.syncUid === uid))) throw new Error('Snapshot refresh failed: rating layout class/final slots are missing');
            if (kind === 'entry' && operation.payload.deletedSlotUids?.length) {
              const actualSlots = snapshot.payload.ratingSlots.filter(row => row.subjectKind === 'entry' && row.entryType === layout.entryType)
                .sort((a,b) => a.sortOrder-b.sortOrder).map(({syncUid,name,sortOrder}) => ({syncUid,name,sortOrder}));
              const removedIds = new Set(appliedOperations.flatMap(applied => applied.operationKind === 'rating-layout.slots.set' && applied.entityUid === operation.entityUid
                ? (applied.payload.deletedSlotUids ?? []).flatMap(uid => activeBeforeReplay?.snapshot.payload.ratingSlots.filter(slot => slot.syncUid === uid).map(slot => slot.id) ?? []) : []));
              if (layout.syncVersion !== appliedReceipts.get(operation.opId)?.resourceVersion
                || JSON.stringify(actualSlots) !== JSON.stringify(operation.payload.slots)
                || snapshot.payload.entryRatingValues.some(value => removedIds.has(value.slotId))) throw new Error('Snapshot refresh failed: Entry rating layout exact revision/slots/deleted values disagree');
              for (const applied of appliedOperations) {
                if (applied.operationKind !== 'rating-layout.slots.set' || applied.entityUid !== operation.entityUid) continue;
                const receipt = appliedReceipts.get(applied.opId)!;
                const stored = operations.find(row => row.opId === applied.opId)!;
                const fingerprint = operationFingerprint(stored);
                const key = `entryRatingLayoutProof:${applied.opId}`;
                const saved = await store.readMeta(key);
                const proof = saved ? JSON.parse(saved) as {fingerprint:string;receipt:typeof receipt} : undefined;
                if (proof?.fingerprint !== fingerprint || JSON.stringify(proof.receipt) !== JSON.stringify(receipt)) {
                  const entry = activeBeforeReplay?.snapshot.payload.entries.find(row => row.type === layout.entryType);
                  if (!entry || !online.getEntryRatingLayoutContext) throw new Error('Entry rating layout lacks bounded own journal proof');
                  const context = await online.getEntryRatingLayoutContext(entry.id,applied.opId);
                  const journal = context.predecessor;
                  if (!journal || context.libraryId !== applied.libraryId || context.syncEpoch !== applied.syncEpoch
                    || context.syncUid !== applied.entityUid || context.entryType !== layout.entryType
                    || journal.opId !== applied.opId || journal.entityUid !== applied.entityUid
                    || journal.resourceVersion !== receipt.resourceVersion || journal.serverSeq !== receipt.serverSeq
                    || receipt.resourceVersion !== applied.baseVersion + ratingLayoutVersionDelta(applied)) throw new Error('Entry rating layout own receipt/journal disagrees');
                  await store.writeMeta(key,JSON.stringify({fingerprint,receipt,journal}));
                }
              }
            }
          }
          if (snapshot.header.changeSeq === undefined || snapshot.header.changeSeq < maxAppliedServerSeq) {
            throw new Error(
              `Snapshot refresh failed: change sequence ${String(snapshot.header.changeSeq)} does not cover replay ${maxAppliedServerSeq}`,
            );
          }
          const currentLibraryId = first?.libraryId
            ?? activeBeforeReplay?.snapshot.header.libraryId;
          const currentSyncEpoch = first?.syncEpoch
            ?? activeBeforeReplay?.snapshot.header.syncEpoch;
          if (currentLibraryId === undefined || currentSyncEpoch === undefined) {
            throw new Error('Snapshot refresh failed: no paired offline library identity');
          }
          // Fold the applied timeline per owner. A later complete set intentionally
          // removes earlier create/append rows; append after that set must survive.
          const contentTimelines = new Map<string, {contents: PendingOfflineEntryContentValue[]; complete: boolean}>();
          for (const operation of appliedOperations) {
            if (operation.operationKind !== 'entry.create' && operation.operationKind !== 'entry.content.append'
              && !(operation.operationKind === 'entry.contents.set' && operation.payload.parentCreateOpId !== undefined)) continue;
            const timeline = contentTimelines.get(operation.entityUid) ?? {contents: [], complete: false};
            if (operation.operationKind === 'entry.create') timeline.contents = (operation.payload.contents ?? []).map(row => ({...row}));
            if (operation.operationKind === 'entry.contents.set') {
              timeline.contents = operation.payload.contents.map(row => ({...row}));
              timeline.complete = true;
            }
            if (operation.operationKind === 'entry.content.append') {
              timeline.contents.push({...operation.payload.content, sortOrder: Math.max(-1, ...timeline.contents.map(row => row.sortOrder)) + 1});
            }
            contentTimelines.set(operation.entityUid, timeline);
          }
          for (const [uid, timeline] of contentTimelines) {
            if (absorbedUids.has(uid.toLowerCase())) continue;
            const owner = snapshot.payload.entries.find(row => row.syncUid === uid);
            if (!owner || owner.id !== appliedContentOwnerIds.get(uid)) throw new Error('Snapshot refresh failed: pending Content owner identity is missing');
            const actual = snapshot.payload.entryContents.filter(row => row.entryId === owner.id);
            const merged = mergedKeepUids.has(uid.toLowerCase());
            if ((timeline.complete && !merged && actual.length !== timeline.contents.length) || timeline.contents.some(content =>
              !actual.some(row => row.syncUid === content.syncUid && row.contentType === content.contentType
                && row.content === content.content && (!timeline.complete || row.sortOrder === content.sortOrder)))) {
              throw new Error('Snapshot refresh failed: pending Content final timeline is missing');
            }
          }
          const lastAppliedMetadata = new Map<string, Record<string, unknown>>();
          for (const operation of appliedOperations) {
            if (operation.operationKind !== 'entry.update' || operation.payload.parentCreateOpId === undefined) continue;
            const desired = lastAppliedMetadata.get(operation.entityUid) ?? {};
            for (const key of ['title', 'uploadDate', 'pageCount', 'durationSeconds'] as const) {
              if (Object.hasOwn(operation.payload, key)) desired[key] = operation.payload[key];
            }
            lastAppliedMetadata.set(operation.entityUid, desired);
          }
          for (const [uid, desired] of lastAppliedMetadata) {
            if (absorbedUids.has(uid.toLowerCase())) continue;
            const owner = snapshot.payload.entries.find(row => row.syncUid === uid);
            // A merge applied later owns the kept Entry's title.
            if (!owner || owner.id !== appliedMetadataOwnerIds.get(uid)
              || (!mergedKeepUids.has(uid.toLowerCase()) && Object.entries(desired).some(([key, value]) => owner[key as 'title' | 'uploadDate' | 'pageCount' | 'durationSeconds'] !== value))) {
              throw new Error('Snapshot refresh failed: pending metadata desired fields are missing');
            }
          }
          const lastAppliedAuthors = new Map<string, string[]>();
          for (const operation of appliedOperations) {
            if (operation.operationKind === 'entry.authors.set' && (operation.payload.parentCreateOpId !== undefined || operation.payload.producerCreates !== undefined || appliedOperations.some(row => row.operationKind === 'entry.author.create-and-link' && bulkTouchesEntry(row, operation.entityUid)))) {
              lastAppliedAuthors.set(operation.entityUid, [...operation.payload.producerUids]);
            }
            if (operation.operationKind === 'entry.author.create-and-link') {
              const before = lastAppliedAuthors.get(operation.entityUid) ?? operation.baseValues.producerUids;
              lastAppliedAuthors.set(operation.entityUid, [...new Set([...before, operation.payload.producerUid])]);
            }
          }
          for (const [uid, producerUids] of lastAppliedAuthors) {
            if (absorbedUids.has(uid.toLowerCase())) continue;
            const writes = appliedOperations.filter(row => row.entityUid === uid && (row.operationKind === 'entry.authors.set' || row.operationKind === 'entry.author.create-and-link'));
            if (writes.length > 0 && writes.every(settledBeforeDelete)) continue;
            if (!snapshot.payload.entries.some(row => row.syncUid?.toLowerCase() === uid.toLowerCase() && row.id === appliedContentOwnerIds.get(uid))) {
              throw new Error('Snapshot refresh failed: pending Author owner identity is missing');
            }
            const actual = pendingOwnerSnapshotAuthors(snapshot, uid);
            const desired = producerUids.map(uid => uid.toLowerCase()).sort();
            const merged = mergedKeepUids.has(uid.toLowerCase());
            if (merged ? !containsAll(actual, desired) : JSON.stringify(actual) !== JSON.stringify(desired)) {
              throw new Error('Snapshot refresh failed: pending Author desired set is missing');
            }
          }
          // A canonical-name/alias reuse can return an existing Tag whose UUID
          // differs from the local origin. Only a verified receipt ID plus the
          // authoritative canonical name reconciles it; never rewrite the queue.
          for (const operation of appliedOperations) {
            if (operation.operationKind !== 'entry.tag.create') continue;
            const tag = snapshot.payload.tags.find(row => row.id === appliedTagIds.get(operation.entityUid.toLowerCase()));
            const normalized = normalizeTag(operation.payload.name);
            const alias = snapshot.payload.taxonomyAliases?.find(row => row.vocabulary === 'entry' && row.normalizedAlias === normalized && row.normalizedCanonical !== '');
            if (!tag || normalizeTag(tag.name) !== (alias?.normalizedCanonical ?? normalized)) throw new Error('Snapshot refresh failed: Tag receipt identity is missing');
          }
          for (const operation of appliedOperations) {
            if (operation.operationKind !== 'entry.facet.create') continue;
            const consumed = appliedOperations.slice(appliedOperations.indexOf(operation) + 1).some(op =>
              (op.operationKind === 'entry.tag-layout.set' || op.operationKind === 'entry.layout-template.apply')
              && op.baseValues.groups.some(group => group.syncUid.toLowerCase() === operation.entityUid.toLowerCase()));
            // A later verified layout command may rename/remove/rebuild this
            // Facet. Its exact final groups were checked above as one chain.
            if (consumed) continue;
            const facet = snapshot.payload.tagGroups.find(row => row.id === appliedFacetIds.get(operation.entityUid.toLowerCase()));
            const section = snapshot.payload.tagGroups.find(row => row.syncUid?.toLowerCase() === operation.payload.sectionUid.toLowerCase());
            if (!facet || facet.groupKind !== 'facet' || facet.name !== operation.payload.name || facet.entryType !== operation.payload.entryType
              || !section || section.groupKind !== 'section' || section.entryType !== operation.payload.entryType || facet.parentId !== section.id) throw new Error('Snapshot refresh failed: Facet receipt identity is missing');
          }
          const lastAppliedTags = new Map<string, EntryTagsOperation>();
          for (const operation of appliedOperations) {
            if (operation.operationKind === 'entry.tags.set') {
              lastAppliedTags.set(operation.entityUid, operation);
            }
          }
          for (const operation of lastAppliedTags.values()) {
            if (settledBeforeDelete(operation)) continue;
            if (absorbedUids.has(operation.entityUid.toLowerCase())) continue;
            const entry = snapshot.payload.entries.find(row => row.syncUid === operation.entityUid);
            if (!entry || entry.id !== appliedTagOwnerIds.get(operation.entityUid.toLowerCase())) throw new Error('Snapshot refresh failed: pending Tag owner identity is missing');
            if (expectedReplayTags?.some(row => row.entryUid === operation.entityUid.toLowerCase())) continue;
            const actual = snapshot.payload.entryTags.filter(row => row.entryId === entry.id).map(row => ({
              name: normalizeTag(snapshot.payload.tags.find(tag => tag.id === row.tagId)?.name ?? ''), facetId: row.facetId,
            })).sort((a, b) => a.name.localeCompare(b.name));
            const desired = operation.payload.tags.map(row => {
              const receiptTag = row.tagUid === undefined ? undefined : snapshot.payload.tags.find(tag => tag.id === appliedTagIds.get(row.tagUid!.toLowerCase()));
              const alias = snapshot.payload.taxonomyAliases?.find(alias => alias.vocabulary === 'entry' && alias.normalizedAlias === normalizeTag(row.name) && alias.normalizedCanonical !== '');
              return { name: receiptTag ? normalizeTag(receiptTag.name) : alias?.normalizedCanonical ?? normalizeTag(row.name),
                facetId: row.facetUid === undefined ? row.facetId : appliedFacetIds.get(row.facetUid.toLowerCase()) ?? snapshot.payload.tagGroups.find(facet => facet.syncUid?.toLowerCase() === row.facetUid!.toLowerCase())?.id };
            })
              .sort((a, b) => a.name.localeCompare(b.name));
            const merged = mergedKeepUids.has(operation.entityUid.toLowerCase());
            if (merged ? !containsAll(actual.map(row => `${row.name}|${row.facetId}`), desired.map(row => `${row.name}|${row.facetId}`))
              : JSON.stringify(actual) !== JSON.stringify(desired)) throw new Error('Snapshot refresh failed: pending Tag desired set is missing');
          }
          const lastDeletion = new Map<string, SyncEntryMediaOperation>();
          for (const operation of appliedOperations) {
            if (operation.operationKind === 'entry.media.set' && deletionProofs.has(operation.opId)) lastDeletion.set(operation.entityUid,operation);
          }
          for (const operation of lastDeletion.values()) {
            const proof = deletionProofs.get(operation.opId)!;
            const receipt = deletionReceipts.get(operation.opId)!;
            if (settledBeforeDelete(operation)) {
              const deletion = entryDeleteReceipts.get(operation.entityUid)!;
              if (proof.entityId !== deletion.entityId || receipt.entityId !== deletion.entityId) throw new Error('Entry deletion cannot settle foreign media order proof');
              continue;
            }
            const owner = snapshot.payload.entries.find(row=>row.syncUid===operation.entityUid);
            if (!owner || owner.id !== proof.entityId || owner.id !== receipt.entityId || (owner.syncVersion ?? 0) < receipt.resourceVersion
              || JSON.stringify([...(owner.coverRef ? [owner.coverRef] : []), ...owner.previewRefs]) !== JSON.stringify(proof.refs)) {
              throw new Error('Snapshot refresh failed: media order survivors are missing from the authoritative Entry');
            }
            for (const [i, original] of proof.originals.entries()) {
              // No cache bytes means no byte-identity claim. Never hash a renamed
              // URL after mutation and pretend it proves the reviewed original.
              if (!original) continue;
              const response = await fetch(online.assetUrl(proof.refs[i]!), {cache:'no-store'});
              if (!response.ok || await sha256Hex(await response.blob()) !== original.sha256) throw new Error('Snapshot refresh failed: media order survivor bytes do not match the cached original');
            }
          }
          for (const upload of appliedMedia) {
            if (!upload.existingEntry) continue;
            const receipt = mediaReceipts.get(upload.uploadId)!;
            const deletion = entryDeleteReceipts.get(upload.entryUid);
            if (deletion) {
              if (receipt.uploadId !== upload.uploadId || receipt.entityId !== deletion.entityId || receipt.serverSeq >= deletion.serverSeq
                || receipt.resourceVersion >= deletion.resourceVersion) throw new Error('Entry deletion cannot settle noncausal media');
              continue;
            }
            const owner = snapshot.payload.entries.find(row => row.syncUid === upload.entryUid);
            let expectedRef: string | undefined = receipt.relativeRef;
            let expectedPosition = upload.kind === 'cover' ? 0 : upload.ordinal + 1;
            const mediaEvents = [
              ...appliedMedia.filter(row => row.kind === 'cover' && row.entryUid === upload.entryUid && row.uploadId !== upload.uploadId)
                .map(row => ({kind:'cover' as const, receipt:mediaReceipts.get(row.uploadId)!})),
              ...appliedOperations.filter((operation):operation is Extract<SyncReplayRequest,{operationKind:'entry.media.set'}> => operation.operationKind === 'entry.media.set' && operation.entityUid === upload.entryUid)
                .map(operation => ({kind:'order' as const, receipt:appliedReceipts.get(operation.opId)!, operation})),
            ].filter(event => event.receipt.serverSeq > receipt.serverSeq)
              .sort((a,b) => a.receipt.serverSeq - b.receipt.serverSeq);
            for (const event of mediaEvents) {
              if (event.receipt.entityId !== receipt.entityId || event.receipt.resourceVersion < receipt.resourceVersion) throw new Error('Media successor receipt belongs to another owner or revision');
              if (expectedRef === undefined) continue;
              if (event.kind === 'cover') {
                // A later accepted cover replaces slot zero. A cover already
                // moved into previews remains there and must still be verified.
                if (expectedPosition === 0) expectedRef = undefined;
              } else {
                const position = event.operation.payload.refs.indexOf(expectedRef);
                expectedPosition = position;
                expectedRef = position < 0 ? undefined : renamedEntryMediaRefs(receipt.entityId, event.operation.payload.refs)[position];
              }
            }
            if (!owner || owner.id !== receipt.entityId || (owner.syncVersion ?? 0) < receipt.resourceVersion
              || (expectedRef !== undefined && [owner.coverRef, ...owner.previewRefs][expectedPosition] !== expectedRef)) {
              throw new Error('Snapshot refresh failed: applied media receipt is missing from the authoritative Entry');
            }
            if (expectedRef !== undefined) {
              const response = await fetch(online.assetUrl(expectedRef), {cache:'no-store'});
              if (!response.ok || await sha256Hex(await response.blob()) !== upload.sha256) throw new Error('Snapshot refresh failed: applied media bytes do not match');
            }
          }
          await store.writeMeta('verifiedReplayProjection', JSON.stringify({
            checksum: snapshot.header.checksum,
            operations: operations.filter(row => appliedOperations.some(applied => applied.opId === row.opId)).map(operationFingerprint),
            media: appliedMedia.map(row => row.uploadId),
          }));
          const applied = await applySnapshot(snapshot, {
            store,
            expectedBase: activeBeforeReplay,
            expectedClientId: clientId,
            ...(replayBase ? {expectedRevision:replayBase.revision} : {}),
            ...(candidate.acknowledgement ? {acknowledgement:candidate.acknowledgement} : {}),
            currentLibraryId,
            currentSyncEpoch,
            ...(activeBeforeReplay === null
              ? {}
              : { currentSnapshotSeq: activeBeforeReplay.snapshot.header.snapshotSeq }),
          });
          // A follow-up edit can move the store revision while this pass is
          // fetching its receipt snapshot. Never relax the install guard or
          // retire that pass. Retry the same IDs plus new work from a fresh boundary.
          if (!applied.ok && applied.failure.reason === 'stale-snapshot' && localPasses > 0
            && editAtStart !== entryEditRevision && isOnlineMode()) {
            retryNewEdit = true;
            return;
          }
          if (!applied.ok) throw new Error(`Snapshot refresh failed: ${applied.failure.reason}`);
          const reconciledAuthors: Record<string, number> = {};
          for (const operation of appliedOperations) {
            if (operation.operationKind !== 'entry.author.create-and-link') continue;
            const producer = snapshot.payload.producers.find((row) => row.syncUid?.toLowerCase() === operation.payload.producerUid.toLowerCase());
            const entry = snapshot.payload.entries.find((row) => row.syncUid?.toLowerCase() === operation.entityUid.toLowerCase());
            if (producer === undefined || producer.id !== appliedProducerIds.get(operation.payload.producerUid) || (entry === undefined && !settledBeforeDelete(operation))) {
              throw new Error('Snapshot refresh did not include the new Author identity or final relation');
            }
            reconciledAuthors[String(localCollectionId(operation.payload.producerUid))] = producer.id;
          }
          await acknowledgeSnapshotCandidate(online, store, candidate, applied.generationId, applied.revision);
          await store.removeApplied(appliedOperations.map(row => row.opId));
          if (hasMediaOutbox(store)) {
            for (const upload of appliedMedia) await store.removeMedia(upload.uploadId);
          }
          if(store.editLocalFinalState){
            const controlled=new Set([...(boundary?.local.media.flatMap(row=>row.compiled?[row.compiled.opId]:[])??[]),...(boundary?.local.deleted.flatMap(row=>row.compiledOpId?[row.compiledOpId]:[])??[])]);
            for(const op of appliedOperations)if(controlled.has(op.opId)){
              const version=deletionReceipts.get(op.opId)?.resourceVersion??appliedReceipts.get(op.opId)?.resourceVersion;
              if(version!==undefined)await store.editLocalFinalState({kind:'ack',opId:op.opId,serverVersion:version});
            }
          }
          await options.nativeTransfers?.reconcile();
          invalidateOfflineLibrary();
          if (options.state !== undefined) {
            options.state.reconciledAuthorIds = reconciledAuthors;
            options.state.lastReplaySnapshotSeq = snapshot.header.snapshotSeq;
          }
          const reconciled = new Map<number, number>();
          for (const operation of appliedOperations) {
            if (operation.operationKind !== 'collection.create') continue;
            const row = snapshot.payload.collections.find((collection) => collection.syncUid === operation.entityUid);
            if (row !== undefined) reconciled.set(localCollectionId(operation.entityUid), row.id);
          }
          if (reconciled.size > 0) {
            for (const listener of reconciliationListeners) {
              try { listener(reconciled); } catch { /* A view cannot undo a committed replay. */ }
            }
          }
        }
      } catch (cause) {
        replayError = cause instanceof Error ? cause.message : String(cause);
        if (attemptedOpId !== null) {
          await store.update(attemptedOpId, { status: 'pending', lastError: replayError });
        }
        if (attemptedUploadId !== null && hasMediaOutbox(store)) {
          await store.updateMedia(attemptedUploadId, { status: 'pending', lastError: replayError });
        }
      } finally {
        await setReplayStateFromStore(replayError);
      }
    })().finally(() => {
      replayPromise = null;
    });
    const pass=replayPromise;
    await pass;
    if (retryNewEdit) return replayPendingOperations(reconcileConnected, localPasses - 1);
    if(localPasses>0 && options.state?.lastReplayError==null && await compileLocalFinalResults())await replayPendingOperations(reconcileConnected,localPasses-1);
  }

  async function discardBlockedOfflineOperations(): Promise<void> {
    if (!hasOutbox(store)) return;
    const operations = await store.list();
    const active = await readActiveSnapshot(store);
    const currentLibraryId = active?.snapshot.header.libraryId;
    const currentSyncEpoch = active?.snapshot.header.syncEpoch;
    const firstBlockedIndexByEntity = new Map<string, number>();
    const blockedRatingSlotUids = new Set<string>();
    operations.forEach((operation, index) => {
      if (operation.status !== 'conflict' && operation.status !== 'failed'
        && (currentLibraryId === undefined || (operation.libraryId === currentLibraryId && operation.syncEpoch === currentSyncEpoch))) return;
      const ownKey = `${operation.entityKind}:${operation.entityUid}`;
      if (!firstBlockedIndexByEntity.has(ownKey)) firstBlockedIndexByEntity.set(ownKey, index);
      try {
        const blocked = transportOperation(operation);
        for (const key of referencedEntityKeys(blocked)) {
          if (!firstBlockedIndexByEntity.has(key)) firstBlockedIndexByEntity.set(key, index);
        }
        for (const uid of newlyCreatedRatingSlotUids(blocked)) blockedRatingSlotUids.add(uid);
      } catch {
        // Unknown envelopes are still discarded only along their own entity chain.
      }
    });
    const discarded = operations.filter((operation, index) => {
      const ownKey = `${operation.entityKind}:${operation.entityUid}`;
      const blockedIndex = firstBlockedIndexByEntity.get(ownKey);
      if (blockedIndex !== undefined && index >= blockedIndex) return true;
      try {
        const parsed = transportOperation(operation);
        return referencedEntityKeys(parsed).some((key) => {
          const dependencyIndex = firstBlockedIndexByEntity.get(key);
          return dependencyIndex !== undefined && index >= dependencyIndex;
        }) || referencedRatingSlotUids(parsed).some((uid) => blockedRatingSlotUids.has(uid));
      } catch {
        return false;
      }
    });
    const discardedCreateEntityUids = new Set(discarded
      .filter((operation) => operation.operationKind === 'entry.create')
      .map((operation) => operation.entityUid));
    // Media-only failure discard also needs a tombstone before source deletion.
    await options.nativeTransfers?.pause();
    await store.removeMany(discarded.map((operation) => operation.opId));
    if (hasMediaOutbox(store)) {
      const media = await store.listMedia();
      const failedCoverOwners = new Set(media.filter(row=>row.kind==='cover' && row.status==='failed').map(row=>row.entryUid));
      const failedPreviewOrdinals = new Map<string, number>();
      for (const upload of media) {
        if (upload.status === 'failed' && upload.kind === 'preview') {
          failedPreviewOrdinals.set(upload.entryUid,
            Math.min(upload.ordinal, failedPreviewOrdinals.get(upload.entryUid) ?? Infinity));
        }
      }
      await Promise.all(media
        .filter((upload) => upload.status === 'failed' || discardedCreateEntityUids.has(upload.entryUid)
          || failedCoverOwners.has(upload.entryUid)
          || (upload.kind === 'preview'
            && upload.ordinal >= (failedPreviewOrdinals.get(upload.entryUid) ?? Infinity)))
        .map((upload) => store.removeMedia(upload.uploadId)));
    }
    invalidateOfflineLibrary();
    await setReplayStateFromStore();
  }

  void setReplayStateFromStore().catch(() => undefined);

  async function sendPartition(row:PendingSyncOperation):Promise<{resourceVersion:number;serverSeq:number}|undefined>{
    if(!hasOutbox(store) || !online.replaySyncOperation)throw new Error('Canonical partition replay unavailable');
    const operation=transportOperation(row);
    syncReplayRequestSchema.parse(operation);
    await store.update(row.opId,{lastAttemptAt:new Date().toISOString(),lastError:null});
    let applied:{resourceVersion:number;serverSeq:number}|undefined;
    try{
      const result=await online.replaySyncOperation(operation);
      if(result.opId!==row.opId)throw new Error('Partition receipt identity mismatch');
      if(result.status==='applied'){
        if(result.resourceVersion!==row.baseVersion+1 || result.serverSeq<=0)throw new Error('Invalid partition receipt revision');
        applied={resourceVersion:result.resourceVersion,serverSeq:result.serverSeq};
        // A command success is not snapshot/ACK authority. Keep the original until
        // explicit saved-copy reconciliation; no-copy never downloads a library here.
      }else if(result.status==='conflict' || result.status==='failed')await store.update(row.opId,{status:result.status,lastError:JSON.stringify(result)});
      else throw new Error('Partition needs fresh identity; retain original');
    }catch(cause){
      if(!isOfflineTransportError(cause))throw cause;
      await store.update(row.opId,{lastError:String(cause)});
    }
    await setReplayStateFromStore();
    return applied;
  }
  const partitionStaging = new Map<string,Promise<void>>();
  let commonTagStaging:Promise<unknown>=Promise.resolve();
  let conversionStaging:Promise<unknown>=Promise.resolve();
  async function sendConnectedConversion(row:PendingSyncOperation):Promise<Awaited<ReturnType<GalleryApi['convertEntryAuthors']>>> {
    if(!hasOutbox(store) || !online.replaySyncOperation)throw new Error('Missing canonical conversion transport');
    const op=transportOperation(row);
    if(op.operationKind!=='entry.authors.convert-to-multi')throw new Error('Invalid conversion original');
    for(const flag of ['offlineMutations','offlineEntryMultiAuthorConversion'])if(await store.readMeta('capability.'+flag)!=='1')throw new Error('Conversion is not available under offline; retain original');
    const marker=await store.readMeta('connectedConversion.'+row.opId);
    if(!marker || JSON.parse(marker).fingerprint!==operationFingerprint(row))throw new Error('Missing exact connected conversion original');
    await store.update(row.opId,{lastAttemptAt:new Date().toISOString(),lastError:null});
    const result=await online.replaySyncOperation(op);
    if(result.opId!==op.opId)throw new Error('Conversion receipt identity mismatch');
    if(result.status!=='applied'){
      await store.update(row.opId,{status:result.status==='failed'?'failed':'conflict',lastError:result.status});
      throw new Error('Conversion original requires reconciliation: '+result.status);
    }
    const context=JSON.parse(marker).context as import('@t3/shared').SyncEntryConversionContext;
    if(!result.conversion || result.entityId!==context.entry.id || result.conversion.entryId!==context.entry.id || !result.conversionJournal?.length || result.conversionJournal.at(-1)?.seq!==result.serverSeq || !result.conversionAuthorIdentities || result.conversionTargetVersion===undefined)throw new Error('Missing canonical conversion receipt');
    await store.writeMeta('connectedConversionReceipt.'+row.opId,JSON.stringify({fingerprint:operationFingerprint(row),receipt:result}));
    await setReplayStateFromStore();invalidateOfflineLibrary();
    return result.conversion;
  }
  async function connectedConversion(entryId:number) {
    if(!hasOutbox(store) || entryId<=0)throw new Error('Conversion needs a server-synced Entry and durable queue');
    await ensureClientIdentity();const pending=await store.list();
    // Retry the sealed original before reading the now-pruned Authors.
    for(const row of pending.filter(row=>row.operationKind==='entry.authors.convert-to-multi')){
      const marker=await store.readMeta('connectedConversion.'+row.opId);
      if(marker && JSON.parse(marker).context.entry.id===entryId){
        if(row.status!=='pending')throw new Error('Conversion owner is held');
        await facade.getSyncCapabilities({replay:false});return sendConnectedConversion(row);
      }
    }
    const capabilities=await facade.getSyncCapabilities({replay:false});
    if(capabilities.featureFlags?.offlineMutations===false || capabilities.featureFlags?.offlineEntryMultiAuthorConversion===false)throw new Error('Conversion is not available under offline; current capability off');
    if(capabilities.featureFlags?.offlineMutations!==true || capabilities.featureFlags.offlineEntryMultiAuthorConversion!==true){
      if(pending.length)throw new Error('Retain canonical originals under capability downgrade');
      return online.convertEntryAuthors(entryId);
    }
    if(!online.getEntryConversionContext)throw new Error('Missing bounded conversion context');
    const {syncEntryConversionContextSchema}=await import('@t3/shared');
    const context=syncEntryConversionContextSchema.parse(await online.getEntryConversionContext(entryId));
    const active=await readActiveSnapshot(store);
    if(context.libraryId!==capabilities.libraryId || context.syncEpoch!==capabilities.syncEpoch || context.entry.id!==entryId || (active && (active.snapshot.header.libraryId!==context.libraryId || active.snapshot.header.syncEpoch!==context.syncEpoch)))throw new Error('Foreign conversion library/Entry identity');
    if(active){
      const owner=active.snapshot.payload.entries.find(row=>row.id===entryId);
      if(owner && owner.syncUid!==context.entry.syncUid)throw new Error('Foreign conversion Entry identity');
      for(const author of context.authors){const known=active.snapshot.payload.producers.find(row=>row.id===author.id);if(known && known.syncUid!==author.producerUid)throw new Error('Foreign conversion Author identity');}
      if(context.target){const known=active.snapshot.payload.producers.find(row=>row.id===context.target!.id);if(known && known.syncUid!==context.target.producerUid)throw new Error('Foreign conversion target identity');}
    }
    const scope=new Set([`entry:${context.entry.syncUid.toLowerCase()}`,...context.authors.map(row=>`producer:${row.producerUid.toLowerCase()}`),...(context.target?[`producer:${context.target.producerUid.toLowerCase()}`]:[]),...context.cascadeOwners.map(row=>`${row.entityKind}:${row.entityUid.toLowerCase()}`)]);
    for(const row of pending){
      if(row.clientId!==clientId || row.libraryId!==context.libraryId || row.syncEpoch!==context.syncEpoch)throw new Error('Foreign queued identity; retain originals');
      const op=transportOperation(row);
      if([`${op.entityKind}:${op.entityUid.toLowerCase()}`,...referencedEntityKeys(op)].some(key=>scope.has(key.toLowerCase())))throw new Error('Conversion touched owner has pending or held work');
    }
    if(hasMediaOutbox(store) && (await store.listMedia()).some(row=>row.entryUid===context.entry.syncUid))throw new Error('Conversion Entry media is pending');
    if(context.target && context.authors.length===1 && context.authors[0]?.producerUid===context.target.producerUid)return {entryId,multiAuthorId:context.target.id,multiAuthorName:'multiple author',convertedAuthors:[]};
    if(context.authors.length<2)throw new Error('Conversion needs at least two Authors');
    const targetUid=context.target?.producerUid??randomUUID();
    const row=createPendingSyncOperation({clientId,libraryId:context.libraryId,syncEpoch:context.syncEpoch,entityKind:'entry',entityUid:context.entry.syncUid,operationKind:'entry.authors.convert-to-multi',baseVersion:context.entry.syncVersion,baseValues:{authors:context.authors.map(author=>({producerUid:author.producerUid,name:author.name,version:author.version,workUids:author.workUids})),target:context.target?{producerUid:context.target.producerUid,version:context.target.version}:null,cascadeOwners:context.cascadeOwners},payload:{targetUid}},{randomUUID});
    const normalized={...row,...transportOperation(row)} as PendingSyncOperation;
    // Persist bounded aliases/identity separately; never install this scope as a library generation.
    await store.writeMeta('connectedConversion.'+row.opId,JSON.stringify({fingerprint:operationFingerprint(normalized),context}));
    await enqueueDurably(normalized);await setReplayStateFromStore();
    return sendConnectedConversion(normalized);
  }
  const collectionDeleteInFlight = new Map<number,Promise<void>>();
  const facade: GalleryApi = {
    ...online,
    async convertEntryAuthors(entryId) {
      const stage=async()=>{
      if (!hasOutbox(store)) throw new Error('Conversion needs a durable local queue');
      if (isOnlineMode()) return connectedConversion(entryId);
      for (const flag of ['offlineMutations', 'offlineEntryMultiAuthorConversion']) {
        if (await store.readMeta(`capability.${flag}`) !== '1') throw new Error('Conversion is not available under offline; update this copy online');
      }
      const active = await readActiveSnapshot(store);
      if (!active) throw new Error('Conversion needs a trusted saved copy');
      const snapshot = active.snapshot;
      {
        // A work that has never reached the server has no Author versions or
        // work lists to freeze, so the gesture degenerates to exactly what it
        // means here: make the multiple-author Author its only Author.
        const queuedKey = await pendingEntryLocalKey(entryId);
        if (queuedKey !== null) {
          const projected = snapshotWithOverlays(snapshot, await store.list());
          const current = projected.payload.entryProducers
            .filter(row => row.entryId === entryId)
            .map(row => projected.payload.producers.find(producer => producer.id === row.producerId))
            .filter((producer): producer is NonNullable<typeof producer> => producer !== undefined && producer.syncUid !== undefined);
          const existingTarget = projected.payload.producers.find(row => (
            row.syncUid !== undefined && row.name.replace(/[A-Z]/g, char => char.toLowerCase()) === 'multiple author'
          ));
          if (current.length < 2
            && !(current.length === 1 && existingTarget !== undefined && current[0]!.syncUid === existingTarget.syncUid)) {
            throw new Error('Conversion needs at least two Authors');
          }
          const created = existingTarget === undefined ? await enqueueOfflinePendingEntryAuthorCreate(queuedKey, 'multiple author') : undefined;
          const targetUid = existingTarget?.syncUid ?? created!.producerUid;
          await enqueueOfflinePendingEntryAuthors(queuedKey, [targetUid]);
          invalidateOfflineLibrary();
          return { entryId, multiAuthorId: existingTarget?.id ?? localCollectionId(targetUid), multiAuthorName: 'multiple author',
            convertedAuthors: current.filter(row => row.syncUid !== targetUid).map(row => ({ id: row.id, name: row.name })) };
        }
      }
      const entry = snapshot.payload.entries.find(row => row.id === entryId);
      if (!entry?.syncUid || !entry.syncVersion || entry.id <= 0) throw new Error('Conversion needs a server-synced Entry');
      const pending = await store.list();

      const authors = snapshot.payload.entryProducers.filter(row => row.entryId === entryId).sort((a,b) => a.producerId-b.producerId).map(relation => {
        const producer = snapshot.payload.producers.find(row => row.id === relation.producerId);
        if (!producer?.syncUid || !producer.syncVersion || producer.id <= 0) throw new Error('Conversion needs trusted Author identities');
        const workUids = snapshot.payload.entryProducers.filter(row => row.producerId === producer.id).map(row => {
          const work = snapshot.payload.entries.find(entry => entry.id === row.entryId);
          if (!work?.syncUid) throw new Error('Conversion needs complete work identities');
          return work.syncUid;
        }).sort();
        return {producerUid:producer.syncUid,name:producer.name,version:producer.syncVersion,workUids};
      });
      const target = snapshot.payload.producers.filter(row => row.name.replace(/[A-Z]/g,char=>char.toLowerCase()) === 'multiple author').sort((a,b)=>a.id-b.id)[0];
      if (target && (!target.syncUid || !target.syncVersion || target.id <= 0)) throw new Error('Conversion target identity is unavailable');
      if (authors.length < 2 && !(authors.length === 1 && authors[0]?.producerUid === target?.syncUid)) throw new Error('Conversion needs at least two Authors');
      const targetUid = target?.syncUid ?? randomUUID();
      const operation = createPendingSyncOperation({clientId,libraryId:snapshot.header.libraryId,syncEpoch:snapshot.header.syncEpoch,
        entityKind:'entry',entityUid:entry.syncUid,operationKind:'entry.authors.convert-to-multi',baseVersion:entry.syncVersion,
        baseValues:{authors,target:target?{producerUid:targetUid,version:target.syncVersion!}:null,cascadeOwners:conversionCascadeOwners(snapshot,authors.map(row=>row.producerUid))},payload:{targetUid}}, {randomUUID});
      const normalized = {...operation,...transportOperation(operation)} as PendingSyncOperation;
      const scope=new Set([`entry:${entry.syncUid.toLowerCase()}`,...referencedEntityKeys(transportOperation(normalized))]);
      for(const row of pending){const op=transportOperation(row);if([`${op.entityKind}:${op.entityUid.toLowerCase()}`,...referencedEntityKeys(op)].some(key=>scope.has(key.toLowerCase())))throw new Error('Conversion touched owner has pending or held work');}
      await enqueueDurably(normalized);
      setReplayStateFromOperations([...pending,normalized]); invalidateOfflineLibrary(); setMode('offline');
      return {entryId,multiAuthorId:target?.id ?? localCollectionId(targetUid),multiAuthorName:'multiple author',
        convertedAuthors:authors.filter(row=>row.producerUid!==targetUid).map(row=>({id:snapshot.payload.producers.find(owner=>owner.syncUid===row.producerUid)!.id,name:row.name}))};
      };
      const task=conversionStaging.then(stage);conversionStaging=task.catch(()=>undefined);return task;
    },
    async mergeAuthorEntries(input) {
      if (isOnlineMode()) {
        try {
          return await online.mergeAuthorEntries(input);
        } catch (cause) {
          if (!isOfflineTransportError(cause)) throw cause;
          setMode('offline');
          if (options.state !== undefined) options.state.lastFallbackAt = new Date().toISOString();
          return enqueueEntryMerge(input, cause);
        }
      }
      return enqueueEntryMerge(input);
    },
    async listEntrySources(entryId) {
      if (isOnlineMode()) {
        try {
          return await online.listEntrySources(entryId);
        } catch (cause) {
          if (!isOfflineTransportError(cause) && !(cause instanceof OfflineReadTimeout)) throw cause;
          setMode('offline');
          if (options.state !== undefined) options.state.lastFallbackAt = new Date().toISOString();
        }
      }
      const active = await readActiveSnapshot(store);
      if (!active) return [];
      return offlineEntrySources(snapshotWithOverlays(active.snapshot, await listOperations()), entryId);
    },
    async createSection(input) {
      const enqueue = async (cause?: unknown) => {
        const sectionUid = randomUUID(), defaultFacetUid = randomUUID();
        let sortOrder = 0;
        await enqueueTagLayout(input.entryType, (groups, projected) => {
          const existing = projected.payload.tagGroups.find(row => row.entryType === input.entryType && row.groupKind === 'section' && row.name === input.name.trim());
          if (existing) { sortOrder = existing.sortOrder; return groups; }
          sortOrder = groups.filter(row => row.groupKind === 'section').reduce((max, row) => Math.max(max, row.sortOrder), -1) + 1;
          return [...groups,
            { syncUid: sectionUid, name: input.name, groupKind: 'section' as const, parentUid: null, sortOrder },
            { syncUid: defaultFacetUid, name: '', groupKind: 'facet' as const, parentUid: sectionUid, sortOrder: 0 }];
        }, cause);
        return { id: localCollectionId(sectionUid), entryType: input.entryType, name: input.name, sortOrder, defaultFacetId: localCollectionId(defaultFacetUid) };
      };
      if (isOnlineMode()) {
        try {
          return await online.createSection(input);
        } catch (cause) {
          if (!isOfflineTransportError(cause)) throw cause;
          setMode('offline');
          if (options.state !== undefined) options.state.lastFallbackAt = new Date().toISOString();
          return enqueue(cause);
        }
      }
      return enqueue();
    },
    async renameSection(sectionId, name) {
      const enqueue = async (cause?: unknown) => {
        const section = await resolveTagGroup(sectionId);
        await enqueueTagLayout(section.entryType, groups => groups.map(row => row.syncUid === section.syncUid ? { ...row, name } : row), cause);
      };
      if (isOnlineMode()) {
        try {
          await online.renameSection(sectionId, name);
          return;
        } catch (cause) {
          if (!isOfflineTransportError(cause)) throw cause;
          setMode('offline');
          if (options.state !== undefined) options.state.lastFallbackAt = new Date().toISOString();
          await enqueue(cause);
          return;
        }
      }
      await enqueue();
    },
    async deleteSection(sectionId) {
      const enqueue = async (cause?: unknown) => {
        const section = await resolveTagGroup(sectionId);
        await enqueueTagLayout(section.entryType, (groups, projected) => {
          const facets = groups.filter(row => row.groupKind === 'facet' && row.parentUid?.toLowerCase() === section.syncUid.toLowerCase());
          const facetIds = new Set(facets.map(row => row.syncUid.toLowerCase()));
          const occupied = projected.payload.entryTags.some(row => projected.payload.tagGroups.some(facet => facetIds.has(facet.syncUid!.toLowerCase()) && facet.id === row.facetId));
          if (occupied) throw new Error('The Section still has tags assigned');
          return groups.filter(row => row.syncUid !== section.syncUid && !facetIds.has(row.syncUid.toLowerCase()));
        }, cause);
      };
      if (isOnlineMode()) {
        try {
          await online.deleteSection(sectionId);
          return;
        } catch (cause) {
          if (!isOfflineTransportError(cause)) throw cause;
          setMode('offline');
          if (options.state !== undefined) options.state.lastFallbackAt = new Date().toISOString();
          await enqueue(cause);
          return;
        }
      }
      await enqueue();
    },
    async deleteFacet(facetId) {
      const enqueue = async (cause?: unknown) => {
        const facet = await resolveTagGroup(facetId);
        await enqueueTagLayout(facet.entryType, (groups, projected) => {
          const occupied = projected.payload.entryTags.some(row => row.facetId === facetId);
          if (occupied) throw new Error('The Facet still has tags assigned');
          return groups.filter(row => row.syncUid !== facet.syncUid);
        }, cause);
      };
      if (isOnlineMode()) {
        try {
          await online.deleteFacet(facetId);
          return;
        } catch (cause) {
          if (!isOfflineTransportError(cause)) throw cause;
          setMode('offline');
          if (options.state !== undefined) options.state.lastFallbackAt = new Date().toISOString();
          await enqueue(cause);
          return;
        }
      }
      await enqueue();
    },
    async reorderSectionFacets(sectionId, orderedFacetIds) {
      const enqueue = async (cause?: unknown) => {
        const section = await resolveTagGroup(sectionId);
        await enqueueTagLayout(section.entryType, (groups, projected) => {
          const order = new Map(orderedFacetIds.map((id, index) => [id, index]));
          return groups.map(row => {
            const local = projected.payload.tagGroups.find(candidate => candidate.syncUid?.toLowerCase() === row.syncUid.toLowerCase());
            const position = local !== undefined ? order.get(local.id) : undefined;
            return row.groupKind === 'facet' && row.parentUid?.toLowerCase() === section.syncUid.toLowerCase() && position !== undefined
              ? { ...row, sortOrder: position }
              : row;
          });
        }, cause);
      };
      if (isOnlineMode()) {
        try {
          await online.reorderSectionFacets(sectionId, orderedFacetIds);
          return;
        } catch (cause) {
          if (!isOfflineTransportError(cause)) throw cause;
          setMode('offline');
          if (options.state !== undefined) options.state.lastFallbackAt = new Date().toISOString();
          await enqueue(cause);
          return;
        }
      }
      await enqueue();
    },
    async applyEntryTagLayout(entryId) {
      if (isOnlineMode()) {
        try {
          return await online.applyEntryTagLayout(entryId);
        } catch (cause) {
          if (!isOfflineTransportError(cause)) throw cause;
          setMode('offline');
          if (options.state !== undefined) options.state.lastFallbackAt = new Date().toISOString();
          return enqueueEntryTagLayoutApply(entryId, cause);
        }
      }
      return enqueueEntryTagLayoutApply(entryId);
    },
    async applyEntryLayoutTemplate(entryId) {
      if (isOnlineMode()) {
        try {
          return await online.applyEntryLayoutTemplate(entryId);
        } catch (cause) {
          if (!isOfflineTransportError(cause)) throw cause;
          setMode('offline');
          if (options.state !== undefined) options.state.lastFallbackAt = new Date().toISOString();
          return enqueueLayoutTemplateApply(entryId, cause);
        }
      }
      return enqueueLayoutTemplateApply(entryId);
    },
    async addCollectionTag(collectionId,name) {
      const stage=async()=>{
        if(normalizeTag(name)==='')throw new Error('tag name cannot be empty');
        if(!hasOutbox(store))throw new Error('Common-tag needs a durable local queue');
        await ensureClientIdentity();
        if(isOnlineMode())await facade.getSyncCapabilities({replay:false});
        for(const flag of ['offlineMutations','offlineCollectionManagement','offlineCollectionCommonTag'])if(await store.readMeta('capability.'+flag)!=='1')throw new Error('Common-tag is not available under offline');
        const active=await readActiveSnapshot(store);const rows=await store.list();let context:import('@t3/shared').SyncCollectionCommonTagContext;
        if(isOnlineMode()){
          if(!online.getCollectionCommonTagContext)throw new Error('Missing bounded common-tag preflight');
          context=await online.getCollectionCommonTagContext(collectionId,name);
          if(active && (active.snapshot.header.libraryId!==context.libraryId || active.snapshot.header.syncEpoch!==context.syncEpoch))throw new Error('Foreign common-tag library');
          if(rows.length){
            if(!active || rows.some(row=>row.clientId!==clientId || !syncReplayRequestSchema.safeParse(transportOperation(row)).success))throw new Error('Unknown queued common-tag context');
            const anchor=snapshotCommonTagContext(active.snapshot,collectionId,name);
            if(JSON.stringify(anchor)!==JSON.stringify(context))throw new Error('Connected common-tag baseline changed; retain queued originals');
            context=snapshotCommonTagContext(snapshotWithOverlays(active.snapshot,rows),collectionId,name);
          }
        }else{
          if(!active)throw new Error('Missing saved common-tag context');
          const projected=snapshotWithOverlays(active.snapshot,rows);
          // Validates saved / local-create origin on every Collection in the scope.
          snapshotCollectionIdentity(projected,collectionId,parsedEntryOperations(rows),clientId);
          context=snapshotCommonTagContext(projected,collectionId,name);
        }
        if(rows.some(row=>row.libraryId!==context.libraryId || row.syncEpoch!==context.syncEpoch))throw new Error('Retain queued identity');
        if(rows.some(row=>row.operationKind==='collection.delete' && [context.syncUid,...context.baseValues.scope.children.map(row=>row.syncUid)].includes(row.entityUid)))throw new Error('Collection deletion already queued');
        const operation=createPendingSyncOperation({clientId,libraryId:context.libraryId,syncEpoch:context.syncEpoch,entityKind:'collection',entityUid:context.syncUid,operationKind:'collection.common-tag.add',baseVersion:context.syncVersion,baseValues:context.baseValues,payload:{name:name,tagUid:context.baseValues.tag?.syncUid??randomUUID()}},{randomUUID});
        // One durable enqueue is the entire local commit boundary.
        await enqueueDurably(operation);invalidateOfflineLibrary();await setReplayStateFromStore();
        const result={tagId:context.baseValues.tag?active?.snapshot.payload.tags.find(row=>row.syncUid===context.baseValues.tag!.syncUid)?.id??null:null,...commonTagCounts(context.baseValues)};
        if(isOnlineMode())await replayPendingOperations();
        return result;
      };
      const task=commonTagStaging.then(stage,stage);commonTagStaging=task.catch(()=>undefined);return task;
    },
    async deleteCollection(collectionId) {
      const existing=collectionDeleteInFlight.get(collectionId);
      if (existing) return existing;
      const task=(async()=>{
      if (!hasOutbox(store)) throw new Error('Collection deletion needs a durable local queue');
      const active=await readActiveSnapshot(store);const rows=await store.list();
      let identity:import('@t3/shared').SyncCollectionIdentity|undefined;
      if (active) {
        const projected=snapshotWithOverlays(active.snapshot,rows);
        try {identity=snapshotCollectionIdentity(projected,collectionId,parsedEntryOperations(rows),clientId);} catch(cause) {if (!isOnlineMode()) throw cause;}
      }
      if (!identity) {
        if (!isOnlineMode() || !online.getCollectionSyncIdentity) throw new Error('Collection deletion is not available under offline: missing stable scope');
        await ensureClientIdentity();identity=await online.getCollectionSyncIdentity(collectionId);
        if (active && (active.snapshot.header.libraryId!==identity.libraryId || active.snapshot.header.syncEpoch!==identity.syncEpoch)) throw new Error('Collection deletion belongs to another offline library');
        if (rows.some(row=>row.libraryId!==identity!.libraryId || row.syncEpoch!==identity!.syncEpoch)) throw new Error('Retain existing queued identity');
        // Unknown baseline cannot predict the effect of attempted predecessor SQL.
        if (rows.some(row=>row.entityKind==='collection' && [identity!.syncUid,...identity!.scope.children.map(child=>child.syncUid)].includes(row.entityUid))) throw new Error('Reconcile queued Collection scope before bounded connected deletion');
      }
      if (isOnlineMode() && (await store.readMeta('capability.offlineMutations')!=='1' || await store.readMeta(COLLECTION_MANAGEMENT_CAPABILITY_KEY)!=='1' || await store.readMeta('capability.offlineCollectionDelete')!=='1')) await facade.getSyncCapabilities({replay:false});
      if (await store.readMeta('capability.offlineMutations')!=='1' || await store.readMeta(COLLECTION_MANAGEMENT_CAPABILITY_KEY)!=='1' || await store.readMeta('capability.offlineCollectionDelete')!=='1') throw new Error('Collection deletion is not available under offline');
      if (rows.some(row=>row.operationKind==='collection.delete' && row.entityUid===identity!.syncUid)) return;
      const operation=createPendingSyncOperation({clientId,libraryId:identity.libraryId,syncEpoch:identity.syncEpoch,entityKind:'collection',entityUid:identity.syncUid,operationKind:'collection.delete',baseVersion:identity.syncVersion,baseValues:identity.scope,payload:{}},{randomUUID});
      await enqueueDurably(operation);invalidateOfflineLibrary();await setReplayStateFromStore();
      if (isOnlineMode()) await replayPendingOperations();
      })();
      collectionDeleteInFlight.set(collectionId,task);
      try {await task;} finally {collectionDeleteInFlight.delete(collectionId);}
    },
    async deleteAuthor(entryId) {
      if (entryId <= 0) throw new Error('Pending Author creation must be reconciled before ordinary deletion');
      if (!hasOutbox(store)) throw new Error('Author deletion needs a durable local queue');
      const active = await readActiveSnapshot(store);
      let owner: Pick<SyncSnapshot['payload']['producers'][number], 'id' | 'syncUid' | 'syncVersion'> | undefined = active?.snapshot.payload.producers.find(row => row.id === entryId);
      let identity: {libraryId:string;syncEpoch:string} | undefined = active?.snapshot.header;
      let onlineIdentity = false;
      if (!owner?.syncUid || !owner.syncVersion) {
        // Connected ordinary actions must not require Download offline library.
        // Resolve only this row, never fabricate a UID/version or use numeric DELETE.
        if (!isOnlineMode() || !online.getAuthorSyncIdentity) throw new Error('Author deletion needs a saved stable identity; refresh this offline copy');
        await ensureClientIdentity();
        const current = await online.getAuthorSyncIdentity(entryId);
        if (active && (current.libraryId !== active.snapshot.header.libraryId || current.syncEpoch !== active.snapshot.header.syncEpoch)) {
          throw new Error('Author deletion identity differs from this offline copy');
        }
        const queued = await store.list();
        if (queued.some(row => row.libraryId !== current.libraryId || row.syncEpoch !== current.syncEpoch)) throw new Error('Retain queued work before changing sync identity');
        if (queued.some(row => row.operationKind === 'producer.create' && row.entityUid === current.syncUid)) {
          // An uncertain create's children use origin ownership, not ordinary
          // row-version arithmetic. Verify/ACK them before sealing deletion;
          // never guess their future version or rewrite attempted originals.
          await replayPendingOperations();
          if ((await store.list()).some(row => row.entityUid === current.syncUid)) throw new Error('Pending Author creation needs reconciliation before ordinary deletion');
          const reconciled = (await readActiveSnapshot(store))?.snapshot.payload.producers.find(row => row.syncUid === current.syncUid);
          if (!reconciled?.syncVersion || reconciled.id !== entryId) throw new Error('Pending Author creation has no verified surviving identity');
          owner = reconciled;
        } else owner = current;
        identity = current;
        onlineIdentity = true;
      }
      if (!identity || !owner?.syncUid || !owner.syncVersion) throw new Error('Author deletion needs a saved stable identity; refresh this offline copy');
      if (await store.readMeta('capability.offlineMutations') !== '1' || await store.readMeta('capability.offlineAuthorDelete') !== '1') throw new Error(isOnlineMode() ? 'Refresh this offline copy to enable Author deletion' : 'Author deletion is not available under offline');
      const rows = await store.list();
      if (rows.some(row => row.operationKind === 'producer.delete' && row.entityUid === owner.syncUid)) return;
      const prior = parsedEntryOperations(rows).filter(row => row.entityKind === 'producer' && row.entityUid === owner.syncUid);
      const media: never[] = [];
      if (onlineIdentity && media.length) throw new Error('Reconcile queued media before deleting an Author missing from the saved copy');
      const baseVersion = onlineIdentity
        ? Math.max(owner.syncVersion, ...prior.map(row => row.baseVersion + producerVersionDelta(row)))
        : owner.syncVersion + prior.reduce((n,row) => n + producerVersionDelta(row),0);
      const op = createPendingSyncOperation({clientId, libraryId:identity.libraryId, syncEpoch:identity.syncEpoch,
        entityKind:'producer',entityUid:owner.syncUid,operationKind:'producer.delete',
        baseVersion,
        baseValues:{},payload:{}}, {randomUUID});
      // Always persist before attempting transport: uncertain online deletion retries
      // the original UUID/body through receipts, never numeric DELETE or new identity.
      await enqueueDurably(op); invalidateOfflineLibrary(); await setReplayStateFromStore();
      if (isOnlineMode()) await replayPendingOperations();
    },
    async deleteEntry(entryId, deleteOptions) {
      if(store.captureLocalFinalState && store.editLocalFinalState){
        const captured=await store.captureLocalFinalState();
        const active=snapshotState(captured.generationId,captured.snapshot,captured.revision).active;
        const entry=active?snapshotWithOverlays(active.snapshot,captured.operations).payload.entries.find(row=>row.id===entryId || row.syncUid && localCollectionId(row.syncUid)===entryId):undefined;
        if(entry?.syncUid && active){
          if(entry.id>0 && await store.readMeta('capability.offlineEntryDelete')!=='1')throw new Error('This library does not support Entry deletion');
          const wasOnline=isOnlineMode();
          await store.editLocalFinalState({kind:'delete',intent:{entryUid:entry.syncUid,clientId,libraryId:active.snapshot.header.libraryId,syncEpoch:active.snapshot.header.syncEpoch,revision:randomUUID()}});
          if (deletionOwners?.generationId !== active.generationId) {
            deletionOwners = {
              generationId: active.generationId,
              ids: new Map(active.snapshot.payload.entries.flatMap(row => row.syncUid ? [[row.syncUid, row.id] as const] : [])),
            };
          }
          invalidateOfflineLibrary();
          if (deleteOptions?.deferSync) {
            projectPendingDeletes = true;
            // The local transaction already succeeded. Status and transport are
            // separate so a slow or failed replay cannot hold the detail open.
            void setReplayStateFromStore().then(() => {
              if (wasOnline) return replayPendingOperations();
            }).catch(cause => {
              if (options.state) options.state.lastReplayError = cause instanceof Error ? cause.message : String(cause);
            });
            return;
          }
          setMode('offline');
          await setReplayStateFromStore();
          if (wasOnline) await replayPendingOperations();
          return;
        }
      }
      if (entryId <= 0) {
        // Deliberately refused, not a limitation of the offline copy: the queued
        // originals of a work that has not been created yet must be reconciled
        // (or discarded explicitly from the offline library) so nothing typed
        // here is lost silently.
        throw new Error('This work was created offline and is still pending; let it sync before deleting it');
      }
      if (!hasOutbox(store)) throw new Error('Entry deletion needs a durable local queue');
      const active = await readActiveSnapshot(store);
      let owner: Pick<SyncSnapshot['payload']['entries'][number], 'id' | 'syncUid' | 'syncVersion'> | undefined = active?.snapshot.payload.entries.find(row => row.id === entryId);
      let identity: {libraryId:string;syncEpoch:string} | undefined = active?.snapshot.header;
      let onlineIdentity = false;
      if (!owner?.syncUid || !owner.syncVersion) {
        // Connected ordinary actions must not require Download offline library.
        // Resolve only this row, never fabricate a UID/version or use numeric DELETE.
        if (!isOnlineMode() || !online.getEntrySyncIdentity) throw new Error('Entry deletion needs a saved stable identity; refresh this offline copy');
        await ensureClientIdentity();
        const current = await online.getEntrySyncIdentity(entryId);
        if (active && (current.libraryId !== active.snapshot.header.libraryId || current.syncEpoch !== active.snapshot.header.syncEpoch)) {
          throw new Error('Entry deletion identity differs from this offline copy');
        }
        const queued = await store.list();
        if (queued.some(row => row.libraryId !== current.libraryId || row.syncEpoch !== current.syncEpoch)) throw new Error('Retain queued work before changing sync identity');
        if (queued.some(row => row.operationKind === 'entry.create' && row.entityUid === current.syncUid)) {
          // An uncertain create's children use origin ownership, not ordinary
          // row-version arithmetic. Verify/ACK them before sealing deletion;
          // never guess their future version or rewrite attempted originals.
          await replayPendingOperations();
          if ((await store.list()).some(row => row.entityUid === current.syncUid)) throw new Error('Pending Entry creation needs reconciliation before ordinary deletion');
          const reconciled = (await readActiveSnapshot(store))?.snapshot.payload.entries.find(row => row.syncUid === current.syncUid);
          if (!reconciled?.syncVersion || reconciled.id !== entryId) throw new Error('Pending Entry creation has no verified surviving identity');
          owner = reconciled;
        } else owner = current;
        identity = current;
        onlineIdentity = true;
      }
      if (!identity || !owner?.syncUid || !owner.syncVersion) throw new Error('Entry deletion needs a saved stable identity; refresh this offline copy');
      if (await store.readMeta('capability.offlineMutations') !== '1' || await store.readMeta('capability.offlineEntryDelete') !== '1') throw new Error('Refresh this offline copy to enable Entry deletion');
      const rows = await store.list();
      if (rows.some(row => row.operationKind === 'entry.delete' && row.entityUid === owner.syncUid)) return;
      const prior = parsedEntryOperations(rows).filter(row => row.entityKind === 'entry' && row.entityUid === owner.syncUid);
      const media = hasMediaOutbox(store) ? (await store.listMedia()).filter(row => row.entryUid === owner.syncUid) : [];
      if (onlineIdentity && media.length) throw new Error('Reconcile queued media before deleting an Entry missing from the saved copy');
      const baseVersion = onlineIdentity
        ? Math.max(owner.syncVersion, ...prior.map(row => row.baseVersion + entryVersionDelta(row)))
        : owner.syncVersion + prior.reduce((n,row) => n + entryVersionDelta(row),0) + parsedMediaOrderOperations(rows).filter(row => row.entityUid === owner.syncUid).length + media.length;
      const op = createPendingSyncOperation({clientId, libraryId:identity.libraryId, syncEpoch:identity.syncEpoch,
        entityKind:'entry',entityUid:owner.syncUid,operationKind:'entry.delete',
        baseVersion,
        baseValues:{},payload:{}}, {randomUUID});
      // Always persist before attempting transport: uncertain online deletion retries
      // the original UUID/body through receipts, never numeric DELETE or new identity.
      await enqueueDurably(op); invalidateOfflineLibrary(); await setReplayStateFromStore();
      if (isOnlineMode()) await replayPendingOperations();
    },
    async uploadEntryMedia(entryId, kind, file) {
      if(store.editLocalFinalState && (mode==='offline' || entryId<0 || readLocalFinalState(await store.readMeta(LOCAL_FINAL_STATE_KEY)).media.length>0))return stageLocalImage(entryId,kind,file);
      const enqueue = async () => {
        if (!hasMediaOutbox(store) || !store.enqueueExistingEntryMedia || !store.captureSnapshot) throw new Error('Offline media storage is unavailable');
        if (await store.readMeta('capability.existingEntryMedia') !== '1') throw new Error('Existing Entry media is not enabled; refresh the offline copy');
        const captured = await store.captureSnapshot();
        const active = captured.active;
        const entry = active?.snapshot.payload.entries.find(row => row.id === entryId && row.id > 0);
        if (!active || !entry?.syncUid) {
          // Staged media addresses a server-side position, so a work that has
          // not reached the server cannot take more images yet. Its composer
          // carried the initial Cover/Previews, which do upload with the create.
          if (await pendingEntryLocalKey(entryId) !== null) {
            throw new Error('This work was created offline; let it sync before adding more images');
          }
          throw new Error('Existing Entry is unavailable in the offline copy');
        }
        if (!ALLOWED_MEDIA_TYPES.has(file.type as StagedMediaUpload['mimeType']) || file.size <= 0 || file.size > MAX_STAGED_MEDIA_BYTES) throw new Error('Unsupported offline image type or size');
        const rows = await store.listMedia();
        const prior = rows.filter(row => row.entryUid === entry.syncUid);
        if (prior.some(row => !row.existingEntry || row.status !== 'pending')) throw new Error('Earlier media needs review before adding images');
        const operations = await store.list();
        const predecessor = parsedMediaOrderOperations(operations).filter(row => bulkTouchesEntry(row, entry.syncUid)).at(-1);
        const canonical = predecessor ? renamedEntryMediaRefs(entry.id, predecessor.payload.refs) : [entry.coverRef, ...entry.previewRefs];
        let cover = canonical[0] ?? null;
        const previews = canonical.slice(1).filter((ref): ref is string => ref !== null);
        const extensions = {'image/avif':'avif','image/gif':'gif','image/jpeg':'jpg','image/png':'png','image/webp':'webp'};
        for (const row of prior.sort((a,b) => a.kind === b.kind ? a.ordinal-b.ordinal : a.kind === 'cover' ? -1 : 1)) {
          const name = row.kind === 'cover' ? 'cover' : row.ordinal === 0 ? 'preview' : `preview-${row.ordinal+1}`;
          const ref = `/api/assets/entries/${entry.id}/${name}.${row.uploadId}.${extensions[row.mimeType]}`;
          if (row.kind === 'cover') cover = ref; else previews.push(ref);
        }
        // A declared replacement swaps the frozen occupied cover slot; a queued
        // cover or reordering still needs foreground review before another one.
        const pendingCover = prior.some(row => row.kind === 'cover');
        if (kind === 'cover' && pendingCover) throw new Error('Offline media cannot replace an occupied cover or reorder pending media');
        const replace = kind === 'cover' && cover !== null;
        const ordinal = kind === 'cover' ? 0 : previews.length;
        if (ordinal > 31 || (ordinal > 0 && await store.readMeta(MEDIA_MULTIPLE_PREVIEWS_CAPABILITY_KEY) !== '1')) throw new Error('Multiple offline previews are unavailable');
        let uploadId=randomUUID();
        try { uploadId=await options.nativeTransfers?.allocateUploadId?.() ?? uploadId; }catch { /* old/uncertain native originals remain foreground replayable, not cancelable */ }
        const upload: StagedMediaUpload = {uploadId,libraryId:active.snapshot.header.libraryId,syncEpoch:active.snapshot.header.syncEpoch,entryUid:entry.syncUid,kind,ordinal,mimeType:file.type as StagedMediaUpload['mimeType'],byteLength:file.size,sha256:await sha256Hex(file),blob:file,existingEntry:{expectedCoverRef:cover,expectedPreviewRefs:previews},...(replace?{replace:true}:{}),status:'pending',lastAttemptAt:null,lastError:null};
        await store.enqueueExistingEntryMedia(upload,{snapshot:JSON.stringify(active.snapshot),revision:captured.revision,media:mediaQueueIdentity(rows),operations:operationQueueIdentity(operations)});
        invalidateOfflineLibrary(); setMode('offline');
        try { await setReplayStateFromStore(); } catch { /* durable commit already succeeded */ }
        try { await options.nativeTransfers?.handoff(); } catch { /* original media remains available to foreground retry */ }
        return (await loadOfflineLibrary())!.getEntry(entryId);
      };
      const touchedNow = async (): Promise<string[]> => {
        const entry = await entryMediaRefsOf(entryId);
        return entry;
      };
      if (mode === 'offline') return enqueue();
      if (hasMediaOutbox(store) && (await store.listMedia()).length) return enqueue();
      try {
        const entry = await online.uploadEntryMedia(entryId,kind,file);
        await forgetEntryMedia(await touchedNow());
        return entry;
      } catch (cause) {
        if (!isOfflineTransportError(cause)) throw cause;
        if(store.editLocalFinalState)return stageLocalImage(entryId,kind,file);
        return enqueue();
      }
    },
    /**
     * Deletes and/or reorders an Entry's media by handing over the whole list
     * in its new order — the first ref is the cover.
     *
     * Online this is an ordinary REST write beside the upload above; offline
     * (or when the write does not reach the server) it becomes one durable
     * command carrying the revision the person actually reviewed, so the
     * server refuses a list that moved underneath them.
     */
    async getEntryMediaRemovalBlockReason(entryId) {
      if(store.editLocalFinalState)return null;
      // A code, not a sentence: the page owns the wording (and the language).
      // The three reasons are different situations and must not be conflated —
      // a cover that was never sent is not an "uncertain attempt" (reported from
      // the device, where the editor refused with the wrong sentence).
      if(entryId<=0)return 'no-server-row';
      if(!hasMediaOutbox(store))return null;
      const active=await readActiveSnapshot(store);const uid=active?.snapshot.payload.entries.find(row=>row.id===entryId)?.syncUid;
      const staged=(await store.listMedia()).filter(row=>row.entryUid===uid);
      if(!staged.length)return null;
      if(staged.some(row=>row.status!=='pending' || row.lastAttemptAt!==null))return 'upload-uncertain';
      if(staged.some(row=>row.kind!=='preview'))return 'cover-not-uploaded';
      if(options.nativeTransfers && !await options.nativeTransfers.inspectPreviewCancel?.(staged))return 'native-uncertain';
      return null;
    },
    async setEntryMediaOrder(entryId, refs) {
      if(store.editLocalFinalState && (mode==='offline' || entryId<0 || readLocalFinalState(await store.readMeta(LOCAL_FINAL_STATE_KEY)).media.length>0))return saveLocalMediaSelection(entryId,refs);
      // The record the callers get back is the copy's own view of the Entry,
      // already wearing the order that was just queued.
      const recordFrom = (snapshot: SyncSnapshot): EntryRecordDto => {
        const row = snapshot.payload.entries.find((candidate) => candidate.id === entryId);
        if (row === undefined) throw new Error('This Entry is not in the offline copy yet; sync it first');
        return {
          id: row.id, title: row.title, type: row.type,
          coverRef: row.coverRef ?? null, previewRef: row.previewRef ?? null,
          previewRefs: row.previewRefs, uploadDate: row.uploadDate ?? null, pageCount: row.pageCount ?? null,
        };
      };
      const enqueue = async () => {
        if (!hasOutbox(store)) throw new Error('Offline media storage is unavailable');
        if (await store.readMeta(ENTRY_MEDIA_ORDER_CAPABILITY_KEY) !== '1') {
          throw new Error('This offline copy does not support changing Entry media; update it while online');
        }
        await options.nativeTransfers?.pause();
        await options.nativeTransfers?.reconcile();
        const captured = store.captureSnapshot ? await store.captureSnapshot() : undefined;
        const active = captured ? captured.active : await readActiveSnapshot(store);
        if (active === null) throw new Error('Download an offline copy before changing its media');
        const operations = await store.list();
        const projected = snapshotWithOverlays(active.snapshot, operations);
        const entry = projected.payload.entries.find((row) => row.id === entryId);
        // A pending create has no server row yet: its staged images are the
        // upload path's business, not this one's.
        if (entry === undefined || entry.syncUid === undefined || entry.id <= 0) {
          throw new Error('This Entry is not in the offline copy yet; sync it first');
        }
        const staged = hasMediaOutbox(store) ? (await store.listMedia()).filter(row => row.entryUid === entry.syncUid) : [];
        const visible = (await loadOfflineLibrary())!.getEntry(entryId);
        const current = [...(visible.coverRef ? [visible.coverRef] : []), ...visible.previewRefs];
        if (JSON.stringify(current) === JSON.stringify(refs)) {
          return recordFrom(projected);
        }
        const removedStaged = staged.filter(row => !refs.some(ref => ref.endsWith(`#t3-upload=${row.uploadId}`) || ref.includes(`.${row.uploadId}.`)));
        if (removedStaged.length) {
          if (options.nativeTransfers) {
            if(!options.nativeTransfers.authorizePreviewCancel)throw new Error('Native upload attempt state is uncertain; replay in foreground before deleting this preview');
            // Every later preview may be rebased: require authority for the whole owner chain.
            await options.nativeTransfers.authorizePreviewCancel(staged);
          }
          if (!hasMediaOutbox(store) || !store.cancelExistingEntryPreviews || !captured) throw new Error('Safe staged cancellation is unavailable');
          const persisted = current.filter(ref => !ref.includes('#t3-upload='));
          if (JSON.stringify(refs.filter(ref => !ref.includes('#t3-upload='))) !== JSON.stringify(persisted)) throw new Error('Cancel staged previews separately before changing stored media');
          const allMedia = await store.listMedia();
          await store.cancelExistingEntryPreviews(entry.syncUid, staged.filter(row => !removedStaged.includes(row)).map(row=>row.uploadId),
            {snapshot:JSON.stringify(active.snapshot),revision:captured.revision,media:mediaQueueIdentity(allMedia),operations:operationQueueIdentity(operations)});
          invalidateOfflineLibrary(); setMode('offline');
          await setReplayStateFromStore();
          return (await loadOfflineLibrary())!.getEntry(entryId);
        }
        const predecessor = parsedMediaOrderOperations(operations).filter(row => bulkTouchesEntry(row, entry.syncUid)).at(-1);
        const wireBase = predecessor ? renamedEntryMediaRefs(entry.id, predecessor.payload.refs) : [...(entry.coverRef ? [entry.coverRef] : []), ...entry.previewRefs];
        const extensions = {'image/avif':'avif','image/gif':'gif','image/jpeg':'jpg','image/png':'png','image/webp':'webp'};
        for (const row of staged) {
          const name = row.kind === 'cover' ? 'cover' : row.ordinal === 0 ? 'preview' : `preview-${row.ordinal+1}`;
          const ref = `/api/assets/entries/${entry.id}/${name}.${row.uploadId}.${extensions[row.mimeType]}`;
          if (!wireBase.includes(ref)) wireBase.push(ref);
        }
        const wireDesired = refs.map(ref => {
          const index = current.indexOf(ref);
          if (index < 0 || wireBase[index] === undefined) throw new Error('Entry media identity is not in the reviewed list');
          return wireBase[index]!;
        });
        const operation = createPendingSyncOperation({
          clientId,
          libraryId: active.snapshot.header.libraryId,
          syncEpoch: active.snapshot.header.syncEpoch,
          entityKind: 'entry',
          entityUid: entry.syncUid,
          operationKind: 'entry.media.set',
          baseVersion: (entry.syncVersion ?? 0) + staged.length,
          baseValues: { refs: wireBase },
          payload: { refs: wireDesired },
        }, { randomUUID });
        // The wire shape is the request union's, not the replay union's: media
        // order is the one operation the synchronous replay does not carry.
        const normalized = { ...operation, ...syncReplayRequestSchema.parse(wireFields(operation)) } as PendingSyncOperation;
        await enqueueDurably(normalized);
        invalidateOfflineLibrary();
        setMode('offline');
        try { await setReplayStateFromStore(); } catch { /* durable commit already succeeded */ }
        try { await options.nativeTransfers?.handoff(); } catch { /* foreground retry remains available */ }
        return recordFrom(snapshotWithOverlays(active.snapshot, [...operations, normalized]));
      };
      // Both the list that was there and the one going in: a name can be
      // reused by a different picture, and either side may be cached.
      const previous = await entryMediaRefsOf(entryId);
      const touched = [...previous, ...refs];
      if (mode === 'offline') {
        return enqueue();
      }
      try {
        const updated = await online.setEntryMediaOrder!(entryId, refs);
        await forgetEntryMedia(touched);
        return updated;
      } catch (cause) {
        if (!isOfflineTransportError(cause)) throw cause;
        if(store.editLocalFinalState)return saveLocalMediaSelection(entryId,refs);
        return enqueue();
      }
    },
    preferOfflineSnapshot,
    replayOfflineOperations: replayPendingOperations,
    async getClientId() {
      await ensureClientIdentity();
      return clientId;
    },
    async getSyncCapabilities(probeOptions) {
      try {
        const result = await online.getSyncCapabilities(probeOptions?.cursor ? { cursor: true } : undefined);
        probeOptions?.onResponse?.();
        supportsSnapshotBlocks = result.featureFlags?.snapshotBlocks === true;
        if (options.fastNavigation && options.state) options.state.verifyOnReconnect = supportsSnapshotBlocks;
        const report = JSON.stringify({ ...result, changeSeq: undefined });
        const offlinePendingEntryAuthorCreate = ['offlineMutations', 'offlineAuthorCreate', 'offlineEntryAuthors', 'offlinePendingEntryAuthors', 'offlinePendingEntryAuthorCreate'].every(flag => result.featureFlags?.[flag] === true);
        if (report !== savedCapabilityReport) {
        await store.writeMeta('offlineCapabilityReport', JSON.stringify({ checkedAt: new Date().toISOString(), ...result }));
        if(result.featureFlags?.offlineMutations !== undefined)await store.writeMeta('capability.offlineMutations',result.featureFlags.offlineMutations === true ? '1' : '0');
        if(result.featureFlags?.offlineEntryUpdate !== undefined)await store.writeMeta('capability.offlineEntryUpdate',result.featureFlags.offlineEntryUpdate === true ? '1' : '0');
         for (const flag of ['offlineEntryMultiAuthorConversion', 'offlineCollectionCommonTag', 'offlineCollectionDelete', 'offlineStandaloneAuthorDirectorySeed', 'offlineAuthorDelete', 'offlineStandaloneAuthorCreate', 'offlineEntryDelete', 'offlineEntryDuration', 'offlineAuthorSelfRatings', 'offlineRatingSlotDelete', 'offlineEntryMerge', 'offlineEntryTagLayout']) {
           await store.writeMeta(`capability.${flag}`, result.featureFlags?.offlineMutations === true && result.featureFlags[flag] === true ? '1' : '0');
         }
        await store.writeMeta('capability.offlineGalleryPartition',result.featureFlags?.offlineMutations===true && result.featureFlags.offlineGalleryPartition===true?'1':'0');
        await store.writeMeta('capability.offlineGalleryPartitionOrigins',result.featureFlags?.offlineMutations===true && result.featureFlags.offlineGalleryPartition===true && result.featureFlags.offlineGalleryPartitionOrigins===true?'1':'0');
        await store.writeMeta(GALLERY_ORDER_CAPABILITY_KEY, result.featureFlags?.offlineMutations === true && result.featureFlags.offlineGalleryOrder === true ? '1' : '0');
        await store.writeMeta('capability.existingEntryMedia', result.featureFlags?.existingEntryMedia === true ? '1' : '0');
        await store.writeMeta('capability.completeSnapshotDelta', result.featureFlags?.completeSnapshotDelta === true ? '1' : '0');
        await store.writeMeta('capability.offlinePendingEntryAuthorCreate', offlinePendingEntryAuthorCreate ? '1' : '0');
        await store.writeMeta('capability.offlineCrossEntryPendingAuthors', offlinePendingEntryAuthorCreate && result.featureFlags?.offlineCrossEntryPendingAuthors === true ? '1' : '0');
        await store.writeMeta('capability.offlineEntryNewType',
          result.featureFlags?.offlineMutations === true && result.featureFlags.offlineEntryCreate === true
            && result.featureFlags.offlineEntryNewType === true ? '1' : '0');
        await Promise.all([
          store.writeMeta(
            ENTRY_CREATE_CAPABILITY_KEY,
            result.featureFlags?.offlineEntryCreate === true ? '1' : '0',
          ),
          store.writeMeta(
            ENTRY_INITIAL_CONTENTS_CAPABILITY_KEY,
            result.featureFlags?.offlineMutations === true
              && result.featureFlags.offlineEntryInitialContents === true ? '1' : '0',
          ),
          store.writeMeta(PENDING_ENTRY_CONTENT_APPEND_CAPABILITY_KEY,
            result.featureFlags?.offlineMutations === true
              && result.featureFlags.offlineEntryContentAppend === true ? '1' : '0'),
          store.writeMeta(
            ENTRY_MEDIA_ORDER_CAPABILITY_KEY,
            result.featureFlags?.offlineEntryMediaOrder === true ? '1' : '0',
          ),
          store.writeMeta(
            MEDIA_UPLOAD_CAPABILITY_KEY,
            result.featureFlags?.offlineMediaUpload === true ? '1' : '0',
          ),
          store.writeMeta(
            MEDIA_MULTIPLE_PREVIEWS_CAPABILITY_KEY,
            result.featureFlags?.offlineMediaUpload === true
              && result.featureFlags.offlineMediaMultiplePreviews === true ? '1' : '0',
          ),
          store.writeMeta(
            USAGE_EVENTS_CAPABILITY_KEY,
            result.featureFlags?.offlineUsageEvents === true ? '1' : '0',
          ),
          store.writeMeta(
            ENTRY_VIEW_LATER_CAPABILITY_KEY,
            result.featureFlags?.offlineEntryViewLater === true ? '1' : '0',
          ),
          store.writeMeta(
            ENTRY_RATING_CAPABILITY_KEY,
            result.featureFlags?.offlineEntryRating === true ? '1' : '0',
          ),
          store.writeMeta(
            ENTRY_AUTHORS_CAPABILITY_KEY,
            result.featureFlags?.offlineMutations === true
              && result.featureFlags.offlineEntryAuthors === true ? '1' : '0',
          ),
          store.writeMeta(
            AUTHOR_CREATE_CAPABILITY_KEY,
            result.featureFlags?.offlineMutations === true
              && result.featureFlags.offlineAuthorCreate === true ? '1' : '0',
          ),
          store.writeMeta('capability.offlinePendingEntryContents', result.featureFlags?.offlineMutations === true && result.featureFlags.offlineEntryContents === true && result.featureFlags.offlinePendingEntryContents === true ? '1' : '0'),
          store.writeMeta('capability.offlinePendingEntryMetadata', result.featureFlags?.offlineMutations === true && result.featureFlags.offlinePendingEntryMetadata === true ? '1' : '0'),
            store.writeMeta(PENDING_ENTRY_AUTHORS_CAPABILITY_KEY,
            result.featureFlags?.offlineMutations === true
              && result.featureFlags.offlineEntryAuthors === true
              && result.featureFlags.offlinePendingEntryAuthors === true ? '1' : '0'),
          store.writeMeta(PENDING_ENTRY_TAGS_CAPABILITY_KEY,
            result.featureFlags?.offlineMutations === true
              && result.featureFlags.offlineEntryTags === true
              && result.featureFlags.offlinePendingEntryTags === true ? '1' : '0'),
          store.writeMeta('capability.offlineEntryFacetCreate', result.featureFlags?.offlineMutations === true && result.featureFlags.offlineEntryTags === true && result.featureFlags.offlineEntryFacetCreate === true ? '1' : '0'),
          store.writeMeta('capability.offlinePendingEntryTagCreation',
            result.featureFlags?.offlineMutations === true && result.featureFlags.offlineEntryTags === true
              && result.featureFlags.offlineEntryTagVocabulary === true && result.featureFlags.offlinePendingEntryTags === true
              && result.featureFlags.offlinePendingEntryTagCreation === true ? '1' : '0'),
          store.writeMeta(
            ENTRY_TAG_VOCABULARY_CAPABILITY_KEY,
            result.featureFlags?.offlineMutations === true && result.featureFlags.offlineEntryTags === true
              && result.featureFlags.offlineEntryTagVocabulary === true ? '1' : '0',
          ),
          store.writeMeta(
            ENTRY_TAGS_CAPABILITY_KEY,
            result.featureFlags?.offlineMutations === true
              && result.featureFlags.offlineEntryTags === true ? '1' : '0',
          ),
          store.writeMeta(
            ENTRY_CONTENTS_CAPABILITY_KEY,
            result.featureFlags?.offlineEntryContents === true ? '1' : '0',
          ),
          store.writeMeta(
            PRODUCER_VIEW_LATER_CAPABILITY_KEY,
            result.featureFlags?.offlineProducerViewLater === true ? '1' : '0',
          ),
          store.writeMeta(
            PRODUCER_RATING_CAPABILITY_KEY,
            result.featureFlags?.offlineProducerRating === true ? '1' : '0',
          ),
          store.writeMeta(
            PRODUCER_PROFILE_CAPABILITY_KEY,
            result.featureFlags?.offlineProducerProfile === true ? '1' : '0',
          ),
          store.writeMeta(
            PRODUCER_TAGS_CAPABILITY_KEY,
            result.featureFlags?.offlineProducerTags === true ? '1' : '0',
          ),
          store.writeMeta(
            RATING_LAYOUT_CAPABILITY_KEY,
            result.featureFlags?.offlineRatingSlotLayout === true ? '1' : '0',
          ),
          store.writeMeta(
            COLLECTION_PRODUCER_MEMBERSHIP_CAPABILITY_KEY,
            result.featureFlags?.offlineCollectionProducerMembership === true ? '1' : '0',
          ),
          store.writeMeta(
            COLLECTION_MANAGEMENT_CAPABILITY_KEY,
            result.featureFlags?.offlineMutations === true
              && result.featureFlags.offlineCollectionManagement === true ? '1' : '0',
          ),
          store.writeMeta(
            AUTHOR_DIRECTORIES_CAPABILITY_KEY,
            result.featureFlags?.offlineAuthorDirectories === true ? '1' : '0',
          ),
        ]);
        savedCapabilityReport = report;
        }
        if (options.state !== undefined) {
          const at = new Date().toISOString();
          const offlineUsageEvents = result.featureFlags?.offlineUsageEvents === true;
          const offlineEntryViewLater = result.featureFlags?.offlineEntryViewLater === true;
          const offlineEntryRating = result.featureFlags?.offlineEntryRating === true;
          const offlineEntryAuthors = result.featureFlags?.offlineMutations === true
            && result.featureFlags.offlineEntryAuthors === true;
          const offlinePendingEntryAuthors = offlineEntryAuthors && result.featureFlags.offlinePendingEntryAuthors === true;
          const offlineAuthorCreate = result.featureFlags?.offlineMutations === true
            && result.featureFlags.offlineAuthorCreate === true;
          const offlineEntryTags = result.featureFlags?.offlineMutations === true
            && result.featureFlags.offlineEntryTags === true;
          const offlineEntryContents = result.featureFlags?.offlineEntryContents === true;
          const offlineProducerViewLater = result.featureFlags?.offlineProducerViewLater === true;
          const offlineProducerRating = result.featureFlags?.offlineProducerRating === true;
          const offlineProducerProfile = result.featureFlags?.offlineProducerProfile === true;
          const offlineProducerTags = result.featureFlags?.offlineProducerTags === true;
          const offlineRatingSlotLayout = result.featureFlags?.offlineRatingSlotLayout === true;
          const offlineCollectionProducerMembership = result.featureFlags?.offlineCollectionProducerMembership === true;


          const offlineCollectionManagement = result.featureFlags?.offlineMutations === true
            && result.featureFlags.offlineCollectionManagement === true;
          const offlineAuthorDirectories = result.featureFlags?.offlineAuthorDirectories === true;
          options.state.lastCapabilityProbe = {
            at,
            status: 'success',
            serverBuild: result.serverBuild,
            offlineUsageEvents,
            offlineEntryViewLater,
            offlineEntryRating,
            offlineEntryAuthors,
            offlinePendingEntryMetadata: result.featureFlags?.offlineMutations === true && result.featureFlags.offlinePendingEntryMetadata === true,
            offlinePendingEntryAuthors,
            offlinePendingEntryAuthorCreate,
            offlineAuthorCreate,
            offlineEntryTags,
            offlineEntryContents,
            offlineProducerViewLater,
            offlineProducerRating,
            offlineProducerProfile,
            offlineProducerTags,
            offlineRatingSlotLayout,
            offlineCollectionProducerMembership,
            offlineCollectionManagement,
            offlineAuthorDirectories,
            error: null,
          };
          options.state.lastSuccessfulCapabilityProbe = {
            at,
            serverBuild: result.serverBuild,
            offlineUsageEvents,
            offlineEntryViewLater,
            offlineEntryRating,
            offlineEntryAuthors,
            offlinePendingEntryMetadata: result.featureFlags?.offlineMutations === true && result.featureFlags.offlinePendingEntryMetadata === true,
            offlinePendingEntryAuthors,
            offlinePendingEntryAuthorCreate,
            offlineAuthorCreate,
            offlineEntryTags,
            offlineEntryContents,
            offlineProducerViewLater,
            offlineProducerRating,
            offlineProducerProfile,
            offlineProducerTags,
            offlineRatingSlotLayout,
            offlineCollectionProducerMembership,
            offlineCollectionManagement,
            offlineAuthorDirectories,
          };
        }
        setMode('online');
        setConnectionPhase(null);
        if (probeOptions?.replay !== false) await replayPendingOperations();
        return result;
      } catch (cause) {
        if (options.state !== undefined) {
          options.state.lastCapabilityProbe = {
            at: new Date().toISOString(),
            status: 'error',
            serverBuild: null,
            offlineUsageEvents: null,
            offlineEntryViewLater: null,
            offlineEntryRating: null,
            offlineEntryAuthors: null,
            offlinePendingEntryMetadata: null,
            offlinePendingEntryAuthors: null,
            offlineAuthorCreate: null,
            offlineEntryTags: null,
            offlineEntryContents: null,
            offlineProducerViewLater: null,
            offlineProducerRating: null,
            offlineProducerProfile: null,
            offlineProducerTags: null,
            offlineRatingSlotLayout: null,
            offlineCollectionProducerMembership: null,
            offlineCollectionManagement: null,
            offlineAuthorDirectories: null,
            error: cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause),
          };
        }
        throw cause;
      }
    },
    async fetchSyncSnapshot(requestOptions) {
      const result = await online.fetchSyncSnapshot(requestOptions);
      setMode('online');
      return result;
    },
    ...(typeof (store as Partial<AtomicPendingWorkStore>).restorePendingWork === 'function'
      && typeof (store as Partial<AtomicPendingWorkStore>).bindPendingWorkClient === 'function' ? {
      async previewPendingWorkRestore(text: string) {
        const atomic = store as OfflineStore & AtomicPendingWorkStore;
        const work = await preparePendingWork(text);
        await atomic.bindPendingWorkClient(clientId);
        const preview = await atomic.restorePendingWork(work, clientId, false);
        pendingRestorePreview = {text,identity:preview.snapshotIdentity};
        return preview;
      },
      async restorePendingWork(text: string) {
        const atomic = store as OfflineStore & AtomicPendingWorkStore;
        const work = await preparePendingWork(text);
        await atomic.bindPendingWorkClient(clientId);
        if (pendingRestorePreview?.text===text) work.expectedSnapshot=pendingRestorePreview.identity;
        const result = await atomic.restorePendingWork(work, clientId, true);
        pendingRestorePreview = null;
        invalidateOfflineLibrary();
        // Committed success must not be turned into a retry on diagnostic refresh failure.
        try { if (hasOutbox(store)) setReplayStateFromOperations(await store.list()); } catch { /* next explicit Update refreshes */ }
        return result;
      },
    } : {}),
    ...(options.nativeTransfers?.resume ? {resumeNativeTransfers: () => options.nativeTransfers!.resume!()} : {}),
    flushOfflineOutbox: () => replayPendingOperations(true),
    enqueueOfflineEntryCreate,
    getPendingOfflineEntryContentOptions,
    enqueueOfflinePendingEntryContents,
    enqueueOfflinePendingEntryMetadata,
    enqueueOfflinePendingEntryContent,
    getPendingOfflineEntryAuthorOptions,
    enqueueOfflinePendingEntryAuthors,
    enqueueOfflinePendingEntryAuthorCreate,
    getPendingOfflineEntryTagOptions,
    enqueueOfflinePendingEntryTags,
    enqueueOfflinePendingEntryTagCreate,
    async enqueueOfflinePendingEntryFacetCreate(localKey, name, sectionId) {
      const context = await pendingTagContext(localKey);
      const section = context.snapshot.payload.tagGroups.find(row => row.id === sectionId && row.groupKind === 'section' && row.entryType === context.parent.payload.type);
      if (!section) throw new Error('Select a saved Section of the same Entry type');
      await enqueueOfflineFacet({ sectionId, name });
    },
    async createFacet(input) {
      // Facet creation keeps its pending-create local path: a Facet staged
      // during Entry composition must ride entry.facet.create under the parent
      // create, and saved-layout facet adds were never an offline gap.
      if (mode === 'offline') return enqueueOfflineFacet(input);
      try { await online.createFacet(input); setMode('online'); }
      catch (cause) { if (!isOfflineTransportError(cause)) throw cause; await enqueueOfflineFacet(input); }
    },
    listPendingOfflineEntryCreates,
    discardBlockedOfflineOperations,
    async updateEntry(entryId, input) {
      {
        // A queued create's editor saves ride the pending metadata machinery:
        // the row has no server identity yet, so ordinary version arithmetic
        // would fail closed exactly where create-then-edit must work.
        const localKey = await pendingEntryLocalKey(entryId);
        if (localKey !== null) {
          const pending = await projectedPendingEntry(entryId);
          if (!pending) throw new Error('The pending Entry is not available in the offline copy');
          await enqueueOfflinePendingEntryMetadata(localKey, {
            title: input.title ?? pending.title,
            uploadDate: input.uploadDate ?? pending.uploadDate ?? null,
            pageCount: input.pageCount ?? pending.pageCount ?? null,
            ...(input.durationSeconds === undefined ? {} : { durationSeconds: input.durationSeconds }),
          });
          invalidateOfflineLibrary();
          const library = await loadOfflineLibrary();
          if (!library) throw new Error('The pending Entry is not available in the offline copy');
          return library.getEntry(entryId);
        }
      }
      if (mode === 'offline') {
        return enqueueEntryUpdate(entryId, input, new TypeError('Server is unavailable'));
      }
      if (await hasUnsettledDetail(entryId)) return enqueueEntryUpdate(entryId, input, undefined);
      try {
        const result = await online.updateEntry(entryId, input);
        setMode('online');
        requestOfflineCopyRefresh();
        return result;
      } catch (cause) {
        if (!isOfflineTransportError(cause)) throw cause;
        return enqueueEntryUpdate(entryId, input, cause);
      }
    },
    async recordEntryView(entryId) {
      return diagnoseMutation('view', USAGE_EVENTS_CAPABILITY_KEY, async () => {
        if (mode === 'offline') return enqueueUsageEvent(entryId, 'view');
        try {
          const result = await online.recordEntryView(entryId);
          setMode('online');
          return result;
        } catch (cause) {
          return enqueueUsageEvent(entryId, 'view', cause);
        }
      });
    },
    async likeEntry(entryId) {
      return diagnoseMutation('like', USAGE_EVENTS_CAPABILITY_KEY, async () => {
        if (mode === 'offline') return enqueueUsageEvent(entryId, 'like');
        try {
          const result = await online.likeEntry(entryId);
          setMode('online');
          return result;
        } catch (cause) {
          return enqueueUsageEvent(entryId, 'like', cause);
        }
      });
    },
    async addViewLaterEntry(entryId) {
      return diagnoseMutation('view-later-add', ENTRY_VIEW_LATER_CAPABILITY_KEY, async () => {
        if (mode === 'offline') return enqueueEntryViewLater(entryId, true);
        try {
          const result = await online.addViewLaterEntry(entryId);
          setMode('online');
          requestOfflineCopyRefresh();
          return result;
        } catch (cause) {
          return enqueueEntryViewLater(entryId, true, cause);
        }
      });
    },
    async removeViewLaterEntry(entryId) {
      return diagnoseMutation('view-later-remove', ENTRY_VIEW_LATER_CAPABILITY_KEY, async () => {
        if (mode === 'offline') return enqueueEntryViewLater(entryId, false);
        try {
          const result = await online.removeViewLaterEntry(entryId);
          setMode('online');
          requestOfflineCopyRefresh();
          return result;
        } catch (cause) {
          return enqueueEntryViewLater(entryId, false, cause);
        }
      });
    },
    async addViewLaterAuthor(producerId) {
      return diagnoseMutation('producer-view-later-add', PRODUCER_VIEW_LATER_CAPABILITY_KEY, async () => {
        if (mode === 'offline') return enqueueProducerViewLater(producerId, true);
        try {
          const result = await online.addViewLaterAuthor(producerId);
          setMode('online');
          return result;
        } catch (cause) {
          return enqueueProducerViewLater(producerId, true, cause);
        }
      });
    },
    async removeViewLaterAuthor(producerId) {
      return diagnoseMutation('producer-view-later-remove', PRODUCER_VIEW_LATER_CAPABILITY_KEY, async () => {
        if (mode === 'offline') return enqueueProducerViewLater(producerId, false);
        try {
          const result = await online.removeViewLaterAuthor(producerId);
          setMode('online');
          return result;
        } catch (cause) {
          return enqueueProducerViewLater(producerId, false, cause);
        }
      });
    },
    async assignEntryTag(entryId, input) {
      return diagnoseMutation('entry-tags-set', ENTRY_TAGS_CAPABILITY_KEY, async () => {
        const pendingKey = await pendingEntryLocalKey(entryId);
        if (pendingKey !== null) {
          const active = await readActiveSnapshot(store);
          const projected = active ? snapshotWithOverlays(active.snapshot, await listOperations()) : undefined;
          const currentTags = (projected?.payload.entryTags ?? [])
            .filter(row => row.entryId === entryId)
            .map(row => ({ name: projected?.payload.tags.find(tag => tag.id === row.tagId)?.name ?? '', facetId: row.facetId }))
            .filter(row => row.name !== '');
          const desired = [...currentTags.filter(row => normalizeTag(row.name) !== normalizeTag(input.name)), { name: input.name, facetId: input.facetId }];
          const activeForVocabulary = await readActiveSnapshot(store);
          const vocabulary = activeForVocabulary ? snapshotWithOverlays(activeForVocabulary.snapshot, await listOperations()).payload.tags : [];
          if (!vocabulary.some(row => normalizeTag(row.name) === normalizeTag(input.name))) {
            // A brand-new name needs the pending vocabulary create first; the
            // ordinary path is the existing pending Tag machinery.
            await enqueueOfflinePendingEntryTagCreate(pendingKey, input.name, input.facetId);
          } else {
            await enqueueOfflinePendingEntryTags(pendingKey, desired);
          }
          invalidateOfflineLibrary();
          const library = await loadOfflineLibrary();
          const assigned = library?.getEntry(entryId).sections
            .flatMap(sectionRow => sectionRow.facets)
            .flatMap(facetRow => facetRow.tags)
            .find(tag => normalizeTag(tag.name) === normalizeTag(input.name));
          if (assigned) return { tagId: assigned.id, name: assigned.name, normalizedName: normalizeTag(assigned.name), facetId: input.facetId };
          return { tagId: 0, name: input.name, normalizedName: normalizeTag(input.name), facetId: input.facetId };
        }
        const enqueue = async (cause?: unknown) => {
          await enqueueEntryTags(entryId, (tags, snapshot) => {
          const normalized = normalizeTag(input.name);
          const alias = (snapshot.payload.taxonomyAliases ?? []).find((row) => (
            row.vocabulary === 'entry' && row.normalizedAlias === normalized
          ));
          const normalizedCanonical = alias?.normalizedCanonical ?? normalized;
          const known = snapshot.payload.tags.find((tag) => tag.normalizedName === normalizedCanonical);
          const displayName = known?.name ?? alias?.canonicalName ?? input.name;
          return [...tags.filter((tag) => normalizeTag(tag.name) !== normalizedCanonical),
            { name: displayName, facetId: input.facetId }];
          }, cause);
          return offlineAssignedTag(entryId, input);
        };
        if (mode === 'offline' || input.facetId < 0 || await hasQueuedEntryTags(entryId) || await hasStagedTag(input.name)) return enqueue();
        try {
          const result = await online.assignEntryTag(entryId, input);
          setMode('online');
          requestOfflineCopyRefresh();
          return result;
        } catch (cause) {
          return enqueue(cause);
        }
      });
    },
    async moveEntryTag(entryId, tagId, targetFacetId) {
      return diagnoseMutation('entry-tags-set', ENTRY_TAGS_CAPABILITY_KEY, async () => {
        const pendingKey = await pendingEntryLocalKey(entryId);
        if (pendingKey !== null) {
          const active = await readActiveSnapshot(store);
          const projected = active ? snapshotWithOverlays(active.snapshot, await listOperations()) : undefined;
          const tag = projected?.payload.tags.find(row => row.id === tagId);
          if (!tag) throw new Error('Entry Tag is not assigned in this offline copy');
          await enqueueOfflinePendingEntryTags(pendingKey, (projected?.payload.entryTags ?? [])
            .filter(row => row.entryId === entryId)
            .map(row => ({ name: projected?.payload.tags.find(candidate => candidate.id === row.tagId)?.name ?? '', facetId: row.tagId === tagId ? targetFacetId : row.facetId }))
            .filter(row => row.name !== ''));
          invalidateOfflineLibrary();
          return;
        }
        const enqueue = (cause?: unknown) => enqueueEntryTags(entryId, (tags, snapshot) => {
          const tag = snapshot.payload.tags.find((row) => row.id === tagId);
          if (tag === undefined || !snapshot.payload.entryTags.some((row) => row.entryId === entryId && row.tagId === tagId)) {
            throw new Error('Entry Tag is not assigned in this offline copy');
          }
          return tags.map((row) => normalizeTag(row.name) === tag.normalizedName
            ? { ...row, facetId: targetFacetId } : row);
        }, cause);
        if (mode === 'offline' || tagId < 0 || targetFacetId < 0 || await hasQueuedEntryTags(entryId)) return enqueue();
        try {
          await online.moveEntryTag(entryId, tagId, targetFacetId);
          setMode('online');
          requestOfflineCopyRefresh();
        } catch (cause) {
          return enqueue(cause);
        }
      });
    },
    async renameEntryTag(entryId, tagId, name) {
      return diagnoseMutation('entry-tags-set', ENTRY_TAGS_CAPABILITY_KEY, async () => {
        const pendingKey = await pendingEntryLocalKey(entryId);
        if (pendingKey !== null) {
          const active = await readActiveSnapshot(store);
          const projected = active ? snapshotWithOverlays(active.snapshot, await listOperations()) : undefined;
          const tag = projected?.payload.tags.find(row => row.id === tagId);
          const assignment = projected?.payload.entryTags.find(row => row.entryId === entryId && row.tagId === tagId);
          if (tag === undefined || assignment === undefined) throw new Error('Entry Tag is not assigned in this offline copy');
          const others = (projected?.payload.entryTags ?? [])
            .filter(row => row.entryId === entryId && row.tagId !== tagId)
            .map(row => ({ name: projected?.payload.tags.find(candidate => candidate.id === row.tagId)?.name ?? '', facetId: row.facetId }))
            .filter(row => row.name !== '');
          const operations = await listOperations();
          // A name that is not in the saved vocabulary yet needs its own pending
          // Tag create first; a rename replaces the assignment rather than
          // adding a second name, so the full desired set is rewritten.
          const canonical = (projected?.payload.tags ?? []).some(row => normalizeTag(row.name) === normalizeTag(name))
            ? name : await ensureOfflineEntryTag(projected ?? active!.snapshot, operations, name);
          await enqueueOfflinePendingEntryTags(pendingKey, [...others, { name: canonical, facetId: assignment.facetId }]);
          invalidateOfflineLibrary();
          return;
        }
        const enqueue = (cause?: unknown) => enqueueEntryTags(entryId, (tags, snapshot) => {
          const tag = snapshot.payload.tags.find((row) => row.id === tagId);
          if (tag === undefined || !snapshot.payload.entryTags.some((row) => row.entryId === entryId && row.tagId === tagId)) {
            throw new Error('Entry Tag is not assigned in this offline copy');
          }
          const assignment = snapshot.payload.entryTags.find((row) => row.entryId === entryId && row.tagId === tagId)!;
          return [...tags.filter((row) => normalizeTag(row.name) !== tag.normalizedName),
            { name, facetId: assignment.facetId }];
        }, cause);
        if (mode === 'offline' || tagId < 0 || await hasQueuedEntryTags(entryId)) return enqueue();
        try {
          await online.renameEntryTag(entryId, tagId, name);
          setMode('online');
          requestOfflineCopyRefresh();
        } catch (cause) {
          return enqueue(cause);
        }
      });
    },
    async removeEntryTag(entryId, tagId) {
      return diagnoseMutation('entry-tags-set', ENTRY_TAGS_CAPABILITY_KEY, async () => {
        const pendingKey = await pendingEntryLocalKey(entryId);
        if (pendingKey !== null) {
          const active = await readActiveSnapshot(store);
          const projected = active ? snapshotWithOverlays(active.snapshot, await listOperations()) : undefined;
          const tag = projected?.payload.tags.find(row => row.id === tagId);
          if (!tag) throw new Error('Entry Tag is not assigned in this offline copy');
          await enqueueOfflinePendingEntryTags(pendingKey, (projected?.payload.entryTags ?? [])
            .filter(row => row.entryId === entryId && row.tagId !== tagId)
            .map(row => ({ name: projected?.payload.tags.find(candidate => candidate.id === row.tagId)?.name ?? '', facetId: row.facetId }))
            .filter(row => row.name !== ''));
          invalidateOfflineLibrary();
          return;
        }
        const enqueue = (cause?: unknown) => enqueueEntryTags(entryId, (tags, snapshot) => {
          const tag = snapshot.payload.tags.find((row) => row.id === tagId);
          if (tag === undefined || !snapshot.payload.entryTags.some((row) => row.entryId === entryId && row.tagId === tagId)) {
            throw new Error('Entry Tag is not assigned in this offline copy');
          }
          return tags.filter((row) => normalizeTag(row.name) !== tag.normalizedName);
        }, cause);
        if (mode === 'offline' || tagId < 0 || await hasQueuedEntryTags(entryId)) return enqueue();
        try {
          await online.removeEntryTag(entryId, tagId);
          setMode('online');
          requestOfflineCopyRefresh();
        } catch (cause) {
          return enqueue(cause);
        }
      });
    },
    async linkEntryAuthorByName(entryId, name) {
      return diagnoseMutation('entry-author-by-name', ENTRY_AUTHORS_CAPABILITY_KEY, async () => {
        const pendingKey = await pendingEntryLocalKey(entryId);
        if (pendingKey !== null) {
          // A queued Entry has no server row, so its revision is 0 and the
          // versioned Author envelopes cannot be expressed (base 0 without a
          // parent is not a valid body). The link rides the same parent-bound
          // machinery the pending Author editor already uses.
          const context = await pendingAuthorContext(pendingKey);
          const active = await readActiveSnapshot(store);
          const snapshot = active === null ? context.snapshot : snapshotWithOverlays(active.snapshot, await listOperations());
          const existing = resolveOfflineAuthorByName(snapshot, name);
          if (existing === null) {
            const author = await enqueueOfflinePendingEntryAuthorCreate(pendingKey, canonicalOfflineAuthorName(snapshot, name));
            invalidateOfflineLibrary();
            return { entryId, producerId: localCollectionId(author.producerUid), producerName: author.name, created: true };
          }
          const producerUid = snapshot.payload.producers.find((row) => row.id === existing.id)?.syncUid;
          if (producerUid === undefined) throw new Error('Select an existing saved Author');
          const desired = new Set(context.producerUids.map(uid => uid.toLowerCase()));
          desired.add(producerUid.toLowerCase());
          await enqueueOfflinePendingEntryAuthors(pendingKey, [...desired]);
          return { entryId, producerId: existing.id, producerName: existing.name,
            created: false, ...(existing.matchedAlias === undefined ? {} : { matchedAlias: existing.matchedAlias }) };
        }
        const enqueue = async (cause?: unknown) => {
          if (cause !== undefined && !isOfflineTransportError(cause)) throw cause;
          const active = await readActiveSnapshot(store);
          if (active === null) throw cause ?? new Error('Offline Author catalog is unavailable');
          if (!hasOutbox(store)) throw cause ?? new Error('Offline Author Outbox is unavailable');
          const pending = await store.list();
          const snapshot = snapshotWithOverlays(active.snapshot, pending);
          const existing = resolveOfflineAuthorByName(snapshot, name);
          if (existing === null) return enqueueEntryAuthorCreate(entryId, canonicalOfflineAuthorName(snapshot, name), cause);
          // A queued Author may be linked to another work: the command carries
          // its create as an explicit predecessor (`producerCreates`), which the
          // shared cross-Entry capability gates.
          await enqueueEntryAuthors(entryId, existing.id, true, cause);
          return { entryId, producerId: existing.id, producerName: existing.name,
            created: false, ...(existing.matchedAlias === undefined ? {} : { matchedAlias: existing.matchedAlias }) };
        };
        if (mode === 'offline') return enqueue();
        try {
          const result = await online.linkEntryAuthorByName(entryId, name);
          setMode('online');
          requestOfflineCopyRefresh();
          return result;
        } catch (cause) {
          return enqueue(cause);
        }
      });
    },
    async linkEntryAuthor(entryId, authorId) {
      return diagnoseMutation('entry-authors-set', ENTRY_AUTHORS_CAPABILITY_KEY, async () => {
        const pendingKey = await pendingEntryLocalKey(entryId);
        if (pendingKey !== null) {
          const context = await pendingAuthorContext(pendingKey);
          const producer = (await readActiveSnapshot(store))?.snapshot.payload.producers.find(row => row.id === authorId);
          if (producer?.syncUid === undefined) throw new Error('Author is unavailable in this offline copy');
          const desired = new Set(context.producerUids.map(uid => uid.toLowerCase()));
          desired.add(producer.syncUid.toLowerCase());
          await enqueueOfflinePendingEntryAuthors(pendingKey, [...desired]);
          return;
        }
        if (mode === 'offline' || authorId < 0) return enqueueEntryAuthors(entryId, authorId, true);
        try {
          await online.linkEntryAuthor(entryId, authorId);
          setMode('online');
          requestOfflineCopyRefresh();
        } catch (cause) {
          return enqueueEntryAuthors(entryId, authorId, true, cause);
        }
      });
    },
    async unlinkEntryAuthor(entryId, authorId) {
      return diagnoseMutation('entry-authors-set', ENTRY_AUTHORS_CAPABILITY_KEY, async () => {
        const pendingKey = await pendingEntryLocalKey(entryId);
        if (pendingKey !== null) {
          const context = await pendingAuthorContext(pendingKey);
          const producer = (await readActiveSnapshot(store))?.snapshot.payload.producers.find(row => row.id === authorId);
          if (producer?.syncUid === undefined) throw new Error('Author is unavailable in this offline copy');
          const desired = new Set(context.producerUids.map(uid => uid.toLowerCase()));
          desired.delete(producer.syncUid.toLowerCase());
          await enqueueOfflinePendingEntryAuthors(pendingKey, [...desired]);
          return;
        }
        if (mode === 'offline' || authorId < 0) return enqueueEntryAuthors(entryId, authorId, false);
        try {
          await online.unlinkEntryAuthor(entryId, authorId);
          setMode('online');
          requestOfflineCopyRefresh();
        } catch (cause) {
          return enqueueEntryAuthors(entryId, authorId, false, cause);
        }
      });
    },
    async setEntryRating(entryId, slotId, stars) {
      return diagnoseMutation('rating-set', ENTRY_RATING_CAPABILITY_KEY, async () => {
        if (mode === 'offline' || await hasUnsettledDetail(entryId)) return enqueueEntryRating(entryId, slotId, stars);
        try {
          const result = await online.setEntryRating(entryId, slotId, stars);
          setMode('online');
          requestOfflineCopyRefresh();
          return result;
        } catch (cause) {
          return enqueueEntryRating(entryId, slotId, stars, cause);
        }
      });
    },
    async createAuthor(input) {
      if (!hasOutbox(store)) throw new Error('Author creation is not available under offline: durable storage missing');
      if (await store.readMeta('capability.offlineStandaloneAuthorCreate') !== '1') {
        if (isOnlineMode()) return online.createAuthor(input);
        throw new Error('Author creation is not available under offline; refresh metadata while connected');
      }
      const active = await readActiveSnapshot(store);
      const identity = isOnlineMode() ? await online.getSyncCapabilities() : active?.snapshot.header;
      if (!identity) throw new Error('Author creation is not available under offline: saved identity missing');
      const payload = {name:input.name.trim(),occupation:input.occupation ?? null,artworkRef:input.artworkRef ?? null,content:input.content ?? null,...(await store.readMeta('capability.offlineStandaloneAuthorDirectorySeed') === '1' ? {directorySetUid:randomUUID().toLowerCase()} : {})};
      if (!payload.name) throw new Error('Author name cannot be empty');
      const entityUid = randomUUID().toLowerCase();
      const operation = createPendingSyncOperation({clientId,libraryId:identity.libraryId,syncEpoch:identity.syncEpoch,
        entityKind:'producer',entityUid,operationKind:'producer.create',baseVersion:0,baseValues:{},payload},{randomUUID});
      await enqueueDurably(operation);invalidateOfflineLibrary();await setReplayStateFromStore();
      if (isOnlineMode()) await replayPendingOperations();
      const refreshed = await readActiveSnapshot(store);
      const owner = refreshed?.snapshot.payload.producers.find(row => row.syncUid === entityUid);
      return producerRecordFromSnapshot(owner ?? {id:localCollectionId(entityUid),syncUid:entityUid,syncVersion:1,...payload});
    },
    async updateAuthor(authorId, input) {
      return diagnoseMutation('producer-profile-update', PRODUCER_PROFILE_CAPABILITY_KEY, async () => {
        if (mode === 'offline') return enqueueProducerProfileUpdate(authorId, input);
        try {
          const result = await online.updateAuthor(authorId, input);
          setMode('online');
          requestOfflineCopyRefresh();
          return result;
        } catch (cause) {
          return enqueueProducerProfileUpdate(authorId, input, cause);
        }
      });
    },
    async assignAuthorTag(authorId, name) {
      return diagnoseMutation('producer-tags-set', PRODUCER_TAGS_CAPABILITY_KEY, async () => {
        const enqueue = (cause?: unknown) => enqueueProducerTags(authorId, (tags, snapshot) => {
          const displayName = name.normalize('NFKC').trim().replace(/\s+/gu, ' ');
          const normalizedName = normalizeTag(displayName);
          if (normalizedName === '' || tags.some((tag) => normalizeTag(tag.name) === normalizedName)) return tags;
          const known = snapshot.payload.producerTags.find((tag) => tag.normalizedName === normalizedName);
          if (known?.syncUid === undefined && known !== undefined) {
            throw new Error('Refresh this offline copy before assigning Author tags; stable tag identities are missing');
          }
          return [...tags, { syncUid: known?.syncUid ?? randomUUID(), name: known?.name ?? displayName }];
        }, cause);
        if (mode === 'offline') return enqueue();
        try {
          await online.assignAuthorTag(authorId, name);
          setMode('online');
        } catch (cause) {
          await enqueue(cause);
        }
      });
    },
    async renameAuthorTag(authorId, tagId, name) {
      return diagnoseMutation('producer-tags-set', PRODUCER_TAGS_CAPABILITY_KEY, async () => {
        const enqueue = (cause?: unknown) => enqueueProducerTags(authorId, (tags, snapshot) => {
          const source = snapshot.payload.producerTags.find((tag) => tag.id === tagId);
          if (source?.syncUid === undefined || !tags.some((tag) => tag.syncUid === source.syncUid)) {
            throw new Error('Author tag is unavailable in this offline copy; refresh before editing');
          }
          const displayName = name.normalize('NFKC').trim().replace(/\s+/gu, ' ');
          const normalizedName = normalizeTag(displayName);
          if (normalizedName === '' || normalizedName === source.normalizedName) return tags;
          const known = snapshot.payload.producerTags.find((tag) => tag.normalizedName === normalizedName);
          if (known?.syncUid === undefined && known !== undefined) {
            throw new Error('Refresh this offline copy before renaming Author tags; stable tag identities are missing');
          }
          const targetUid = known?.syncUid ?? randomUUID();
          const desired = tags.filter((tag) => tag.syncUid !== source.syncUid);
          if (!desired.some((tag) => tag.syncUid === targetUid)) {
            desired.push({ syncUid: targetUid, name: known?.name ?? displayName });
          }
          return desired;
        }, cause);
        if (mode === 'offline') return enqueue();
        try {
          await online.renameAuthorTag(authorId, tagId, name);
          setMode('online');
        } catch (cause) {
          await enqueue(cause);
        }
      });
    },
    async removeAuthorTag(authorId, tagId) {
      return diagnoseMutation('producer-tags-set', PRODUCER_TAGS_CAPABILITY_KEY, async () => {
        const enqueue = (cause?: unknown) => enqueueProducerTags(authorId, (tags, snapshot) => {
          const source = snapshot.payload.producerTags.find((tag) => tag.id === tagId);
          if (source?.syncUid === undefined || !tags.some((tag) => tag.syncUid === source.syncUid)) {
            throw new Error('Author tag is unavailable in this offline copy; refresh before editing');
          }
          return tags.filter((tag) => tag.syncUid !== source.syncUid);
        }, cause);
        if (mode === 'offline') return enqueue();
        try {
          await online.removeAuthorTag(authorId, tagId);
          setMode('online');
        } catch (cause) {
          await enqueue(cause);
        }
      });
    },
    async setAuthorGalleryAnchor(authorId, galleryType) {
      const enqueue = async (cause?: unknown) => {
        await enqueueProducerProfileUpdate(authorId, { galleryAnchor: galleryType }, cause);
        return;
      };
      if (mode === 'offline') return enqueue();
      try { return await online.setAuthorGalleryAnchor(authorId, galleryType); } catch (cause) { return enqueue(cause); }
    },
    async deleteEntryRatingSlot(entryId, slotId) {
      const stage = async () => {
        if (!hasOutbox(store)) throw new Error('Entry rating dimension is not available under offline');
        const connected = mode !== 'offline';
        const capabilities = connected ? await facade.getSyncCapabilities({replay:false}) : undefined;
        const rows = await store.list();
        const active = await readActiveSnapshot(store);
        const available = await store.readMeta('capability.offlineMutations') === '1'
          && await store.readMeta(RATING_LAYOUT_CAPABILITY_KEY) === '1'
          && await store.readMeta('capability.offlineRatingSlotDelete') === '1';
        if (!available) {
          if (connected && rows.length === 0) {await online.deleteEntryRatingSlot(entryId,slotId);return;}
          throw new Error('Entry rating dimension is not available under offline');
        }
        if (!connected) {
          if (!active) throw new Error('Entry rating dimension is not available under offline');
          const snapshot = snapshotWithOverlays(active.snapshot, rows);
          const entry = snapshot.payload.entries.find(row => row.id === entryId);
          const slot = snapshot.payload.ratingSlots.find(row => row.id === slotId);
          if (!entry || !slot || slot.subjectKind !== 'entry' || slot.entryType !== entry.type || !slot.syncUid) {
            throw new Error('Entry rating dimension is not available under offline: wrong scope or missing stable slot');
          }
          await enqueueRatingSlotLayout('entry',entryId,slots=>slots.filter(row=>row.syncUid!==slot.syncUid));
          return;
        }
        if (!online.getEntryRatingLayoutContext || !online.replaySyncOperation) throw new Error('Entry rating dimension bounded command is unavailable');
        await ensureClientIdentity();
        const owner = await online.getEntryRatingLayoutContext(entryId);
        if(owner.libraryId!==capabilities!.libraryId || owner.syncEpoch!==capabilities!.syncEpoch
          || (active && (owner.libraryId!==active.snapshot.header.libraryId || owner.syncEpoch!==active.snapshot.header.syncEpoch))) throw new Error('Foreign Entry rating layout identity');
        // Existing originals are not replaced or silently bypassed by a second command.
        const prior=rows.filter(row=>row.entityKind==='rating_layout' && row.entityUid===owner.syncUid);
        if(prior.length > 500)throw new Error('Entry rating layout predecessor chain exceeds bounded scope');
        let previous:RatingLayoutOperation|undefined;
        let previousSeq=0;
        for(const row of prior){
          if(row.operationKind!=='rating-layout.slots.set' || row.clientId!==clientId || row.libraryId!==owner.libraryId || row.syncEpoch!==owner.syncEpoch || row.status!=='pending'
            || (row.payload.subjectKind!==undefined && row.payload.subjectKind!=='entry'))throw new Error('Retain queued Entry rating layout identity');
          if(previous && (row.baseVersion!==previous.baseVersion+ratingLayoutVersionDelta(previous) || JSON.stringify(row.baseValues.slots)!==JSON.stringify(previous.payload.slots)))throw new Error('Retain noncausal Entry rating layout originals');
          const original=transportOperation(row);
          if(original.operationKind!=='rating-layout.slots.set')throw new Error('Invalid Entry rating layout predecessor');
          const receipt=await online.replaySyncOperation(original);
          if(receipt.status!=='applied' || receipt.opId!==row.opId || receipt.resourceVersion!==row.baseVersion+ratingLayoutVersionDelta(original) || receipt.serverSeq<=previousSeq)throw new Error('Entry rating layout predecessor is unsettled');
          const context=await online.getEntryRatingLayoutContext(entryId,row.opId);
          const journal=context.predecessor;
          if(context.libraryId!==owner.libraryId || context.syncEpoch!==owner.syncEpoch || context.syncUid!==owner.syncUid || context.entryType!==owner.entryType || context.entryId!==entryId
            || !journal || journal.subjectKind!=='entry' || journal.entryType!==owner.entryType || journal.opId!==row.opId || journal.entityUid!==row.entityUid || journal.resourceVersion!==receipt.resourceVersion || journal.serverSeq!==receipt.serverSeq)throw new Error('Entry rating layout predecessor needs exact own journal');
          previous=original;previousSeq=receipt.serverSeq;
        }
        if(previous){
          const current=await online.getEntryRatingLayoutContext(entryId);
          const currentSlots=current.slots.map(({id,...value})=>{void id;return value;});
          if(current.libraryId!==owner.libraryId || current.syncEpoch!==owner.syncEpoch || current.syncUid!==owner.syncUid || current.entryType!==owner.entryType || current.entryId!==entryId
            || current.syncVersion!==previous.baseVersion+ratingLayoutVersionDelta(previous) || JSON.stringify(currentSlots)!==JSON.stringify(previous.payload.slots))throw new Error('Entry rating layout current owner does not match proven predecessor');
          Object.assign(owner,current);
        }
        const slot=owner.slots.find(row=>row.id===slotId);
        if(!slot)throw new Error('Entry rating dimension does not belong to this shared layout');
        const {slots}=owner;
        const base=slots.map(({id,...value})=>{void id;return value;});
        const op=createPendingSyncOperation({clientId,libraryId:owner.libraryId,syncEpoch:owner.syncEpoch,entityKind:'rating_layout',entityUid:owner.syncUid,operationKind:'rating-layout.slots.set',baseVersion:owner.syncVersion,baseValues:{slots:base},payload:{slots:base.filter(row=>row.syncUid!==slot.syncUid),deletedSlotUids:[slot.syncUid]}},{randomUUID});
        await enqueueDurably(op);invalidateOfflineLibrary();await setReplayStateFromStore();
        await store.update(op.opId,{lastAttemptAt:new Date().toISOString(),lastError:null});
        try {
          const result=await online.replaySyncOperation(transportOperation(op));
          if(result.opId!==op.opId)throw new Error('Entry rating layout receipt identity mismatch');
          if(result.status==='applied' && (result.resourceVersion!==op.baseVersion+1 || result.serverSeq<=0))throw new Error('Entry rating layout receipt revision mismatch');
          if(result.status==='applied' && !active)await settleUncachedRatingDeletion(op,result);
          if(result.status!=='applied')await store.update(op.opId,{status:result.status==='resnapshot-required'?'pending':result.status,lastError:result.status==='failed'?result.detail:'Entry rating layout needs reconciliation'});
        } catch(cause) {if(!isOfflineTransportError(cause))throw cause;}
      };
      const task=(entryRatingDeletionStaging ?? Promise.resolve()).then(stage,stage);
      entryRatingDeletionStaging=task;
      try{await task;}finally{if(entryRatingDeletionStaging===task)entryRatingDeletionStaging=null;}
    },
    async deleteAuthorRatingSlot(authorId, slotId) {
      const enqueue = async (cause?: unknown) => {
        const active = await readActiveSnapshot(store);
        if (!active || !hasOutbox(store)) throw new Error('Author layout is unavailable');
        const snapshot = snapshotWithOverlays(active.snapshot, await store.list());
        const slot = snapshot.payload.ratingSlots.find(row => row.id === slotId);
        if (!slot || slot.subjectKind === 'entry' || slot.entryType !== createOfflineLibrary(snapshot).getAuthor(authorId).galleryType) throw new Error('Rating slot does not belong to this Author');
        await enqueueRatingSlotLayout(slot.subjectKind, authorId, slots => slots.filter(row => row.syncUid !== slot.syncUid), cause);
      };
      if (mode === 'offline') return enqueue();
      try { await online.deleteAuthorRatingSlot(authorId, slotId); } catch (cause) { await enqueue(cause); }
    },
    async setAuthorRating(authorId, slotId, stars) {
      return diagnoseMutation('producer-rating-set', PRODUCER_RATING_CAPABILITY_KEY, async () => {
        if (mode === 'offline') return enqueueProducerRating(authorId, slotId, stars);
        try {
          const result = await online.setAuthorRating(authorId, slotId, stars);
          setMode('online');
          requestOfflineCopyRefresh();
          return result;
        } catch (cause) {
          return enqueueProducerRating(authorId, slotId, stars, cause);
        }
      });
    },
    async createEntryRatingSlot(entryId, name) {
      return diagnoseMutation('rating-layout-set', RATING_LAYOUT_CAPABILITY_KEY, async () => {
        const normalizedName = name.trim();
        if (normalizedName === '') throw new Error('Rating slot name cannot be empty');
        const createdUid = randomUUID();
        const enqueue = async (cause?: unknown) => {
          const projected = await enqueueRatingSlotLayout('entry', entryId, (slots) => {
            if (slots.some((slot) => slot.name === normalizedName)) return slots;
            const sortOrder = slots.reduce((maximum, slot) => Math.max(maximum, slot.sortOrder), -1) + 1;
            return [...slots, { syncUid: createdUid, name: normalizedName, sortOrder }];
          }, cause);
          const entryType = projected.payload.entries.find((entry) => entry.id === entryId)?.type;
          const slot = projected.payload.ratingSlots.find((row) => row.syncUid === createdUid)
            ?? projected.payload.ratingSlots.find((row) => row.subjectKind === 'entry'
              && row.entryType === entryType && row.name === normalizedName);
          if (slot === undefined) throw new Error('Rating slot could not be added to the offline layout');
          return { id: slot.id, name: slot.name, sortOrder: slot.sortOrder };
        };
        if (mode === 'offline') return enqueue();
        try {
          const result = await online.createEntryRatingSlot(entryId, normalizedName);
          setMode('online');
          return result;
        } catch (cause) {
          return enqueue(cause);
        }
      });
    },
    async reorderEntryRatingSlots(entryId, orderedSlotIds) {
      return diagnoseMutation('rating-layout-set', RATING_LAYOUT_CAPABILITY_KEY, async () => {
        const enqueue = async (cause?: unknown) => {
          await enqueueRatingSlotLayout('entry', entryId, (slots, snapshot) => {
            if (orderedSlotIds.length !== slots.length || new Set(orderedSlotIds).size !== slots.length) {
              throw new Error('Rating slot order must contain every current slot exactly once');
            }
            const entryType = snapshot.payload.entries.find((entry) => entry.id === entryId)?.type;
            if (entryType === undefined) throw new Error('Entry is unavailable in this offline copy');
            const byId = new Map(snapshot.payload.ratingSlots
              .filter((slot) => slot.subjectKind === 'entry' && slot.entryType === entryType)
              .map((slot) => [slot.id, slot]));
            return orderedSlotIds.map((id, sortOrder) => {
              const slot = byId.get(id);
              if (slot?.syncUid === undefined) throw new Error('Rating slot order does not match this offline layout');
              const base = slots.find((value) => value.syncUid === slot.syncUid);
              if (base === undefined) throw new Error('Rating slot order does not match this offline layout');
              return { ...base, sortOrder };
            });
          }, cause);
        };
        if (mode === 'offline') return enqueue();
        try {
          await online.reorderEntryRatingSlots(entryId, orderedSlotIds);
          setMode('online');
        } catch (cause) {
          await enqueue(cause);
        }
      });
    },
    async createAuthorRatingSlot(authorId, name, subjectKind = 'producer') {
      return diagnoseMutation('rating-layout-set', RATING_LAYOUT_CAPABILITY_KEY, async () => {
        const normalizedName = name.trim();
        if (normalizedName === '') throw new Error('Rating slot name cannot be empty');
        const createdUid = randomUUID();
        const enqueue = async (cause?: unknown) => {
          const projected = await enqueueRatingSlotLayout(subjectKind, authorId, (slots) => {
            if (slots.some((slot) => slot.name === normalizedName)) return slots;
            const sortOrder = slots.reduce((maximum, slot) => Math.max(maximum, slot.sortOrder), -1) + 1;
            return [...slots, { syncUid: createdUid, name: normalizedName, sortOrder }];
          }, cause);
          const galleryType = createOfflineLibrary(projected).getAuthor(authorId).galleryType;
          const slot = projected.payload.ratingSlots.find((row) => row.syncUid === createdUid)
            ?? projected.payload.ratingSlots.find((row) => row.subjectKind === subjectKind
              && row.entryType === galleryType && row.name === normalizedName);
          if (slot === undefined) throw new Error('Rating slot could not be added to the offline layout');
          return { id: slot.id, name: slot.name, sortOrder: slot.sortOrder };
        };
        if (mode === 'offline') return enqueue();
        try {
          const result = await online.createAuthorRatingSlot(authorId, normalizedName, subjectKind);
          setMode('online');
          return result;
        } catch (cause) {
          return enqueue(cause);
        }
      });
    },
    async reorderAuthorRatingSlots(authorId, orderedSlotIds) {
      return diagnoseMutation('rating-layout-set', RATING_LAYOUT_CAPABILITY_KEY, async () => {
        const enqueue = async (cause?: unknown) => {
          const active = await readActiveSnapshot(store);
          if (!active || !hasOutbox(store)) throw new Error('Author layout is unavailable');
          const projected = snapshotWithOverlays(active.snapshot, await store.list());
          const selected = projected.payload.ratingSlots.filter(row => orderedSlotIds.includes(row.id));
          const kinds = new Set(selected.map(row => row.subjectKind));
          if (selected.length !== orderedSlotIds.length || kinds.size !== 1 || selected[0]?.subjectKind === 'entry') throw new Error('Rating slot order must be one author class');
          const subjectKind = selected[0]!.subjectKind as 'producer' | 'author_self';
          await enqueueRatingSlotLayout(subjectKind, authorId, (slots, snapshot) => {
            if (orderedSlotIds.length !== slots.length || new Set(orderedSlotIds).size !== slots.length) {
              throw new Error('Rating slot order must contain every current slot exactly once');
            }
            const galleryType = createOfflineLibrary(snapshot).getAuthor(authorId).galleryType;
            if (galleryType === null) throw new Error('Cannot reorder rating slots for an Author without works');
            const byId = new Map(snapshot.payload.ratingSlots
              .filter((slot) => slot.subjectKind === subjectKind && slot.entryType === galleryType)
              .map((slot) => [slot.id, slot]));
            return orderedSlotIds.map((id, sortOrder) => {
              const slot = byId.get(id);
              if (slot?.syncUid === undefined) throw new Error('Rating slot order does not match this offline layout');
              const base = slots.find((value) => value.syncUid === slot.syncUid);
              if (base === undefined) throw new Error('Rating slot order does not match this offline layout');
              return { ...base, sortOrder };
            });
          }, cause);
        };
        if (mode === 'offline') return enqueue();
        try {
          await online.reorderAuthorRatingSlots(authorId, orderedSlotIds);
          setMode('online');
        } catch (cause) {
          await enqueue(cause);
        }
      });
    },
    async setGalleryPartition(entryType,nsfw) {
      const stage=async()=>{
        if(!hasOutbox(store))throw new Error('Gallery partition needs durable local storage');
        await ensureClientIdentity();
        const connected=mode!=='offline';
        const rows=await store.list();
        const prior=rows.filter(row=>row.operationKind==='gallery.partition.set' && row.payload.entryType===entryType);
        const capabilities=connected ? await facade.getSyncCapabilities({replay:false}) : undefined;
        if(await store.readMeta('capability.offlineMutations')!=='1' || await store.readMeta('capability.offlineGalleryPartition')!=='1'){
          if(connected && prior.length===0){await online.setGalleryPartition(entryType,nsfw);return;}
          throw new Error('Gallery partition is not available under offline; retain queued originals');
        }
        if(connected && prior.length){
          let previous:PendingSyncOperation|undefined;
          let previousSeq=0;
          for(const row of prior){
            if(row.clientId!==clientId || row.libraryId!==capabilities!.libraryId || row.syncEpoch!==capabilities!.syncEpoch || row.status!=='pending')throw new Error('Retain queued partition identity');
            if(previous && (row.entityUid!==previous.entityUid || row.baseVersion!==previous.baseVersion+1 || row.baseValues.nsfw!==previous.payload.nsfw))throw new Error('Retain noncausal partition originals');
            const receipt=await sendPartition(row);
            if(!receipt)throw new Error('Partition predecessor is unsettled; retain original');
            if(prior.at(-1)!.payload.nsfw!==nsfw){
              if(!online.getGalleryPartitionContext)throw new Error('Missing bounded partition journal');
              const context=await online.getGalleryPartitionContext(entryType,row.opId);
              const change=context.predecessor;
              if(context.libraryId!==row.libraryId || context.syncEpoch!==row.syncEpoch || context.entryType!==entryType || context.syncUid!==row.entityUid || context.syncVersion!==prior.at(-1)!.baseVersion+1 || context.nsfw!==prior.at(-1)!.payload.nsfw || receipt.serverSeq<=previousSeq || !change || change.opId!==row.opId || change.serverSeq!==receipt.serverSeq || change.entityUid!==row.entityUid || change.resourceVersion!==receipt.resourceVersion || change.entryType!==entryType || change.nsfw!==row.payload.nsfw)throw new Error('Partition predecessor needs its exact own journal');
              previousSeq=receipt.serverSeq;
            }
            previous=row;
          }
          if(prior.at(-1)!.payload.nsfw===nsfw)return;
        }
        const active=await readActiveSnapshot(store);
        let owner:import('@t3/shared').SyncGalleryPartitionContext;
        let typeOwnerOrigin:Extract<SyncReplayRequest,{operationKind:'entry.create'}>|undefined;
        if(connected){
          if(!online.getGalleryPartitionContext)throw new Error('Missing bounded partition context');
          owner=await online.getGalleryPartitionContext(entryType);
          if(owner.entryType!==entryType || owner.libraryId!==capabilities!.libraryId || owner.syncEpoch!==capabilities!.syncEpoch || (active && (active.snapshot.header.libraryId!==owner.libraryId || active.snapshot.header.syncEpoch!==owner.syncEpoch)))throw new Error('Foreign partition identity');
          const last=prior.at(-1);
          if(last && (owner.syncUid!==last.entityUid || owner.syncVersion!==last.baseVersion+1 || owner.nsfw!==last.payload.nsfw))throw new Error('Partition current owner does not match proven predecessor');
        }else{
          if(!active)throw new Error('Gallery partition is not available under offline: no trusted copy');
          const snapshot=snapshotWithOverlays(active.snapshot,rows);
          const saved=snapshot.payload.galleryPartitionScopes?.find(row=>row.entryType===entryType);
          if(!active.snapshot.payload.entries.some(row=>row.type===entryType)){
            const creator=rows.find(row=>row.operationKind==='entry.create' && row.payload.type===entryType && row.payload.partitionScopeUid===saved?.syncUid);
            if(!creator || creator.clientId!==clientId || creator.libraryId!==active.snapshot.header.libraryId || creator.syncEpoch!==active.snapshot.header.syncEpoch || await store.readMeta('capability.offlineGalleryPartitionOrigins')!=='1')throw new Error('Gallery partition is not available under offline: missing saved type owner');
            const parsed=syncReplayRequestSchema.parse(transportOperation(creator));
            if(parsed.operationKind!=='entry.create')throw new Error('Invalid partition creator');
            typeOwnerOrigin=parsed;
          }
          if(!saved)throw new Error('Gallery partition is not available under offline: missing saved type owner');
          owner={...saved,libraryId:active.snapshot.header.libraryId,syncEpoch:active.snapshot.header.syncEpoch};
        }
        if(owner.nsfw===nsfw)return;
        const op=createPendingSyncOperation({clientId,libraryId:owner.libraryId,syncEpoch:owner.syncEpoch,entityKind:'gallery_partition',entityUid:owner.syncUid,operationKind:'gallery.partition.set',baseVersion:owner.syncVersion,baseValues:{entryType,nsfw:owner.nsfw},payload:{entryType,nsfw,...(typeOwnerOrigin ? {typeOwnerOrigin:typeOwnerOrigin as unknown as import('./outbox-store.js').JsonValue} : {})}},{randomUUID});
        await enqueueDurably(op);invalidateOfflineLibrary();await setReplayStateFromStore();
        if(connected)await sendPartition(op);else setMode('offline');
      };
      const task=(partitionStaging.get(entryType)??Promise.resolve()).then(stage,stage);
      partitionStaging.set(entryType,task);
      try{await task;}finally{if(partitionStaging.get(entryType)===task)partitionStaging.delete(entryType);}
    },
    /*
     * The card shape is a Gallery's own display choice, stored beside its hideable flag, and it is
     * deliberately not part of the offline world: it is absent from the snapshot and from the
     * mutation journal (a new key in either is a parse failure for an app whose web build is frozen
     * in the APK), so there is nothing local to answer from and nothing to queue. Known-offline
     * calls are refused locally; the page keeps the shape it is showing until it reconnects.
     */
    async listGalleryCardLayouts() {
      if (mode === 'offline') throw new TypeError('Gallery card layout needs a server connection');
      return online.listGalleryCardLayouts();
    },
    async setGalleryCardLayout(entryType,layout) {
      if (mode === 'offline') throw new TypeError('Gallery card layout needs a server connection');
      await online.setGalleryCardLayout(entryType,layout);
    },
    async setGalleryOrder(orderedTypes) {
      if (mode === 'offline') { await enqueueGalleryOrder(orderedTypes); return [...orderedTypes]; }
      try { const result = await online.setGalleryOrder(orderedTypes); setMode('online'); return result; }
      catch (cause) { await enqueueGalleryOrder(orderedTypes, cause); return [...orderedTypes]; }
    },
    async createCollection(input) {
      return diagnoseMutation('collection-management-set', COLLECTION_MANAGEMENT_CAPABILITY_KEY, async () => {
        const parent = input.parentId === undefined ? null : await resolveCollectionId(input.parentId);
        const resolvedInput = parent === null ? input : { ...input, parentId: parent.id };
        if (mode === 'offline' || parent?.pending) return enqueueCollectionCreate(resolvedInput);
        try {
          const result = await online.createCollection(resolvedInput);
          setMode('online');
          return result;
        } catch (cause) {
          return enqueueCollectionCreate(resolvedInput, cause);
        }
      });
    },
    async updateCollection(collectionId, input) {
      return diagnoseMutation('collection-management-set', COLLECTION_MANAGEMENT_CAPABILITY_KEY, async () => {
        const target = await resolveCollectionId(collectionId);
        if (mode === 'offline' || target.pending) return enqueueCollectionMetadata(target.id, input);
        try {
          const result = await online.updateCollection(target.id, input);
          setMode('online');
          requestOfflineCopyRefresh();
          return result;
        } catch (cause) {
          return enqueueCollectionMetadata(target.id, input, undefined, cause);
        }
      });
    },
    async setCollectionNsfw(collectionId, nsfw) {
      return diagnoseMutation('collection-management-set', COLLECTION_MANAGEMENT_CAPABILITY_KEY, async () => {
        const target = await resolveCollectionId(collectionId);
        if (mode === 'offline' || target.pending) return enqueueCollectionMetadata(target.id, {}, nsfw);
        try {
          const result = await online.setCollectionNsfw(target.id, nsfw);
          setMode('online');
          return result;
        } catch (cause) {
          return enqueueCollectionMetadata(target.id, {}, nsfw, cause);
        }
      });
    },
    async reorderCollections(kind, orderedCollectionIds) {
      return diagnoseMutation('collection-management-set', COLLECTION_MANAGEMENT_CAPABILITY_KEY, async () => {
        const targets = await Promise.all(orderedCollectionIds.map(resolveCollectionId));
        const ids = targets.map((target) => target.id);
        if (mode === 'offline' || targets.some((target) => target.pending)) return enqueueCollectionOrder(kind, ids);
        try {
          await online.reorderCollections(kind, ids);
          setMode('online');
        } catch (cause) {
          await enqueueCollectionOrder(kind, ids, cause);
        }
      });
    },
    async addCollectionEntry(collectionId, entryId) {
      return diagnoseMutation('collection-management-set', COLLECTION_MANAGEMENT_CAPABILITY_KEY, async () => {
        const target = await resolveCollectionId(collectionId);
        if (mode === 'offline' || target.pending) return enqueueCollectionEntryMembership(target.id, entryId, true);
        try {
          await online.addCollectionEntry(target.id, entryId);
          setMode('online');
        } catch (cause) {
          await enqueueCollectionEntryMembership(target.id, entryId, true, cause);
        }
      });
    },
    async removeCollectionEntry(collectionId, entryId) {
      return diagnoseMutation('collection-management-set', COLLECTION_MANAGEMENT_CAPABILITY_KEY, async () => {
        const target = await resolveCollectionId(collectionId);
        if (mode === 'offline' || target.pending) return enqueueCollectionEntryMembership(target.id, entryId, false);
        try {
          await online.removeCollectionEntry(target.id, entryId);
          setMode('online');
        } catch (cause) {
          await enqueueCollectionEntryMembership(target.id, entryId, false, cause);
        }
      });
    },
    async addCollectionProducer(collectionId, producerId) {
      return diagnoseMutation('collection-producer-set', COLLECTION_PRODUCER_MEMBERSHIP_CAPABILITY_KEY, async () => {
        const target = await resolveCollectionId(collectionId);
        if (mode === 'offline' || target.pending) return enqueueCollectionProducerMembership(target.id, producerId, true);
        try {
          await online.addCollectionProducer(target.id, producerId);
          setMode('online');
        } catch (cause) {
          await enqueueCollectionProducerMembership(target.id, producerId, true, cause);
        }
      });
    },
    async removeCollectionProducer(collectionId, producerId) {
      return diagnoseMutation('collection-producer-set', COLLECTION_PRODUCER_MEMBERSHIP_CAPABILITY_KEY, async () => {
        const target = await resolveCollectionId(collectionId);
        if (mode === 'offline' || target.pending) return enqueueCollectionProducerMembership(target.id, producerId, false);
        try {
          await online.removeCollectionProducer(target.id, producerId);
          setMode('online');
        } catch (cause) {
          await enqueueCollectionProducerMembership(target.id, producerId, false, cause);
        }
      });
    },
    async createAuthorDirectory(authorId, input) {
      return diagnoseMutation('author-directories-set', AUTHOR_DIRECTORIES_CAPABILITY_KEY, async () => {
        const directoryUid = randomUUID();
        const enqueue = async (cause?: unknown) => {
          const updated = await enqueueAuthorDirectories(authorId, (directories, snapshot) => {
            const rawSelectedIds = input.entryIds ?? [];
            if (new Set(rawSelectedIds).size !== rawSelectedIds.length) {
              throw new Error('Directory Entry selection may contain each Entry only once');
            }
            const selectedIds = [...rawSelectedIds];
            const entryById = new Map(snapshot.payload.entries.map((entry) => [entry.id, entry]));
            const ownedEntryIds = new Set(snapshot.payload.entryProducers
              .filter((relation) => relation.producerId === authorId).map((relation) => relation.entryId));
            const selected = selectedIds.map((entryId, sortOrder) => {
              const entry = entryById.get(entryId);
              if (entry?.syncUid === undefined || !ownedEntryIds.has(entryId)) {
                throw new Error('Directory Entries must belong to this Author and have stable identities');
              }
              return { syncUid: entry.syncUid, sortOrder };
            });
            const selectedUids = new Set(selected.map((entry) => entry.syncUid));
            const next = directories.map((directory) => ({
              ...directory,
              entries: directory.entries.filter((entry) => !selectedUids.has(entry.syncUid)),
            }));
            const sortOrder = next.reduce((maximum, directory) => Math.max(maximum, directory.sortOrder), -1) + 1;
            next.push({
              syncUid: directoryUid,
              title: input.title.trim(),
              description: input.description ?? '',
              sortOrder,
              entries: selected,
            });
            return next.sort((left, right) => left.sortOrder - right.sortOrder || left.syncUid.localeCompare(right.syncUid));
          }, cause);
          const row = updated.payload.authorDirectories.find((directory) => directory.syncUid === directoryUid);
          const author = createOfflineLibrary(updated).getAuthor(authorId);
          const directory = row === undefined ? undefined : author.directories.find((item) => item.id === row.id);
          if (directory === undefined) throw new Error('Directory could not be added to the offline copy');
          return directory;
        };
        if (mode === 'offline') return enqueue();
        try {
          const result = await online.createAuthorDirectory(authorId, input);
          setMode('online');
          return result;
        } catch (cause) {
          return enqueue(cause);
        }
      });
    },
    async updateAuthorDirectory(directoryId, input) {
      return diagnoseMutation('author-directories-set', AUTHOR_DIRECTORIES_CAPABILITY_KEY, async () => {
        if (Object.keys(input).length === 0) throw new Error('At least one author directory field is required');
        const enqueue = async (cause?: unknown) => {
          if (!hasOutbox(store)) throw cause ?? new Error('Offline Directory storage is unavailable');
          const active = await readActiveSnapshot(store);
          if (active === null) throw cause ?? new Error('Directory is unavailable in the offline copy');
          const pending = await store.list();
          const projected = snapshotWithOverlays(active.snapshot, pending);
          const row = projected.payload.authorDirectories.find((directory) => directory.id === directoryId);
          if (row?.syncUid === undefined) throw new Error('Directory is unavailable or missing stable identity; refresh while online');
          const updated = await enqueueAuthorDirectories(row.producerId, (directories) => directories.map((directory) => (
            directory.syncUid === row.syncUid
              ? {
                  ...directory,
                  ...(input.title === undefined ? {} : { title: input.title.trim() }),
                  ...(input.description === undefined ? {} : { description: input.description }),
                }
              : directory
          )), cause);
          const current = updated.payload.authorDirectories.find((directory) => directory.syncUid === row.syncUid);
          const author = createOfflineLibrary(updated).getAuthor(row.producerId);
          const directory = current === undefined ? undefined : author.directories.find((item) => item.id === current.id);
          if (directory === undefined) throw new Error('Directory could not be updated in the offline copy');
          return directory;
        };
        if (mode === 'offline') return enqueue();
        try {
          const result = await online.updateAuthorDirectory(directoryId, input);
          setMode('online');
          return result;
        } catch (cause) {
          return enqueue(cause);
        }
      });
    },
    async moveEntryToAuthorDirectory(authorId, directoryId, entryId) {
      return diagnoseMutation('author-directories-set', AUTHOR_DIRECTORIES_CAPABILITY_KEY, async () => {
        const enqueue = async (cause?: unknown) => {
          const updated = await enqueueAuthorDirectories(authorId, (directories, snapshot) => {
            const directoryRow = snapshot.payload.authorDirectories.find((directory) => (
              directory.id === directoryId && directory.producerId === authorId
            ));
            const entry = snapshot.payload.entries.find((candidate) => candidate.id === entryId);
            const ownsEntry = snapshot.payload.entryProducers.some((relation) => (
              relation.producerId === authorId && relation.entryId === entryId
            ));
            if (directoryRow?.syncUid === undefined || entry?.syncUid === undefined || !ownsEntry) {
              throw new Error('Directory or Entry is unavailable in this offline Author copy');
            }
            const alreadyThere = directories.find((directory) => directory.syncUid === directoryRow.syncUid)
              ?.entries.some((member) => member.syncUid === entry.syncUid) === true;
            if (alreadyThere) return directories;
            const next = directories.map((directory) => ({
              ...directory,
              entries: directory.entries.filter((member) => member.syncUid !== entry.syncUid),
            }));
            const target = next.find((directory) => directory.syncUid === directoryRow.syncUid);
            if (target === undefined) throw new Error('Directory is unavailable in this offline copy');
            const sortOrder = target.entries.reduce((maximum, member) => Math.max(maximum, member.sortOrder), -1) + 1;
            target.entries.push({ syncUid: entry.syncUid, sortOrder });
            return next;
          }, cause);
          const row = updated.payload.authorDirectories.find((directory) => directory.id === directoryId);
          const author = createOfflineLibrary(updated).getAuthor(authorId);
          const directory = row === undefined ? undefined : author.directories.find((item) => item.id === row.id);
          if (directory === undefined) throw new Error('Directory membership could not be updated in the offline copy');
          return directory;
        };
        if (mode === 'offline') return enqueue();
        try {
          const result = await online.moveEntryToAuthorDirectory(authorId, directoryId, entryId);
          setMode('online');
          return result;
        } catch (cause) {
          return enqueue(cause);
        }
      });
    },
    async removeEntryFromAuthorDirectory(authorId, directoryId, entryId) {
      return diagnoseMutation('author-directories-set', AUTHOR_DIRECTORIES_CAPABILITY_KEY, async () => {
        const enqueue = async (cause?: unknown) => {
          const updated = await enqueueAuthorDirectories(authorId, (directories, snapshot) => {
            const directoryRow = snapshot.payload.authorDirectories.find((directory) => (
              directory.id === directoryId && directory.producerId === authorId
            ));
            const entry = snapshot.payload.entries.find((candidate) => candidate.id === entryId);
            if (directoryRow?.syncUid === undefined || entry?.syncUid === undefined) {
              throw new Error('Directory or Entry is unavailable in this offline Author copy');
            }
            return directories.map((directory) => directory.syncUid === directoryRow.syncUid
              ? { ...directory, entries: directory.entries.filter((member) => member.syncUid !== entry.syncUid) }
              : directory);
          }, cause);
          const row = updated.payload.authorDirectories.find((directory) => directory.id === directoryId);
          const author = createOfflineLibrary(updated).getAuthor(authorId);
          const directory = row === undefined ? undefined : author.directories.find((item) => item.id === row.id);
          if (directory === undefined) throw new Error('Directory membership could not be updated in the offline copy');
          return directory;
        };
        if (mode === 'offline') return enqueue();
        try {
          const result = await online.removeEntryFromAuthorDirectory(authorId, directoryId, entryId);
          setMode('online');
          return result;
        } catch (cause) {
          return enqueue(cause);
        }
      });
    },
    async createEntryContent(entryId, input) {
      return diagnoseMutation('contents-set', ENTRY_CONTENTS_CAPABILITY_KEY, async () => {
        const contentUid = randomUUID();
        const pendingKey = await pendingEntryLocalKey(entryId);
        if (pendingKey !== null) {
          await enqueueOfflinePendingEntryContent(pendingKey, { contentType: input.contentType, content: input.content });
          invalidateOfflineLibrary();
          const active = await readActiveSnapshot(store);
          const created = active ? snapshotWithOverlays(active.snapshot, await listOperations()).payload.entryContents
            .find(row => row.entryId === entryId && row.contentType === input.contentType.trim() && row.content === input.content) : undefined;
          if (created === undefined) throw new Error('Entry Content could not be added to the offline copy');
          return toEntryContentRecord(created);
        }
        const enqueue = async (cause?: unknown) => {
          const updated = await enqueueEntryContents(entryId, (contents) => {
            const nextSortOrder = contents.reduce((maximum, content) => Math.max(maximum, content.sortOrder), -1) + 1;
            return [...contents, {
              id: -1,
              entryId,
              syncUid: contentUid,
              syncVersion: 1,
              contentType: input.contentType.trim(),
              content: input.content,
              sortOrder: input.sortOrder ?? nextSortOrder,
            }];
          }, cause);
          const created = updated.find((content) => content.syncUid === contentUid);
          if (created === undefined) throw new Error('Entry Content could not be added to the offline copy');
          return toEntryContentRecord(created);
        };
        if (mode === 'offline' || await hasQueuedEntryContents(entryId)) return enqueue();
        try {
          const result = await online.createEntryContent(entryId, input);
          setMode('online');
          requestOfflineCopyRefresh();
          return result;
        } catch (cause) {
          return enqueue(cause);
        }
      });
    },
    async updateEntryContent(contentId, input) {
      return diagnoseMutation('contents-set', ENTRY_CONTENTS_CAPABILITY_KEY, async () => {
        const enqueue = async (cause?: unknown) => {
          const existing = await getProjectedContent(contentId);
          if (existing === null) {
            throw cause ?? new Error('Entry Content is unavailable in the offline copy');
          }
          const pendingKey = await pendingEntryLocalKey(existing.entryId);
          const updated = pendingKey === null
            ? await enqueueEntryContents(existing.entryId, (contents) => contents.map((content) => (
                content.id === contentId
                  ? {
                      ...content,
                      ...(input.contentType === undefined ? {} : { contentType: input.contentType.trim() }),
                      ...(input.content === undefined ? {} : { content: input.content }),
                    }
                  : content
              )), cause)
            : await enqueuePendingContentSet(existing.entryId, (contents) => contents.map((content) => (
                content.id === contentId
                  ? {
                      ...content,
                      ...(input.contentType === undefined ? {} : { contentType: input.contentType.trim() }),
                      ...(input.content === undefined ? {} : { content: input.content }),
                    }
                  : content
              )));
          const row = updated.find((content) => content.id === contentId);
          if (row === undefined) throw new Error('Entry Content could not be updated in the offline copy');
          return toEntryContentRecord(row);
        };
        const existing = await getProjectedContent(contentId);
        if (mode === 'offline' || (existing !== null && await hasQueuedEntryContents(existing.entryId))) {
          return enqueue();
        }
        try {
          const result = await online.updateEntryContent(contentId, input);
          setMode('online');
          requestOfflineCopyRefresh();
          return result;
        } catch (cause) {
          return enqueue(cause);
        }
      });
    },
    async deleteEntryContent(contentId) {
      return diagnoseMutation('contents-set', ENTRY_CONTENTS_CAPABILITY_KEY, async () => {
        const enqueue = async (cause?: unknown) => {
          const existing = await getProjectedContent(contentId);
          if (existing === null) throw cause ?? new Error('Entry Content is unavailable in the offline copy');
          if (await pendingEntryLocalKey(existing.entryId) !== null) {
            await enqueuePendingContentSet(existing.entryId, (contents) => (
              contents.filter((content) => content.id !== contentId)
            ));
            return;
          }
          await enqueueEntryContents(existing.entryId, (contents) => (
            contents.filter((content) => content.id !== contentId)
          ), cause);
        };
        const existing = await getProjectedContent(contentId);
        if (mode === 'offline' || (existing !== null && await hasQueuedEntryContents(existing.entryId))) {
          return enqueue();
        }
        try {
          await online.deleteEntryContent(contentId);
          setMode('online');
          requestOfflineCopyRefresh();
        } catch (cause) {
          return enqueue(cause);
        }
      });
    },
    async reorderEntryContents(entryId, orderedContentIds) {
      return diagnoseMutation('contents-set', ENTRY_CONTENTS_CAPABILITY_KEY, async () => {
        const reorder = (contents: SyncSnapshot['payload']['entryContents']) => {
          if (orderedContentIds.length !== contents.length
            || new Set(orderedContentIds).size !== contents.length) {
            throw new Error('Entry Content order must contain every current item exactly once');
          }
          const byId = new Map(contents.map((content) => [content.id, content]));
          return orderedContentIds.map((id, sortOrder) => {
            const content = byId.get(id);
            if (content === undefined) throw new Error('Entry Content order does not match this offline copy');
            return { ...content, sortOrder };
          });
        };
        const enqueue = async (cause?: unknown) => {
          if (await pendingEntryLocalKey(entryId) !== null) { await enqueuePendingContentSet(entryId, reorder); return; }
          await enqueueEntryContents(entryId, reorder, cause);
        };
        if (mode === 'offline' || await hasQueuedEntryContents(entryId)) {
          await enqueue();
          return;
        }
        try {
          await online.reorderEntryContents(entryId, orderedContentIds);
          setMode('online');
          requestOfflineCopyRefresh();
        } catch (cause) {
          await enqueue(cause);
        }
      });
    },
    async mergeViewLaterEntries(entryIds) {
      if (mode !== 'offline') {
        try {
          const result = await online.mergeViewLaterEntries(entryIds);
          setMode('online');
          return result;
        } catch (cause) {
          if (!isOfflineTransportError(cause)) throw cause;
          setMode('offline');
          if (options.state !== undefined) options.state.lastFallbackAt = new Date().toISOString();
        }
      }
      let state = await withFallback(
        () => online.getViewLaterState(),
        (library) => library.getViewLaterState(),
      );
      for (const entryId of [...new Set(entryIds)]) {
        state = await enqueueEntryViewLater(entryId, true);
      }
      return state;
    },
    getViewLaterState() {
      return withFallback(() => online.getViewLaterState(), (library) => library.getViewLaterState());
    },
    listGalleries() {
      return withFallback(() => online.listGalleries(), (library) => library.listGalleries());
    },
    listLayout(entryType) {
      return withFallback(() => online.listLayout(entryType), library => library.listLayout(entryType));
    },
    queryEntryPage(input) {
      return withFallback(() => online.queryEntryPage(input), (library) => library.queryEntryPage(input), true, true);
    },
    listFacetFilterOptions(entryType, authorId) {
      return withFallback(
        () => online.listFacetFilterOptions(entryType, authorId),
        (library) => library.listFacetFilterOptions(entryType, authorId),
      );
    },
    async getEntry(entryId) {
      const [localRaw, operations] = await Promise.all([store.readMeta(LOCAL_FINAL_STATE_KEY), listOperations()]);
      const local = readLocalFinalState(localRaw);
      if(entryId<0){
        if (local.deleted.some(row => localCollectionId(row.entryUid) === entryId)) throw new Error('This work is deleted locally');
        const active = await readActiveSnapshot(store);
        const library=await loadOfflineLibrary();
        if(!library)throw new Error('This local work is unavailable');
        const settled=active?.snapshot.payload.entries.find(row=>row.syncUid && localCollectionId(row.syncUid)===entryId);
        return library.getEntry(settled?.id??entryId);
      }
      const queuedDeletes = operations.filter(row => row.operationKind === 'entry.delete');
      if (local.deleted.length || queuedDeletes.length) {
        const generationId = Number(await store.readMeta(ACTIVE_GENERATION_KEY));
        if (deletionOwners?.generationId !== generationId) {
          const active = await readActiveSnapshot(store);
          if (active) {
            deletionOwners = {
              generationId: active.generationId,
              ids: new Map(active.snapshot.payload.entries.flatMap(row => row.syncUid ? [[row.syncUid, row.id] as const] : [])),
            };
          } else {
            deletionOwners = undefined;
          }
        }
        if (local.deleted.some(row => deletionOwners?.ids.get(row.entryUid) === entryId)) throw new Error('This work is deleted locally');
        if (queuedDeletes.some(row => deletionOwners?.ids.get(row.entityUid) === entryId)) throw new Error('Entry deletion is queued locally');
      }
      if (await hasUnsettledDetail(entryId, operations)) {
        const library = await loadOfflineLibrary();
        if (library) return library.getEntry(entryId);
      }
      return withFallback(async () => {
        const remote = await online.getEntry(entryId);
        const latest = await listOperations();
        if (await hasUnsettledDetail(entryId, latest)) {
          const library = await loadOfflineLibrary();
          if (library) return library.getEntry(entryId);
        }
        const stagedLayout = latest.some(row => row.operationKind === 'entry.facet.create' && row.payload.entryType === remote.type);
        const queuedTags = await hasQueuedEntryTags(entryId, latest);
        if (!stagedLayout && !queuedTags) return remote;
        const library = await loadOfflineLibrary();
        if (!library) return remote;
        const local = library.getEntry(entryId);
        return { ...remote, sections: remote.sections.map(section => {
          const projected = local.sections.find(row => row.id === section.id);
          if (!projected) return section;
          return { ...section, facets: [
            ...section.facets.map(facet => ({ ...facet, ...(queuedTags ? { tags: projected.facets.find(row => row.id === facet.id)?.tags ?? [] } : {}) })),
            ...projected.facets.filter(facet => facet.id < 0 && !section.facets.some(row => row.id === facet.id)),
          ] };
        }) };
      }, (library) => library.getEntry(entryId), false, true);
    },
    listCollections(kind, includeNsfw) {
      return withFallback(
        () => online.listCollections(kind, includeNsfw),
        (library) => library.listCollections(kind, includeNsfw),
      );
    },
    listCollectionsForEntry(entryId) {
      return withFallback(
        () => online.listCollectionsForEntry(entryId),
        (library) => library.listCollectionsForEntry(entryId),
      );
    },
    listAuthors() {
      return withFallback(() => online.listAuthors(), (library) => library.listAuthors());
    },
    async suggestProducers(input, signal) {
      const query = producerSuggestionQuerySchema.parse(input);
      const suggestions = await withFallback(() => online.suggestProducers(input, signal), (library) => library.suggestProducers(query));
      // Recovery changes transport, not the identity of Authors still in the Outbox.
      if (isOnlineMode() && hasOutbox(store) && await store.readMeta('capability.offlineCrossEntryPendingAuthors') === '1') {
        const library = await loadOfflineLibrary();
        const staged = library?.suggestProducers(query).filter(row => row.id < 0) ?? [];
        return [...suggestions, ...staged.filter(row => !suggestions.some(existing => existing.id === row.id))].slice(0, 20);
      }
      return suggestions;
    },
    suggestTags(input, signal) {
      return withFallback(() => online.suggestTags(input, signal), (library) => (
        library.suggestTags(tagSuggestionQuerySchema.parse(input))
      ));
    },
    queryProducerPage(input) {
      return withFallback(() => online.queryProducerPage(input), (library) => library.queryProducerPage(input));
    },
    getAuthor(authorId) {
      return withFallback(() => online.getAuthor(authorId), (library) => library.getAuthor(authorId));
    },
    listAuthorFilterOptions(entryType, includeNsfw) {
      return withFallback(
        () => online.listAuthorFilterOptions(entryType, includeNsfw),
        (library) => library.listAuthorFilterOptions(entryType, includeNsfw),
      );
    },
    searchTags(query, includeNsfw) {
      return withFallback(() => online.searchTags(query, includeNsfw), (library) => library.searchTags(query, includeNsfw));
    },
    listGalleryTags(entryType) {
      return withFallback(() => online.listGalleryTags(entryType), (library) => library.listGalleryTags(entryType));
    },
    listCollectionsForProducer(producerId) {
      return withFallback(
        () => online.listCollectionsForProducer(producerId),
        (library) => library.listCollectionsForProducer(producerId),
      );
    },
    listTaxonomyAliases(vocabulary) {
      return withFallback(
        () => online.listTaxonomyAliases(vocabulary),
        (library) => library.listTaxonomyAliases(vocabulary),
      );
    },
  };
  // The synchronous methods build URLs from values already in memory — there is no service call to
  // wait for, and wrapping one makes it return a Promise, which an `<img :src>` renders as
  // `[object Promise]` (measured on 2026-10-04: the review's cover, served through
  // `siteprobeExportFileUrl`, read exactly that in the DOM). All *service* calls wait for the same
  // durable identity before enqueue, restore, projection or replay.
  const synchronous = new Set(['assetUrl', 'siteprobeExportFileUrl']);
  for (const key of Object.keys(facade)) {
    if (synchronous.has(key)) continue;
    const method = Reflect.get(facade, key) as unknown;
    if (typeof method === 'function') Reflect.set(facade, key, async (...args: unknown[]) => {
      await ensureClientIdentity();
      return Reflect.apply(method, facade, args) as unknown;
    });
  }
  collectionReconciliationListeners.set(facade, reconciliationListeners);
  return facade;
}
