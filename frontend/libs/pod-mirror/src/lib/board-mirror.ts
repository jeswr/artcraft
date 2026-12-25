// AUTHORED-BY Claude Opus 5.5
import type { MediaStoreError } from '@jeswr/pod-media-store';
import type { ProjectDocument, ProjectDocumentStore, ProjectVersion } from '@jeswr/pod-media-store/documents';
import { BOARD_POD_FORMAT, type BoardContentResult, type BoardSnapshot, buildPodBoardContent, type CanvasSnapshot, COPY_ID_PATTERN, isLastSaved, jsonHash, matchesBoardDescription, sameAsPodCopy } from './board-content.js';
import type { BoardAccount, BoardJournal, BoardRecord, BoardRecordPatch } from './board-journal.js';
import { parsePodBoardContent } from './board-restore-content.js';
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
  subscribe(listener: (boardIds?: readonly string[]) => void): () => void;
  /**
   * Records on the local board the copy id of its pod copy (`BoardSnapshot.podCopyId`), when it is
   * first copied and for boards copied before boards carried it. Not an edit: the board's content and
   * its hosted copy are unchanged. With it, a board whose journal row is lost pairs with its existing
   * pod copy instead of getting a second one (webview round 10, R10-4).
   */
  recordCopyId?(boardId: string, copyId: string): void;
}

export type OpenDocumentsResult = { ok: true; store: ProjectDocumentStore; storageRoot: string } | { ok: false; reason: 'offline' | 'failed' | 'refused' };

export interface BoardMirrorOptions {
  /** The pod account and the signed-in ArtCraft account (its stable user id, the boards' `ownerId`). */
  account: BoardAccount;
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
  /**
   * Failed attempts before a write waits for the person, for an error that is not expected to pass
   * by itself. An outage (`isOutage`) is tried again for as long as it lasts.
   */
  maxAttempts?: number;
  now?: () => number;
  random?: () => number;
  randomId?: () => string;
}

export type BoardCopyFailure = 'conflict' | 'too-large' | 'invalid' | 'forbidden' | 'store' | 'unreadable' | 'damaged-record';

export type BoardRetryResult = void | 'conflict-changed' | 'rechecking';

/** Where one board's pod copy stands. */
export type BoardCopyState =
  /** D1: not copied. `none`: no ArtCraft account recorded (assign it to copy it); `other`: another account's board. */
  | { kind: 'not-owned'; owner: 'none' | 'other' }
  /**
   * Not copied. `hosted-url` (D5): the board holds an ArtCraft media URL in its text, links or canvas.
   * `unrestorable`: "Boards on my pod" would refuse the copy (`parsePodBoardContent`), so it is not
   * written as if it could come back (delta review at 60244d0, finding 1).
   */
  | { kind: 'refused'; reason: 'hosted-url' | 'unrestorable' }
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
  deleteConflicts: { boardId: string; copyId: string; name?: string }[];
  /**
   * True when the pause is the copier's own privacy check of the pod library (`exposed` or
   * `exposure-unknown`), which a person's `retry` asks again. False for a pause the copier only
   * follows (the session, the network, the asset mirror's own pause).
   */
  recheckable?: boolean;
  /**
   * The storage root of the pod boards are written to, once the copier has opened it. The board
   * line passes it to `partitionBoardMedia`, so it counts what the copier writes (D4).
   */
  storageRoot?: string;
}

type Store = { docs: ProjectDocumentStore; root: string };

const DEFAULTS = { debounceMs: 2000, baseDelayMs: 5000, maxDelayMs: 5 * 60_000, maxAttempts: 6 };

/** Records the person's delete of a board when no copier runs (D2). Throws when it cannot be recorded. */
export async function recordBoardDeletion(journal: BoardJournal, boardId: string, ownerId: string, boardName?: string, now = Date.now()): Promise<void> {
  await journal.markDeleting(boardId, ownerId, now, boardName);
}

export class BoardMirror {
  private readonly o: Required<Omit<BoardMirrorOptions, 'gate' | 'network'>> & Pick<BoardMirrorOptions, 'gate' | 'network'>;
  private readonly states = new Map<string, BoardCopyState>();
  private readonly dirty = new Set<string>();
  private readonly edited = new Set<string>();
  private readonly deleted = new Set<string>();
  private readonly assetStates = new Map<string, Map<string, ItemState | undefined>>();
  private debounceStartedAt: number | undefined;
  private readonly due = new Map<string, number>();
  private readonly writeConflicts = new Map<string, BoardRecord>();
  private readonly settling = new Set<string>();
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
  private pumpRequested = false;
  private preparing: Promise<void> | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private wakeTimer: ReturnType<typeof setTimeout> | null = null;
  private prepareTimer: ReturnType<typeof setTimeout> | null = null;
  private exposureTimer: ReturnType<typeof setTimeout> | null = null;
  /** Automatic re-checks of an unconfirmed privacy check in a row, for the back-off. */
  private exposureChecks = 0;
  /**
   * An unconfirmed privacy pause was lifted to ask again (back-off, Retry, network back) and no write
   * has answered yet. Until one does, the copier still reports the pause, and a write that cannot
   * reach the pod returns to it (webview round 11, R11-1), rather than to "waiting to be saved".
   */
  private exposureRecheck = false;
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
      this.o.boards.subscribe((ids) => this.debounce(ids ?? this.o.boards.list().map((b) => b.id))),
      this.o.assets.subscribe(() => this.onAssetsChanged()),
      this.o.session.subscribe(() => this.onSessionChange()),
      this.o.journal.onClose(() => {
        this.journalClosed = true;
        this.lifecycle?.abort();
        this.changed();
      }),
    );
    if (this.o.journal.onExternalDelete) this.unsubscribers.push(this.o.journal.onExternalDelete(() => this.pump()));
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
    for (const timer of [this.debounceTimer, this.wakeTimer, this.prepareTimer, this.exposureTimer]) if (timer) clearTimeout(timer);
    this.debounceTimer = this.wakeTimer = this.prepareTimer = this.exposureTimer = null;
    await this.idle();
    this.debounceStartedAt = undefined;
    this.edited.clear();
    this.changed();
  }

  /** How the board's pod copy stands, or undefined for a board that is not in the library. */
  stateOf(boardId: string): BoardCopyState | undefined {
    const board = this.o.boards.get(boardId);
    if (!board) return undefined;
    const owner = ownerOf(board, this.o.account.ownerId);
    if (owner) return { kind: 'not-owned', owner };
    const state = this.states.get(boardId);
    if (state?.kind === 'saved' && (this.edited.has(boardId) || this.dirty.has(boardId))) return { kind: 'waiting', attempts: 0 };
    return state ?? { kind: 'waiting', attempts: 0 };
  }

  summary(): BoardMirrorSummary {
    const deleteConflicts = [...this.deletes.values()].filter((row) => row.lastError === 'conflict')
      .map((row) => ({ boardId: row.boardId, copyId: row.copyId, name: row.boardName }));
    const paused = this.pauseReason() ?? (this.exposureRecheck ? 'exposure-unknown' : null);
    const recheckable = paused !== null && paused === (this.blocked ?? (this.exposureRecheck ? 'exposure-unknown' : null));
    return { version: this.version, paused, recheckable, pendingDeletes: this.deletes.size, deleteConflicts, ...(this.store ? { storageRoot: this.store.root } : {}) };
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** The person's retry: clears a failure or a pause and writes now. A conflict requires an explicit Replace. */
  async retry(boardId: string, action: 'retry' | 'replace' = 'retry'): Promise<BoardRetryResult> {
    const state = this.states.get(boardId);
    const isConflict = state?.kind === 'failed' && state.reason === 'conflict';
    const conflict = isConflict ? this.writeConflicts.get(boardId) : undefined;
    let result: BoardRetryResult = undefined;
    if (action === 'replace') {
      if (!isConflict) return;
      const decision = conflict && await this.o.journal.resolveConflict(conflict, 'replace');
      if (!decision?.applied) {
        const current = decision?.current;
        if (conflict?.conflictVersion && current?.state === 'active' && current.ownerId === this.o.account.ownerId && current.lastError === 'conflict' && current.conflictVersion) {
          this.writeConflicts.set(boardId, current);
          return 'conflict-changed';
        }
        // The row disappeared, was resolved elsewhere, or predates recorded validators.
        // Recheck normally. This click did not grant permission to overwrite.
        this.writeConflicts.delete(boardId);
        result = 'rechecking';
      }
    } else if (conflict) {
      return;
    } else if (this.store) {
      await this.o.journal.patch(this.o.account.webId, this.store.root, boardId, {
        attempts: 0, nextAttemptAt: undefined,
        ...(state?.kind === 'failed' && state.reason === 'unreadable' ? { lastError: undefined } : {}),
      });
    }
    this.due.delete(boardId);
    this.liftExposurePause();
    this.states.set(boardId, { kind: 'waiting', attempts: 0 });
    this.dirty.add(boardId);
    this.changed();
    if (!this.store) void this.prepare();
    this.pump();
    return result;
  }

  /**
   * `checkPodVersion` found another version on the pod and recorded it: the question shows at once,
   * also while copying is paused. Reads the record only.
   */
  async noteConflict(boardId: string): Promise<void> {
    if (!this.running || !this.store || !this.o.boards.get(boardId)) return;
    const row = await this.o.journal.get(this.o.account.webId, this.store.root, boardId);
    if (!this.running || row?.state !== 'active' || row.ownerId !== this.o.account.ownerId || row.lastError !== 'conflict' || row.confirmed) return;
    this.writeConflicts.set(boardId, row);
    this.states.set(boardId, { kind: 'failed', reason: 'conflict' });
    this.changed();
  }

  /** The person puts a board on the pod again whose copy is gone from it. A copy that is there after all is not replaced. */
  async saveAgain(boardId: string): Promise<void> {
    if (this.states.get(boardId)?.kind !== 'saved' || !this.store) return;
    await this.o.journal.patch(this.o.account.webId, this.store.root, boardId, { version: undefined, writtenHash: undefined, writtenJsonHash: undefined, writtenModifiedAt: undefined });
    await this.retry(boardId);
  }

  /**
   * Record this account's explicit delete before the board leaves the local library.
   * A failed journal write leaves the board eligible for copying.
   */
  async recordDelete(boardId: string): Promise<void> {
    const board = this.o.boards.get(boardId);
    if (!board || ownerOf(board, this.o.account.ownerId)) return;
    if (this.journalClosed) throw new Error('journal-closed');
    this.deleted.add(boardId);
    try {
      await this.o.journal.markDeleting(boardId, this.o.account.ownerId, this.o.now(), board.name);
    } catch (error) {
      this.deleted.delete(boardId);
      this.debounce([boardId]);
      throw error;
    }
    this.edited.delete(boardId);
    this.assetStates.delete(boardId);
    this.dirty.delete(boardId);
    this.states.delete(boardId);
    this.writeConflicts.delete(boardId);
    // The delete is committed. A failed refresh must not veto local removal.
    await this.loadDeletes().catch(() => undefined);
    this.changed();
    this.pump();
  }

  async confirmDelete(boardId: string, copyId: string): Promise<void> {
    if (this.pauseReason()) return;
    await this.resolveDeleteConflict(boardId, copyId, 'delete');
    this.pump();
    await this.idle();
  }

  async keepPodCopy(boardId: string, copyId: string): Promise<void> {
    await this.resolveDeleteConflict(boardId, copyId, 'keep');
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

  private onAssetsChanged(): void {
    const changed: string[] = [];
    for (const [id, tokens] of this.assetStates) {
      let affected = false;
      for (const [token, previous] of tokens) {
        const current = this.o.assets.stateOf(token);
        if (previous !== current) {
          tokens.set(token, current);
          affected = true;
        }
      }
      if (affected) changed.push(id);
    }
    if (changed.length) this.debounce(changed);
  }

  /**
   * The board's pod JSON as it would be written. The copier reads it back with the restore's own
   * check first: a copy "Boards on my pod" would refuse is never written as if it could come back.
   */
  private async project(board: BoardSnapshot, root: string, copyId?: string): Promise<BoardContentResult | { ok: false; reason: 'unrestorable' }> {
    const tokens = new Map<string, ItemState | undefined>();
    this.assetStates.set(board.id, tokens);
    const content = await buildPodBoardContent(board, this.o.boards.canvasFor(board.id), (token) => {
      const state = this.o.assets.stateOf(token);
      tokens.set(token, state);
      return state;
    }, root, copyId);
    if (!content.ok) return content;
    const readBack = parsePodBoardContent(JSON.parse(content.json), { schemaVersion: BOARD_POD_FORMAT, name: content.name, hasPart: content.hasPart }, root);
    return readBack.ok ? content : { ok: false, reason: 'unrestorable' };
  }

  private debounce(ids: readonly string[]): void {
    if (!this.running) return;
    for (const id of ids) {
      this.edited.add(id);
      const state = this.states.get(id);
      if (state?.kind === 'saved') this.states.set(id, { kind: 'waiting', attempts: 0 });
      else if (state?.kind === 'failed' && state.reason === 'conflict') void this.noteConflictSettled(id);
    }
    this.changed();
    const now = this.o.now();
    this.debounceStartedAt ??= now;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    const remaining = Math.max(0, this.debounceStartedAt + 10_000 - now);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.debounceStartedAt = undefined;
      for (const id of this.edited) this.dirty.add(id);
      this.edited.clear();
      this.pump();
    }, Math.min(this.o.debounceMs, remaining));
  }

  /**
   * A changed board that was in conflict may have been given the pod's version (`takePodVersion`,
   * which works on the journal and the library, not on this copier): when its record no longer holds
   * the conflict, the question goes away at once, also while copying is paused.
   */
  private async noteConflictSettled(boardId: string): Promise<void> {
    const conflict = this.writeConflicts.get(boardId);
    if (!conflict || this.settling.has(boardId)) return;
    this.settling.add(boardId);
    try {
      // Under the copy's lock: the record is final once the replacement lets go of it.
      const current = await withCopyLock(conflict.copyId, () => this.o.journal.get(conflict.webId, conflict.storageRoot, boardId));
      const state = this.states.get(boardId);
      if (!this.running || !current || current.lastError === 'conflict' || state?.kind !== 'failed' || state.reason !== 'conflict') return;
      this.writeConflicts.delete(boardId);
      this.states.set(boardId, { kind: 'waiting', attempts: 0 });
      this.dirty.add(boardId);
      this.changed();
      this.pump();
    } catch {
      // The journal could not be read: the next pass over the board reads it again.
    } finally {
      this.settling.delete(boardId);
    }
  }

  private markAll(): void {
    for (const board of this.o.boards.list()) this.dirty.add(board.id);
  }

  private pump(): void {
    if (this.pauseReason() !== null || this.preparing) return;
    if (this.working) {
      this.pumpRequested = true;
      return;
    }
    this.pumpRequested = false;
    this.working = this.work().finally(() => {
      this.working = null;
      this.changed();
      if (this.pumpRequested) this.pump();
    });
  }

  private nextTask(): { kind: 'delete'; row: BoardRecord } | { kind: 'write'; boardId: string } | { kind: 'wait'; at: number } | null {
    const now = this.o.now();
    let earliest = Number.POSITIVE_INFINITY;
    for (const row of this.deletes.values()) {
      if (row.lastError === 'conflict') continue;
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
    try {
      await this.loadDeletes();
    } catch {
      this.retryLater();
      return;
    }
    while (this.running && this.pauseReason() === null) {
      const signal = this.lifecycle?.signal;
      const store = this.store;
      if (!signal || !store) return;
      const task = this.nextTask();
      if (!task) {
        this.exposureRecheck = false;
        return;
      }
      if (task.kind === 'wait') {
        if (this.wakeTimer) clearTimeout(this.wakeTimer);
        this.wakeTimer = setTimeout(() => {
          this.wakeTimer = null;
          this.pump();
        }, Math.min(this.o.maxDelayMs, Math.max(0, task.at - this.o.now())));
        return;
      }
      try {
        if (task.kind === 'delete') await this.deleteCopy(task.row, store, signal);
        else {
          if (this.states.get(task.boardId)?.kind === 'saved') this.states.set(task.boardId, { kind: 'waiting', attempts: 0 });
          this.dirty.delete(task.boardId);
          await this.writeBoard(task.boardId, store, signal);
          // The privacy check answered (or was not needed): the next unconfirmed one starts the back-off afresh.
          if (this.blocked === null) {
            this.exposureChecks = 0;
            this.exposureRecheck = false;
          }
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

  /** Recover interrupted writes. Pending deletes recover under the delete lock. */
  private async recoverAll(store: Store, signal: AbortSignal): Promise<void> {
    const rows = await this.o.journal.list(this.o.account.webId, store.root);
    for (const row of rows) {
      if (row.ownerId !== this.o.account.ownerId || row.state !== 'active' || row.writing === undefined || signal.aborted) continue;
      const outcome = await withCopyLock(row.copyId, async () => {
        const current = await this.o.journal.get(row.webId, row.storageRoot, row.boardId);
        if (!current || current.state !== 'active' || current.writing === undefined || current.lastError === 'unreadable') return 'ok';
        return this.recoverRow(current, store, signal);
      });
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
    let rollbackSkipped = false;
    if (!before.ok) {
      // A pending SDK journal may need recovery. With no such journal, conditional delete
      // can handle even a lone or unreadable sibling using the original validators.
      if (row.state === 'deleting' && before.error.reason !== 'description-pending') return 'ok';
      if (before.error.reason === 'description-pending') {
        const last = before.error.lastProgressAt ?? before.error.startedAt;
        if (last !== undefined && this.o.now() - last < this.o.recoverAfterMs) return 'wait';
      }
      if (before.error.kind === 'offline' || before.error.reason === 'aborted') return before.error;
      const recovered = await store.docs.recover(row.copyId, signal);
      if (!recovered.ok) return recovered.error;
      rollbackSkipped = recovered.value?.rollbackSkipped === true;
      current = await store.docs.get(row.copyId, signal);
    }
    const patch: BoardRecordPatch = { writing: undefined, writingJsonHash: undefined, updatedAt: this.o.now() };
    if (current.ok) {
      const hash = await jsonHash(JSON.stringify(current.value.content));
      // Recovering a delete never adopts a newly observed validator for a confirmed copy.
      // Only a recognisable interrupted put can advance that pairing.
      const inFlight = hash === row.writingJsonHash;
      const ownJson = inFlight || (row.state === 'active' && hash === row.writtenJsonHash);
      const complete = ownJson && ownDescription(row, current.value, hash);
      // A skipped rollback can leave our new JSON with the unchanged, previously checked description.
      const torn = rollbackSkipped && inFlight && current.value.version.descriptionEtag === row.version?.descriptionEtag;
      const replaced = row.confirmed === 'replace' && inFlight && complete;
      if (replaced || (!row.conflictVersion && (complete || torn))) {
        patch.version = current.value.version;
        patch.writtenJsonHash = hash;
        patch.writtenModifiedAt = complete ? current.value.description.dateModified?.getTime() : undefined;
        if (replaced) {
          patch.conflictVersion = undefined;
          patch.confirmed = undefined;
        }
      }
      if (rollbackSkipped && row.state === 'active') {
        this.due.delete(row.boardId);
        this.dirty.add(row.boardId);
      }
      // Whatever survived may differ from the last write: the next walk compares and writes again.
      patch.writtenHash = undefined;
    } else if (current.error.kind === 'not-found') {
      if (row.state === 'active') patch.version = undefined;
      patch.writtenHash = undefined;
    } else {
      if (row.state === 'deleting' && unreadablePair(current.error)) return 'ok';
      if (rollbackSkipped && unreadablePair(current.error)) {
        await this.o.journal.patch(row.webId, row.storageRoot, row.boardId, { lastError: 'unreadable', writtenHash: undefined });
        return { kind: 'failed', reason: 'description-invalid' };
      }
      return current.error;
    }
    await this.o.journal.patch(row.webId, row.storageRoot, row.boardId, patch);
    return 'ok';
  }

  private async loadDeletes(): Promise<void> {
    const store = this.store;
    if (!store) return;
    const rows = await this.o.journal.list(this.o.account.webId, store.root);
    this.deletes = new Map(rows.filter((r) => r.state === 'deleting' && r.ownerId === this.o.account.ownerId).map((r) => [r.boardId, r]));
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
    for (const row of rows) if (row.ownerId === this.o.account.ownerId && row.state === 'active' && row.writing === undefined && (byBoard.get(row.boardId)?.updatedAt ?? -1) < row.updatedAt) byBoard.set(row.boardId, row);
    for (const [boardId, row] of byBoard) {
      const board = this.o.boards.get(boardId);
      if (!board || ownerOf(board, this.o.account.ownerId) || !row.writtenHash || row.conflictVersion || row.confirmed === 'replace') continue;
      const content = await this.project(board, row.storageRoot, row.copyId);
      if (!content.ok || !isLastSaved(content, row.writtenHash)) continue;
      this.states.set(boardId, { kind: 'saved' });
      // Now, before the person moves the view: an older record's hash would no longer match then.
      await this.renewWrittenHash(row, content).catch(() => undefined);
    }
    this.changed();
  }

  /** Brings a hash recorded by a build that counted the viewport to today's. No pod request. */
  private async renewWrittenHash(row: BoardRecord, content: { hash: string; legacyHash: string }): Promise<void> {
    if (row.writtenHash === content.hash) return;
    await withCopyLock(row.copyId, async () => {
      const current = await this.o.journal.get(row.webId, row.storageRoot, row.boardId);
      if (!current || current.writtenHash !== content.legacyHash) return;
      await this.o.journal.patch(row.webId, row.storageRoot, row.boardId, { writtenHash: content.hash });
    });
  }

  // ---- writes ----------------------------------------------------------------------------

  private async writeBoard(boardId: string, store: Store, signal: AbortSignal): Promise<void> {
    const board = this.o.boards.get(boardId);
    // D2: a board missing from the library is never deleted from the pod.
    if (!board || this.deleted.has(boardId)) {
      this.assetStates.delete(boardId);
      this.states.delete(boardId);
      return;
    }
    if (ownerOf(board, this.o.account.ownerId)) {
      this.states.delete(boardId);
      return;
    }
    const { webId } = this.o.account;
    let row = await this.o.journal.get(webId, store.root, boardId);
    // The copy id is part of the JSON (restore design 2.2), so the row is read before projecting.
    let content = await this.project(board, store.root, row?.copyId);
    if (!content.ok) {
      this.states.set(boardId, { kind: 'refused', reason: content.reason });
      return;
    }
    if (row && (row.state === 'deleting' || row.ownerId !== this.o.account.ownerId)) return;
    if (row?.lastError === 'unreadable') {
      this.states.set(boardId, { kind: 'failed', reason: 'unreadable' });
      return;
    }
    // `takePodVersion` was interrupted after the board was replaced and before its last journal write:
    // the board is the pod version the record names, so there is nothing left to ask.
    if (row && row.writing === undefined && row.confirmed !== 'replace' && row.writtenHash === content.hash
      && row.conflictVersion && row.version && sameProjectVersion(row.conflictVersion, row.version)) {
      row = (await this.o.journal.patch(webId, store.root, boardId, { conflictVersion: undefined, lastError: undefined })) ?? row;
    }
    if (row && row.writing === undefined && isLastSaved(content, row.writtenHash) && !row.conflictVersion && row.confirmed !== 'replace') {
      await this.renewWrittenHash(row, content);
      this.recordCopyId(board, row);
      this.states.set(boardId, { kind: 'saved' });
      return;
    }
    if (!row) {
      // R10-4: a board that records the copy id of a pod copy is paired with that copy when the store
      // proves it is this board's, instead of getting a second document.
      const claimed = claimedCopyId(board);
      if (claimed !== undefined) {
        const paired = await this.pairWithPodCopy(board, claimed, store, signal);
        if (paired === 'handled') return;
        if (paired !== 'new') {
          row = paired;
          const projected = await this.project(board, store.root, row.copyId);
          if (!projected.ok) {
            this.states.set(boardId, { kind: 'refused', reason: projected.reason });
            return;
          }
          content = projected;
        }
      }
    }
    if (!row) {
      // D1: the copy id is minted and recorded before anything reaches the pod.
      const now = this.o.now();
      const made = await this.o.journal.create({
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
      });
      if ('blocked' in made) {
        if (made.blocked === 'damaged') this.states.set(boardId, { kind: 'failed', reason: 'damaged-record' });
        return;
      }
      row = made.record;
      if (row.state === 'deleting' || row.ownerId !== this.o.account.ownerId) return;
      const minted = await this.project(board, store.root, row.copyId);
      if (!minted.ok) {
        this.states.set(boardId, { kind: 'refused', reason: minted.reason });
        return;
      }
      content = minted;
    }
    this.recordCopyId(board, row);
    this.states.set(boardId, { kind: 'saving' });
    this.changed();
    const copyId = row.copyId;
    const writingJsonHash = await jsonHash(content.json);
    await withCopyLock(copyId, async () => {
      const current = await this.o.journal.get(webId, store.root, boardId);
      if (!current || current.copyId !== copyId || current.state === 'deleting' || current.ownerId !== this.o.account.ownerId) return;
      if (current.lastError === 'conflict' && current.conflictVersion && !current.confirmed) {
        this.writeConflicts.set(boardId, current);
        this.states.set(boardId, { kind: 'failed', reason: 'conflict' });
        return;
      }
      if (current.writing !== undefined) {
        const recovered = await this.recoverRow(current, store, signal);
        if (recovered === 'wait') {
          this.dirty.add(boardId);
          this.due.set(boardId, this.o.now() + this.o.recoverAfterMs);
          this.states.set(boardId, { kind: 'waiting', attempts: current.attempts });
          return;
        }
        if (recovered !== 'ok') return this.writeFailed(current, recovered, signal);
      }
      // The board may have been given the pod's version while this write waited for the lock: what was
      // projected before it must not be written over the copy the record now names.
      const latest = await this.project(this.o.boards.get(boardId) ?? board, store.root, copyId);
      if (!latest.ok || latest.hash !== content.hash) {
        this.dirty.add(boardId);
        this.states.set(boardId, { kind: 'waiting', attempts: current.attempts });
        return;
      }
      const stillOwned = () => !this.deleted.has(boardId) && this.o.boards.get(boardId)?.ownerId === this.o.account.ownerId;
      if (!stillOwned()) return;
      const writing = await this.o.journal.patch(webId, store.root, boardId, { writing: this.o.now(), writingJsonHash });
      if (!writing || writing.state !== 'active') return;
      const put = (ifMatch: ProjectVersion | undefined) => {
        // A delete or sign-out may arrive during journalling or conflict resolution.
        if (!stillOwned()) return;
        if (signal.aborted || this.pauseReason()) {
          this.dirty.add(boardId);
          this.states.set(boardId, { kind: 'waiting', attempts: writing.attempts });
          return;
        }
        return store.docs.put({
          localId: writing.copyId,
          name: content.name,
          hasPart: content.hasPart,
          dateCreated: new Date(writing.firstCopiedAt),
          // The journalled mark, so the description can be recognised as this write later.
          dateModified: new Date(writing.writing ?? this.o.now()),
          schemaVersion: BOARD_POD_FORMAT,
          json: content.json,
          ...(ifMatch ? { ifMatch } : {}),
          signal,
        });
      };
      const replacing = writing.confirmed === 'replace';
      // Legacy Replace decisions have no validators. A create-only put cannot overwrite an existing copy.
      let result = await put(replacing ? writing.conflictVersion : writing.version);
      let retried = false;
      while (result && !result.ok && result.error.kind === 'conflict' && result.error.reason !== 'description-pending' && result.error.reason !== 'reentrant') {
        const remote = await store.docs.get(copyId, signal);
        if (remote.ok) {
          const hash = await jsonHash(JSON.stringify(remote.value.content));
          const ownJson = hash === writing.writtenJsonHash || hash === writing.writingJsonHash;
          if (replacing || retried || !ownJson || !ownDescription(writing, remote.value, hash)) {
            return this.writeFailed(writing, result.error, signal, remote.value.version);
          }
        } else {
          if (remote.error.kind !== 'not-found') return this.writeFailed(writing, remote.error, signal);
          if (retried) break;
        }
        // Retry once for our own write or a missing copy. A create will fail if a copy reappears.
        retried = true;
        result = await put(remote.ok ? remote.value.version : undefined);
      }
      if (!result) return;
      if (!result.ok) return this.writeFailed(writing, result.error, signal);
      await this.o.journal.patch(webId, store.root, boardId, {
        version: result.value.version,
        descriptionUrl: result.value.descriptionUrl,
        contentUrl: result.value.contentUrl,
        writtenHash: content.hash,
        writtenJsonHash: writingJsonHash,
        writingJsonHash: undefined,
        writtenModifiedAt: writing.writing,
        boardName: content.name,
        confirmed: undefined,
        conflictVersion: undefined,
        writing: undefined,
        attempts: 0,
        lastError: undefined,
        nextAttemptAt: undefined,
        updatedAt: this.o.now(),
      });
      this.writeConflicts.delete(boardId);
      this.due.delete(boardId);
      this.states.set(boardId, { kind: 'saved' });
    });
  }

  /** Records the row's copy id on the local board when it does not hold it yet (boards copied before boards carried it). */
  private recordCopyId(board: BoardSnapshot, row: BoardRecord): void {
    if (row.state !== 'active' || row.ownerId !== this.o.account.ownerId || board.podCopyId === row.copyId) return;
    try {
      this.o.boards.recordCopyId?.(board.id, row.copyId);
    } catch {
      // Not recorded: the journal still pairs the board; the next write tries again.
    }
  }

  /**
   * R10-4: the board has no journal row on this pod but records a copy id (its journal was lost, or it
   * was copied from another window whose row is gone). The copy is paired only when the store proves it
   * is this board's: `get(copyId)` answers a document whose JSON carries that copy id (the proof the
   * restore uses). Like a restore, the pairing never claims authorship: the row keeps the validators
   * read now and no `writtenJsonHash`. When the board projects to exactly the pod's JSON it is saved
   * with no request; otherwise the person is asked, as for any copy changed since this computer's last
   * write (Replace pod copy writes conditionally on what was read). A copy id the store does not know
   * gets a first write under the same id; one held by another row here, or a document that does not
   * prove it, gets a new copy (`new`). Any other answer waits: never a second document on a guess.
   */
  private async pairWithPodCopy(board: BoardSnapshot, claimed: string, store: Store, signal: AbortSignal): Promise<BoardRecord | 'new' | 'handled'> {
    const { webId, ownerId } = this.o.account;
    const boardId = board.id;
    return withCopyLock(claimed, async (): Promise<BoardRecord | 'new' | 'handled'> => {
      const rows = await this.o.journal.list(webId, store.root);
      if (rows.some((r) => r.boardId === boardId)) {
        // Another window paired or copied it meanwhile: the next pass reads that row.
        this.dirty.add(boardId);
        return 'handled';
      }
      if (rows.some((r) => r.copyId === claimed)) return 'new';
      let got = await store.docs.get(claimed, signal);
      if (!got.ok && got.error.reason === 'description-pending') {
        const last = got.error.lastProgressAt ?? got.error.startedAt;
        if (last === undefined || this.o.now() - last >= this.o.recoverAfterMs) {
          // A write interrupted before the journal was lost: finish or roll it back, then read again.
          const recovered = await store.docs.recover(claimed, signal);
          got = recovered.ok ? await store.docs.get(claimed, signal) : { ok: false, error: recovered.error };
        }
      }
      const now = this.o.now();
      const base = { webId, storageRoot: store.root, boardId, copyId: claimed, ownerId, state: 'active' as const, attempts: 0, createdAt: now, updatedAt: now };
      if (!got.ok) {
        if (got.error.kind !== 'not-found') {
          this.pairFailed(board, got.error, signal);
          return 'handled';
        }
        const made = await this.o.journal.create({ ...base, firstCopiedAt: now });
        if ('blocked' in made) {
          if (made.blocked === 'damaged') this.states.set(boardId, { kind: 'failed', reason: 'damaged-record' });
          return 'handled';
        }
        if (!made.created) {
          this.dirty.add(boardId);
          return 'handled';
        }
        return made.record;
      }
      const doc = got.value;
      if (doc.content['copyId'] !== claimed) return 'new';
      const content = await this.project(board, store.root, claimed);
      if (!content.ok) {
        this.states.set(boardId, { kind: 'refused', reason: content.reason });
        return 'handled';
      }
      const exact = sameAsPodCopy(content, doc);
      const created = doc.description.dateCreated?.getTime();
      const made = await this.o.journal.create({
        ...base,
        firstCopiedAt: created !== undefined && Number.isSafeInteger(created) && created > 0 && created <= now ? created : now,
        descriptionUrl: doc.descriptionUrl,
        contentUrl: doc.contentUrl,
        version: { ...doc.version },
        // What the pod's version is dated, so an older one put there later is asked about, not taken.
        takenModifiedAt: doc.description.dateModified?.getTime(),
        ...(doc.description.name !== undefined ? { boardName: doc.description.name.slice(0, 200) } : {}),
        ...(exact ? { writtenHash: content.hash } : { lastError: 'conflict', conflictVersion: { ...doc.version } }),
      });
      if ('blocked' in made) {
        if (made.blocked === 'damaged') this.states.set(boardId, { kind: 'failed', reason: 'damaged-record' });
        return 'handled';
      }
      if (!made.created) {
        this.dirty.add(boardId);
        return 'handled';
      }
      if (exact) this.states.set(boardId, { kind: 'saved' });
      else {
        this.writeConflicts.set(boardId, made.record);
        this.states.set(boardId, { kind: 'failed', reason: 'conflict' });
      }
      return 'handled';
    });
  }

  /** A pod answer that stopped a pairing: wait and ask again, as a failed write would; never mint a new copy for it. */
  private pairFailed(board: BoardSnapshot, error: MediaStoreError, signal: AbortSignal): void {
    const boardId = board.id;
    const previous = this.states.get(boardId);
    const attempts = (previous?.kind === 'waiting' ? previous.attempts : 0) + 1;
    if (error.kind === 'exposed') {
      this.pauseForExposure(error);
      this.dirty.add(boardId);
      this.states.set(boardId, { kind: 'waiting', attempts: 0 });
      return;
    }
    if (error.reason === 'description-pending') {
      this.dirty.add(boardId);
      this.due.set(boardId, this.o.now() + this.o.recoverAfterMs);
      this.states.set(boardId, { kind: 'waiting', attempts: 0 });
      return;
    }
    if (error.kind === 'offline' || error.reason === 'aborted' || signal.aborted) {
      this.dirty.add(boardId);
      this.states.set(boardId, { kind: 'waiting', attempts: 0 });
      if (this.pauseAgainUnreached(signal)) return;
      if (!signal.aborted) this.scheduleAgain(boardId, 1);
      return;
    }
    if (unreadablePair(error)) {
      // The document at this copy id cannot be read: the person's retry asks again.
      this.states.set(boardId, { kind: 'failed', reason: 'unreadable' });
      return;
    }
    if (error.kind === 'forbidden') this.store = null;
    if (attempts >= this.o.maxAttempts && !isOutage(error)) {
      this.states.set(boardId, { kind: 'failed', reason: error.kind === 'forbidden' ? 'forbidden' : 'store' });
      return;
    }
    this.scheduleAgain(boardId, attempts);
    this.dirty.add(boardId);
    this.states.set(boardId, { kind: 'waiting', attempts });
    if (!this.store) void this.prepare();
  }

  private async writeFailed(row: BoardRecord, error: MediaStoreError, signal: AbortSignal, conflictVersion?: ProjectVersion): Promise<void> {
    const boardId = row.boardId;
    const settle = (patch: BoardRecordPatch) => this.o.journal.patch(row.webId, row.storageRoot, boardId, { ...patch, updatedAt: this.o.now() });
    if (error.kind === 'exposed') {
      this.pauseForExposure(error);
      this.dirty.add(boardId);
      this.states.set(boardId, { kind: 'waiting', attempts: row.attempts });
      return;
    }
    if (error.kind === 'offline' || error.reason === 'aborted' || signal.aborted) {
      this.dirty.add(boardId);
      this.states.set(boardId, { kind: 'waiting', attempts: row.attempts });
      if (this.pauseAgainUnreached(signal)) return;
      if (!signal.aborted) this.scheduleAgain(boardId, row.attempts + 1);
      return;
    }
    if (error.reason === 'description-invalid') {
      await settle({ lastError: 'unreadable', writtenHash: undefined });
      this.states.set(boardId, { kind: 'failed', reason: 'unreadable' });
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
      const failed = await settle({ lastError: terminal, attempts: row.attempts + 1, confirmed: undefined, conflictVersion });
      if (terminal === 'conflict' && failed) this.writeConflicts.set(boardId, failed);
      this.states.set(boardId, { kind: 'failed', reason: terminal });
      return;
    }
    if (error.kind === 'forbidden') this.store = null; // a refreshed session may help: open the store again
    const attempts = row.attempts + 1;
    const reason: BoardCopyFailure = error.kind === 'forbidden' ? 'forbidden' : 'store';
    if (attempts >= this.o.maxAttempts && !isOutage(error)) {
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

  private async resolveDeleteConflict(boardId: string, copyId: string, choice: 'delete' | 'keep'): Promise<void> {
    const row = this.deletes.get(boardId);
    if (row?.copyId !== copyId || row.lastError !== 'conflict') return;
    const { current } = await this.o.journal.resolveConflict(row, choice);
    if (this.deletes.get(boardId)?.copyId !== copyId) return;
    if (current?.state === 'deleting' && current.ownerId === this.o.account.ownerId) this.deletes.set(boardId, current);
    else this.deletes.delete(boardId);
    this.changed();
  }

  private async deleteCopy(tombstone: BoardRecord, store: Store, signal: AbortSignal): Promise<void> {
    await withCopyLock(tombstone.copyId, async () => {
      let row = await this.o.journal.get(tombstone.webId, store.root, tombstone.boardId);
      if (!row || row.copyId !== tombstone.copyId || row.state !== 'deleting' || row.ownerId !== this.o.account.ownerId) {
        this.deletes.delete(tombstone.boardId);
        return;
      }
      if (row.lastError === 'conflict') {
        this.deletes.set(row.boardId, row);
        return;
      }
      if (row.writing !== undefined) {
        const recovered = await this.recoverRow(row, store, signal);
        if (recovered === 'wait') return this.deleteLater(row, row.attempts);
        if (recovered !== 'ok') return this.deleteLater(row, row.attempts + 1);
        row = (await this.o.journal.get(row.webId, row.storageRoot, row.boardId)) ?? row;
      }
      await this.o.journal.patch(row.webId, row.storageRoot, row.boardId, { writing: this.o.now(), writingJsonHash: undefined });
      const removed = await store.docs.delete(row.copyId, {
        ...(row.confirmed !== 'delete' && row.version ? { ifMatch: row.version } : {}), signal,
      });
      if (removed.ok) {
        await this.o.journal.remove(row.webId, row.storageRoot, row.boardId, row.copyId);
        this.deletes.delete(row.boardId);
        return;
      }
      if (removed.error.kind === 'conflict' && removed.error.reason !== 'description-pending' && removed.error.reason !== 'reentrant') {
        const conflict = await this.o.journal.patch(row.webId, row.storageRoot, row.boardId, {
          writing: undefined, lastError: 'conflict', confirmed: undefined, nextAttemptAt: undefined, updatedAt: this.o.now(),
        });
        if (conflict) this.deletes.set(row.boardId, conflict);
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
      this.liftExposurePause();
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
      // Back online: a check that could not be answered (the pod or the network was down) is asked
      // again. An `exposed` answer is the pod's own and waits for the person.
      if (this.blocked === 'exposure-unknown') this.liftExposurePause();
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
    this.liftExposurePause();
    this.lastGate = gate;
    if (this.store) this.pump();
    else void this.prepare();
    this.changed();
  }

  /**
   * The store refused a write because the pod library is not confirmed private (`exposed`), or
   * could not be checked (`exposure-unknown`). Nothing is written while paused. An unanswered check
   * is often an outage (webview round 10, R10-5: the pod was unreachable, then came back with nothing
   * to tell the copier), so it is asked again by itself, with back-off, as a failed write is: the
   * pause is lifted and the next write runs the store's own check again, which refuses again unless
   * the library is confirmed private. An `exposed` answer waits for the person (Retry, or the asset
   * mirror's Check again).
   */
  private pauseForExposure(error: Pick<MediaStoreError, 'reason'>): void {
    this.blocked = error.reason === 'library-exposed' ? 'exposed' : 'exposure-unknown';
    this.exposureRecheck = false;
    if (this.blocked !== 'exposure-unknown' || !this.running || this.exposureTimer) return;
    this.exposureChecks++;
    this.exposureTimer = setTimeout(() => {
      this.exposureTimer = null;
      if (!this.running || this.blocked !== 'exposure-unknown') return;
      this.blocked = null;
      this.exposureRecheck = true;
      this.changed();
      if (this.store) this.pump();
      else void this.prepare();
    }, backoffDelay(this.exposureChecks, this.o.baseDelayMs, this.o.maxDelayMs, this.o.random));
  }

  /**
   * A write during a re-check of an unconfirmed privacy check could not reach the pod: the check is
   * still unanswered, so the pause returns, with its Retry and the next back-off step. Nothing was
   * written. An abort of the copier's own (sign-out, stop, network gone) is not an answer either way.
   */
  private pauseAgainUnreached(signal: AbortSignal): boolean {
    if (!this.exposureRecheck || signal.aborted) return false;
    this.pauseForExposure({ reason: 'exposure-unknown' });
    this.changed();
    return true;
  }

  /** Lifts the copier's own privacy pause, so the next write asks the store's check again. */
  private liftExposurePause(): void {
    // An unconfirmed check is asked again; until a write answers, the pause is still reported.
    if (this.blocked === 'exposure-unknown') this.exposureRecheck = true;
    this.blocked = null;
    this.exposureChecks = 0;
    if (this.exposureTimer) clearTimeout(this.exposureTimer);
    this.exposureTimer = null;
  }

  /** Stops what is in flight; a new lifecycle signal serves what comes next. */
  private abortInflight(): void {
    this.lifecycle?.abort();
    this.lifecycle = new AbortController();
  }
}

/**
 * Whether the pod description is this board's own write, given the hash of the pod JSON. Its name and
 * members must match the JSON, and either its validator is the last confirmed one (nothing changed it
 * since) or it holds every field ArtCraft writes: the `dateModified` journalled with that JSON, the
 * first-copy `dateCreated` and the board format. `creator` and `additionalType` are not compared: a
 * put leaves them as they are. The store does not report statements outside its model, so a change
 * made only there is caught by the validator alone.
 */
function ownDescription(row: BoardRecord, doc: ProjectDocument, hash: string): boolean {
  if (!matchesBoardDescription(doc.content, doc.description)) return false;
  if (row.version && doc.version.descriptionEtag === row.version.descriptionEtag) return true;
  const { dateCreated, dateModified, schemaVersion } = doc.description;
  const modified = dateModified?.getTime();
  if (modified === undefined || schemaVersion !== BOARD_POD_FORMAT || dateCreated?.getTime() !== row.firstCopiedAt) return false;
  return (hash === row.writingJsonHash && modified === row.writing) || (hash === row.writtenJsonHash && modified === row.writtenModifiedAt);
}

/**
 * An error that passes when the pod recovers: a server error, throttling (429), or a document busy
 * with another write. The store reports a server error and any other refusal without a kind of its
 * own under one reason (`storage`), so those are tried again too, at the slowest pace.
 */
export function isOutage(error: MediaStoreError): boolean {
  return (error.kind === 'failed' && (error.reason === 'storage' || error.reason === 'retries-exhausted'))
    || error.reason === 'description-pending' || error.reason === 'reentrant';
}

function unreadablePair(error: MediaStoreError): boolean {
  return ['description-invalid', 'invalid-input', 'type-mismatch', 'payload-too-large', 'no-validator'].includes(error.reason);
}

/** Both validators equal: the same state of one pod copy. */
export function sameProjectVersion(a: ProjectVersion, b: ProjectVersion): boolean {
  return a.descriptionEtag === b.descriptionEtag && a.contentEtag === b.contentEtag;
}

/** The copy id the local board records, when it has the shape ArtCraft mints. */
function claimedCopyId(board: BoardSnapshot): string | undefined {
  const id = board.podCopyId;
  return typeof id === 'string' && COPY_ID_PATTERN.test(id) ? id : undefined;
}

function ownerOf(board: BoardSnapshot, ownerId: string): 'none' | 'other' | null {
  if (!board.ownerId) return 'none';
  return board.ownerId === ownerId ? null : 'other';
}

/**
 * One write, delete or restore per copy across this app's windows, where the browser has Web Locks.
 * Exported for the restore (`restorePodBoard`), which pairs a board with a copy under the same lock.
 */
export async function withCopyLock<T>(copyId: string, run: () => Promise<T>): Promise<T> {
  const locks = (globalThis as { navigator?: { locks?: { request(name: string, cb: () => Promise<T>): Promise<T> } } }).navigator?.locks;
  if (locks) return locks.request(`artcraft-board-copy:${copyId}`, run);
  // Without Web Locks, still one at a time within this window (two restores of one board at once).
  const previous = localLocks.get(copyId) ?? Promise.resolve();
  const result = previous.then(run, run);
  const settled = result.then(() => undefined, () => undefined);
  localLocks.set(copyId, settled);
  void settled.then(() => {
    if (localLocks.get(copyId) === settled) localLocks.delete(copyId);
  });
  return result;
}

const localLocks = new Map<string, Promise<void>>();
