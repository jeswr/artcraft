// AUTHORED-BY Claude Opus 5.5
import type { ProjectVersion } from '@jeswr/pod-media-store/documents';
import { JournalError } from './journal.js';

/**
 * The board copier's durable record (phase3-boards-design.md section 4 step 2, D1 and D2). One row
 * per (WebID, storage root, computer-local board id). The copy id (`copyId`) is random, minted on
 * the first copy and written here BEFORE anything is written to the pod, so every pod copy of a
 * board has a row: an explicit delete can always find it.
 *
 * Its own IndexedDB database, not a new store in the asset mirror's: a version bump there makes
 * every other open window's asset journal close (and its mirror pause) until a reload.
 */
export interface BoardRecord {
  webId: string;
  storageRoot: string;
  boardId: string;
  /** The store's `localId`: random, minted on first copy, reused for every write and the delete. */
  copyId: string;
  /** The ArtCraft account the board belonged to when it was first copied (context only, D1). */
  ownerId: string;
  /** `deleting`: the person deleted the board in ArtCraft; the pod copy goes when copying can run (D2). */
  state: 'active' | 'deleting';
  descriptionUrl?: string;
  contentUrl?: string;
  /** Both validators of the last successful write or read; needed for a conditional update. */
  version?: ProjectVersion;
  /** Hash of the last written content (JSON, name, members): equal means nothing to write. */
  writtenHash?: string;
  /** Hash of the last written JSON text alone, to recognise the board's own last write on the pod. */
  writtenJsonHash?: string;
  /** When the board was first copied (ms): the pod copy's `dateCreated`. */
  firstCopiedAt: number;
  /** Set (ms) before a write or delete starts and cleared when it ends: a set mark means recover first. */
  writing?: number;
  attempts: number;
  lastError?: string;
  nextAttemptAt?: number;
  /** When the person deleted the board (ms). */
  deleteRequestedAt?: number;
  createdAt: number;
  updatedAt: number;
}

export type BoardRecordPatch = Partial<Omit<BoardRecord, 'webId' | 'storageRoot' | 'boardId' | 'copyId' | 'createdAt'>>;

export interface BoardJournal {
  /** Rows of this WebID; of one storage root when it is given. */
  list(webId: string, storageRoot: string | undefined): Promise<BoardRecord[]>;
  get(webId: string, storageRoot: string, boardId: string): Promise<BoardRecord | undefined>;
  /** Writes the row unless one exists; answers the row that is there. */
  create(record: BoardRecord): Promise<{ record: BoardRecord; created: boolean }>;
  /** Merges `patch` into the row in one transaction; undefined when the row is gone. `state` is never set here. */
  patch(webId: string, storageRoot: string, boardId: string, patch: BoardRecordPatch): Promise<BoardRecord | undefined>;
  /** Removes the row, but only while it still holds `copyId` (a later copy of the board is kept). */
  remove(webId: string, storageRoot: string, boardId: string, copyId: string): Promise<void>;
  /**
   * The person deleted the board: every row of it (any WebID, any storage root) becomes a durable
   * tombstone. Answers how many rows there were. Throws when the journal cannot be written.
   */
  markDeleting(boardId: string, at: number): Promise<number>;
  /** Called once if the connection closes under it (another window upgraded the database). */
  onClose(listener: () => void): () => void;
  close(): void;
}

export const BOARD_DB_NAME = 'artcraft-pod-boards';
export const BOARD_DB_VERSION = 1;
const BOARDS = 'boards';
const BY_BOARD = 'boardId';

type Key = [string, string, string];
const keyOf = (webId: string, storageRoot: string, boardId: string): Key => [webId, storageRoot, boardId];

function withoutState(patch: BoardRecordPatch): BoardRecordPatch {
  const { state: _state, ...rest } = patch;
  return rest;
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(new JournalError('unavailable'));
  });
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(new JournalError('unavailable'));
    tx.onabort = () => reject(new JournalError('unavailable'));
  });
}

export interface OpenBoardJournalOptions {
  indexedDB?: IDBFactory;
  name?: string;
}

/** Opens the board copier's journal. It survives sign-out and pod disconnects. */
export async function openBoardJournal(options: OpenBoardJournalOptions = {}): Promise<BoardJournal> {
  const factory = options.indexedDB ?? (globalThis as { indexedDB?: IDBFactory }).indexedDB;
  if (!factory) throw new JournalError('unavailable');
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    let abandoned = false;
    let open: IDBOpenDBRequest;
    try {
      open = factory.open(options.name ?? BOARD_DB_NAME, BOARD_DB_VERSION);
    } catch {
      reject(new JournalError('unavailable'));
      return;
    }
    open.onupgradeneeded = () => {
      const created = open.result.createObjectStore(BOARDS, { keyPath: ['webId', 'storageRoot', 'boardId'] });
      created.createIndex(BY_BOARD, 'boardId');
    };
    open.onsuccess = () => {
      if (abandoned) open.result.close();
      else resolve(open.result);
    };
    open.onblocked = () => {
      abandoned = true;
      reject(new JournalError('blocked'));
    };
    open.onerror = () => reject(new JournalError(open.error?.name === 'VersionError' ? 'newer-version' : 'unavailable'));
  });
  const closeListeners = new Set<() => void>();
  db.onversionchange = () => {
    db.close();
    for (const listener of [...closeListeners]) listener();
  };
  const tx = (mode: IDBTransactionMode) => {
    try {
      return db.transaction(BOARDS, mode);
    } catch {
      throw new JournalError('unavailable');
    }
  };

  return {
    async list(webId, storageRoot) {
      const t = tx('readonly');
      const all = (await request(t.objectStore(BOARDS).getAll())) as BoardRecord[];
      return all.filter((r) => r.webId === webId && (storageRoot === undefined || r.storageRoot === storageRoot));
    },
    async get(webId, storageRoot, boardId) {
      const t = tx('readonly');
      return (await request(t.objectStore(BOARDS).get(keyOf(webId, storageRoot, boardId)))) as BoardRecord | undefined;
    },
    async create(record) {
      const t = tx('readwrite');
      const store = t.objectStore(BOARDS);
      const existing = (await request(store.get(keyOf(record.webId, record.storageRoot, record.boardId)))) as BoardRecord | undefined;
      if (existing) return { record: existing, created: false };
      store.put({ ...record });
      await done(t);
      return { record: { ...record }, created: true };
    },
    async patch(webId, storageRoot, boardId, patch) {
      const t = tx('readwrite');
      const store = t.objectStore(BOARDS);
      const existing = (await request(store.get(keyOf(webId, storageRoot, boardId)))) as BoardRecord | undefined;
      if (!existing) return undefined;
      const next = { ...existing, ...withoutState(patch) };
      store.put(next);
      await done(t);
      return next;
    },
    async remove(webId, storageRoot, boardId, copyId) {
      const t = tx('readwrite');
      const store = t.objectStore(BOARDS);
      const existing = (await request(store.get(keyOf(webId, storageRoot, boardId)))) as BoardRecord | undefined;
      if (existing && existing.copyId === copyId) store.delete(keyOf(webId, storageRoot, boardId));
      await done(t);
    },
    async markDeleting(boardId, at) {
      const t = tx('readwrite');
      const store = t.objectStore(BOARDS);
      const rows = (await request(store.index(BY_BOARD).getAll(boardId))) as BoardRecord[];
      for (const row of rows) if (row.state !== 'deleting') store.put({ ...row, state: 'deleting', deleteRequestedAt: at, updatedAt: at, attempts: 0, nextAttemptAt: undefined, lastError: undefined });
      await done(t);
      return rows.length;
    },
    onClose(listener) {
      closeListeners.add(listener);
      return () => closeListeners.delete(listener);
    },
    close() {
      db.close();
    },
  };
}

/** The same journal in memory, for tests. `failWrites` makes every write throw, like a broken database. */
export function createMemoryBoardJournal(): BoardJournal & { failWrites: boolean; rows(): BoardRecord[]; closeNow(): void } {
  const rows = new Map<string, BoardRecord>();
  const k = (webId: string, storageRoot: string, boardId: string) => JSON.stringify(keyOf(webId, storageRoot, boardId));
  const closeListeners = new Set<() => void>();
  const journal = {
    failWrites: false,
    rows: () => [...rows.values()].map((r) => ({ ...r })),
    closeNow() {
      for (const listener of [...closeListeners]) listener();
    },
    guard() {
      if (journal.failWrites) throw new JournalError('unavailable');
    },
    async list(webId: string, storageRoot: string | undefined) {
      return [...rows.values()].filter((r) => r.webId === webId && (storageRoot === undefined || r.storageRoot === storageRoot)).map((r) => ({ ...r }));
    },
    async get(webId: string, storageRoot: string, boardId: string) {
      const row = rows.get(k(webId, storageRoot, boardId));
      return row ? { ...row } : undefined;
    },
    async create(record: BoardRecord) {
      journal.guard();
      const key = k(record.webId, record.storageRoot, record.boardId);
      const existing = rows.get(key);
      if (existing) return { record: { ...existing }, created: false };
      rows.set(key, { ...record });
      return { record: { ...record }, created: true };
    },
    async patch(webId: string, storageRoot: string, boardId: string, patch: BoardRecordPatch) {
      journal.guard();
      const key = k(webId, storageRoot, boardId);
      const existing = rows.get(key);
      if (!existing) return undefined;
      const next = { ...existing, ...withoutState(patch) };
      rows.set(key, next);
      return { ...next };
    },
    async remove(webId: string, storageRoot: string, boardId: string, copyId: string) {
      journal.guard();
      const key = k(webId, storageRoot, boardId);
      if (rows.get(key)?.copyId === copyId) rows.delete(key);
    },
    async markDeleting(boardId: string, at: number) {
      journal.guard();
      let count = 0;
      for (const [key, row] of rows) {
        if (row.boardId !== boardId) continue;
        count++;
        if (row.state !== 'deleting') rows.set(key, { ...row, state: 'deleting', deleteRequestedAt: at, updatedAt: at, attempts: 0, nextAttemptAt: undefined, lastError: undefined });
      }
      return count;
    },
    onClose(listener: () => void) {
      closeListeners.add(listener);
      return () => closeListeners.delete(listener);
    },
    close() {},
  };
  return journal;
}
