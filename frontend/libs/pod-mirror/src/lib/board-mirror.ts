// AUTHORED-BY Claude Opus 5.5
import type { MediaStoreError } from '@jeswr/pod-media-store';
import type { ProjectDocumentStore, ProjectVersion } from '@jeswr/pod-media-store/documents';
import { BOARD_POD_FORMAT, type BoardSnapshot, buildPodBoardContent, type CanvasSnapshot, jsonHash } from './board-content.js';
import type { BoardJournal, BoardRecord, BoardRecordPatch } from './board-journal.js';
import { backoffDelay } from './mirror.js';
import type { ItemState, NetworkPort, PauseReason, SessionPort } from './types.js';

/**
 * Design phase 3, step 2: copies ArtCraft's mood boards to the person's pod as project documents
 * (`@jeswr/pod-media-store/documents`), mirror first: the local board library is the source of
 * truth and the pod copy follows it. See phase3-boards-design.md (section 4, D1-D5).
 *
 * - D1: only boards whose `ownerId` is the signed-in ArtCraft account are copied. A board made
 *   without an account, or by another account, stays on this computer until the person assigns it.
 *   The journal is keyed by (WebID, storage root, local board id); the copy id is random, minted on
 *   the first copy and recorded before the first pod write.
 * - D2: only `recordDelete` (an explicit delete in ArtCraft) removes a pod copy. It is journalled
 *   before the board leaves `localStorage`; a board missing from the library never deletes anything.
 * - D4/D5: grid items and canvas nodes are both projected; a board whose content holds a hosted media
 *   URL is refused as a whole and the reason is shown on the board.
 * - Writes are debounced, skipped when the content hash is unchanged, retried with back-off, and
 *   paused (never attempted) without a pod session, offline, while the asset mirror is paused, or
 *   while the pod says the library is exposed. An interrupted write is recovered before the next one.
 */

/** Where the board library is read from; the app adapts the moodboard stores to it. */
export interface BoardSource {
  list(): readonly BoardSnapshot[];
  get(boardId: string): BoardSnapshot | undefined;
  /** The board's canvas as it is now (the live canvas for the board on screen), or null. */
  canvasFor(boardId: string): CanvasSnapshot | null;
  subscribe(listener: () => void): () => void;
}

export type OpenDocumentsResult = { ok: true; store: ProjectDocumentStore; storageRoot: string } | { ok: false; reason: 'offline' | 'failed' | 'refused' };

export interface BoardMirrorOptions {
  /** The pod account and the signed-in ArtCraft account (its stable user id, the boards' `ownerId`). */
  account: { webId: string; ownerId: string };
  journal: BoardJournal;
  openDocuments(signal: AbortSignal): Promise<OpenDocumentsResult>;
  boards: BoardSource;
  /** The asset mirror's item states: a saved item becomes a member of the boards that hold it. */
  assets: { stateOf(token: string): ItemState | undefined; subscribe(listener: () => void): () => void };
  /** The asset mirror's pause: while it pauses (exposure, storage, session), boards wait too. */
  gate?: { paused(): PauseReason | null; subscribe(listener: () => void): () => void };
  session: SessionPort;
  network?: NetworkPort;
  debounceMs?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** A pending store journal whose writer made progress more recently than this is left to that writer. */
  recoverAfterMs?: number;
  /** Failed attempts of the same kind before a write waits for the person. */
  maxAttempts?: number;
  now?: () => number;
  random?: () => number;
  randomId?: () => string;
}

export type BoardCopyFailure = 'conflict' | 'too-large' | 'invalid' | 'forbidden' | 'store';

/** Where one board's pod copy stands. */
export type BoardCopyState =
  /** D1: not copied. `none`: made without an ArtCraft account (assign it to copy it); `other`: another account's board. */
  | { kind: 'not-owned'; owner: 'none' | 'other' }
  /** D5: the board holds an ArtCraft media URL in its text, links or canvas, so it is not copied. */
  | { kind: 'refused'; reason: 'hosted-url' }
  | { kind: 'waiting'; attempts: number }
  | { kind: 'saving' }
  /** The pod copy matches the board as it is now. */
  | { kind: 'saved' }
  /** Waits for the person (`retry`); for `conflict` a retry replaces what is on the pod. */
  | { kind: 'failed'; reason: BoardCopyFailure };

export interface BoardMirrorSummary {
  version: number;
  paused: PauseReason | null;
  /** Deleted boards whose pod copy is still to be removed on this pod. */
  pendingDeletes: number;
}

type Store = { docs: ProjectDocumentStore; root: string };

const DEFAULTS = { debounceMs: 2000, baseDelayMs: 5000, maxDelayMs: 5 * 60_000, maxAttempts: 6 };

/** Records the person's delete of a board when no copier runs (D2). Throws when it cannot be recorded. */
export async function recordBoardDeletion(journal: BoardJournal, boardId: string, now = Date.now()): Promise<void> {
  await journal.markDeleting(boardId, now);
}

export class BoardMirror {
  private readonly o: Required<Omit<BoardMirrorOptions, 'gate' | 'network'>> & Pick<BoardMirrorOptions, 'gate' | 'network'>;
  private readonly states = new Map<string, BoardCopyState>();
  private readonly dirty = new Set<string>();
  private readonly due = new Map<string, number>();
  private readonly force = new Set<string>();
  private deletes = new Map<string, BoardRecord>();
  private readonly listeners = new Set<() => void>();
  private readonly unsubscribers: (() => void)[] = [];
  private running = false;
  private journalClosed = false;
  private store: Store | null = null;
  private blocked: 'exposed' | 'exposure-unknown' | null = null;
  private storeAttempts = 0;
  private version = 0;
  private lifecycle: AbortController | null = null;
  private working: Promise<void> | null = null;
  private preparing: Promise<void> | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private wakeTimer: ReturnType<typeof setTimeout> | null = null;
  private prepareTimer: ReturnType<typeof setTimeout> | null = null;
  private lastGate: PauseReason | null = null;

  constructor(options: BoardMirrorOptions) {
    this.o = {
      ...DEFAULTS,
      recoverAfterMs: 10 * (options.debounceMs ?? DEFAULTS.debounceMs),
      now: () => Date.now(),
      random: Math.random,
      randomId: () => crypto.randomUUID(),
      ...options,
    };
  }

  /** Starts copying. Nothing is written until a pod session, the network and the asset mirror allow it. */
  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.lifecycle = new AbortController();
    this.lastGate = this.o.gate?.paused() ?? null;
    this.unsubscribers.push(
      this.o.boards.subscribe(() => this.debounce()),
      this.o.assets.subscribe(() => this.debounce()),
      this.o.session.subscribe(() => this.onSessionChange()),
      this.o.journal.onClose(() => {
        this.journalClosed = true;
        this.lifecycle?.abort();
        this.changed();
      }),
    );
    if (this.o.network) this.unsubscribers.push(this.o.network.subscribe(() => this.onNetworkChange()));
    if (this.o.gate) this.unsubscribers.push(this.o.gate.subscribe(() => this.onGateChange()));
    await this.localWalk();
    void this.prepare();
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    this.lifecycle?.abort();
    for (const unsubscribe of this.unsubscribers.splice(0)) unsubscribe();
    for (const timer of [this.debounceTimer, this.wakeTimer, this.prepareTimer]) if (timer) clearTimeout(timer);
    this.debounceTimer = this.wakeTimer = this.prepareTimer = null;
    await this.idle();
    this.changed();
  }

  /** How the board's pod copy stands, or undefined for a board that is not in the library. */
  stateOf(boardId: string): BoardCopyState | undefined {
    const board = this.o.boards.get(boardId);
    if (!board) return undefined;
    const owner = ownerOf(board, this.o.account.ownerId);
    if (owner) return { kind: 'not-owned', owner };
    return this.states.get(boardId) ?? { kind: 'waiting', attempts: 0 };
  }

  summary(): BoardMirrorSummary {
    return { version: this.version, paused: this.pauseReason(), pendingDeletes: this.deletes.size };
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** The person's retry: clears a failure or a pause and writes now. After a conflict it replaces the pod's copy. */
  async retry(boardId: string): Promise<void> {
    if (this.states.get(boardId)?.kind === 'failed') this.force.add(boardId);
    this.due.delete(boardId);
    this.blocked = null;
    const root = this.store?.root;
    if (root) await this.o.journal.patch(this.o.account.webId, root, boardId, { attempts: 0, nextAttemptAt: undefined, lastError: undefined }).catch(() => undefined);
    this.states.set(boardId, { kind: 'waiting', attempts: 0 });
    this.dirty.add(boardId);
    this.changed();
    if (!this.store) void this.prepare();
    this.pump();
  }

  /**
   * The person deleted the board in ArtCraft (D2). Every journal row of the board becomes a durable
   * tombstone before this resolves; the caller removes the board from the library only after that.
   * Rejects when the journal cannot be written: the board must then stay.
   */
  async recordDelete(boardId: string): Promise<void> {
    if (this.journalClosed) throw new Error('journal-closed');
    await this.o.journal.markDeleting(boardId, this.o.now());
    this.dirty.delete(boardId);
    this.states.delete(boardId);
    this.force.delete(boardId);
    await this.loadDeletes();
    this.changed();
    this.pump();
  }

  /** Resolves when nothing is being written or prepared (tests). */
  async idle(): Promise<void> {
    for (;;) {
      const busy = this.working ?? this.preparing;
      if (!busy) return;
      await busy.catch(() => undefined);
    }
  }

  // ---- scheduling ---------------------------------------------------------------------

  private pauseReason(): PauseReason | null {
    if (!this.running) return 'stopped';
    if (this.journalClosed) return 'journal-closed';
    if (!this.o.session.isConnected()) return 'session';
    if (this.o.network && !this.o.network.isOnline()) return 'offline';
    const gate = this.o.gate?.paused() ?? null;
    if (gate) return gate;
    if (this.blocked) return this.blocked;
    if (!this.store) return 'store-unavailable';
    return null;
  }

  private changed(): void {
    this.version++;
    for (const listener of [...this.listeners]) listener();
  }

  private debounce(): void {
    if (!this.running) return;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.markAll();
      this.pump();
    }, this.o.debounceMs);
  }

  private markAll(): void {
    for (const board of this.o.boards.list()) this.dirty.add(board.id);
  }

  private pump(): void {
    if (this.working || this.pauseReason() !== null) return;
    this.working = this.work().finally(() => {
      this.working = null;
      this.changed();
    });
  }

  private nextTask(): { kind: 'delete'; row: BoardRecord } | { kind: 'write'; boardId: string } | { kind: 'wait'; at: number } | null {
    const now = this.o.now();
    let earliest = Number.POSITIVE_INFINITY;
    for (const row of this.deletes.values()) {
      const at = row.nextAttemptAt ?? 0;
      if (at <= now) return { kind: 'delete', row };
      earliest = Math.min(earliest, at);
    }
    for (const boardId of this.dirty) {
      const at = this.due.get(boardId) ?? 0;
      if (at <= now) return { kind: 'write', boardId };
      earliest = Math.min(earliest, at);
    }
    return Number.isFinite(earliest) ? { kind: 'wait', at: earliest } : null;
  }

  private async work(): Promise<void> {
    while (this.running && this.pauseReason() === null) {
      const signal = this.lifecycle?.signal;
      const store = this.store;
      if (!signal || !store) return;
      const task = this.nextTask();
      if (!task) return;
      if (task.kind === 'wait') {
        if (this.wakeTimer) clearTimeout(this.wakeTimer);
        this.wakeTimer = setTimeout(() => {
          this.wakeTimer = null;
          this.pump();
        }, Math.max(0, task.at - this.o.now()));
        return;
      }
      try {
        if (task.kind === 'delete') await this.deleteCopy(task.row, store, signal);
        else {
          this.dirty.delete(task.boardId);
          await this.writeBoard(task.boardId, store, signal);
        }
      } catch {
        // The journal could not be read or written: nothing more is attempted until it can be.
        if (task.kind === 'write') this.dirty.add(task.boardId);
        this.retryLater();
        return;
      }
      this.changed();
    }
  }

  private retryLater(): void {
    this.storeAttempts++;
    if (!this.running) return;
    if (this.prepareTimer) clearTimeout(this.prepareTimer);
    this.prepareTimer = setTimeout(() => {
      this.prepareTimer = null;
      void this.prepare();
    }, backoffDelay(this.storeAttempts, this.o.baseDelayMs, this.o.maxDelayMs, this.o.random));
  }

  // ---- store and recovery --------------------------------------------------------------

  private prepare(): Promise<void> {
    this.preparing ??= this.prepareOnce().finally(() => {
      this.preparing = null;
      this.changed();
      this.pump();
    });
    return this.preparing;
  }

  private async prepareOnce(): Promise<void> {
    if (!this.running || this.journalClosed || !this.o.session.isConnected() || !(this.o.network?.isOnline() ?? true)) return;
    const signal = this.lifecycle?.signal;
    if (!signal) return;
    if (!this.store) {
      const opened = await this.o.openDocuments(signal).catch(() => ({ ok: false as const, reason: 'failed' as const }));
      if (!this.running || signal.aborted || !this.o.session.isConnected()) return;
      if (!opened.ok) return this.retryLater();
      this.store = { docs: opened.store, root: opened.storageRoot };
      this.storeAttempts = 0;
    }
    try {
      await this.recoverAll(this.store, signal);
      await this.loadDeletes();
    } catch {
      return this.retryLater();
    }
    // The start-up walk: every board is looked at once; unchanged ones cost no pod request. It only writes (D2).
    this.markAll();
  }

  /** Recovers every interrupted write or delete of this pod before anything new is written. */
  private async recoverAll(store: Store, signal: AbortSignal): Promise<void> {
    const rows = await this.o.journal.list(this.o.account.webId, store.root);
    for (const row of rows) {
      if (row.writing === undefined || signal.aborted) continue;
      const outcome = await withCopyLock(row.copyId, () => this.recoverRow(row, store, signal));
      if (outcome === 'wait') this.due.set(row.boardId, this.o.now() + this.o.recoverAfterMs);
    }
  }

  /**
   * Finishes or rolls back an interrupted store operation for this copy (`recover`). A journal whose
   * writer made progress recently is left to that writer (another window): `wait`. After recovery the
   * pod's validators are adopted only when the pod holds this board's own last write.
   */
  private async recoverRow(row: BoardRecord, store: Store, signal: AbortSignal): Promise<'ok' | 'wait' | MediaStoreError> {
    const before = await store.docs.get(row.copyId, signal);
    let current = before;
    if (!before.ok) {
      if (before.error.reason === 'description-pending') {
        const last = before.error.lastProgressAt ?? before.error.startedAt;
        if (last !== undefined && this.o.now() - last < this.o.recoverAfterMs) return 'wait';
      }
      if (before.error.kind === 'offline' || before.error.reason === 'aborted') return before.error;
      const recovered = await store.docs.recover(row.copyId, signal);
      if (!recovered.ok) return recovered.error;
      current = await store.docs.get(row.copyId, signal);
    }
    const patch: BoardRecordPatch = { writing: undefined, updatedAt: this.o.now() };
    if (current.ok) {
      const ours = !row.version || (await jsonHash(JSON.stringify(current.value.content))) === row.writtenJsonHash;
      if (ours) patch.version = current.value.version;
      // Whatever survived may differ from the last write: the next walk compares and writes again.
      patch.writtenHash = undefined;
    } else if (current.error.kind === 'not-found') {
      patch.version = undefined;
      patch.writtenHash = undefined;
    } else return current.error;
    await this.o.journal.patch(row.webId, row.storageRoot, row.boardId, patch);
    return 'ok';
  }

  private async loadDeletes(): Promise<void> {
    const store = this.store;
    if (!store) return;
    const rows = await this.o.journal.list(this.o.account.webId, store.root);
    this.deletes = new Map(rows.filter((r) => r.state === 'deleting').map((r) => [r.boardId, r]));
  }

  /**
   * Before the store opens: the states the journal can tell without asking the pod. A board whose
   * content still hashes to its last write (against the storage root it was written to) is saved.
   */
  private async localWalk(): Promise<void> {
    let rows: BoardRecord[];
    try {
      rows = await this.o.journal.list(this.o.account.webId, undefined);
    } catch {
      return;
    }
    const byBoard = new Map<string, BoardRecord>();
    for (const row of rows) if (row.state === 'active' && (byBoard.get(row.boardId)?.updatedAt ?? -1) < row.updatedAt) byBoard.set(row.boardId, row);
    for (const [boardId, row] of byBoard) {
      const board = this.o.boards.get(boardId);
      if (!board || ownerOf(board, this.o.account.ownerId) || !row.writtenHash) continue;
      const content = await buildPodBoardContent(board, this.o.boards.canvasFor(boardId), (t) => this.o.assets.stateOf(t), row.storageRoot);
      if (content.ok && content.hash === row.writtenHash) this.states.set(boardId, { kind: 'saved' });
    }
    this.changed();
  }

  // ---- writes ----------------------------------------------------------------------------

  private async writeBoard(boardId: string, store: Store, signal: AbortSignal): Promise<void> {
    const board = this.o.boards.get(boardId);
    // D2: a board missing from the library is never deleted from the pod.
    if (!board) {
      this.states.delete(boardId);
      return;
    }
    if (ownerOf(board, this.o.account.ownerId)) {
      this.states.delete(boardId);
      return;
    }
    const content = await buildPodBoardContent(board, this.o.boards.canvasFor(boardId), (t) => this.o.assets.stateOf(t), store.root);
    if (!content.ok) {
      this.states.set(boardId, { kind: 'refused', reason: content.reason });
      return;
    }
    const { webId } = this.o.account;
    let row = await this.o.journal.get(webId, store.root, boardId);
    if (row?.state === 'deleting') return;
    const force = this.force.has(boardId);
    if (row && row.writing === undefined && row.writtenHash === content.hash && !force) {
      this.states.set(boardId, { kind: 'saved' });
      return;
    }
    if (!row) {
      // D1: the copy id is minted and recorded before anything reaches the pod.
      const now = this.o.now();
      row = (
        await this.o.journal.create({
          webId,
          storageRoot: store.root,
          boardId,
          copyId: this.o.randomId(),
          ownerId: this.o.account.ownerId,
          state: 'active',
          firstCopiedAt: now,
          attempts: 0,
          createdAt: now,
          updatedAt: now,
        })
      ).record;
      if (row.state === 'deleting') return;
    }
    this.states.set(boardId, { kind: 'saving' });
    this.changed();
    const settled = row;
    await withCopyLock(settled.copyId, async () => {
      let current = settled;
      if (current.writing !== undefined) {
        const recovered = await this.recoverRow(current, store, signal);
        if (recovered === 'wait') {
          this.dirty.add(boardId);
          this.due.set(boardId, this.o.now() + this.o.recoverAfterMs);
          this.states.set(boardId, { kind: 'waiting', attempts: current.attempts });
          return;
        }
        if (recovered !== 'ok') return this.writeFailed(current, recovered, signal);
        current = (await this.o.journal.get(webId, store.root, boardId)) ?? current;
      }
      await this.o.journal.patch(webId, store.root, boardId, { writing: this.o.now() });
      const put = (ifMatch: ProjectVersion | undefined) =>
        store.docs.put({
          localId: current.copyId,
          name: content.name,
          hasPart: content.hasPart,
          dateCreated: new Date(current.firstCopiedAt),
          dateModified: new Date(this.o.now()),
          schemaVersion: BOARD_POD_FORMAT,
          json: content.json,
          ...(ifMatch ? { ifMatch } : {}),
          signal,
        });
      let result = await put(current.version);
      if (!result.ok && result.error.kind === 'conflict' && result.error.reason !== 'description-pending' && result.error.reason !== 'reentrant') {
        const resolved = await this.resolveConflict(current, store, force, signal);
        if (resolved !== 'unresolved') result = await put(resolved === 'missing' ? undefined : resolved);
      }
      if (!result.ok) return this.writeFailed(current, result.error, signal);
      await this.o.journal.patch(webId, store.root, boardId, {
        version: result.value.version,
        descriptionUrl: result.value.descriptionUrl,
        contentUrl: result.value.contentUrl,
        writtenHash: content.hash,
        writtenJsonHash: await jsonHash(content.json),
        writing: undefined,
        attempts: 0,
        lastError: undefined,
        nextAttemptAt: undefined,
        updatedAt: this.o.now(),
      });
      this.force.delete(boardId);
      this.due.delete(boardId);
      this.states.set(boardId, { kind: 'saved' });
    });
  }

  /**
   * A conditional write was refused. The copy is the board's own (its random key is known only here),
   * so the pod's current validators are taken when the pod holds this board's last write, when no
   * write was recorded yet (an earlier create whose answer was lost), or on the person's retry.
   * Otherwise something else changed the pod copy and it is not overwritten. A copy deleted on the
   * pod is created again (mirror first).
   */
  private async resolveConflict(row: BoardRecord, store: Store, force: boolean, signal: AbortSignal): Promise<ProjectVersion | 'missing' | 'unresolved'> {
    const current = await store.docs.get(row.copyId, signal);
    if (current.ok) {
      if (force || !row.version) return current.value.version;
      if ((await jsonHash(JSON.stringify(current.value.content))) === row.writtenJsonHash) return current.value.version;
      return 'unresolved';
    }
    if (current.error.kind === 'not-found') return 'missing';
    return 'unresolved';
  }

  private async writeFailed(row: BoardRecord, error: MediaStoreError, signal: AbortSignal): Promise<void> {
    const boardId = row.boardId;
    const settle = (patch: BoardRecordPatch) => this.o.journal.patch(row.webId, row.storageRoot, boardId, { ...patch, updatedAt: this.o.now() });
    if (error.kind === 'exposed') {
      this.blocked = error.reason === 'library-exposed' ? 'exposed' : 'exposure-unknown';
      this.dirty.add(boardId);
      this.states.set(boardId, { kind: 'waiting', attempts: row.attempts });
      return;
    }
    if (error.kind === 'offline' || error.reason === 'aborted' || signal.aborted) {
      this.dirty.add(boardId);
      this.states.set(boardId, { kind: 'waiting', attempts: row.attempts });
      if (!signal.aborted) this.scheduleAgain(boardId, row.attempts + 1);
      return;
    }
    const terminal: BoardCopyFailure | null =
      error.kind === 'conflict' && error.reason !== 'description-pending' && error.reason !== 'reentrant'
        ? 'conflict'
        : error.kind === 'too-large'
          ? 'too-large'
          : error.kind === 'failed' && error.reason === 'invalid-input'
            ? 'invalid'
            : null;
    if (terminal) {
      await settle({ lastError: terminal, attempts: row.attempts + 1 });
      this.states.set(boardId, { kind: 'failed', reason: terminal });
      return;
    }
    if (error.kind === 'forbidden') this.store = null; // a refreshed session may help: open the store again
    const attempts = row.attempts + 1;
    const reason: BoardCopyFailure = error.kind === 'forbidden' ? 'forbidden' : 'store';
    if (attempts >= this.o.maxAttempts) {
      await settle({ lastError: reason, attempts });
      this.states.set(boardId, { kind: 'failed', reason });
      return;
    }
    const at = this.scheduleAgain(boardId, attempts);
    await settle({ lastError: reason, attempts, nextAttemptAt: at });
    this.dirty.add(boardId);
    this.states.set(boardId, { kind: 'waiting', attempts });
    if (!this.store) void this.prepare();
  }

  private scheduleAgain(boardId: string, attempts: number): number {
    const at = this.o.now() + backoffDelay(attempts, this.o.baseDelayMs, this.o.maxDelayMs, this.o.random);
    this.due.set(boardId, at);
    return at;
  }

  // ---- deletes ---------------------------------------------------------------------------

  private async deleteCopy(tombstone: BoardRecord, store: Store, signal: AbortSignal): Promise<void> {
    const row = await this.o.journal.get(tombstone.webId, tombstone.storageRoot, tombstone.boardId);
    if (!row || row.state !== 'deleting') {
      this.deletes.delete(tombstone.boardId);
      return;
    }
    await withCopyLock(row.copyId, async () => {
      if (row.writing !== undefined) {
        const recovered = await this.recoverRow(row, store, signal);
        if (recovered === 'wait') return this.deleteLater(row, row.attempts);
        if (recovered !== 'ok') return this.deleteLater(row, row.attempts + 1);
      }
      await this.o.journal.patch(row.webId, row.storageRoot, row.boardId, { writing: this.o.now() });
      const removed = await store.docs.delete(row.copyId, { signal });
      if (removed.ok) {
        await this.o.journal.remove(row.webId, row.storageRoot, row.boardId, row.copyId);
        this.deletes.delete(row.boardId);
        return;
      }
      if (removed.error.kind === 'forbidden') this.store = null;
      // The tombstone is kept until the pod delete completes; it is tried again with back-off.
      await this.deleteLater(row, removed.error.kind === 'offline' ? row.attempts : row.attempts + 1);
    });
  }

  private async deleteLater(row: BoardRecord, attempts: number): Promise<void> {
    const at = this.o.now() + backoffDelay(Math.max(1, attempts), this.o.baseDelayMs, this.o.maxDelayMs, this.o.random);
    const next = await this.o.journal.patch(row.webId, row.storageRoot, row.boardId, { attempts, nextAttemptAt: at, updatedAt: this.o.now() });
    if (next) this.deletes.set(row.boardId, next);
    if (!this.store) void this.prepare();
  }

  // ---- session, network, gate --------------------------------------------------------------

  private onSessionChange(): void {
    if (!this.running) return;
    if (this.o.session.isConnected()) {
      this.store = null;
      this.blocked = null;
      void this.prepare();
    } else {
      this.abortInflight();
      this.store = null;
    }
    this.changed();
  }

  private onNetworkChange(): void {
    if (!this.running) return;
    if (this.o.network?.isOnline()) {
      if (this.store) this.pump();
      else void this.prepare();
    } else this.abortInflight();
    this.changed();
  }

  private onGateChange(): void {
    if (!this.running) return;
    const gate = this.o.gate?.paused() ?? null;
    // The gate is told of every change of the asset mirror; only a change of its pause matters here.
    if (gate === this.lastGate) return;
    // The asset mirror's pause changed (the person checked exposure again, or confirmed the library):
    // an exposure refusal of the board store is asked again too.
    this.blocked = null;
    this.lastGate = gate;
    if (this.store) this.pump();
    else void this.prepare();
    this.changed();
  }

  /** Stops what is in flight; a new lifecycle signal serves what comes next. */
  private abortInflight(): void {
    this.lifecycle?.abort();
    this.lifecycle = new AbortController();
  }
}

function ownerOf(board: BoardSnapshot, ownerId: string): 'none' | 'other' | null {
  if (!board.ownerId) return 'none';
  return board.ownerId === ownerId ? null : 'other';
}

/** One write or delete per copy across this app's windows, where the browser has Web Locks. */
async function withCopyLock<T>(copyId: string, run: () => Promise<T>): Promise<T> {
  const locks = (globalThis as { navigator?: { locks?: { request(name: string, cb: () => Promise<T>): Promise<T> } } }).navigator?.locks;
  if (!locks) return run();
  return locks.request(`artcraft-board-copy:${copyId}`, run);
}
