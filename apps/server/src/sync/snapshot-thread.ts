import { parentPort, workerData } from 'node:worker_threads';
import type { SnapshotBlockRequest } from '@t3/shared';
import Database from 'better-sqlite3';
import { readSnapshotBlocks } from './snapshot-blocks.js';
import { SyncFeedConflict } from './sync-service.js';

const port = parentPort!;
const db = new Database(workerData.path, { fileMustExist: true });
db.pragma('foreign_keys = ON');
db.pragma('synchronous = NORMAL');
db.pragma('busy_timeout = 5000');
port.on('message', (message: { id: number; input: SnapshotBlockRequest } | null) => {
  if (!message) {
    db.close();
    port.close();
    return;
  }
  const { id, input } = message;
  try {
    port.postMessage({ id, result: readSnapshotBlocks(db, input, true) });
  } catch (error) {
    port.postMessage({ id, conflict: error instanceof SyncFeedConflict,
      error: error instanceof Error ? error.message : 'Snapshot export failed' });
  }
});
