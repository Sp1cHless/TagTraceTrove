import { snapshotState, nextSnapshotRevision, SNAPSHOT_REVISION_KEY, SNAPSHOT_CURSOR_KEY, type SnapshotState, type SnapshotStore } from './snapshot-store.js';
import { planPendingWorkRestore, RESTORE_CLIENT_KEY, type AtomicPendingWorkStore } from './pending-work-restore.js';
import {
  operationFingerprint,
  appliedRemovalIds,
  validatePendingParent,
  type OutboxStore,
  type PendingSyncOperation,
} from './outbox-store.js';
import { mediaQueueIdentity, validateExistingMediaStage, type MediaOutboxStore, type StagedMediaUpload } from './media-outbox-store.js';
import { LOCAL_FINAL_STATE_KEY, planLocalFinalState, readLocalFinalState, orderLocalMedia, mergeImportedLocalFinalState, validateLocalMediaReceipts, type LocalFinalStateStore } from './local-final-state.js';

const DATABASE_VERSION = 3;
const GENERATIONS_STORE = 'snapshotGenerations';
const BASE_TOKEN = 'snapshotContentToken';
const newBaseToken = () => crypto.getRandomValues(new Uint32Array(4)).join('-');

// Only the shared read path exposes these objects. Transactional captures
// still return independent mutable copies.
function freezeTree(value: unknown): void {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return;
  Object.freeze(value);
  for (const child of Object.values(value)) freezeTree(child);
}
const META_STORE = 'meta';
const OUTBOX_STORE = 'outbox';
const MEDIA_OUTBOX_STORE = 'mediaOutbox';
const OUTBOX_OPERATION_ID_INDEX = 'opId';

export const DEFAULT_OFFLINE_DATABASE_NAME = 't3-offline';

export interface IndexedDbOfflineStore extends SnapshotStore, OutboxStore, MediaOutboxStore, AtomicPendingWorkStore, LocalFinalStateStore {
  captureNativeTransfers(freeze?:boolean): Promise<import("./native-background-transfer.js").NativeTransferCapture>;
  close(): void;
}

export interface IndexedDbOfflineStoreOptions {
  indexedDB?: IDBFactory;
  databaseName?: string;
}

/**
 * Browser-backed offline storage. Snapshot generations and the durable Outbox
 * use separate object stores, so snapshot pruning cannot delete queued intent.
 */
export function createIndexedDbOfflineStore(
  options: IndexedDbOfflineStoreOptions = {},
): IndexedDbOfflineStore {
  const factory = options.indexedDB ?? globalThis.indexedDB;
  if (factory === undefined) throw new Error('IndexedDB is unavailable');
  const databaseName = options.databaseName ?? DEFAULT_OFFLINE_DATABASE_NAME;
  let databasePromise: Promise<IDBDatabase> | null = null;
  let base: { pointer: unknown; token: unknown; snapshot: NonNullable<SnapshotState['active']>['snapshot'] } | undefined;

  // Validate the content identity inside the caller's transaction, including
  // writes by another WebView/worker and reuse of a cleared generation ID.
  function withBase(tx: IDBTransaction, ready: (state: SnapshotState) => void) {
    const meta = tx.objectStore(META_STORE);
    const pointer = meta.get('activeGeneration');
    const revision = meta.get(SNAPSHOT_REVISION_KEY);
    const token = meta.get(BASE_TOKEN);
    token.onsuccess = () => {
      const rev = revision.result ?? '0';
      if (base && base.pointer === pointer.result && base.token === token.result) {
        ready({ revision: rev, active: { generationId: Number(pointer.result), revision: rev, snapshot: base.snapshot } });
        return;
      }
      const raw = tx.objectStore(GENERATIONS_STORE).get(Number(pointer.result) || 0);
      raw.onsuccess = () => {
        const state = snapshotState(pointer.result, raw.result, rev);
        if (state.active) {
          freezeTree(state.active.snapshot);
          base = { pointer: pointer.result, token: token.result, snapshot: state.active.snapshot };
        } else base = undefined;
        ready(state);
      };
    };
  }

  async function changeGeneration(change: (store: IDBObjectStore) => void) {
    const database = await open();
    return new Promise<void>((resolve, reject) => {
      const tx = database.transaction([META_STORE, GENERATIONS_STORE], 'readwrite');
      tx.objectStore(META_STORE).put(newBaseToken(), BASE_TOKEN);
      change(tx.objectStore(GENERATIONS_STORE));
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error('Generation change aborted'));
    });
  }

  function open(): Promise<IDBDatabase> {
    if (databasePromise !== null) return databasePromise;
    databasePromise = new Promise((resolve, reject) => {
      const request = factory.open(databaseName, DATABASE_VERSION);
      request.onupgradeneeded = () => {
        const database = request.result;
        if (!database.objectStoreNames.contains(GENERATIONS_STORE)) {
          database.createObjectStore(GENERATIONS_STORE);
        }
        if (!database.objectStoreNames.contains(META_STORE)) {
          database.createObjectStore(META_STORE);
        }
        if (!database.objectStoreNames.contains(OUTBOX_STORE)) {
          const outbox = database.createObjectStore(OUTBOX_STORE, {
            keyPath: 'sequence',
            autoIncrement: true,
          });
          outbox.createIndex(OUTBOX_OPERATION_ID_INDEX, 'opId', { unique: true });
        }
        if (!database.objectStoreNames.contains(MEDIA_OUTBOX_STORE)) {
          const media = database.createObjectStore(MEDIA_OUTBOX_STORE, { keyPath: 'uploadId' });
          media.createIndex('entryUid', 'entryUid', { unique: false });
        }
      };
      request.onsuccess = () => {
        request.result.onversionchange = () => request.result.close();
        resolve(request.result);
      };
      request.onerror = () => {
        databasePromise = null;
        reject(request.error ?? new Error('Failed to open offline storage'));
      };
      request.onblocked = () => {
        databasePromise = null;
        reject(new Error('Offline storage upgrade is blocked by another T3 tab'));
      };
    });
    return databasePromise;
  }

  async function transact<T>(
    storeName: typeof GENERATIONS_STORE | typeof META_STORE | typeof OUTBOX_STORE | typeof MEDIA_OUTBOX_STORE,
    mode: IDBTransactionMode,
    operation: (store: IDBObjectStore) => IDBRequest<T>,
  ): Promise<T> {
    const database = await open();
    return new Promise<T>((resolve, reject) => {
      const transaction = database.transaction(storeName, mode);
      const request = operation(transaction.objectStore(storeName));
      let value: T;
      request.onsuccess = () => {
        value = request.result;
      };
      request.onerror = () => reject(request.error ?? new Error('Offline storage request failed'));
      transaction.oncomplete = () => resolve(value);
      transaction.onerror = () => reject(transaction.error ?? new Error('Offline storage transaction failed'));
      transaction.onabort = () => reject(transaction.error ?? new Error('Offline storage transaction aborted'));
    });
  }

  return {
    async captureNativeTransfers(freeze=false) {
      const capture=await this.captureLocalFinalState(freeze);
      return {snapshot:capture.snapshot,revision:capture.revision,clientId:capture.clientId,operations:capture.operations,
        media:capture.media.filter(row=>!capture.local.deferredMedia.includes(row.uploadId))};
    },
    async captureLocalFinalState(freeze=false) {
      const database = await open();
      return new Promise<import('./local-final-state.js').LocalEditCapture>((resolve, reject) => {
        const tx = database.transaction([META_STORE, GENERATIONS_STORE, OUTBOX_STORE, MEDIA_OUTBOX_STORE], freeze?'readwrite':'readonly');
        const meta = tx.objectStore(META_STORE);
        const pointer = meta.get('activeGeneration'); const revision = meta.get(SNAPSHOT_REVISION_KEY);
        const client = meta.get('t3.offline-client-id');
        const rows = tx.objectStore(OUTBOX_STORE).getAll(); const images = tx.objectStore(MEDIA_OUTBOX_STORE).getAll();
        const control=meta.get(LOCAL_FINAL_STATE_KEY);
        let raw: IDBRequest | undefined;
        pointer.onsuccess = () => { raw = tx.objectStore(GENERATIONS_STORE).get(Number(pointer.result) || 0); };
        let local:ReturnType<typeof readLocalFinalState>;let error:unknown;
        control.onsuccess=()=>{try{local=readLocalFinalState(control.result);if(freeze){local.drafts=[];local.mediaDrafts=local.mediaDrafts.filter(id=>local.deferredMedia.includes(id));meta.put(JSON.stringify(local),LOCAL_FINAL_STATE_KEY);}}catch(cause){error=cause;tx.abort();}};
        tx.oncomplete = () => resolve({snapshot:typeof raw?.result === 'string'?raw.result:null,generationId:Number(pointer.result)||0,
          revision:String(revision.result??'0'),clientId:String(client.result??''),local,
          operations:(rows.result as Array<{operation:PendingSyncOperation}>).map(row=>row.operation),media:orderLocalMedia(images.result as StagedMediaUpload[],local)});
        tx.onabort = tx.onerror = () => reject(error??tx.error ?? new Error('Local edit capture aborted'));
      });
    },
    async editLocalFinalState(change,rebase) {
      const database=await open();
      return new Promise<void>((resolve,reject)=>{
        const tx=database.transaction([META_STORE,GENERATIONS_STORE,OUTBOX_STORE,MEDIA_OUTBOX_STORE],'readwrite');
        const meta=tx.objectStore(META_STORE),outbox=tx.objectStore(OUTBOX_STORE),media=tx.objectStore(MEDIA_OUTBOX_STORE);
        const control=meta.get(LOCAL_FINAL_STATE_KEY);
        const rows=outbox.getAll(),images=media.getAll();let error:unknown;
        // IndexedDB processes these requests before the identity check.
        withBase(tx, state => {
          try{
            const snapshot=state.active?.snapshot??null;
            const plan=planLocalFinalState(snapshot,(rows.result as Array<{operation:PendingSyncOperation}>).map(row=>row.operation),images.result,control.result,change);
            if(rebase)plan.operations=rebase(snapshot,plan.operations,plan.media,plan.local);
            outbox.clear();for(const operation of plan.operations)outbox.add({opId:operation.opId,fingerprint:operationFingerprint(operation),operation});
            const previous=new Map((images.result as StagedMediaUpload[]).map(image=>[image.uploadId,image]));
            const retained=new Set(plan.media.map(image=>image.uploadId));
            for(const id of previous.keys())if(!retained.has(id))media.delete(id);
            for(const image of plan.media){const old=previous.get(image.uploadId);if(!old || mediaQueueIdentity([old])!==mediaQueueIdentity([image]))media.put(image);}
            meta.put(JSON.stringify(plan.local),LOCAL_FINAL_STATE_KEY);
            meta.put(nextSnapshotRevision(state.revision),SNAPSHOT_REVISION_KEY);
          }catch(cause){error=cause;tx.abort();}
        });
        tx.oncomplete=()=>resolve();tx.onerror=tx.onabort=()=>reject(error??tx.error??new Error('Local edit transaction aborted'));
      });
    },
    async readSharedActive() {
      const database = await open();
      return new Promise<SnapshotState['active']>((resolve, reject) => {
        const tx = database.transaction([META_STORE, GENERATIONS_STORE], 'readonly');
        let active: SnapshotState['active'] = null;
        withBase(tx, state => { active = state.active; });
        tx.oncomplete = () => resolve(active);
        tx.onabort = () => reject(tx.error ?? new Error('Snapshot read aborted'));
      });
    },
    async captureSnapshot() {
      const database=await open();
      return new Promise<SnapshotState>((resolve,reject)=>{
        const tx=database.transaction([META_STORE,GENERATIONS_STORE],'readonly');
        const meta=tx.objectStore(META_STORE); const pointer=meta.get('activeGeneration'); const revision=meta.get(SNAPSHOT_REVISION_KEY);
        let raw: IDBRequest | undefined;
        pointer.onsuccess=()=>{raw=tx.objectStore(GENERATIONS_STORE).get(Number(pointer.result)||0);};
        tx.oncomplete=()=>resolve(snapshotState(pointer.result,raw?.result,revision.result));
        tx.onabort=tx.onerror=()=>reject(tx.error ?? new Error('Snapshot capture aborted'));
      });
    },
    async getOrCreateMeta(key, create) {
      const database = await open();
      return new Promise<string>((resolve, reject) => {
        const transaction = database.transaction(META_STORE, 'readwrite');
        const meta = transaction.objectStore(META_STORE); const lookup = meta.get(key);
        let value: string; let error: unknown;
        lookup.onsuccess = () => {
          try { value = typeof lookup.result === 'string' ? lookup.result : create(); if (lookup.result === undefined) meta.add(value, key); }
          catch (cause) { error = cause; transaction.abort(); }
        };
        transaction.oncomplete = () => resolve(value);
        transaction.onabort = transaction.onerror = () => reject(error ?? transaction.error ?? new Error('Device identity unavailable'));
      });
    },
    async bindPendingWorkClient(clientId) {
      const database = await open();
      await new Promise<void>((resolve, reject) => {
        const transaction = database.transaction(META_STORE, 'readwrite');
        const meta = transaction.objectStore(META_STORE);
        const lookup = meta.get(RESTORE_CLIENT_KEY);
        let error: Error | null = null;
        lookup.onsuccess = () => {
          if (lookup.result !== undefined && lookup.result !== clientId) {
            error = new Error('Pending-work restore belongs to a different device'); transaction.abort();
          } else if (lookup.result === undefined) meta.add(clientId, RESTORE_CLIENT_KEY);
        };
        transaction.oncomplete = () => resolve();
        transaction.onabort = transaction.onerror = () => reject(error ?? transaction.error ?? new Error('Device identity unavailable'));
      });
    },
    async restorePendingWork(work, clientId, commit) {
      const database = await open();
      return new Promise((resolve, reject) => {
        // Shared stores serialize restore with enqueue, retry state, cleanup and snapshot activation.
        const transaction = database.transaction([OUTBOX_STORE, MEDIA_OUTBOX_STORE, META_STORE, GENERATIONS_STORE], 'readwrite');
        const outbox = transaction.objectStore(OUTBOX_STORE);
        const media = transaction.objectStore(MEDIA_OUTBOX_STORE);
        const meta = transaction.objectStore(META_STORE);
        const generations = transaction.objectStore(GENERATIONS_STORE);
        let explicitError: Error | null = null;
        let result: ReturnType<typeof planPendingWorkRestore> | undefined;
        const rows = outbox.getAll(); const images = media.getAll();
        const client = meta.get(RESTORE_CLIENT_KEY); const active = meta.get('activeGeneration');
        const verified = meta.get('verifiedReplayProjection');
        const control=meta.get(LOCAL_FINAL_STATE_KEY);
        let raw: IDBRequest | undefined;
        function validate() {
          if (rows.readyState !== 'done' || images.readyState !== 'done' || client.readyState !== 'done' || verified.readyState !== 'done' || control.readyState!=='done' || !raw || raw.readyState !== 'done') return;
          try {
            result = planPendingWorkRestore(work, clientId, client.result, raw.result,
              (rows.result as Array<{operation: PendingSyncOperation}>).map(row=>row.operation), images.result as StagedMediaUpload[], active.result, verified.result,readLocalFinalState(control.result));
            const snapshot=snapshotState(active.result,raw.result,'0').active?.snapshot;
            if(!snapshot)throw new Error('A saved library is needed for restored results');
            const restored=mergeImportedLocalFinalState(control.result,work.localFinalState,snapshot,clientId,
              [...(rows.result as Array<{operation:PendingSyncOperation}>).map(row=>row.operation),...result.operations],[...images.result,...result.media]);
            validateLocalMediaReceipts(work.localMediaReceipts??[],restored,snapshot);
            if (commit) {
              for (const operation of result.operations) outbox.add({opId:operation.opId,fingerprint:operationFingerprint(operation),operation});
              for (const upload of result.media) media.add(upload);
              if(work.localFinalState)meta.put(JSON.stringify(restored),LOCAL_FINAL_STATE_KEY);
              for(const receipt of work.localMediaReceipts??[])meta.put(JSON.stringify(receipt),`localMediaReceipt.${receipt.uploadId}`);
            }
          } catch (cause) { explicitError = cause instanceof Error ? cause : new Error('Pending-work restore failed'); transaction.abort(); }
        }
        rows.onsuccess = images.onsuccess = client.onsuccess = verified.onsuccess = control.onsuccess = validate;
        active.onsuccess = () => { raw = generations.get(Number(active.result)); raw.onsuccess = validate; };
        transaction.oncomplete = () => result ? resolve(result.preview) : reject(new Error('Pending-work validation did not complete'));
        transaction.onerror = transaction.onabort = () => reject(explicitError ?? transaction.error ?? new Error('Pending-work restore aborted; nothing was restored'));
      });
    },
    async clearSnapshot() {
      const database = await open();
      await new Promise<void>((resolve, reject) => {
        const transaction = database.transaction([GENERATIONS_STORE, META_STORE, OUTBOX_STORE, MEDIA_OUTBOX_STORE], 'readwrite');
        const operations = transaction.objectStore(OUTBOX_STORE).count();
        const media = transaction.objectStore(MEDIA_OUTBOX_STORE).count();
        const revision = transaction.objectStore(META_STORE).get(SNAPSHOT_REVISION_KEY);
        const local=transaction.objectStore(META_STORE).get(LOCAL_FINAL_STATE_KEY);
        let explicitError: Error | null = null;
        function clear() {
          if (operations.readyState !== 'done' || media.readyState !== 'done' || revision.readyState !== 'done' || local.readyState!=='done') return;
          let control:ReturnType<typeof readLocalFinalState>;
          try{control=readLocalFinalState(local.result);}catch(cause){explicitError=cause as Error;transaction.abort();return;}
          if (operations.result > 0 || media.result > 0 || control.media.length || control.deleted.length) {
            explicitError = new Error('Cannot clear the offline snapshot while unsynced edits or media are pending');
            transaction.abort(); return;
          }
          transaction.objectStore(META_STORE).put(nextSnapshotRevision(revision.result as string | undefined), SNAPSHOT_REVISION_KEY);
          transaction.objectStore(META_STORE).put('0', 'activeGeneration');
          transaction.objectStore(META_STORE).delete('pendingSnapshotAck');
          transaction.objectStore(GENERATIONS_STORE).clear();
          transaction.objectStore(META_STORE).put(newBaseToken(), BASE_TOKEN);
        }
        operations.onsuccess = media.onsuccess = revision.onsuccess = local.onsuccess = clear;
        transaction.oncomplete = () => resolve();
        transaction.onerror = transaction.onabort = () => reject(explicitError ?? transaction.error ?? new Error('Snapshot Clear aborted'));
      });
    },
    async compareSnapshotMeta(expectedActive, key, expected, value, clientId, verifiedBytes) {
      const database = await open();
      return new Promise<boolean>((resolve, reject) => {
        const transaction = database.transaction([META_STORE, GENERATIONS_STORE], 'readwrite');
        const meta = transaction.objectStore(META_STORE); const generations = transaction.objectStore(GENERATIONS_STORE);
        const active = meta.get('activeGeneration'); const stored = meta.get(key); const client = meta.get('t3.offline-client-id'); const revision = meta.get(SNAPSHOT_REVISION_KEY);
        let raw: IDBRequest | undefined; let result = false;
        function compare() {
          if (!raw || raw.readyState !== 'done' || stored.readyState !== 'done' || client.readyState !== 'done' || revision.readyState !== 'done') return;
          if (expectedActive?.revision !== undefined && (revision.result ?? '0') !== expectedActive.revision) return;
          if ((clientId !== undefined && client.result !== clientId) || (stored.result ?? null) !== expected || (expectedActive
            ? active.result !== String(expectedActive.generationId) || raw.result !== (verifiedBytes ?? JSON.stringify(expectedActive.snapshot))
            : active.result !== undefined && active.result !== '0')) return;
          result = true;
          if (value === expected) return; // Verification only: do not rewrite the full pending snapshot.
          if (value === null) meta.delete(key); else meta.put(value, key);
        }
        stored.onsuccess = client.onsuccess = revision.onsuccess = compare;
        active.onsuccess = () => { raw = generations.get(Number(active.result) || 0); raw.onsuccess = compare; };
        transaction.oncomplete = () => resolve(result);
        transaction.onabort = transaction.onerror = () => reject(transaction.error ?? new Error('Snapshot metadata comparison aborted'));
      });
    },
    async installSnapshot(base,value,acknowledgement,expectedRevision=base?.revision,clientId=acknowledgement?.clientId,discardPrevious=false,cursor) {
      const database=await open();
      return new Promise<{generationId:number;prunedGenerations:number[];revision:string}|null>((resolve,reject)=>{
        // Serialize activation with restore/enqueue/media work. No pending row is removed.
        const transaction=database.transaction([GENERATIONS_STORE,META_STORE,OUTBOX_STORE,MEDIA_OUTBOX_STORE],'readwrite');
        const generations=transaction.objectStore(GENERATIONS_STORE); const meta=transaction.objectStore(META_STORE);
        const active=meta.get('activeGeneration'); const keys=generations.getAllKeys(); const pending=meta.get('pendingSnapshotAck');
        const revision=meta.get(SNAPSHOT_REVISION_KEY); const client=meta.get('t3.offline-client-id');
        const operations=transaction.objectStore(OUTBOX_STORE).count(); const media=transaction.objectStore(MEDIA_OUTBOX_STORE).count();
        const local=meta.get(LOCAL_FINAL_STATE_KEY);
        let raw:IDBRequest|undefined; let result:number|null=null;
        const prunedGenerations:number[]=[]; let installedRevision='0';
        function install() {
          if (keys.readyState!=='done' || active.readyState!=='done' || pending.readyState!=='done' || !raw || raw.readyState!=='done') return;
          if (revision.readyState !== 'done' || client.readyState !== 'done' || operations.readyState !== 'done' || media.readyState !== 'done' || local.readyState!=='done') return;
          const control=readLocalFinalState(local.result);
          if (discardPrevious && (operations.result > 0 || media.result > 0 || control.media.length || control.deleted.length)) return;
          if (clientId !== undefined && client.result !== clientId) return;
          if (expectedRevision !== undefined && (revision.result ?? '0') !== expectedRevision) return;
          if (pending.result !== undefined) return;
          if (base ? active.result!==String(base.generationId) || raw.result!==JSON.stringify(base.snapshot)
            : active.result!==undefined && active.result!=='0') return;
          result=Math.max(0,...keys.result.filter((key):key is number=>typeof key==='number'))+1;
          installedRevision=nextSnapshotRevision(revision.result as string | undefined);
          meta.put(installedRevision,SNAPSHOT_REVISION_KEY);
          meta.put(JSON.stringify({ revision: installedRevision, ...cursor }), SNAPSHOT_CURSOR_KEY);
          generations.add(value,result); meta.put(String(result),'activeGeneration');
          meta.put(newBaseToken(), BASE_TOKEN);
          if (acknowledgement) meta.put(JSON.stringify({generationId:result,snapshot:value,body:acknowledgement,revision:installedRevision}),'pendingSnapshotAck');
          for (const key of keys.result) if (key !== result && (discardPrevious || key !== base?.generationId)) {
            generations.delete(key); if (typeof key === 'number') prunedGenerations.push(key);
          }
        }
        keys.onsuccess=pending.onsuccess=revision.onsuccess=client.onsuccess=operations.onsuccess=media.onsuccess=local.onsuccess=install;
        active.onsuccess=()=>{raw=generations.get(Number(active.result)||0);raw.onsuccess=install;};
        transaction.oncomplete=()=>resolve(result===null ? null : {generationId:result,prunedGenerations,revision:installedRevision});
        transaction.onerror=transaction.onabort=()=>reject(transaction.error??new Error('Snapshot install aborted'));
      });
    },
    async listGenerationIds() {
      const keys = await transact(GENERATIONS_STORE, 'readonly', (store) => store.getAllKeys());
      return keys
        .filter((key): key is number => typeof key === 'number' && Number.isInteger(key) && key > 0)
        .sort((left, right) => left - right);
    },
    async writeGeneration(generationId, value) {
      await changeGeneration(store => store.put(value, generationId));
    },
    async readGeneration(generationId) {
      const value = await transact(GENERATIONS_STORE, 'readonly', (store) => store.get(generationId));
      return typeof value === 'string' ? value : null;
    },
    async deleteGeneration(generationId) {
      await changeGeneration(store => store.delete(generationId));
    },
    async readMeta(key) {
      const value = await transact(META_STORE, 'readonly', (store) => store.get(key));
      return typeof value === 'string' ? value : null;
    },
    async writeMeta(key, value) {
      await transact(META_STORE, 'readwrite', (store) => store.put(value, key));
    },
    async enqueue(operation) {
      const database = await open();
      return new Promise((resolve, reject) => {
        const transaction = database.transaction(OUTBOX_STORE, 'readwrite');
        const store = transaction.objectStore(OUTBOX_STORE);
        const fingerprint = operationFingerprint(operation);
        const lookup = store.index(OUTBOX_OPERATION_ID_INDEX).get(operation.opId);
        let result: 'queued' | 'duplicate' = 'queued';
        let explicitError: Error | null = null;
        lookup.onsuccess = () => {
          const existing = lookup.result as { fingerprint?: unknown } | undefined;
          if (existing !== undefined) {
            if (existing.fingerprint !== fingerprint) {
              explicitError = new Error('Outbox operation ID already exists with different content');
              transaction.abort();
              return;
            }
            result = 'duplicate';
            return;
          }
          const rows = store.getAll();
          rows.onsuccess = () => {
            try {
              validatePendingParent(operation, (rows.result as Array<{ operation: PendingSyncOperation }>).map(row => row.operation));
              store.add({ opId: operation.opId, fingerprint, operation });
            } catch (cause) {
              explicitError = cause instanceof Error ? cause : new Error(String(cause));
              transaction.abort();
            }
          };
          rows.onerror = () => transaction.abort();
        };
        lookup.onerror = () => reject(lookup.error ?? new Error('Outbox lookup failed'));
        transaction.oncomplete = () => resolve(result);
        transaction.onerror = () => reject(transaction.error ?? new Error('Outbox transaction failed'));
        transaction.onabort = () => reject(explicitError ?? transaction.error ?? new Error('Outbox transaction aborted'));
      });
    },
    async cancelExistingEntryPreviews(entryUid, retainedIds, guard) {
      const database = await open();
      await new Promise<void>((resolve,reject) => {
        const tx = database.transaction([META_STORE,GENERATIONS_STORE,OUTBOX_STORE,MEDIA_OUTBOX_STORE], 'readwrite');
        const meta = tx.objectStore(META_STORE); const media = tx.objectStore(MEDIA_OUTBOX_STORE);
        const active = meta.get('activeGeneration'); const revision = meta.get(SNAPSHOT_REVISION_KEY);
        const rows = media.getAll(); const operations = tx.objectStore(OUTBOX_STORE).getAll();
        let explicitError: unknown;
        active.onsuccess = () => {
          const raw = tx.objectStore(GENERATIONS_STORE).get(Number(active.result));
          raw.onsuccess = () => {
            try {
              if (raw.result !== guard.snapshot || (revision.result ?? '0') !== guard.revision || mediaQueueIdentity(rows.result) !== guard.media) throw new Error('Offline media changed; try again');
              const owner = (rows.result as StagedMediaUpload[]).filter(row => row.entryUid === entryUid).sort((a,b)=>a.ordinal-b.ordinal);
              if (owner.some(row => row.lastAttemptAt !== null || row.status !== 'pending')) throw new Error('An attempted or uncertain upload cannot be cancelled');
              if ((operations.result as {operation: PendingSyncOperation}[]).some(row => row.operation.entityUid === entryUid)) throw new Error('Queued Entry edits depend on these images; replay or review them before cancellation');
              if (!owner.length || owner.some(row => !row.existingEntry || row.kind !== 'preview') || retainedIds.some(id => !owner.some(row => row.uploadId === id))) throw new Error('Only unsent existing Entry previews can be cancelled');
              const previews = [...owner[0]!.existingEntry!.expectedPreviewRefs];
              const extensions = {'image/avif':'avif','image/gif':'gif','image/jpeg':'jpg','image/png':'png','image/webp':'webp'};
              const snapshot = JSON.parse(guard.snapshot) as import('@t3/shared').SyncSnapshot;
              const entry = snapshot.payload.entries.find(row => row.syncUid === entryUid)!;
              for (const row of owner) {
                if (!retainedIds.includes(row.uploadId)) { media.delete(row.uploadId); continue; }
                const ordinal = previews.length;
                media.put({...row,ordinal,existingEntry:{expectedCoverRef:row.existingEntry!.expectedCoverRef,expectedPreviewRefs:[...previews]}});
                const name = ordinal === 0 ? 'preview' : `preview-${ordinal+1}`;
                previews.push(`/api/assets/entries/${entry.id}/${name}.${row.uploadId}.${extensions[row.mimeType]}`);
              }
            } catch (cause) { explicitError = cause; tx.abort(); }
          };
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(explicitError ?? tx.error);
        tx.onabort = () => reject(explicitError ?? tx.error ?? new Error('Media cancellation aborted'));
      });
    },
    async enqueueExistingEntryMedia(upload, guard) {
      const database = await open();
      await new Promise<void>((resolve,reject) => {
        const tx = database.transaction([META_STORE,GENERATIONS_STORE,MEDIA_OUTBOX_STORE,OUTBOX_STORE], 'readwrite');
        const meta = tx.objectStore(META_STORE);
        const media = tx.objectStore(MEDIA_OUTBOX_STORE);
        const active = meta.get('activeGeneration');
        const revision = meta.get(SNAPSHOT_REVISION_KEY);
        const capability = meta.get('capability.existingEntryMedia');
        const rows = media.getAll();
        const operations = tx.objectStore(OUTBOX_STORE).getAll();
        let explicitError: unknown;
        active.onsuccess = () => {
          const raw = tx.objectStore(GENERATIONS_STORE).get(Number(active.result));
          raw.onsuccess = () => {
            try {
              validateExistingMediaStage(raw.result,revision.result,rows.result,upload,guard,capability.result,(operations.result as {operation: PendingSyncOperation}[]).map(row=>row.operation));
              media.add(upload);
            } catch (cause) { explicitError = cause; tx.abort(); }
          };
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(explicitError ?? tx.error);
        tx.onabort = () => reject(explicitError ?? tx.error ?? new Error('Media staging aborted'));
      });
    },
    async enqueueEntryCreate(operation, media) {
      const database = await open();
      await new Promise<void>((resolve, reject) => {
        const transaction = database.transaction([OUTBOX_STORE, MEDIA_OUTBOX_STORE], 'readwrite');
        const outbox = transaction.objectStore(OUTBOX_STORE);
        let explicitError: Error | null = null;
        const lookup = outbox.getAll();
        lookup.onsuccess = () => {
          const duplicate = (lookup.result as Array<{ operation: PendingSyncOperation }>).some(({ operation: existing }) => (
            existing.operationKind === 'entry.create'
            && existing.entityUid === operation.entityUid
            && existing.libraryId === operation.libraryId
            && existing.syncEpoch === operation.syncEpoch
          ));
          if (duplicate) {
            explicitError = new Error('An offline Entry create is already queued for this identity');
            transaction.abort();
            return;
          }
          outbox.add({
            opId: operation.opId,
            fingerprint: operationFingerprint(operation),
            operation,
          });
          const mediaOutbox = transaction.objectStore(MEDIA_OUTBOX_STORE);
          for (const upload of media) mediaOutbox.add(upload);
        };
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error ?? new Error('Offline create staging failed'));
        transaction.onabort = () => reject(explicitError ?? transaction.error ?? new Error('Offline create staging aborted'));
      });
    },
    async listMedia() {
      const records = await transact(MEDIA_OUTBOX_STORE, 'readonly', (store) => store.getAll());
      return orderLocalMedia((records as StagedMediaUpload[]).map((record) => ({
        ...record,
        status: record.status ?? 'pending',
        lastAttemptAt: record.lastAttemptAt ?? null,
        lastError: record.lastError ?? null,
      })),readLocalFinalState(await this.readMeta(LOCAL_FINAL_STATE_KEY)));
    },
    async updateMedia(uploadId, patch) {
      const database = await open();
      await new Promise<void>((resolve, reject) => {
        const transaction = database.transaction(MEDIA_OUTBOX_STORE, 'readwrite');
        const store = transaction.objectStore(MEDIA_OUTBOX_STORE);
        const lookup = store.get(uploadId);
        lookup.onsuccess = () => {
          const record = lookup.result as StagedMediaUpload | undefined;
          if (record !== undefined) store.put({ ...record, ...patch });
        };
        lookup.onerror = () => reject(lookup.error ?? new Error('Media Outbox lookup failed'));
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error ?? new Error('Media Outbox update failed'));
        transaction.onabort = () => reject(transaction.error ?? new Error('Media Outbox update aborted'));
      });
    },
    async removeMedia(uploadId) {
      await transact(MEDIA_OUTBOX_STORE, 'readwrite', (store) => store.delete(uploadId));
    },
    async list() {
      const records = await transact(OUTBOX_STORE, 'readonly', (store) => store.getAll()) as Array<{
        sequence?: unknown;
        operation?: unknown;
      }>;
      return records
        .filter((record): record is { sequence: number; operation: PendingSyncOperation } => (
          typeof record.sequence === 'number' && record.operation !== undefined
        ))
        .sort((left, right) => left.sequence - right.sequence)
        .map((record) => ({
          ...record.operation,
          status: record.operation.status ?? 'pending',
          lastAttemptAt: record.operation.lastAttemptAt ?? null,
          lastError: record.operation.lastError ?? null,
        }));
    },
    async update(opId, patch) {
      const database = await open();
      await new Promise<void>((resolve, reject) => {
        const transaction = database.transaction(OUTBOX_STORE, 'readwrite');
        const store = transaction.objectStore(OUTBOX_STORE);
        const lookup = store.index(OUTBOX_OPERATION_ID_INDEX).get(opId);
        lookup.onsuccess = () => {
          const record = lookup.result as {
            sequence: number;
            opId: string;
            fingerprint: string;
            operation: PendingSyncOperation;
          } | undefined;
          if (record !== undefined) {
            store.put({ ...record, operation: { ...record.operation, ...patch } });
          }
        };
        lookup.onerror = () => reject(lookup.error ?? new Error('Outbox lookup failed'));
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error ?? new Error('Outbox transaction failed'));
        transaction.onabort = () => reject(transaction.error ?? new Error('Outbox transaction aborted'));
      });
    },
    async remove(opId) {
      const database = await open();
      await new Promise<void>((resolve, reject) => {
        const transaction = database.transaction(OUTBOX_STORE, 'readwrite');
        const store = transaction.objectStore(OUTBOX_STORE);
        const lookup = store.index(OUTBOX_OPERATION_ID_INDEX).getKey(opId);
        lookup.onsuccess = () => {
          if (lookup.result !== undefined) store.delete(lookup.result);
        };
        lookup.onerror = () => reject(lookup.error ?? new Error('Outbox lookup failed'));
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error ?? new Error('Outbox transaction failed'));
        transaction.onabort = () => reject(transaction.error ?? new Error('Outbox transaction aborted'));
      });
    },
    async removeApplied(opIds) {
      if (opIds.length === 0) return;
      const database = await open();
      await new Promise<void>((resolve, reject) => {
        const transaction = database.transaction(OUTBOX_STORE, 'readwrite');
        const store = transaction.objectStore(OUTBOX_STORE);
        const lookup = store.getAll();
        lookup.onsuccess = () => {
          const rows = lookup.result as Array<{ sequence: number; operation: PendingSyncOperation }>;
          const removable = new Set(appliedRemovalIds(rows.map(row => row.operation), opIds));
          for (const row of rows) if (removable.has(row.operation.opId)) store.delete(row.sequence);
        };
        lookup.onerror = () => transaction.abort();
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error ?? new Error('Outbox cleanup failed'));
        transaction.onabort = () => reject(transaction.error ?? new Error('Outbox cleanup aborted'));
      });
    },
    async removeMany(opIds) {
      const uniqueIds = [...new Set(opIds)];
      if (uniqueIds.length === 0) return;
      const database = await open();
      await new Promise<void>((resolve, reject) => {
        const transaction = database.transaction(OUTBOX_STORE, 'readwrite');
        const store = transaction.objectStore(OUTBOX_STORE);
        const index = store.index(OUTBOX_OPERATION_ID_INDEX);
        for (const opId of uniqueIds) {
          const lookup = index.getKey(opId);
          lookup.onsuccess = () => {
            if (lookup.result !== undefined) store.delete(lookup.result);
          };
          lookup.onerror = () => transaction.abort();
        }
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error ?? new Error('Outbox transaction failed'));
        transaction.onabort = () => reject(transaction.error ?? new Error('Outbox transaction aborted'));
      });
    },
    close() {
      const pending = databasePromise;
      databasePromise = null;
      if (pending !== null) void pending.then((database) => database.close());
    },
  };
}
