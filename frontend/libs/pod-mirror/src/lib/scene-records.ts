// AUTHORED-BY Claude Opus 5.6
import type { ProjectVersion } from '@jeswr/pod-media-store/documents';
import { JournalError } from './journal.js';

/**
 * What this computer remembers of an account's scenes, so a check of the library asks for changed
 * scenes only. Without proof of a local write, replacing a different pod copy needs confirmation.
 */
export interface SceneRecord {
  /** A conflict must be rechecked after restart. Only written records a local write. */
  state: 'left' | 'copied' | 'conflict';
  /** After Keep both, later saves follow the separate copy. Absent for the original. */
  copyNumber?: number;
  /** The hosted time of change that was seen last. */
  revision?: string;
  /** The hosted title and scene at revision. Never evidence of a write or of readability. */
  hash?: string;
  /** The last match was a version this computer did not write. */
  matchedElsewhere?: boolean;
  /** The document key and both validators returned by this computer's last successful write. */
  written?: { key: string; version: ProjectVersion };
  /** File problems wait for a new revision. An unverified pair needs the person's attention even after a restart. */
  problem?: 'too-large' | 'unreadable-scene' | 'both-unverified';
  /** The person keeps this version of the pod copy beside this content of the scene (`sceneHash`): not asked about again. */
  kept?: { hash: string; version: ProjectVersion };
}

export interface SceneRecords {
  /** The records by hosted token, and whether the library was listed once. */
  load(): Promise<{ listed: boolean; scenes: Map<string, SceneRecord> }>;
  /** Refresh under the scene lock. Another tab may have written since startup. */
  get?(token: string): Promise<SceneRecord | undefined>;
  put(token: string, record: SceneRecord): Promise<void>;
  setListed(): Promise<void>;
  clear(): Promise<void>;
  close(): void;
}

const DB_NAME = 'artcraft-pod-scenes';
const STORE = 'scenes';
/** Not a hosted token: marks that the library was listed once for the account. */
const LISTED = '';

/** The records of one WebID and ArtCraft account. */
export async function openSceneRecords(account: { webId: string; ownerId: string }, factory: IDBFactory | undefined = globalThis.indexedDB): Promise<SceneRecords> {
  if (!factory) throw new JournalError('unavailable');
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = factory.open(DB_NAME, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(STORE);
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(new JournalError('unavailable'));
  });
  db.onversionchange = () => db.close();
  const { webId, ownerId } = account;
  const range = IDBKeyRange.bound([webId, ownerId], [webId, ownerId, []]);
  const run = <T>(mode: IDBTransactionMode, act: (store: IDBObjectStore) => T): Promise<T> =>
    new Promise((resolve, reject) => {
      const failed = () => reject(new JournalError('unavailable'));
      try {
        const tx = db.transaction(STORE, mode);
        const result = act(tx.objectStore(STORE));
        tx.oncomplete = () => resolve(result);
        tx.onerror = failed;
        tx.onabort = failed;
      } catch {
        failed();
      }
    });
  return {
    async load() {
      const { keys, values } = await run('readonly', (store) => ({ keys: store.getAllKeys(range), values: store.getAll(range) }));
      const scenes = new Map<string, SceneRecord>();
      keys.result.forEach((key, index) => scenes.set((key as string[])[2] as string, values.result[index] as SceneRecord));
      return { listed: scenes.delete(LISTED), scenes };
    },
    get: async (token) => (await run('readonly', (store) => store.get([webId, ownerId, token]))).result as SceneRecord | undefined,
    put: (token, record) => run('readwrite', (store) => void store.put(record, [webId, ownerId, token])),
    setListed: () => run('readwrite', (store) => void store.put({}, [webId, ownerId, LISTED])),
    clear: () => run('readwrite', (store) => void store.delete(range)),
    close: () => db.close(),
  };
}
