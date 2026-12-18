import { Worker } from 'node:worker_threads';
import type { SnapshotBlockRequest, SnapshotBlockResponse } from '@t3/shared';
import { SyncFeedConflict } from './sync-service.js';

// One lazy worker per live library keeps continuation tokens on the same
// SQLite connection. Never resend a partially completed export after failure.
export function createSnapshotExport(path: string) {
  let worker: Worker | undefined;
  let closing = false;
  let serial = 0;
  const pending = new Map<number, {
    resolve(value: SnapshotBlockResponse): void;
    reject(error: Error): void;
  }>();
  function start() {
    const entry = import.meta.url.endsWith('.ts') ? './snapshot-worker.mjs' : './snapshot-thread.js';
    const thread = new Worker(new URL(entry, import.meta.url), { workerData: { path }, execArgv: [] });
    thread.on('message', (reply: { id: number; result: SnapshotBlockResponse; error?: string; conflict?: boolean }) => {
      const task = pending.get(reply.id);
      if (!task) return;
      pending.delete(reply.id);
      if (reply.error !== undefined) task.reject(reply.conflict ? new SyncFeedConflict(reply.error) : new Error(reply.error));
      else task.resolve(reply.result);
    });
    function failed(error: Error) {
      if (worker !== thread) return;
      worker = undefined;
      for (const task of pending.values()) task.reject(error);
      pending.clear();
    }
    thread.on('error', failed);
    thread.on('exit', () => failed(new Error('Snapshot export stopped')));
    return thread;
  }
  return {
    async read(input: SnapshotBlockRequest): Promise<SnapshotBlockResponse> {
      if (closing || pending.size >= 8) throw new SyncFeedConflict('Snapshot export busy');
      const thread = worker ??= start();
      const id = ++serial;
      return new Promise((resolve, reject) => {
        thread.postMessage({ id, input });
        pending.set(id, { resolve, reject });
      });
    },
    async close() {
      closing = true;
      const thread = worker;
      if (!thread) return;
      await new Promise<void>(resolve => {
        thread.once('exit', () => resolve());
        thread.postMessage(null);
      });
    },
  };
}
