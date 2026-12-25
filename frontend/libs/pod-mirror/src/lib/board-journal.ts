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
  /** The ArtCraft account the board belonged to when it was first copied (D1). */
  ownerId: string;
  /** `deleting`: the person deleted the board in ArtCraft; the pod copy goes when copying can run (D2). */
  state: 'active' | 'deleting';
  descriptionUrl?: string;
  contentUrl?: string;
  /** Both validators of the last successful write or read; needed for a conditional update. */
  version?: ProjectVersion;
  /** The person's explicit decision on this copy, retained across interrupted attempts. */
  confirmed?: 'delete' | 'replace';
  /** The pod version that prompted Replace. Keep it through retries of that decision. */
  conflictVersion?: ProjectVersion;
  /** Hash of the last written content (JSON, name, members): equal means nothing to write. */
  writtenHash?: string;
  /** Hash of the last written JSON text alone, to recognise the board's own last write on the pod. */
  writtenJsonHash?: string;
  /** JSON sent by an in-flight put whose answer may never arrive. */
  writingJsonHash?: string;
  /** The `dateModified` (ms) of the last confirmed write, to recognise its description on the pod. */
  writtenModifiedAt?: number;
  /** The `dateModified` (ms) of the pod's version that was last opened here or took this board's place. */
  takenModifiedAt?: number;
  boardName?: string;
  /** When the board was first copied (ms): the pod copy's `dateCreated`. */
  firstCopiedAt: number;
  /**
   * Set (ms) before a write or delete starts and cleared when it ends: a set mark means recover first.
   * A write sends it as the copy's `dateModified`.
   */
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

export interface BoardAccount {
  webId: string;
  ownerId: string;
}

export type BoardCopyRecordStatus = 'none' | 'recorded' | 'damaged';

type ConflictChoice = 'keep' | 'delete' | 'replace';

type CreateResult = { record: BoardRecord; created: boolean } | { blocked: 'deleted' | 'damaged' };

export interface BoardJournal {
  /** Rows of this WebID; of one storage root when it is given. */
  list(webId: string, storageRoot: string | undefined): Promise<BoardRecord[]>;
  get(webId: string, storageRoot: string, boardId: string): Promise<BoardRecord | undefined>;
  /** Writes the row unless one exists; answers the row that is there. */
  create(record: BoardRecord): Promise<CreateResult>;
  /** Merges `patch` into the row in one transaction; undefined when the row is gone. `state` is never set here. */
  patch(webId: string, storageRoot: string, boardId: string, patch: BoardRecordPatch): Promise<BoardRecord | undefined>;
  /** Removes the row, but only while it still holds `copyId` (a later copy of the board is kept). */
  remove(webId: string, storageRoot: string, boardId: string, copyId: string): Promise<void>;
  /**
   * Blocks first copies and queues existing pairings for this owner on every pod.
   */
  markDeleting(boardId: string, ownerId: string, at: number, boardName?: string): Promise<number>;
  copyStatus(boardId: string, ownerId: string): Promise<BoardCopyRecordStatus>;
  /** Applies the choice only while this particular copy still has the matching conflict. */
  resolveConflict(row: BoardRecord, choice: ConflictChoice): Promise<{ applied: boolean; current: BoardRecord | undefined }>;
  /** Wakes an idle copier when another connection records a board delete. */
  onExternalDelete?(listener: () => void): () => void;
  /** Called once if the connection closes under it (another window upgraded the database). */
  onClose(listener: () => void): () => void;
  close(): void;
}

export const BOARD_DB_NAME = 'artcraft-pod-boards';
export const BOARD_DB_VERSION = 3;
const BOARDS = 'boards';
const DELETED = 'deletedBoards';
const BY_BOARD = 'boardId';

type Key = [string, string, string];
const keyOf = (webId: string, storageRoot: string, boardId: string): Key => [webId, storageRoot, boardId];

function deletionKey(boardId: string, ownerId: string): [string, string] {
  return [ownerId, boardId];
}

function deleting(row: BoardRecord, at: number, boardName?: string): BoardRecord {
  return { ...row, boardName: boardName ?? row.boardName, state: 'deleting', confirmed: undefined, conflictVersion: undefined, deleteRequestedAt: at, updatedAt: at, attempts: 0, nextAttemptAt: undefined, lastError: undefined };
}

async function queueDeletion(t: IDBTransaction, boardId: string, ownerId: string, at: number, boardName?: string): Promise<number> {
  t.objectStore(DELETED).put(at, deletionKey(boardId, ownerId));
  const store = t.objectStore(BOARDS);
  const rows = await request(store.index(BY_BOARD).getAll(boardId));
  let count = 0;
  for (const value of rows) {
    const row = readRecord(value);
    if (!row || row.ownerId !== ownerId) continue;
    if (row.state !== 'deleting') store.put(deleting(row, at, boardName));
    count++;
  }
  return count;
}

/** A v1 pending row or a v2 marker is evidence of an explicit delete, including after its last row is gone. */
async function upgradeDeletes(t: IDBTransaction, oldVersion: number): Promise<void> {
  const markers = t.objectStore(DELETED);
  if (oldVersion === 2) {
    const keys = await request(markers.getAllKeys());
    for (const key of keys) {
      if (!Array.isArray(key) || key.length !== 3) continue;
      const [, ownerId, boardId] = key;
      const at = await request(markers.get(key));
      if (typeof ownerId !== 'string' || typeof boardId !== 'string' || !Number.isSafeInteger(at)) continue;
      await queueDeletion(t, boardId, ownerId, at);
      markers.delete(key);
    }
  }
  const rows = await request(t.objectStore(BOARDS).getAll());
  for (const value of rows) {
    const row = readRecord(value);
    if (row?.state === 'deleting' && !(await request(markers.count(deletionKey(row.boardId, row.ownerId))))) {
      await queueDeletion(t, row.boardId, row.ownerId, row.deleteRequestedAt ?? row.updatedAt);
    }
  }
}

function applyChoice(current: BoardRecord | undefined, row: BoardRecord, choice: ConflictChoice): BoardRecord | undefined {
  const state = choice === 'replace' ? 'active' : 'deleting';
  if (!current || current.copyId !== row.copyId || current.ownerId !== row.ownerId || current.state !== state || current.lastError !== 'conflict') return current;
  if (choice === 'keep') return undefined;
  if (choice === 'replace' && (!row.conflictVersion
    || current.conflictVersion?.contentEtag !== row.conflictVersion.contentEtag
    || current.conflictVersion?.descriptionEtag !== row.conflictVersion.descriptionEtag)) return current;
  return { ...current, confirmed: choice, lastError: undefined, nextAttemptAt: undefined, attempts: 0 };
}

// Keep damaged rows at their keys. A new copy must never displace an unknown pairing.
function readRecord(value: unknown): BoardRecord | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const r = value as Partial<BoardRecord>;
  const ids = [r.webId, r.storageRoot, r.boardId, r.ownerId, r.copyId];
  if (!ids.every((id) => typeof id === 'string' && id.length > 0)) return undefined;
  if (r.state !== 'active' && r.state !== 'deleting') return undefined;
  if (![r.createdAt, r.updatedAt, r.firstCopiedAt].every(Number.isSafeInteger)) return undefined;
  if (typeof r.attempts !== 'number' || !Number.isFinite(r.attempts)) return undefined;

  if (r.confirmed !== undefined && r.confirmed !== (r.state === 'active' ? 'replace' : 'delete')) return undefined;
  const times = [r.writing, r.writtenModifiedAt, r.takenModifiedAt, r.deleteRequestedAt, r.nextAttemptAt];
  if (!times.every((n) => n === undefined || Number.isSafeInteger(n))) return undefined;
  const strings = [r.boardName, r.descriptionUrl, r.contentUrl, r.lastError];
  if (!strings.every((s) => s === undefined || typeof s === 'string')) return undefined;
  const hashes = [r.writtenHash, r.writtenJsonHash, r.writingJsonHash];
  if (!hashes.every((s) => s === undefined || (typeof s === 'string' && /^[a-f0-9]{64}$/.test(s)))) return undefined;
  for (const version of [r.version, r.conflictVersion]) {
    if (version === undefined) continue;
    const validators = [version?.contentEtag, version?.descriptionEtag];
    if (!validators.every((s) => typeof s === 'string' && /^"[!#-~\x80-\xff]*"$/.test(s))) return undefined;
  }
  return { ...r as BoardRecord, attempts: Math.min(32, Math.max(0, Math.floor(r.attempts))) };
}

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
export function openBoardJournal(options: OpenBoardJournalOptions & { existingOnly: true }): Promise<BoardJournal | undefined>;
export function openBoardJournal(options?: OpenBoardJournalOptions): Promise<BoardJournal>;
export async function openBoardJournal(options: OpenBoardJournalOptions & { existingOnly?: boolean } = {}): Promise<BoardJournal | undefined> {
  const factory = options.indexedDB ?? (globalThis as { indexedDB?: IDBFactory }).indexedDB;
  if (!factory && options.existingOnly) return undefined;
  if (!factory) throw new JournalError('unavailable');
  const name = options.name ?? BOARD_DB_NAME;
  if (options.existingOnly && typeof factory.databases === 'function') {
    // Some browsers expose enumeration but refuse it. The non-creating open below can still work.
    const databases = await factory.databases().catch(() => undefined);
    if (databases && !databases.some((db) => db.name === name)) return undefined;
  }
  const db = await new Promise<IDBDatabase | undefined>((resolve, reject) => {
    let absent = false;
    let abandoned = false;
    let open: IDBOpenDBRequest;
    try {
      open = factory.open(name, BOARD_DB_VERSION);
    } catch {
      reject(new JournalError('unavailable'));
      return;
    }
    open.onupgradeneeded = (event) => {
      if (options.existingOnly && event.oldVersion === 0) {
        absent = true;
        open.transaction!.abort();
        return;
      }
      if (event.oldVersion === 0) {
        const created = open.result.createObjectStore(BOARDS, { keyPath: ['webId', 'storageRoot', 'boardId'] });
        created.createIndex(BY_BOARD, 'boardId');
      }
      if (event.oldVersion < 2) open.result.createObjectStore(DELETED);
      if (event.oldVersion > 0) {
        const upgrade = open.transaction!;
        void upgradeDeletes(upgrade, event.oldVersion).catch(() => upgrade.abort());
      }
    };
    open.onsuccess = () => {
      if (abandoned) open.result.close();
      else resolve(open.result);
    };
    open.onblocked = () => {
      abandoned = true;
      reject(new JournalError('blocked'));
    };
    open.onerror = () => absent ? resolve(undefined) : reject(new JournalError(open.error?.name === 'VersionError' ? 'newer-version' : 'unavailable'));
  });
  if (!db) return undefined;
  // Only a wake-up crosses windows. The reader checks scope and state in the committed journal.
  let changes: BroadcastChannel | undefined;
  try {
    if (typeof BroadcastChannel === 'function') changes = new BroadcastChannel(name);
  } catch {
    // The work loop also reloads committed deletes on every pass.
  }
  const notifyChange = () => {
    try {
      changes?.postMessage(null);
    } catch {
      // A concurrently closed channel cannot undo a committed change.
    }
  };
  const close = () => {
    changes?.close();
    db.close();
  };
  const closeListeners = new Set<() => void>();
  db.onversionchange = () => {
    close();
    for (const listener of [...closeListeners]) listener();
  };
  const tx = (mode: IDBTransactionMode, stores: string | string[] = BOARDS) => {
    try {
      return db.transaction(stores, mode);
    } catch {
      throw new JournalError('unavailable');
    }
  };

  return {
    async list(webId, storageRoot) {
      const t = tx('readonly');
      const all = (await request(t.objectStore(BOARDS).getAll())).map(readRecord).filter((r): r is BoardRecord => !!r);
      return all.filter((r) => r.webId === webId && (storageRoot === undefined || r.storageRoot === storageRoot));
    },
    async get(webId, storageRoot, boardId) {
      const t = tx('readonly');
      return readRecord(await request(t.objectStore(BOARDS).get(keyOf(webId, storageRoot, boardId))));
    },
    async create(record) {
      const t = tx('readwrite', [BOARDS, DELETED]);
      if (await request(t.objectStore(DELETED).count(deletionKey(record.boardId, record.ownerId)))) return { blocked: 'deleted' };
      const store = t.objectStore(BOARDS);
      const existing = await request(store.get(keyOf(record.webId, record.storageRoot, record.boardId)));
      if (existing !== undefined) {
        const valid = readRecord(existing);
        return valid ? { record: valid, created: false } : { blocked: 'damaged' };
      }
      store.put({ ...record });
      await done(t);
      return { record: { ...record }, created: true };
    },
    async patch(webId, storageRoot, boardId, patch) {
      const t = tx('readwrite');
      const store = t.objectStore(BOARDS);
      const existing = readRecord(await request(store.get(keyOf(webId, storageRoot, boardId))));
      if (!existing) return undefined;
      const next = { ...existing, ...withoutState(patch) };
      store.put(next);
      await done(t);
      return next;
    },
    async remove(webId, storageRoot, boardId, copyId) {
      const t = tx('readwrite');
      const store = t.objectStore(BOARDS);
      const existing = readRecord(await request(store.get(keyOf(webId, storageRoot, boardId))));
      if (existing && existing.copyId === copyId) store.delete(keyOf(webId, storageRoot, boardId));
      await done(t);
    },
    async copyStatus(boardId, ownerId) {
      const rows = await request(tx('readonly').objectStore(BOARDS).index(BY_BOARD).getAll(boardId));
      const owned = rows.filter((r) => r.ownerId === ownerId);
      if (owned.some((r) => !readRecord(r))) return 'damaged';
      return owned.length ? 'recorded' : 'none';
    },
    async resolveConflict(row, choice) {
      const t = tx('readwrite');
      const store = t.objectStore(BOARDS);
      const key = keyOf(row.webId, row.storageRoot, row.boardId);
      const current = readRecord(await request(store.get(key)));
      const next = applyChoice(current, row, choice);
      if (next === current) return { applied: false, current };
      if (next) store.put(next);
      else store.delete(key);
      await done(t);
      notifyChange();
      return { applied: true, current: next };
    },
    async markDeleting(boardId, ownerId, at, boardName) {
      const t = tx('readwrite', [BOARDS, DELETED]);
      const count = await queueDeletion(t, boardId, ownerId, at, boardName);
      await done(t);
      notifyChange();
      return count;
    },
    onExternalDelete(listener) {
      changes?.addEventListener('message', listener);
      return () => changes?.removeEventListener('message', listener);
    },
    onClose(listener) {
      closeListeners.add(listener);
      return () => closeListeners.delete(listener);
    },
    close,
  };
}

/** The same journal in memory, for tests. `failWrites` makes every write throw, like a broken database. */
export function createMemoryBoardJournal(): BoardJournal & { failWrites: boolean; rows(): BoardRecord[]; closeNow(): void } {
  const rows = new Map<string, BoardRecord>();
  const deleted = new Set<string>();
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
    async create(record: BoardRecord): Promise<CreateResult> {
      journal.guard();
      if (deleted.has(JSON.stringify(deletionKey(record.boardId, record.ownerId)))) return { blocked: 'deleted' };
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
    async copyStatus(boardId: string, ownerId: string): Promise<BoardCopyRecordStatus> {
      return [...rows.values()].some((row) => row.boardId === boardId && row.ownerId === ownerId) ? 'recorded' : 'none';
    },
    async resolveConflict(row: BoardRecord, choice: ConflictChoice) {
      journal.guard();
      const key = k(row.webId, row.storageRoot, row.boardId);
      const current = rows.get(key);
      const next = applyChoice(current, row, choice);
      if (next === current) return { applied: false, current };
      if (next) rows.set(key, next);
      else rows.delete(key);
      return { applied: true, current: next };
    },
    async markDeleting(boardId: string, ownerId: string, at: number, boardName?: string) {
      journal.guard();
      deleted.add(JSON.stringify(deletionKey(boardId, ownerId)));
      let count = 0;
      for (const [key, row] of rows) {
        if (row.boardId !== boardId || row.ownerId !== ownerId) continue;
        count++;
        if (row.state !== 'deleting') rows.set(key, deleting(row, at, boardName));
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
