// AUTHORED-BY Claude Opus 5.6
import { backoffDelay } from './backoff.js';
import type { BoardMirror } from './board-mirror.js';
import type { PodVersionCheck, ReplacedBoard } from './board-restore.js';
import type { PauseReason } from './types.js';

/** What is known of the pod copy of a board since it came on screen. */
export type BoardCheckState =
  /** Not asked yet, or being asked. */
  | 'checking'
  /** The pod held this version when it was last asked. */
  | 'current'
  /** The pod could not be asked, or did not answer; it is asked again. */
  | 'unreached'
  /** The pod answered, but this computer could not safely store the update. */
  | 'local'
  /** The copy is no longer on the pod. */
  | 'gone';

export interface BoardCheckerOptions {
  /** `checkPodVersion` for one board. */
  check(boardId: string, signal: AbortSignal): Promise<PodVersionCheck | { ok: false; reason: string }>;
  boards: Pick<BoardMirror, 'stateOf' | 'summary' | 'subscribe' | 'noteConflict'>;
  /** The pod's newer version took the board's place; `replaced` is what was here. Also called when it did so while this was stopped. */
  onUpdated(name: string, replaced: ReplacedBoard): void;
  /** False while nobody sees the window: nothing is asked then. */
  visible?(): boolean;
  /** A board that was asked about more recently than this is not asked about again. */
  freshMs?: number;
  now?: () => number;
  random?: () => number;
}

/** Pauses in which the pod cannot be read. The others only stop writing. */
const UNREADABLE: ReadonlySet<PauseReason> = new Set(['session', 'offline', 'store-unavailable', 'stopped', 'journal-closed']);

const FRESH_MS = 60_000;
const LATER_MS = 3_000;
const RETRY_MS = 10_000;
const MAX_RETRY_MS = 5 * 60_000;

/**
 * Asks the pod about the board on screen: once when it comes on screen, and again when the person
 * comes back to the window after a while. A board with edits is not asked about: its next save is
 * conditional and finds out by itself. An unanswered question is asked again, with growing waits.
 */
export class BoardChecker {
  private readonly known = new Map<string, { state: Exclude<BoardCheckState, 'checking'>; at: number }>();
  private readonly listeners = new Set<() => void>();
  private readonly unsubscribe: () => void;
  private shown: string | null = null;
  private due = false;
  private tries = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running: AbortController | null = null;
  private stopped = false;

  constructor(private readonly o: BoardCheckerOptions) {
    this.unsubscribe = o.boards.subscribe(() => this.go());
  }

  /** The board on screen, or null. */
  show(boardId: string | null): void {
    if (boardId === this.shown) return;
    this.running?.abort();
    this.running = null;
    this.shown = boardId;
    this.tries = 0;
    this.wait(null);
    this.due = boardId !== null && !this.fresh(boardId);
    this.changed();
    this.go();
  }

  /** The person came back to the window, or the network did. */
  look(): void {
    if (this.shown === null) return;
    if (!this.fresh(this.shown)) this.due = true;
    this.wait(null);
    this.go();
  }

  /** The person asks, or has put a board back that was gone from the pod. */
  again(): void {
    this.due = true;
    this.wait(null);
    // Put back by the person: what was known of the copy no longer holds.
    if (this.shown !== null && this.known.get(this.shown)?.state === 'gone') this.known.delete(this.shown);
    this.go();
  }

  stateOf(boardId: string): BoardCheckState {
    return this.known.get(boardId)?.state ?? (this.shown === boardId && this.unreadable() ? 'unreached' : 'checking');
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  stop(): void {
    this.stopped = true;
    this.unsubscribe();
    this.wait(null);
    this.running?.abort();
    this.listeners.clear();
  }

  private fresh(boardId: string): boolean {
    const known = this.known.get(boardId);
    return known?.state === 'current' && this.now() - known.at < (this.o.freshMs ?? FRESH_MS);
  }

  private unreadable(): boolean {
    const { paused } = this.o.boards.summary();
    return paused !== null && UNREADABLE.has(paused);
  }

  private go(): void {
    const boardId = this.shown;
    if (this.stopped || boardId === null || !this.due || this.running || this.timer) return;
    if (this.o.visible?.() === false || this.unreadable() || this.o.boards.stateOf(boardId)?.kind !== 'saved') return;
    const mine = new AbortController();
    this.running = mine;
    this.changed();
    void this.o.check(boardId, mine.signal)
      .catch((): { ok: false; reason: string } => ({ ok: false, reason: 'failed' }))
      .then(async (result) => {
        // The board was replaced, whoever still listens: the person must hear of it.
        if (result.ok && result.outcome === 'updated') this.o.onUpdated(result.name, result.replaced);
        if (result.ok && result.outcome === 'differs') await this.o.boards.noteConflict(boardId).catch(() => undefined);
        if (this.running !== mine) return;
        this.running = null;
        if (this.stopped) return;
        this.settle(boardId, result);
      });
  }

  private settle(boardId: string, result: PodVersionCheck | { ok: false; reason: string }): void {
    if (result.ok && result.outcome === 'later') {
      // Edits: their save finds out. Otherwise the person is busy, or a save is under way.
      this.wait(Math.min(30_000, LATER_MS * 2 ** this.tries++));
    } else if (result.ok) {
      this.known.set(boardId, { state: result.outcome === 'gone' ? 'gone' : 'current', at: this.now() });
      this.due = false;
      this.tries = 0;
    } else {
      this.known.set(boardId, { state: result.reason === 'local' ? 'local' : 'unreached', at: this.now() });
      this.wait(backoffDelay(++this.tries, RETRY_MS, MAX_RETRY_MS, this.o.random ?? Math.random));
    }
    this.changed();
  }

  private wait(ms: number | null): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = ms === null ? null : setTimeout(() => {
      this.timer = null;
      this.go();
    }, ms);
  }

  private now(): number {
    return (this.o.now ?? Date.now)();
  }

  private changed(): void {
    for (const listener of [...this.listeners]) listener();
  }
}
