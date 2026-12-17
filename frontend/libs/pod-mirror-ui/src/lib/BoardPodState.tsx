// AUTHORED-BY Claude Opus 5.5
import { CloudAlertIcon, CloudCheckIcon, CloudIcon, CloudOffIcon, type LucideIcon } from 'lucide-react';
import { type BoardCopyState, type BoardItemNotCopied, type BoardItemRef, type BoardPodPlan, canvasEntries, type PauseReason, partitionBoardMedia } from '@storyteller/pod-mirror';
import { type RefObject, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { pauseReasonText } from './messages.js';
import { type PodMirrorView, usePodMirrorSummary, usePodMirrorView } from './view.js';

const none = () => () => undefined;
const RECORD_ERROR = 'ArtCraft could not update the local record. Try again.';

/** What the line says when copying to the pod cannot run on this computer. */
export const BOARD_POD_UNAVAILABLE = {
  short: 'Pod copying not running',
  label:
    "Copying to your pod is not running on this computer, so ArtCraft cannot say which of this board's pictures and videos are on your pod. Settings says why.",
};

/**
 * The words for a board's pod state: how many of its pictures and videos are on the pod, and (without
 * a board copier) that the board itself is not. `plan` is `partitionBoardMedia`'s, over the grid and
 * the canvas with each picture once (D4). `paused` is the mirror's pause reason: while paused,
 * nothing is being saved, so pending items say why instead of "waiting".
 */
export function describeBoardPodState(
  plan: BoardPodPlan,
  paused: PauseReason | null = null,
): { short: string; label: string; problem: boolean } {
  const { mediaSaved, mediaTotal } = plan;
  const parts = [`${mediaSaved} of ${mediaTotal} ${mediaTotal === 1 ? 'picture or video' : 'pictures and videos'} on this board's grid and canvas ${mediaSaved === 1 ? 'is' : 'are'} saved to your pod (a picture placed more than once counts once)`];
  if (plan.pending.length > 0) {
    parts.push(paused ? `${plan.pending.length} paused, not yet saved: ${pauseReasonText(paused)}` : `${plan.pending.length} waiting to be saved`);
  }
  if (plan.failed.length > 0) parts.push(`${plan.failed.length} could not be saved (retry from the library)`);
  if (plan.notQueued.length > 0) parts.push(`${plan.notQueued.length} with no pod copy recorded on this computer (if they are in your ArtCraft library, "Copy my existing library" in Settings can copy them)`);
  const count = (reason: BoardItemNotCopied) => plan.notCopied.filter((n) => n.reason === reason).length;
  const notUploaded = count('not-uploaded');
  if (notUploaded > 0) parts.push(`${notUploaded} not uploaded to ArtCraft yet, so not on your pod`);
  const skipped = count('skipped');
  if (skipped > 0) parts.push(`${skipped} not copied (the item in your library says why)`);
  const deleted = count('deleted');
  if (deleted > 0) parts.push(`${deleted} deleted from ArtCraft`);
  const fromPod = plan.fromPod.length + plan.carried.length;
  if (fromPod > 0) parts.push(`${fromPod} came from the pod copy without a picture on this computer`);
  const unusable = count('unusable-record');
  if (unusable > 0) parts.push(`${unusable} with a damaged record on this computer, so not counted as on your pod`);
  const label = `${parts.join('; ')}. ${NOT_COPIED_SENTENCE}`;
  return { short: `Pictures and videos on pod: ${mediaSaved}/${mediaTotal}`, label, problem: plan.failed.length > 0 || unusable > 0 };
}

const NOT_COPIED_SENTENCE = 'The board itself is not copied to your pod yet.';
/**
 * What the pod copy brings back ("Boards on my pod"); pictures and videos stay on the pod. Shown only
 * while the copy is saved. Deleting the board in ArtCraft also deletes its pod copy (D2), so the
 * sentence names the case it covers, losing the board here, and says that deleting is not it.
 */
const NO_READ_BACK =
  'If this computer loses the board, Boards on my pod can bring back its layout, text, links and colours. Deleting the board in ArtCraft also deletes this pod copy.';

/**
 * A waiting board while the copier is paused. When the pause is the copier's own privacy check of
 * the pod library, the line offers Retry, which asks the check again (it still refuses to write
 * unless the library is confirmed private); a check that could not be answered is also asked again
 * by itself (webview round 10, R10-5). Other pauses end on their own or in Settings.
 */
function describeBoardPause(paused: PauseReason, recheckable: boolean) {
  const base = { short: 'Board copy paused', problem: false, saved: false };
  if (recheckable && paused === 'exposure-unknown') {
    return {
      ...base,
      sentence: `Saving this board to your pod is paused: ${pauseReasonText(paused)}. Nothing is saved until it can. ArtCraft checks again by itself; Retry checks now.`,
      action: 'retry' as const,
    };
  }
  if (recheckable && paused === 'exposed') {
    return {
      ...base,
      sentence: `Saving this board to your pod is paused: ${pauseReasonText(paused)}. Nothing is saved until it is private. Make it private, then choose Retry.`,
      action: 'retry' as const,
    };
  }
  return { ...base, sentence: `Saving this board to your pod is paused: ${pauseReasonText(paused)}.`, action: null };
}

/** The action the line offers for a board copy state, if any. */
export type BoardCopyAction = 'retry' | 'replace' | 'assign' | null;

/**
 * The words for the board copy itself (design phase 3, step 2). `paused` is the copier's pause
 * reason. Says only what the copier knows: "saved" means the pod copy matches the board as it is
 * now.
 */
export function describeBoardCopy(
  state: BoardCopyState,
  paused: PauseReason | null,
  recheckable = false,
): { short: string; sentence: string; problem: boolean; saved: boolean; action: BoardCopyAction } {
  switch (state.kind) {
    case 'saved':
      return { short: 'Board on pod', sentence: `This board is copied to your pod. ${NO_READ_BACK}`, problem: false, saved: true, action: null };
    case 'saving':
      return { short: 'Saving board to pod', sentence: 'This board is being saved to your pod.', problem: false, saved: false, action: null };
    case 'waiting':
      if (paused) return describeBoardPause(paused, recheckable);
      return {
        short: 'Board not saved yet',
        sentence: state.attempts > 0 ? 'This board could not be saved to your pod yet; ArtCraft tries again.' : 'This board is waiting to be saved to your pod.',
        problem: false,
        saved: false,
        action: null,
      };
    case 'failed':
      if (state.reason === 'conflict') {
        return {
          short: 'Board not saved to pod',
          sentence: 'The pod copy may have changed. “Replace pod copy” replaces the version ArtCraft checked. If the copy changes again, ArtCraft will ask again.',
          problem: true,
          saved: false,
          action: 'replace',
        };
      }
      if (state.reason === 'damaged-record') {
        return {
          short: 'Board copy record damaged',
          sentence: 'The local record for this board is damaged. ArtCraft cannot update the pod copy or identify it for deletion, so a copy may remain on the pod.',
          problem: true, saved: false, action: null,
        };
      }
      return { short: 'Board not saved to pod', sentence: `This board could not be saved to your pod (${FAILURES[state.reason]}).`, problem: true, saved: false, action: 'retry' };
    case 'refused':
      if (state.reason === 'unrestorable') {
        return {
          short: 'Board not copied to pod',
          sentence: 'This board holds something ArtCraft could not read back from a pod copy, so it is not copied to your pod. It stays on this computer as it is, and a copy already on your pod is not updated. ArtCraft copies a board only within its limits: for example no link with a user name or password in it, no note, caption, name or address longer than ArtCraft copies, and no more than 2,000 items, 50 tags on one item or 64 levels of groups.',
          problem: true,
          saved: false,
          action: null,
        };
      }
      return {
        short: 'Board not copied to pod',
        sentence: 'This board contains an ArtCraft media address or another hosted address ArtCraft excludes from pod copies. Remove the address to copy the board to your pod.',
        problem: true,
        saved: false,
        action: null,
      };
    case 'not-owned':
      return state.owner === 'none'
        ? {
            short: 'Board not copied to pod',
            sentence: 'No ArtCraft account is recorded for this board, so it is not copied to your pod. "Copy to my pod" copies it with your account.',
            problem: false,
            saved: false,
            action: 'assign',
          }
        : { short: 'Board not copied to pod', sentence: 'This board belongs to another ArtCraft account on this computer, so it is not copied to your pod.', problem: false, saved: false, action: null };
  }
}

const FAILURES: Record<Exclude<Extract<BoardCopyState, { kind: 'failed' }>['reason'], 'conflict' | 'damaged-record'>, string> = {
  'too-large': 'it is too large for one board copy',
  invalid: 'ArtCraft could not write it in the pod format',
  forbidden: 'your pod refused the write',
  store: 'it failed several times',
  unreadable: 'ArtCraft could not read the pod copy after an interrupted update',
};

/**
 * A small pod line for a mood board: a button whose visible text is the count and whose
 * explanation shows on hover, focus or press (and is its accessible description). Renders nothing
 * without a connected pod or when the board holds no pictures or videos; says "not running" when
 * copying cannot run here. It is not a live region: counts change on every item saved, and a
 * screen reader user reads the line when they reach it.
 *
 * `items` are the board's grid items and `canvas` its canvas as it is now (the live canvas of the
 * board on screen, the copier's `canvasFor`); the counts cover both (D4).
 */
export function BoardPodState({ items, canvas, boardId }: {
  items: readonly BoardItemRef[];
  canvas?: { nodes: Readonly<Record<string, BoardItemRef>> } | null;
  boardId?: string;
}) {
  const view = usePodMirrorView();
  const summary = usePodMirrorSummary();
  const boards = view && !view.unavailable ? view.boards : undefined;
  // The line's own button: where focus goes when the action button it had is removed.
  const lineButton = useRef<HTMLButtonElement>(null);
  const nodes = useMemo(() => canvasEntries(canvas), [canvas]);
  // A value snapshot of the states these items have, so the line follows the mirror without
  // re-planning on unrelated changes.
  const key = useSyncExternalStore(
    view ? view.subscribe : none,
    () => (view && !view.unavailable ? [...items, ...nodes].map((i) => (i.mediaId ? stateKey(view.stateOf(i.mediaId)) : '')).join('|') : ''),
    () => '',
  );
  const boardKey = useSyncExternalStore(
    boards ? boards.subscribe : none,
    () => {
      if (!boards || !boardId) return '';
      const summary = boards.summary();
      return JSON.stringify([boards.stateOf(boardId) ?? null, summary.paused, summary.recheckable === true]);
    },
    () => '',
  );
  // The pod the copier writes to, so a saved address outside it is counted as the copy writes it.
  const storageRoot = useSyncExternalStore(boards ? boards.subscribe : none, () => boards?.summary().storageRoot, () => undefined);
  const plan = useMemo(
    () => (view && !view.unavailable ? partitionBoardMedia({ grid: items, nodes }, (token) => view.stateOf(token), storageRoot).plan : null),
    [view, items, nodes, key, storageRoot],
  );
  const board = useMemo(() => {
    if (!boardKey) return null;
    const [state, paused, recheckable] = JSON.parse(boardKey) as [BoardCopyState | null, PauseReason | null, boolean];
    return state ? describeBoardCopy(state, paused, recheckable) : null;
  }, [boardKey]);
  if (!view) return null;
  if (view.unavailable) {
    if (![...items, ...nodes].some((i) => MEDIA_KINDS.has(i.kind))) return null;
    return <Explained short={BOARD_POD_UNAVAILABLE.short} label={BOARD_POD_UNAVAILABLE.label} Icon={CloudOffIcon} />;
  }
  const media = plan && plan.mediaTotal > 0 ? describeBoardPodState(plan, summary?.paused ?? null) : null;
  if (!board) {
    if (!media) return null;
    // No board copier here: the line counts the items and says the board itself is not copied.
    return <Explained short={media.short} label={media.label} Icon={media.problem ? CloudAlertIcon : CloudIcon} />;
  }
  const short = media && plan ? `${board.short} \u00b7 pictures and videos ${plan.mediaSaved}/${plan.mediaTotal}` : board.short;
  const label = media ? `${board.sentence} ${media.label.replace(` ${NOT_COPIED_SENTENCE}`, '')}` : board.sentence;
  const problem = board.problem || Boolean(media?.problem);
  // A check mark only when the board and every picture and video on its grid and canvas are on the pod.
  const complete = board.saved && (!plan || plan.mediaSaved === plan.mediaTotal);
  const Icon = problem ? CloudAlertIcon : complete ? CloudCheckIcon : CloudIcon;
  return (
    <span className="flex items-center gap-1">
      <Explained short={short} label={label} Icon={Icon} buttonRef={lineButton} />
      {boards && boardId && (
        <BoardAction key={boardId} action={board.action} boards={boards} boardId={boardId} lineButton={lineButton} />
      )}
    </span>
  );
}

/** A local board has already gone, so its delete conflict belongs outside the active board line. */
export function BoardDeleteConflicts() {
  const boards = usePodMirrorView()?.boards;
  const reasonId = useId();
  const [errorCopyId, setErrorCopyId] = useState<string>();
  useSyncExternalStore(boards?.subscribe ?? none, () => boards?.summary().version ?? 0, () => 0);
  const summary = boards?.summary();
  if (!boards || !summary?.deleteConflicts.length) return null;
  const conflicts = summary.deleteConflicts.map(({ boardId, copyId, name }) => ({
    boardId, copyId, board: name?.trim() ? `“${name}”` : 'a deleted board',
  }));
  const choose = async (boardId: string, copyId: string, choice: 'keep' | 'delete') => {
    setErrorCopyId(undefined);
    try {
      if (choice === 'keep') await boards.keepPodCopy(boardId, copyId);
      else await boards.confirmDelete(boardId, copyId);
    } catch {
      setErrorCopyId(copyId);
    }
  };
  return (
    <div className="max-h-60 max-w-xs overflow-auto rounded-xl border border-ui-divider bg-ui-panel p-2 text-sm text-base-fg">
      <div role="status">
        {summary.paused && <p id={reasonId}>Pod deletion is paused ({pauseReasonText(summary.paused)}).</p>}
        {conflicts.map(({ copyId, board }) => (
          <div key={copyId}>
            <p>The pod copy of {board} may have changed since ArtCraft last wrote it. Choose whether to keep or delete it.</p>
            {errorCopyId === copyId && <p>{RECORD_ERROR}</p>}
          </div>
        ))}
      </div>
      {conflicts.map(({ boardId, copyId, board }) => (
        <div key={copyId}>
          <button
            type="button"
            aria-disabled={summary.paused !== null}
            aria-describedby={summary.paused ? reasonId : undefined}
            className="rounded px-2 py-1 underline focus-visible:outline aria-disabled:cursor-not-allowed"
            onClick={() => { if (!summary.paused) void choose(boardId, copyId, 'delete'); }}
          >
            Delete changed pod copy of {board}
          </button>
          <button
            type="button"
            aria-label={`Keep pod copy of ${board}`}
            className="rounded px-2 py-1 underline focus-visible:outline"
            onClick={() => void choose(boardId, copyId, 'keep')}
          >
            Keep pod copy
          </button>
        </div>
      ))}
    </div>
  );
}

function BoardAction({ action, boards, boardId, lineButton }: {
  action: BoardCopyAction;
  boards: NonNullable<PodMirrorView['boards']>;
  boardId: string;
  lineButton?: RefObject<HTMLButtonElement | null>;
}) {
  // When the action button goes away (the copier took the action up) while it had focus, focus
  // moves to the line's own button rather than falling to the page; otherwise it is left alone.
  // React detaches the ref before it removes the element, so focus can still be read there.
  const refocus = useRef(false);
  const actionButton = useRef<HTMLButtonElement | null>(null);
  const trackAction = useCallback((node: HTMLButtonElement | null) => {
    const previous = actionButton.current;
    actionButton.current = node;
    if (node === null && previous !== null && previous.ownerDocument.activeElement === previous) refocus.current = true;
  }, []);
  useLayoutEffect(() => {
    if (!refocus.current) return;
    refocus.current = false;
    const target = lineButton?.current;
    if (target?.isConnected && target.ownerDocument.activeElement !== target) target.focus();
  });
  // `settled`: the state the requested check ended in, once the board leaves the copier's pass.
  const [recheck, setRecheck] = useState<{ settled?: string }>();
  const [error, setError] = useState<AttemptError>();
  const current = useSyncExternalStore(boards.subscribe, () => copyStateKey(boards.stateOf(boardId)), () => '');
  // An error belongs to the attempt that produced it: it goes when the board moves on.
  if (error && isStale(error, current)) setError(undefined);
  // The check's result stays only while it describes the board as it is.
  if (recheck && !recheck.settled && !TRANSIENT_STATES.has(current)) setRecheck(current ? { settled: current } : undefined);
  if (recheck?.settled && recheck.settled !== current) setRecheck(undefined);
  // Mounted empty before it has anything to say, so screen readers announce the text when it arrives.
  const recheckStatus = <span role="status">{recheck ? recheckText(boards.stateOf(boardId), recheck.settled) : ''}</span>;
  const offered = action === 'assign' ? (boards.assign ? action : null) : action;
  const run = async () => {
    if (!offered) return;
    if (offered === 'assign') return boards.assign?.(boardId);
    setRecheck(undefined);
    setError(undefined);
    const fail = (message: string, survivesWork: boolean) =>
      setError({ action: offered, message, state: copyStateKey(boards.stateOf(boardId)), survivesWork });
    try {
      const result = await boards.retry(boardId, offered);
      if (result === 'conflict-changed') {
        fail('The pod copy changed again. Check it, then choose Replace again.', true);
      } else if (result === 'rechecking') {
        // The copier has already reset the board for a new pass: the next settled state is the result.
        setRecheck({});
      }
    } catch {
      fail(RECORD_ERROR, false);
    }
  };
  // One shape for every state, so the status region is never remounted.
  return (
    <>
      {offered && (
        <button
          ref={trackAction}
          type="button"
          data-testid="board-pod-action"
          onClick={run}
          className="rounded-lg px-2 py-1 text-xs font-medium text-base-fg/80 underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-2"
        >
          {offered === 'assign' ? 'Copy to my pod' : offered === 'replace' ? 'Replace pod copy' : 'Retry'}
        </button>
      )}
      {recheckStatus}
      {offered && error && error.action === offered && <span role="alert">{error.message}</span>}
    </>
  );
}

/**
 * What a requested check of the pod copy says: requested while it runs, then the state it settled
 * in. Worded by that state alone: the copier can settle without a pod request (its record already
 * matches, another window wrote the copy, the board is refused), so it never says the pod was read.
 */
function recheckText(state: BoardCopyState | undefined, settled: string | undefined): string {
  if (!settled || !state) return 'ArtCraft requested another check of the pod copy.';
  if (state.kind === 'saved') return 'ArtCraft has saved this board to your pod.';
  if (state.kind === 'failed' && state.reason === 'conflict') {
    return 'The pod copy still differs from what ArtCraft last wrote. Check it, then choose “Replace pod copy” again.';
  }
  return describeBoardCopy(state, null).sentence;
}

/**
 * An action's error and the board state it was raised in. A local record error is dropped on any
 * change of the board's state. "Changed again" outlives the copier's own pass (waiting, saving) and
 * a return to the same conflict, and is dropped when the board settles anywhere else.
 */
type AttemptError = { action: BoardCopyAction; message: string; state: string; survivesWork: boolean };

function isStale(error: AttemptError, current: string): boolean {
  if (!error.survivesWork) return current !== error.state;
  return current !== error.state && !TRANSIENT_STATES.has(current);
}

const TRANSIENT_STATES = new Set([copyStateKey({ kind: 'saving' }), copyStateKey({ kind: 'waiting', attempts: 0 })]);

/** The board's copy state without its retry count, or '' for a board that is not in the library. */
function copyStateKey(state: BoardCopyState | undefined): string {
  if (!state) return '';
  return state.kind === 'waiting' ? 'waiting' : JSON.stringify(state);
}

const MEDIA_KINDS = new Set(['image', 'video']);

function Explained({ short, label, Icon, buttonRef }: { short: string; label: string; Icon: LucideIcon; buttonRef?: RefObject<HTMLButtonElement | null> }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const wrapper = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!open) return;
    // With focus here, dismiss before board shortcuts run. Hover leaves Escape available to the focused control.
    const dismissOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (wrapper.current?.contains(document.activeElement)) event.stopPropagation();
      setOpen(false);
    };
    document.addEventListener('keydown', dismissOnEscape, true);
    return () => document.removeEventListener('keydown', dismissOnEscape, true);
  }, [open]);

  return (
    <span
      ref={wrapper}
      className="relative flex"
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={(event) => {
        if (!event.currentTarget.contains(document.activeElement)) setOpen(false);
      }}
    >
      <button
        ref={buttonRef}
        type="button"
        data-testid="board-pod-state"
        aria-describedby={id}
        onClick={() => setOpen(true)}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        className="flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium text-base-fg/70 hover:text-base-fg focus-visible:outline focus-visible:outline-2"
      >
        <Icon className="h-3.5 w-3.5" aria-hidden="true" />
        {short}
      </button>
      <span
        id={id}
        role="tooltip"
        data-testid="board-pod-state-explanation"
        data-open={open}
        className={open ? 'absolute right-0 top-full z-50 w-72 pt-2' : 'sr-only'}
      >
        <span className="block rounded-lg border border-ui-divider bg-ui-panel p-2.5 text-xs text-base-fg shadow-lg">
          {label}
        </span>
      </span>
    </span>
  );
}

function stateKey(state: ReturnType<NonNullable<ReturnType<typeof usePodMirrorView>>['stateOf']>): string {
  if (!state) return '-';
  return state.kind === 'saved' ? `s:${state.descriptionUrl}` : state.kind;
}
