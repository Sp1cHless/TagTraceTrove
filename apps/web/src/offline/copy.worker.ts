import type { SyncCapabilities } from '@t3/shared';
import type { CopyMessage } from './background-copy.js';
import { createIndexedDbOfflineStore } from './indexeddb-snapshot-store.js';
import { downloadOfflineSnapshot } from './offline-sync.js';
import { performanceReport } from './performance-log.js';

// The snapshot protocol requests one page at a time, then acknowledges.
function request<T>(message: CopyMessage): Promise<T> {
  return new Promise((resolve, reject) => {
    self.onmessage = ({ data }) => {
      if (data.error !== undefined) reject(Object.assign(new Error(data.error), { status: data.status }));
      else resolve(data.value);
    };
    self.postMessage(message);
  });
}

self.onmessage = async ({ data }: MessageEvent<{ capabilities: SyncCapabilities; delta: boolean }>) => {
  try {
    const result = await downloadOfflineSnapshot({
      store: createIndexedDbOfflineStore(), existingOnly: true, capabilities: data.capabilities,
      api: {
        getSyncCapabilities: async () => data.capabilities,
        fetchSnapshotBlocks: input => request({ kind: 'blocks', input }),
        fetchSyncSnapshot: input => request({ kind: 'full', input }),
        ackSnapshotDelta: input => request({ kind: 'ack', input }),
        ...(data.delta ? { fetchSnapshotDelta: input => request({ kind: 'delta', input }) } : {}),
      },
    });
    const sample = performanceReport().samples.at(-1);
    if (!result.ok) { self.postMessage({ kind: 'done', error: result.detail, sample }); return; }
    const { generationId, revision, snapshot } = result.active;
    self.postMessage({ kind: 'done', sample, notice: {
      generationId, revision: revision ?? String(generationId), status: result.status,
      mediaRefs: result.status === 'unchanged' ? [] : snapshot.payload.mediaRefs,
    } });
  } catch (error) {
    self.postMessage({ kind: 'done', error: String(error) });
  }
};
self.postMessage({ kind: 'ready' });
