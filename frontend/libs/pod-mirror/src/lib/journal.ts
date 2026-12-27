import type { DeleteJournal, DeleteJournalEntry } from '@jeswr/pod-media-store';
import type { FailureReason, ImportState, MirrorAccount, SkipReason } from './types.js';

export type RecordState = 'pending' | 'saved' | 'failed' | 'skipped' | 'removing' | 'remove-failed';

/** One strong response ETag or locally computed SHA-256 per resource this computer wrote. */
export interface CopyJournal extends DeleteJournal {
  writtenVersion(url: string): Promise<string | undefined>;
  recordWrite(url: string, version: string | undefined): Promise<void>;
}

/**
 * One item's pairing between the hosted library and the pod. The hosted token lives here and
 * nowhere on the pod. Keyed by (WebID, hosted username, hosted token).
 */
export interface JournalRecord {
  webId: string;
  username: string;
  token: string;
  state: RecordState;
  attempts: number;
  /** Closed reason of the last failure or skip. */
  lastError?: FailureReason | SkipReason;
  /** Earliest time (ms) the next automatic attempt may run. */
  nextAttemptAt?: number;
  /** Set when the item came from "copy my existing library", so that run can count and cancel its own. */
  source?: 'import';
  /** The hosted server's creation time of the item (ms), when it was known at admission. */
  hostedCreatedAt?: number;
  /** The same failure kind this many attempts in a row. */
  repeats?: number;
  /** ArtCraft no longer lists this item. The pod copy is kept until the person says otherwise. */
  goneFromArtcraft?: boolean;
  descriptionUrl?: string;
  /**
   * The pod copy this record pointed at before the pod check queued it to be copied again. Kept
   * so a hosted delete that arrives before the new copy exists can still remove (or count) it.
   */
  lastDescriptionUrl?: string;
  /** Lowercase hex SHA-256 of the stored bytes. */
  sha256?: string;
  /**
   * The canonical address of the pod copy this mirror's own put CREATED (the store wrote a new binary
   * and description). Not set when the put found the bytes already there: that pod item may be the
   * person's own, so it is never treated as the mirror's to remove. It names the address, not just
   * "created", so it says nothing about any other address the row is later moved to: a copy is
   * treated as the mirror's only while `descriptionUrl` still equals it (a build that does not know
   * this field can re-save the row elsewhere without clearing it). Rows saved by older builds carry
   * none, or the interim `createdCopy: true`, and are treated as "not created".
   */
  createdCopyAt?: string;
  /** Written by an interim build: not tied to an address, so it is ignored (never treated as created). */
  createdCopy?: true;
  /**
   * An import twin: this hosted item was made FROM the pod item at `descriptionUrl` (the pod
   * gallery's "Add to ArtCraft library"). The pod copy already exists and is the person's own: the
   * mirror never copies the hosted item back, never deletes the pod item when the hosted one goes,
   * and never writes a rename made in ArtCraft to it (a twin has no `writtenName` and no `edit`).
   */
  twin?: true;
  /** Set by the verification pass when the pod item a twin points at is gone. Only a flag: a twin is never copied or deleted for it. */
  twinOriginalMissing?: true;
  /** The hosted thumbnail address with `{WIDTH}` still in it, kept for the backfill. */
  thumbnailTemplate?: string;
  thumbnail?: 'attached' | 'waiting' | 'none';
  thumbnailAttempts?: number;
  thumbnailNextAt?: number;
  /** Making a thumbnail here was tried and this item gets none: not tried again at the next start. */
  thumbnailNone?: true;
  /** The size limit an item skipped as `too-large` was over: tried again by a build that allows more. */
  skippedOver?: number;
  /** An `unsupported-type` skip: which set of recognised formats said so. A build that knows more tries once more. */
  skippedFormats?: number;
  /**
   * The name (`nameOf`) the pod description was last written with, or confirmed to carry; `''` is
   * "no name". Absent on records saved before write-back existed: the next check adopts the hosted
   * name as the starting point instead of writing. Compared with the hosted name, it says whether
   * an edit has to be written without asking the pod.
   */
  writtenName?: string;
  /**
   * Present while an edit made in ArtCraft is not on the pod yet: the durable "dirty" marker. It
   * survives a restart and is removed only once the pod confirmed the update or the stored
   * description already matched. The value to write is read from the hosted side at write time.
   */
  edit?: EditMarker;
  createdAt: number;
  updatedAt: number;
}

export interface EditMarker {
  /**
   * Which announcement this marker stands for: raised by every new edit. An attempt clears only the
   * marker it started from, so an edit that arrives while one is being written is not lost.
   */
  gen?: number;
  attempts: number;
  /** Times the update waited because another hosted account was signed in; counted apart from failed attempts. */
  defers?: number;
  /** Earliest time (ms) the next automatic attempt may run. */
  nextAt?: number;
  /** The last failure kind, and how many attempts in a row had it. */
  last?: FailureReason;
  repeats?: number;
  /** Set when the update ended for good until the person retries. */
  failed?: FailureReason;
}

/**
 * One pod item brought into the hosted library, keyed by the SHA-256 of its bytes. `uploading` is
 * written BEFORE the upload starts and has no token: if the app dies between the hosted upload and
 * the token being recorded, the mirror still recognises the new hosted item by its bytes and adopts
 * it as the twin instead of copying it back. `done` carries the hosted token.
 */
export interface ImportTwin {
  webId: string;
  username: string;
  sha256: string;
  /** The pod description the bytes came from, as the store returned it. */
  descriptionUrl: string;
  state: 'uploading' | 'done';
  token?: string;
  /** The upload's idempotency token: one per intent, reused by every retry of it. */
  uuid?: string;
  /** When the first attempt of this intent began; a retry keeps it (an earlier attempt's upload may still land). */
  createdAt: number;
  /** When the latest attempt began. */
  updatedAt: number;
}

/**
 * How long after an intent's latest attempt (`updatedAt`) a hosted item may have been created and
 * still be adopted by its bytes. Measured on the item's creation time, not on when the mirror looks:
 * an upload whose answer was lost is recognised however long ArtCraft then stays closed. An item
 * created later than this (an upload that failed and was never retried, then an unrelated item with
 * equal bytes) is copied like any other. A retry within this time reuses the intent's idempotency token.
 */
export const IMPORT_INTENT_MAX_AGE_MS = 24 * 60 * 60_000;
/** The hosted server's clock may run behind this device's: an item may be created this much before the intent's local time and still be its upload. */
export const IMPORT_CLOCK_SKEW_MS = 5 * 60_000;

export type RecordPatch = Partial<Omit<JournalRecord, 'webId' | 'username' | 'token' | 'createdAt'>>;

/** A hosted item named by its token and the hosted server's own creation time (ms). */
export interface ItemMark {
  token: string;
  createdAt: number;
}

/**
 * Where "new" starts for an account: the newest hosted item at first connect, or an empty
 * library. It comes from the hosted side only; no local clock is in it.
 */
export type Baseline = { kind: 'empty' } | ({ kind: 'item' } & ItemMark);

/** The durable record of one "copy my existing library" run. */
export interface ImportRun {
  state: ImportState;
  /** The next listing page to read. */
  cursor?: { page: number };
  walked: number;
  /** True once the listing has been walked as often as it will be; what is left is copying. */
  walkDone?: boolean;
  /** How many full passes over the listing have finished (the first plus catch-ups). */
  passes?: number;
  total?: number | null;
  startedAt?: number;
  finishedAt?: number;
  pausedBy?: 'quota';
  /**
   * Items this run queued as live work: ones newer than the connect baseline, which stay the live
   * queue's (a pause or cancel of the run does not hold or drop them) but are still what the run
   * did, so it counts them and is not finished until they have settled.
   */
  live?: string[];
  /** How many items this run queued for copying (its own and live ones); 0 when none needed it. */
  queued?: number;
}

/** What the walk and the verification pass remember per (WebID, hosted user). */
export interface AccountState {
  baseline?: Baseline;
  /** The newest item of the last walk that ran to its stopping point. */
  mark?: ItemMark;
  /** True once any download from the hosted media host has worked on this install. */
  bytesEverOk?: boolean;
  /** The notice about the first saved item was given (or no longer is one). */
  firstSavedTold?: boolean;
  /** When the hosted deletions were last checked (ms, local clock, scheduling only). */
  verifiedAt?: number;
  /** When the pod copies were last checked (ms, local clock, scheduling only); apart from `verifiedAt`. */
  podVerifiedAt?: number;
  /** A pod check in progress: the last token asked, how many were, and which were missing. */
  podCheck?: { after: string; checked: number; missing: string[] };
  /** Raised by a pod check that found too much missing; kept until the person chooses "Copy again". */
  libraryMissing?: { at: number; checked: number; tokens: string[] };
  /** Library containers the person confirmed are private, for servers that cannot say. */
  confirmedPrivate?: string[];
  /** The last "copy my existing library" run; only a `running` one resumes by itself. */
  import?: ImportRun;
  /**
   * Pod copies the mirror wrote that no record wants any more: a copy made of a hosted item that
   * turned out to be an import twin (the pod already holds the original). Only a copy the mirror's
   * own put created at that very address is listed, never one it found already there (see
   * `JournalRecord.createdCopyAt`). Each is removed, with the same pairing check as any removal, when
   * the mirror next opens the store; one that could not be removed stays listed and is tried again.
   * Canonical addresses.
   */
  createdStrayCopies?: string[];
  /**
   * The stray list older builds kept. Some of them listed copies their put had found already there
   * (possibly the person's own items), and an entry cannot be checked again now, so it is never
   * read or removed: a leftover copy is better than a deleted original.
   */
  strayCopies?: string[];
}
export type AccountStatePatch = Partial<Omit<AccountState, 'baseline'>>;

export interface MirrorJournal {
  get(account: MirrorAccount, token: string): Promise<JournalRecord | undefined>;
  /** Insert only when absent. Returns the stored record and whether this call created it. */
  create(record: JournalRecord): Promise<{ record: JournalRecord; created: boolean }>;
  /** Merge `patch` into an existing record in one transaction; `undefined` when absent. */
  update(account: MirrorAccount, token: string, patch: RecordPatch, now: number): Promise<JournalRecord | undefined>;
  remove(account: MirrorAccount, token: string): Promise<void>;
  list(account: MirrorAccount): Promise<JournalRecord[]>;
  /**
   * True when any record on this device, of ANY WebID and hosted account, other than `except`,
   * still pairs with this pod description and is not itself on its way out (`removing` or
   * `remove-failed`). Content-hash naming makes several hosted tokens share one pod copy; this is
   * the check a delete needs before it may take the copy with it. An `except` without a
   * token leaves out the whole account. Without `except` it asks whether anything at all pairs with the copy. It cannot see other devices.
   */
  isPairedElsewhere(descriptionUrl: string, except?: MirrorAccount & { token?: string }): Promise<boolean>;
  /** Whether another live record, of any account, says the mirror itself wrote the copy at this address (`createdCopyAt`). */
  isMirrorsOwn(descriptionUrl: string, except: MirrorAccount & { token: string }): Promise<boolean>;
  getImport(account: MirrorAccount, sha256: string): Promise<ImportTwin | undefined>;
  /** Inserts or replaces the import entry for (account, sha256). */
  putImport(twin: ImportTwin): Promise<void>;
  listImports(account: MirrorAccount): Promise<ImportTwin[]>;
  removeImport(account: MirrorAccount, sha256: string): Promise<void>;
  getAccountState(account: MirrorAccount): Promise<AccountState | undefined>;
  /** Sets the baseline once per account; returns the stored one. */
  ensureBaseline(account: MirrorAccount, baseline: Baseline): Promise<Baseline>;
  /** Merges into the account's state; an `undefined` value clears that field. */
  updateAccountState(account: MirrorAccount, patch: AccountStatePatch): Promise<void>;
  /**
   * The pod-media-store's durable delete journal for one WebID and storage. Views of other
   * WebIDs or storages never see or drop these entries.
   */
  deletesFor(webId: string, storage: string): CopyJournal;
  /** Purges this account's records and state, and the delete entries of its WebID only. */
  forgetAccount(account: MirrorAccount): Promise<void>;
  close(): void;
  /**
   * Called when the connection is closed from outside, because another window upgraded the
   * database (`versionchange`). Every call after that fails. Returns an unsubscribe function.
   */
  onClose?(listener: () => void): () => void;
}

export class JournalError extends Error {
  constructor(readonly kind: 'unavailable' | 'newer-version' | 'blocked') {
    super(kind);
    this.name = 'JournalError';
  }
}

export const DB_NAME = 'artcraft-pod-mirror';
export const DB_VERSION = 5;

/**
 * A pod address in the one form the store keys its own journal and locks by (`new URL(url).href`).
 * A server may list an address with an upper-case host, an explicit default port or raw non-ASCII
 * characters; every pairing, lookup and veto compares this form, so such a copy is still found.
 */
export function canonicalUrl(url: string): string {
  try {
    return new URL(url).href;
  } catch {
    return url;
  }
}

function canonFields<T extends { descriptionUrl?: string; lastDescriptionUrl?: string }>(value: T): T {
  const next = { ...value };
  if (typeof next.descriptionUrl === 'string') next.descriptionUrl = canonicalUrl(next.descriptionUrl);
  if (typeof next.lastDescriptionUrl === 'string') next.lastDescriptionUrl = canonicalUrl(next.lastDescriptionUrl);
  return next;
}
const BY_DESCRIPTION = 'descriptionUrl';
/** States that no longer hold a pod copy up: the hosted item is gone and the copy is going. */
const LEAVING: ReadonlySet<string> = new Set(['removing', 'remove-failed']);
const ITEMS = 'items';
const ACCOUNTS = 'accounts';
const DELETES = 'deletes';
const IMPORTS = 'imports';

type StoredDelete = DeleteJournalEntry & { scope: string; webId: string };
const scopeOf = (webId: string, storage: string) => JSON.stringify([webId, storage]);

type ItemKey = [string, string, string];
const itemKey = (a: MirrorAccount, token: string): ItemKey => [a.webId, a.username, token];
const accountRange = (KR: typeof IDBKeyRange, a: MirrorAccount): IDBKeyRange =>
  // Arrays sort after strings and before nothing else we use, so [w, u, ''] .. [w, u, []] covers every token.
  KR.bound([a.webId, a.username, ''], [a.webId, a.username, []]);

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

/** Creates the stores a version needs; safe to run again over an existing database. */
export function upgradeJournal(db: IDBDatabase, oldVersion: number, tx?: IDBTransaction): void {
  if (oldVersion < 1) {
    if (!db.objectStoreNames.contains(ITEMS)) db.createObjectStore(ITEMS, { keyPath: ['webId', 'username', 'token'] });
  }
  if (oldVersion < 2) {
    // Version 1 kept one unscoped delete store and a clock-based watermark; neither shipped.
    for (const name of ['watermarks', DELETES]) if (db.objectStoreNames.contains(name)) db.deleteObjectStore(name);
    db.createObjectStore(ACCOUNTS, { keyPath: ['webId', 'username'] });
    db.createObjectStore(DELETES, { keyPath: ['scope', 'descriptionUrl'] });
  }
  if (oldVersion < 3 && tx) {
    // Looks up "who else pairs with this pod copy" without reading every row. Records without a
    // descriptionUrl are simply not in the index.
    const items = tx.objectStore(ITEMS);
    if (!items.indexNames.contains(BY_DESCRIPTION)) items.createIndex(BY_DESCRIPTION, 'descriptionUrl');
  }
  if (oldVersion < 5 && !db.objectStoreNames.contains(IMPORTS)) {
    db.createObjectStore(IMPORTS, { keyPath: ['webId', 'username', 'sha256'] });
  }
  if (oldVersion < 4 && oldVersion >= 1 && tx) {
    // Addresses were stored as the pod listed them; the store compares them in canonical form.
    const request = tx.objectStore(ITEMS).openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      const row = cursor.value as JournalRecord;
      const next = canonFields(row);
      if (next.descriptionUrl !== row.descriptionUrl || next.lastDescriptionUrl !== row.lastDescriptionUrl) cursor.update(next);
      cursor.continue();
    };
  }
}

export interface OpenJournalOptions {
  /** Defaults to the window's IndexedDB. Tests pass a fake. */
  indexedDB?: IDBFactory;
  /** The matching key-range constructor (a fake IndexedDB brings its own). */
  keyRange?: typeof IDBKeyRange;
  name?: string;
}

/** Opens the durable journal. It survives sign-out; only `forgetAccount` purges it. */
export async function openMirrorJournal(options: OpenJournalOptions = {}): Promise<MirrorJournal> {
  const factory = options.indexedDB ?? (globalThis as { indexedDB?: IDBFactory }).indexedDB;
  const KR = options.keyRange ?? (globalThis as { IDBKeyRange?: typeof IDBKeyRange }).IDBKeyRange;
  if (!factory || !KR) throw new JournalError('unavailable');
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    let abandoned = false;
    let open: IDBOpenDBRequest;
    try {
      open = factory.open(options.name ?? DB_NAME, DB_VERSION);
    } catch {
      reject(new JournalError('unavailable'));
      return;
    }
    open.onupgradeneeded = (event) => upgradeJournal(open.result, event.oldVersion, open.transaction ?? undefined);
    open.onsuccess = () => {
      // A blocked open still completes once the other connection closes; nobody is waiting for it
      // any more, and a connection nobody holds would block the next upgrade for ever.
      if (abandoned) open.result.close();
      else resolve(open.result);
    };
    open.onblocked = () => {
      abandoned = true;
      reject(new JournalError('blocked'));
    };
    open.onerror = () => reject(new JournalError(open.error?.name === 'VersionError' ? 'newer-version' : 'unavailable'));
  });
  // A version change from another window must not wedge this one: the connection is closed, and
  // whoever holds the journal is told, since every call from now on fails.
  const closeListeners = new Set<() => void>();
  db.onversionchange = () => {
    db.close();
    for (const listener of [...closeListeners]) listener();
  };

  const deletesFor = (webId: string, storage: string): CopyJournal => {
    const scope = scopeOf(webId, storage);
    // A separate key range keeps write evidence out of the store's pending deletes,
    // including for older readers. Both ranges are purged together by forgetAccount.
    const writes = JSON.stringify([webId, storage, 'writes']);
    return {
      async writtenVersion(url) {
        const store = db.transaction(DELETES).objectStore(DELETES);
        return (await request(store.get([writes, url])))?.version;
      },
      async recordWrite(url, version) {
        const tx = db.transaction(DELETES, 'readwrite');
        const store = tx.objectStore(DELETES);
        if (version === undefined) store.delete([writes, url]);
        else store.put({ scope: writes, webId, descriptionUrl: url, version });
        await done(tx);
      },
      async put(entry: DeleteJournalEntry) {
        const tx = db.transaction(DELETES, 'readwrite');
        tx.objectStore(DELETES).put({ ...entry, scope, webId } satisfies StoredDelete);
        await done(tx);
      },
      async delete(descriptionUrl: string) {
        const tx = db.transaction(DELETES, 'readwrite');
        tx.objectStore(DELETES).delete([scope, descriptionUrl]);
        await done(tx);
      },
      async list() {
        const tx = db.transaction(DELETES, 'readonly');
        const range = KR.bound([scope], [scope, []]);
        const all = (await request(tx.objectStore(DELETES).getAll(range))) as StoredDelete[];
        return all.map(({ scope: _scope, webId: _webId, ...entry }) => entry);
      },
    };
  };

  const stateKey = (a: MirrorAccount) => [a.webId, a.username];
  const readState = async (account: MirrorAccount): Promise<AccountState | undefined> => {
    const tx = db.transaction(ACCOUNTS, 'readonly');
    const found = (await request(tx.objectStore(ACCOUNTS).get(stateKey(account)))) as (AccountState & MirrorAccount) | undefined;
    if (!found) return undefined;
    const { webId: _w, username: _u, ...state } = found;
    return state;
  };

  return {
    deletesFor,
    async get(account, token) {
      const tx = db.transaction(ITEMS, 'readonly');
      return (await request(tx.objectStore(ITEMS).get(itemKey(account, token)))) as JournalRecord | undefined;
    },
    async create(record) {
      const tx = db.transaction(ITEMS, 'readwrite');
      const store = tx.objectStore(ITEMS);
      const existing = (await request(store.get(itemKey(record, record.token)))) as JournalRecord | undefined;
      if (existing) return { record: existing, created: false };
      const clean = canonFields(record);
      store.put({ ...clean });
      await done(tx);
      return { record: clean, created: true };
    },
    async update(account, token, patch, now) {
      const tx = db.transaction(ITEMS, 'readwrite');
      const store = tx.objectStore(ITEMS);
      const existing = (await request(store.get(itemKey(account, token)))) as JournalRecord | undefined;
      if (!existing) return undefined;
      const next: JournalRecord = { ...existing, ...canonFields(patch), updatedAt: now };
      // `undefined` in a patch clears the field.
      for (const [key, value] of Object.entries(patch)) if (value === undefined) delete (next as unknown as Record<string, unknown>)[key];
      store.put(next);
      await done(tx);
      return next;
    },
    async remove(account, token) {
      const tx = db.transaction(ITEMS, 'readwrite');
      tx.objectStore(ITEMS).delete(itemKey(account, token));
      await done(tx);
    },
    async list(account) {
      const tx = db.transaction(ITEMS, 'readonly');
      return (await request(tx.objectStore(ITEMS).getAll(accountRange(KR, account)))) as JournalRecord[];
    },
    async isPairedElsewhere(descriptionUrl, except) {
      const tx = db.transaction(ITEMS, 'readonly');
      const items = tx.objectStore(ITEMS);
      // A database upgraded without the index (it should not be) is scanned instead.
      const rows = (await request(
        items.indexNames.contains(BY_DESCRIPTION) ? items.index(BY_DESCRIPTION).getAll(KR.only(canonicalUrl(descriptionUrl))) : items.getAll(),
      )) as JournalRecord[];
      return rows.some((row) => pairsWith(row, descriptionUrl, except));
    },
    async isMirrorsOwn(descriptionUrl, except) {
      const url = canonicalUrl(descriptionUrl);
      const items = db.transaction(ITEMS, 'readonly').objectStore(ITEMS);
      const rows = (await request(items.indexNames.contains(BY_DESCRIPTION) ? items.index(BY_DESCRIPTION).getAll(KR.only(url)) : items.getAll())) as JournalRecord[];
      return rows.some((row) => row.createdCopyAt === url && pairsWith(row, url, except));
    },
    async getImport(account, sha256) {
      const tx = db.transaction(IMPORTS, 'readonly');
      return (await request(tx.objectStore(IMPORTS).get([account.webId, account.username, sha256]))) as ImportTwin | undefined;
    },
    async putImport(twin) {
      const tx = db.transaction(IMPORTS, 'readwrite');
      tx.objectStore(IMPORTS).put({ ...twin, descriptionUrl: canonicalUrl(twin.descriptionUrl) });
      await done(tx);
    },
    async listImports(account) {
      const tx = db.transaction(IMPORTS, 'readonly');
      return (await request(tx.objectStore(IMPORTS).getAll(accountRange(KR, account)))) as ImportTwin[];
    },
    async removeImport(account, sha256) {
      const tx = db.transaction(IMPORTS, 'readwrite');
      tx.objectStore(IMPORTS).delete([account.webId, account.username, sha256]);
      await done(tx);
    },
    getAccountState: readState,
    async ensureBaseline(account, baseline) {
      const tx = db.transaction(ACCOUNTS, 'readwrite');
      const store = tx.objectStore(ACCOUNTS);
      const existing = (await request(store.get(stateKey(account)))) as (AccountState & MirrorAccount) | undefined;
      if (existing?.baseline) return existing.baseline;
      store.put({ ...existing, webId: account.webId, username: account.username, baseline });
      await done(tx);
      return baseline;
    },
    async updateAccountState(account, patch) {
      const tx = db.transaction(ACCOUNTS, 'readwrite');
      const store = tx.objectStore(ACCOUNTS);
      const existing = (await request(store.get(stateKey(account)))) as (AccountState & MirrorAccount) | undefined;
      const next = { ...existing, ...patch, webId: account.webId, username: account.username } as AccountState & MirrorAccount;
      for (const [key, value] of Object.entries(patch)) if (value === undefined) delete (next as unknown as Record<string, unknown>)[key];
      store.put(next);
      await done(tx);
    },
    async forgetAccount(account) {
      const tx = db.transaction([ITEMS, ACCOUNTS, DELETES, IMPORTS], 'readwrite');
      tx.objectStore(ITEMS).delete(accountRange(KR, account));
      tx.objectStore(IMPORTS).delete(accountRange(KR, account));
      tx.objectStore(ACCOUNTS).delete(stateKey(account));
      const deletes = tx.objectStore(DELETES);
      const cursor = deletes.openCursor();
      cursor.onsuccess = () => {
        const at = cursor.result;
        if (!at) return;
        if ((at.value as StoredDelete).webId === account.webId) at.delete();
        at.continue();
      };
      await done(tx);
    },
    close() {
      db.close();
    },
    onClose(listener) {
      closeListeners.add(listener);
      return () => closeListeners.delete(listener);
    },
  };
}

function pairsWith(row: JournalRecord, descriptionUrl: string, except: (MirrorAccount & { token?: string }) | undefined): boolean {
  if (row.descriptionUrl === undefined || canonicalUrl(row.descriptionUrl) !== canonicalUrl(descriptionUrl) || LEAVING.has(row.state)) return false;
  return !except || !(row.webId === except.webId && row.username === except.username && (except.token === undefined || row.token === except.token));
}

/** An in-memory journal with the same behaviour, for the engine's tests. Keeps nothing. */
export function createMemoryMirrorJournal(): MirrorJournal {
  const items = new Map<string, JournalRecord>();
  const states = new Map<string, AccountState>();
  const pending = new Map<string, StoredDelete>();
  const writes = new Map<string, { webId: string; version: string }>();
  const imports = new Map<string, ImportTwin>();
  const importKey = (a: MirrorAccount, sha: string) => JSON.stringify([a.webId, a.username, sha]);
  const key = (a: MirrorAccount, token: string) => JSON.stringify([a.webId, a.username, token]);
  const accountKey = (a: MirrorAccount) => JSON.stringify([a.webId, a.username]);
  return {
    deletesFor(webId, storage) {
      const scope = scopeOf(webId, storage);
      const at = (url: string) => JSON.stringify([scope, url]);
      return {
        async writtenVersion(url) {
          return writes.get(at(url))?.version;
        },
        async recordWrite(url, version) {
          if (version === undefined) writes.delete(at(url));
          else writes.set(at(url), { webId, version });
        },
        async put(entry) {
          pending.set(at(entry.descriptionUrl), { ...entry, scope, webId });
        },
        async delete(url) {
          pending.delete(at(url));
        },
        async list() {
          return [...pending.values()].filter((entry) => entry.scope === scope).map(({ scope: _s, webId: _w, ...entry }) => entry);
        },
      };
    },
    async get(a, t) {
      const r = items.get(key(a, t));
      return r && { ...r };
    },
    async create(record) {
      const existing = items.get(key(record, record.token));
      if (existing) return { record: { ...existing }, created: false };
      const clean = canonFields(record);
      items.set(key(record, record.token), { ...clean });
      return { record: clean, created: true };
    },
    async update(a, t, patch, now) {
      const existing = items.get(key(a, t));
      if (!existing) return undefined;
      const next: JournalRecord = { ...existing, ...canonFields(patch), updatedAt: now };
      for (const [k, v] of Object.entries(patch)) if (v === undefined) delete (next as unknown as Record<string, unknown>)[k];
      items.set(key(a, t), next);
      return { ...next };
    },
    async remove(a, t) {
      items.delete(key(a, t));
    },
    async list(a) {
      return [...items.values()].filter((r) => r.webId === a.webId && r.username === a.username).map((r) => ({ ...r }));
    },
    async isPairedElsewhere(descriptionUrl, except) {
      return [...items.values()].some((row) => pairsWith(row, descriptionUrl, except));
    },
    async isMirrorsOwn(descriptionUrl, except) {
      const url = canonicalUrl(descriptionUrl);
      return [...items.values()].some((row) => row.createdCopyAt === url && pairsWith(row, url, except));
    },
    async getImport(a, sha) {
      const found = imports.get(importKey(a, sha));
      return found && { ...found };
    },
    async putImport(twin) {
      imports.set(importKey(twin, twin.sha256), { ...twin, descriptionUrl: canonicalUrl(twin.descriptionUrl) });
    },
    async listImports(a) {
      return [...imports.values()].filter((t) => t.webId === a.webId && t.username === a.username).map((t) => ({ ...t }));
    },
    async removeImport(a, sha) {
      imports.delete(importKey(a, sha));
    },
    async getAccountState(a) {
      const found = states.get(accountKey(a));
      return found && structuredClone(found);
    },
    async ensureBaseline(a, baseline) {
      const existing = states.get(accountKey(a));
      if (existing?.baseline) return existing.baseline;
      states.set(accountKey(a), { ...existing, baseline });
      return baseline;
    },
    async updateAccountState(a, patch) {
      const next = { ...states.get(accountKey(a)), ...patch } as AccountState;
      for (const [k, v] of Object.entries(patch)) if (v === undefined) delete (next as unknown as Record<string, unknown>)[k];
      states.set(accountKey(a), structuredClone(next));
    },
    async forgetAccount(a) {
      for (const [k, r] of [...items]) if (r.webId === a.webId && r.username === a.username) items.delete(k);
      states.delete(accountKey(a));
      for (const [k, t] of [...imports]) if (t.webId === a.webId && t.username === a.username) imports.delete(k);
      for (const [k, entry] of [...pending]) if (entry.webId === a.webId) pending.delete(k);
      for (const [k, entry] of writes) if (entry.webId === a.webId) writes.delete(k);
    },
    close() {},
  };
}

/** Lists a pod copy no record wants any more (see `AccountState.createdStrayCopies`). Not atomic across windows: a lost entry only leaves a copy on the pod. */
export async function noteStrayCopy(journal: MirrorJournal, account: MirrorAccount, url: string): Promise<void> {
  const key = canonicalUrl(url);
  const listed = (await journal.getAccountState(account))?.createdStrayCopies ?? [];
  if (!listed.includes(key)) await journal.updateAccountState(account, { createdStrayCopies: [...listed, key] });
}

/** Takes a pod copy off the stray list: it was removed, or the pod no longer has it. */
export async function forgetStrayCopy(journal: MirrorJournal, account: MirrorAccount, url: string): Promise<void> {
  const key = canonicalUrl(url);
  const listed = (await journal.getAccountState(account))?.createdStrayCopies ?? [];
  if (!listed.includes(key)) return;
  const rest = listed.filter((entry) => entry !== key);
  await journal.updateAccountState(account, { createdStrayCopies: rest.length > 0 ? rest : undefined });
}

/**
 * Records that the hosted item `token` is the twin of the pod item at `descriptionUrl`, so the
 * mirror treats it as already saved there. The import entry (carrying the token) is written first;
 * the token's own record second, replacing whatever the mirror may already have journalled for it.
 * Either half alone is enough for the mirror to adopt the item (it finds the entry by token).
 */
export async function recordImportTwin(
  journal: MirrorJournal,
  account: MirrorAccount,
  twin: { token: string; descriptionUrl: string; sha256: string },
  now: number,
): Promise<void> {
  const existing = await journal.getImport(account, twin.sha256);
  // No intent: the person forgot the account (or it never began) while the upload ran. Nothing is re-created.
  if (!existing) return;
  await journal.putImport({
    ...existing,
    descriptionUrl: twin.descriptionUrl,
    state: 'done',
    token: twin.token,
    updatedAt: now,
  });
  const fresh: JournalRecord = {
    ...account,
    token: twin.token,
    state: 'saved',
    attempts: 0,
    descriptionUrl: twin.descriptionUrl,
    sha256: twin.sha256,
    thumbnail: 'none',
    twin: true,
    createdAt: now,
    updatedAt: now,
  };
  const { created, record: prior } = await journal.create(fresh);
  if (created) return;
  // The mirror had already copied this hosted item to the pod (the bytes could not be matched to the
  // intent in time): that copy is not wanted now that the item is the original's twin. It is listed
  // for the mirror's removal, which checks first that no other record pairs with it. Only a copy the
  // mirror itself created at the row's current address (`createdCopyAt`) is listed: a pod item its put
  // found already there, a row an older build moved to another address, or a row from a build that
  // does not say, may be the person's own, and a leftover copy is better than a deleted original.
  if (
    !prior.twin &&
    prior.createdCopyAt &&
    prior.descriptionUrl &&
    canonicalUrl(prior.descriptionUrl) === prior.createdCopyAt &&
    canonicalUrl(prior.descriptionUrl) !== canonicalUrl(twin.descriptionUrl)
  ) {
    await noteStrayCopy(journal, account, prior.descriptionUrl);
  }
  await journal.update(
    account,
    twin.token,
    {
      state: 'saved',
      descriptionUrl: twin.descriptionUrl,
      sha256: twin.sha256,
      thumbnail: 'none',
      twin: true,
      attempts: 0,
      lastError: undefined,
      nextAttemptAt: undefined,
      repeats: undefined,
      thumbnailTemplate: undefined,
      // Fields that belonged to the mirror's own copy.
      thumbnailAttempts: undefined,
      thumbnailNextAt: undefined,
      lastDescriptionUrl: undefined,
      createdCopyAt: undefined,
      createdCopy: undefined,
      goneFromArtcraft: undefined,
      twinOriginalMissing: undefined,
      // The pod item is the person's own original: ArtCraft never renames it, so nothing is owed to it.
      edit: undefined,
      writtenName: undefined,
    },
    now,
  );
}
