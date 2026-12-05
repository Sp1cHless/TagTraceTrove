import type { GalleryApi } from '../api/gallery.js';
import type { OfflineApiState } from './offline-api.js';
import { downloadOfflineSnapshot } from './offline-sync.js';
import { readSnapshotMediaMode } from './client-identity.js';
import { readActiveSnapshot, type ActiveSnapshot, type SnapshotStore } from './snapshot-store.js';
import { startMediaPreload } from './offline-media-task.js';

/** Verified reconnection: settle local writes before advancing the saved copy.
 * Failed updates stay due and retry on the next successful heartbeat. */
export function createAutomaticOfflineSync(options: {
  api: GalleryApi; store: SnapshotStore; state: OfflineApiState;
}) {
  let running: Promise<void> | null = null;
  let refreshDue = false;
  let refreshedOnlineWrites = 0;

  function publishCopy(active: ActiveSnapshot): void {
    options.state.offlineCopyRevision = active.revision ?? String(active.generationId);
    if (typeof globalThis.caches !== 'undefined') {
      void startMediaPreload({ store: options.store, assetUrl: options.api.assetUrl,
        cacheStorage: globalThis.caches }).catch(() => undefined);
    }
  }

  return (wasOffline: boolean): Promise<void> => {
    refreshDue ||= wasOffline;
    if (running) return running;
    running = (async () => {
      try {
        const hasWork = (options.state.pendingCount ?? 0) > 0;
        const onlineWrites = options.state.offlineRefreshRequest ?? 0;
        const needsRefresh = refreshDue || onlineWrites > refreshedOnlineWrites;
        if (!needsRefresh && !hasWork) return;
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
        if (result.status !== 'unchanged') publishCopy(result.active);
      } catch (cause) {
        options.state.lastAutomaticSyncError = cause instanceof Error ? cause.message : String(cause);
      } finally {
        options.state.automaticSyncPhase = null;
      }
    })().finally(() => { running = null; });
    return running;
  };
}
