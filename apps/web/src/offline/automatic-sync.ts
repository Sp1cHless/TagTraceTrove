import type { GalleryApi } from '../api/gallery.js';
import type { OfflineApiState } from './offline-api.js';
import { downloadOfflineSnapshot } from './offline-sync.js';
import { readSnapshotMediaMode } from './client-identity.js';
import { ACTIVE_GENERATION_KEY, readActiveSnapshot, type ActiveSnapshot, type SnapshotStore } from './snapshot-store.js';
import { getClientIdentity } from './client-identity.js';
import type { backgroundCopy, CopyNotice } from './background-copy.js';
import { startMediaPreload } from './offline-media-task.js';
import { SNAPSHOT_CURSOR_KEY, SNAPSHOT_REVISION_KEY } from './snapshot-store.js';
import type { SyncCapabilities } from '@t3/shared';

/** A hint only. Installation still verifies the full candidate and its base. */
export function createDesktopChangeCheck(store: SnapshotStore) {
  let cached: { revision: string; libraryId: string; syncEpoch: string; changeSeq: number | undefined } | undefined;
  return async (probe: SyncCapabilities) => {
    if (probe.changeSeq === undefined || !probe.featureFlags?.snapshotBlocks) return false;
    const revision = await store.readMeta(SNAPSHOT_REVISION_KEY) ?? '0';
    if (cached?.revision !== revision) {
      if (!Number(await store.readMeta(ACTIVE_GENERATION_KEY))) return false;
      const raw = await store.readMeta(SNAPSHOT_CURSOR_KEY);
      let hint;
      try { hint = raw && JSON.parse(raw); } catch { /* recover from the verified copy */ }
      if (hint?.revision === revision && typeof hint.libraryId === 'string'
        && typeof hint.syncEpoch === 'string' && Number.isSafeInteger(hint.changeSeq)) {
        cached = hint;
      } else {
        // Older installs have no hint. Retain only the header fields, once per revision.
        const active = await readActiveSnapshot(store);
        if (!active) return false;
        const { libraryId, syncEpoch, changeSeq } = active.snapshot.header;
        cached = { revision, libraryId, syncEpoch, changeSeq };
      }
    }
    return cached?.libraryId === probe.libraryId && cached.syncEpoch === probe.syncEpoch
      && (cached.changeSeq === undefined || cached.changeSeq < probe.changeSeq);
  };
}

/** Verified reconnection: settle local writes before advancing the saved copy.
 * Failed updates stay due and retry on the next successful heartbeat. */
export function createAutomaticOfflineSync(options: {
  api: GalleryApi; store: SnapshotStore; state: OfflineApiState;
  backgroundCopy?: typeof backgroundCopy;
}) {
  let running: Promise<void> | null = null;
  let refreshDue = false;
  let refreshedOnlineWrites = 0;

  function publishCopy(active: ActiveSnapshot | CopyNotice, onlineSave = false): void {
    const revision = active.revision ?? String(active.generationId);
    options.state.onlineSaveRevision = onlineSave ? revision : null;
    options.state.offlineCopyRevision = revision;
    if (typeof globalThis.caches !== 'undefined') {
      void startMediaPreload({ store: options.store, assetUrl: options.api.assetUrl,
        ...('mediaRefs' in active ? { installed: active } : {}),
        cacheStorage: globalThis.caches }).catch(() => undefined);
    }
  }

  return (wasOffline: boolean, desktopChanged = false): Promise<void> => {
    refreshDue ||= wasOffline;
    if (running) return running;
    running = (async () => {
      try {
        const hasWork = (options.state.pendingCount ?? 0) > 0;
        const onlineWrites = options.state.offlineRefreshRequest ?? 0;
        const needsRefresh = desktopChanged || refreshDue || onlineWrites > refreshedOnlineWrites;
        if (!needsRefresh && !hasWork) return;
        if (options.backgroundCopy && !refreshDue && !hasWork && !options.state.lastReplayError
          && !options.state.conflictCount && !options.state.failedCount
          && Number(await options.store.readMeta(ACTIVE_GENERATION_KEY)) > 0) {
          // Resolve any legacy identity on the page before opening the worker.
          await getClientIdentity(options.store);
          const notice = await options.backgroundCopy(options.api, await options.api.getSyncCapabilities({ replay: false }));
          if (notice) {
            refreshedOnlineWrites = onlineWrites;
            options.state.lastAutomaticSyncError = null;
            options.state.lastAutomaticSyncAt = new Date().toISOString();
            if (notice.status !== 'unchanged') publishCopy(notice, notice.status === 'updated');
            return;
          }
        }
        const active = await readActiveSnapshot(options.store);
        const replayBefore = options.state.lastReplaySnapshotSeq;
        options.state.lastAutomaticSyncError = null;
        const visibleSync = refreshDue || hasWork;
        if (visibleSync) {
          options.state.automaticSyncPhase = 'syncing';
          await options.api.flushOfflineOutbox?.();
        }
        if (options.state.lastReplayError || (options.state.conflictCount ?? 0) > 0 || (options.state.failedCount ?? 0) > 0) {
          throw new Error(options.state.lastReplayError ?? 'Some local edits need review');
        }
        if (options.state.lastReplaySnapshotSeq !== replayBefore) {
          const settled = await readActiveSnapshot(options.store);
          if (settled && settled.snapshot.header.snapshotSeq === options.state.lastReplaySnapshotSeq) {
            refreshDue = false;
            refreshedOnlineWrites = onlineWrites;
            options.state.lastAutomaticSyncAt = new Date().toISOString();
            publishCopy(settled);
            return;
          }
        }
        // Only update an existing copy. A first download is user-directed.
        if (!active) {
          refreshDue = false;
          refreshedOnlineWrites = onlineWrites;
          return;
        }
        if (!needsRefresh) return;
        if (visibleSync) options.state.automaticSyncPhase = 'updating';
        const capabilities = await options.api.getSyncCapabilities({ replay: false });
        const result = await downloadOfflineSnapshot({ api: options.api, store: options.store,
          media: await readSnapshotMediaMode(options.store), capabilities });
        if (!result.ok) throw new Error(result.detail);
        refreshDue = false;
        refreshedOnlineWrites = onlineWrites;
        options.state.lastAutomaticSyncAt = new Date().toISOString();
        if (result.status !== 'unchanged') publishCopy(result.active, !visibleSync && result.status === 'updated');
      } catch (cause) {
        options.state.lastAutomaticSyncError = cause instanceof Error ? cause.message : String(cause);
      } finally {
        options.state.automaticSyncPhase = null;
      }
    })().finally(() => { running = null; });
    return running;
  };
}
