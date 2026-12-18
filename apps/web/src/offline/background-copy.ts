import type { SyncCapabilities, SyncAckRequest, SnapshotBlockRequest, SyncDeltaRequest } from '@t3/shared';
import type { OfflineSyncApi } from './offline-sync.js';
import { recordSample } from './performance-log.js';

export type CopyNotice = {
  generationId: number;
  revision: string;
  mediaRefs: string[];
  status: 'updated' | 'resnapshotted' | 'unchanged';
};
export type CopyMessage =
  | { kind: 'blocks'; input: SnapshotBlockRequest }
  | { kind: 'delta'; input: SyncDeltaRequest }
  | { kind: 'full'; input: { media: 'none' | 'thumbnails' } | undefined }
  | { kind: 'ack'; input: SyncAckRequest }
  | { kind: 'ready' }
  | { kind: 'done'; notice?: CopyNotice; error?: string; sample?: Parameters<typeof recordSample>[0] };

// Only the page can call the paired native transport. The worker owns the
// existing download pipeline and never receives pairing credentials.
async function relay(api: OfflineSyncApi, message: CopyMessage) {
  switch (message.kind) {
    case 'blocks': return api.fetchSnapshotBlocks!(message.input);
    case 'delta': return api.fetchSnapshotDelta!(message.input);
    case 'full': return api.fetchSyncSnapshot(message.input);
    case 'ack': return api.ackSnapshotDelta!(message.input);
    default: throw new Error('Unexpected copy request');
  }
}

export async function backgroundCopy(api: OfflineSyncApi, capabilities: SyncCapabilities): Promise<CopyNotice | null> {
  if (!api.fetchSnapshotBlocks || !api.ackSnapshotDelta || !capabilities.featureFlags.snapshotBlocks) return null;
  let worker: Worker;
  try { worker = new Worker(new URL('./copy.worker.ts', import.meta.url), { type: 'module' }); }
  catch { return null; }
  let started = false;
  const start = performance.now();
  let readyMs = 0;
  let startup: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<CopyNotice | null>((resolve, reject) => {
      startup = setTimeout(() => resolve(null), 5000);
      worker.onerror = () => started ? reject(new Error('Copy worker stopped')) : resolve(null);
      worker.onmessageerror = () => reject(new Error('Invalid copy worker message'));
      worker.onmessage = ({ data }: MessageEvent<CopyMessage>) => {
        if (data.kind === 'ready') {
          clearTimeout(startup);
          readyMs = performance.now() - start;
          try {
            worker.postMessage({ capabilities, delta: Boolean(api.fetchSnapshotDelta) });
            started = true;
          } catch { resolve(null); }
        } else if (data.kind === 'done') {
          if (data.sample) recordSample({ ...data.sample, phasesMs: {
            ...data.sample.phasesMs, workerStartup: Math.round(readyMs),
          } });
          if (data.notice) resolve(data.notice);
          else reject(new Error(data.error ?? 'Background update failed'));
        } else {
          void relay(api, data).then(value => worker.postMessage({ value }), cause => {
            worker.postMessage({ error: String(cause?.message ?? cause), status: cause?.status });
          }).catch(reject);
        }
      };
    });
  } finally {
    clearTimeout(startup);
    worker.terminate();
  }
}
