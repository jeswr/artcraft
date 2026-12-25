// AUTHORED-BY Claude Opus 5.5
import { type BoardCheckState, type BoardCopyState, type BoardItemNotCopied, type BoardItemRef, type BoardPodPlan, canvasEntries, type KeepBothResult, type PauseReason, partitionBoardMedia } from '@storyteller/pod-mirror';
import { openPodSettings } from '@storyteller/pod-session';
import { ActionReminderModal } from '@storyteller/ui-action-reminder-modal';
import { Tooltip } from '@storyteller/ui-tooltip';
import { CloudAlertIcon, CloudCheckIcon, CloudIcon, CloudOffIcon, CloudUploadIcon, type LucideIcon } from 'lucide-react';
import { type ReactNode, type RefObject, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { type BoardRestoreUnavailable, plainName, restoreFailureText } from './board-text.js';
import { pauseReasonText } from './messages.js';
import { type TakePodVersion, USE_POD_VERSION_TEXT, useTakePodVersion } from './UsePodVersion.js';
import { type PodMirrorView, usePodMirrorSummary, usePodMirrorView } from './view.js';

const none = () => () => undefined;
const RECORD_ERROR = 'ArtCraft could not update its local record. Try again.';

/** What the control says when copying to the pod cannot run on this computer. */
export const BOARD_POD_UNAVAILABLE = {
  short: 'Pod copying is off',
  sentence: 'Copying to your pod is not running on this computer. Settings says why.',
  action: 'Open Settings',
};

const sentenceOf = (reason: PauseReason) => {
  const text = pauseReasonText(reason);
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;
};

/**
 * The words for a board's pictures and videos: `summary` counts them, `notes` says what is different
 * about some of them. `plan` is `partitionBoardMedia`'s, over the grid and the canvas with each
 * picture once (D4). `paused` is the mirror's pause reason: nothing is being saved then, so waiting
 * items say why.
 */
export function describeBoardMedia(plan: BoardPodPlan, paused: PauseReason | null = null): { summary: string; notes: string[]; problem: boolean } {
  const { mediaSaved, mediaTotal } = plan;
  const count = (reason: BoardItemNotCopied) => plan.notCopied.filter((n) => n.reason === reason).length;
  const unusable = count('unusable-record');
  const notes: string[] = [];
  const note = (n: number, text: string) => {
    if (n > 0) notes.push(`${n} ${text}`);
  };
  note(plan.pending.length, paused ? `paused: ${pauseReasonText(paused)}` : 'waiting to be saved');
  note(plan.failed.length, 'could not be saved. Retry from your library.');
  note(plan.notQueued.length, 'with no pod copy recorded on this computer. Settings can copy your library.');
  note(count('not-uploaded'), 'not uploaded to ArtCraft yet');
  note(count('skipped'), 'not copied. Your library says why.');
  note(count('deleted'), 'deleted from ArtCraft');
  note(plan.fromPod.length, 'on your pod but not in your ArtCraft library');
  note(plan.carried.length, 'never saved to your pod');
  note(unusable, 'with a damaged record on this computer');
  const summary = `Pictures and videos on your pod: ${mediaSaved} of ${mediaTotal}`;
  return { summary, notes, problem: plan.failed.length > 0 || unusable > 0 };
}

/** The action offered for a board copy state, if any. */
export type BoardCopyAction = 'retry' | 'replace' | 'assign' | 'check' | 'save-again' | 'settings' | null;

export type BoardCopyTone = 'saved' | 'busy' | 'paused' | 'problem' | 'off';

export interface BoardCopyText {
  /** A few words: the tooltip and the popover's heading. */
  short: string;
  /** What the person needs to know, or '' when the heading says it all. */
  sentence: string;
  /** Rare detail, behind a disclosure. */
  detail?: string;
  tone: BoardCopyTone;
  action: BoardCopyAction;
}

/**
 * The words for the board copy itself (design phase 3, step 2). `paused` is the copier's pause
 * reason; `recheckable` says the pause is the copier's own privacy check, which Retry asks again (it
 * still refuses to write unless the library is confirmed private; webview round 10, R10-5). Says
 * only what the copier knows: "saved" means that the board as it is now was last saved to the pod or
 * opened from it. `check` says whether the pod still holds that version: until it has answered, a
 * board that another computer may have changed is not called saved.
 */
export function describeBoardCopy(state: BoardCopyState, paused: PauseReason | null, recheckable = false, check: BoardCheckState = 'current'): BoardCopyText {
  switch (state.kind) {
    case 'saved':
      if (check === 'gone') {
        return { short: 'Not in your pod any more', sentence: 'This board is still on this computer, but its copy is gone from your pod. It may have been deleted on another computer.', tone: 'problem', action: 'save-again' };
      }
      if (check === 'checking') return { short: 'Checking your pod', sentence: 'ArtCraft is looking whether this board was changed on another computer.', tone: 'busy', action: null };
      if (check === 'local') {
        return {
          short: 'Board update waiting',
          sentence: 'The update could not be saved on this computer. Your board is unchanged. Free some space and check again.',
          tone: 'problem',
          action: 'check',
        };
      }
      if (check === 'unreached') {
        const signedOut = paused === 'session';
        return {
          short: 'Your pod could not be checked',
          sentence: `This version was in your pod when ArtCraft last looked. ${signedOut ? 'You are not signed in to your pod, so' : 'Your pod is not answering, so'} ArtCraft cannot tell whether another computer has changed it since.${signedOut ? '' : ' It keeps trying.'}`,
          tone: 'paused',
          action: signedOut ? 'settings' : 'check',
        };
      }
      return { short: 'Saved to your pod', sentence: 'You can open this board from your pod on another computer.', tone: 'saved', action: null };
    case 'saving':
      return { short: 'Saving to your pod', sentence: '', tone: 'busy', action: null };
    case 'waiting':
      if (paused) {
        const retry = recheckable && (paused === 'exposure-unknown' || paused === 'exposed');
        const next = !retry ? '' : paused === 'exposed' ? " Change that on your pod's website, then choose Retry." : ' ArtCraft keeps checking.';
        return { short: 'Saving paused', sentence: `${sentenceOf(paused)}${next}`, tone: paused === 'exposed' ? 'problem' : 'paused', action: retry ? 'retry' : IN_SETTINGS.has(paused) ? 'settings' : null };
      }
      return state.attempts > 0
        ? { short: 'Not saved yet', sentence: 'The last try failed. ArtCraft tries again by itself.', tone: 'busy', action: null }
        : { short: 'Waiting to save to your pod', sentence: '', tone: 'busy', action: null };
    case 'failed':
      if (state.reason === 'conflict') {
        return {
          short: 'Two versions of this board',
          sentence: 'The one on this computer and the one in your pod are different. Which do you want to keep?',
          tone: 'problem',
          action: 'replace',
        };
      }
      if (state.reason === 'damaged-record') {
        return {
          short: 'Not saved to your pod',
          sentence: "ArtCraft's local record of this board's pod copy is damaged, so it cannot update or delete that copy. A copy may remain on your pod.",
          tone: 'problem',
          action: null,
        };
      }
      return { short: 'Not saved to your pod', sentence: FAILURES[state.reason], tone: 'problem', action: 'retry' };
    case 'refused':
      if (state.reason === 'unrestorable') {
        return {
          short: 'Not saved to your pod',
          sentence: 'This board holds something a pod copy cannot keep. It stays on this computer, and any copy already on your pod is not updated.',
          detail: 'A pod copy holds up to 2,000 items, 50 tags on an item and 64 levels of groups. Very long text, and links with a user name or password in them, cannot be copied.',
          tone: 'problem',
          action: null,
        };
      }
      return {
        short: 'Not saved to your pod',
        sentence: 'Text or a link on this board holds an ArtCraft media address. Remove it to save the board.',
        tone: 'problem',
        action: null,
      };
    case 'not-owned':
      return state.owner === 'none'
        ? { short: 'Not saved to your pod', sentence: 'This board has no ArtCraft account yet.', tone: 'off', action: 'assign' }
        : { short: 'Not saved to your pod', sentence: 'This board belongs to another ArtCraft account.', tone: 'off', action: null };
  }
}

/** Pauses that end with something the person does in Settings, or that Settings explains. */
const IN_SETTINGS: ReadonlySet<PauseReason> = new Set(['session', 'exposed', 'exposure-unknown', 'storage-unsafe', 'storage-refused']);

/** The words for the choice between two versions of a board. */
export const TWO_VERSIONS_TEXT = {
  keepHere: 'Keep this one',
  keepBoth: 'Keep both',
  keepHereTitle: 'Keep the one on this computer?',
  keepHereConsequence: 'The one in your pod will be replaced. You cannot undo this.',
  changedAgain: 'The one in your pod changed again, so it was not replaced. Please choose again.',
  cancel: 'Cancel',
  makingBoth: 'Keeping both…',
  keptBoth: (copy: string) => `This board now shows the one from your pod. The one from this computer is a board of its own: “${plainName(copy)}”.`,
  uploading: 'A picture on this board is still being uploaded to ArtCraft. Try again when that is done.',
} as const;

/** Puts the version here in a board of its own and the pod's version in this one (`keepBothVersions`). */
export type KeepBoth = (boardId: string, signal: AbortSignal) => Promise<KeepBothResult | BoardRestoreUnavailable>;

/** What is known of the pod copy of the board on screen, and how to ask again. */
export interface BoardCheckView {
  state: BoardCheckState;
  again(): void;
}

const FAILURES: Record<Exclude<Extract<BoardCopyState, { kind: 'failed' }>['reason'], 'conflict' | 'damaged-record'>, string> = {
  'too-large': 'This board is too large for one pod copy.',
  invalid: 'ArtCraft could not write this board in its pod format.',
  forbidden: 'Your pod refused the write.',
  store: 'Saving failed several times.',
  unreadable: 'ArtCraft could not read the pod copy after an interrupted save.',
};

const ICONS: Record<BoardCopyTone, LucideIcon> = {
  saved: CloudCheckIcon,
  busy: CloudUploadIcon,
  paused: CloudOffIcon,
  problem: CloudAlertIcon,
  off: CloudOffIcon,
};

/**
 * The pod state of the mood board on screen: one icon whose tooltip says the state in a few words,
 * and a small popover with the detail and the actions. Renders nothing without a connected pod, or
 * when there is nothing to say (no board copier and no pictures). The counts are not a live region:
 * they change on every item saved, and a screen reader user reads them in the popover.
 *
 * `items` are the board's grid items and `canvas` its canvas as it is now (the live canvas of the
 * board on screen, the copier's `canvasFor`); the counts cover both (D4). A board the person deleted
 * whose pod copy may have changed asks its question here too, with or without a board on screen.
 *
 * On a conflict, `takePodVersion` and `keepBoth` offer the pod's version and both, next to "Keep this one".
 */
export function BoardPodState({ items = [], canvas, boardId, takePodVersion, keepBoth, check }: {
  items?: readonly BoardItemRef[];
  canvas?: { nodes: Readonly<Record<string, BoardItemRef>> } | null;
  boardId?: string;
  takePodVersion?: TakePodVersion<{ boardId: string }>;
  keepBoth?: KeepBoth;
  /** Without it, the pod copy is taken to be as this computer left it. */
  check?: BoardCheckView;
}) {
  // The icon button: where focus goes when the action button it had is removed.
  const trigger = useRef<HTMLButtonElement>(null);
  // What "Keep the one in my pod" ended in, for the board it was asked for; gone when the popover closes.
  const [taken, setTaken] = useState<{ boardId: string; failure: string | null } | null>(null);
  const taking = useTakePodVersion<{ boardId: string }>({
    take: takePodVersion,
    onDone: (_, target) => setTaken({ boardId: target.boardId, failure: null }),
    onFailed: (failure, target) => setTaken({ boardId: target.boardId, failure }),
  });
  // The question held the focus and its button is gone with the conflict: focus the line instead.
  const settled = taken !== null && taken.failure === null;
  useEffect(() => {
    if (settled) trigger.current?.focus();
  }, [settled]);
  const [both, setBoth] = useState<{ boardId: string; busy: boolean; done?: string; failure?: string } | null>(null);
  const bothRun = useRef<AbortController | null>(null);
  useEffect(() => () => bothRun.current?.abort(), [boardId]);
  const startBoth = async (id: string) => {
    if (!keepBoth) return;
    bothRun.current?.abort();
    const mine = new AbortController();
    bothRun.current = mine;
    setTaken(null);
    setBoth({ boardId: id, busy: true });
    const result = await keepBoth(id, mine.signal).catch((): BoardRestoreUnavailable => ({ ok: false, reason: 'code' }));
    if (bothRun.current !== mine) return;
    if (result.ok) {
      setBoth({ boardId: id, busy: false, done: TWO_VERSIONS_TEXT.keptBoth(result.copyName) });
      trigger.current?.focus();
    } else setBoth({ boardId: id, busy: false, failure: result.reason === 'uploading' ? TWO_VERSIONS_TEXT.uploading : restoreFailureText(result.reason) });
  };
  const forgetTaken = useCallback(() => {
    setTaken(null);
    setBoth((now) => (now?.busy ? now : null));
  }, []);
  // "Keep this one" asks before anything is replaced.
  const [replacing, setReplacing] = useState<{ boardId: string; go(): void } | null>(null);
  const view = usePodMirrorView();
  const summary = usePodMirrorSummary();
  const boards = view && !view.unavailable ? view.boards : undefined;
  const nodes = useMemo(() => canvasEntries(canvas), [canvas]);
  // A value snapshot of the states these items have, so the control follows the mirror without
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
  useSyncExternalStore(boards ? boards.subscribe : none, () => boards?.summary().version ?? 0, () => 0);
  // The pod the copier writes to, so a saved address outside it is counted as the copy writes it.
  const storageRoot = useSyncExternalStore(boards ? boards.subscribe : none, () => boards?.summary().storageRoot, () => undefined);
  const plan = useMemo(
    () => (view && !view.unavailable ? partitionBoardMedia({ grid: items, nodes }, (token) => view.stateOf(token), storageRoot).plan : null),
    [view, items, nodes, key, storageRoot],
  );
  const board = useMemo(() => {
    if (!boardKey) return null;
    const [state, paused, recheckable] = JSON.parse(boardKey) as [BoardCopyState | null, PauseReason | null, boolean];
    return state ? describeBoardCopy(state, paused, recheckable, check?.state) : null;
  }, [boardKey, check?.state]);
  // The question goes with what it is about: the board left the screen, or the conflict ended.
  const askingReplace = replacing !== null && replacing.boardId === boardId && board?.action === 'replace';
  useEffect(() => {
    if (replacing && !askingReplace) setReplacing(null);
  }, [replacing, askingReplace]);
  // The button that asked may be gone with the conflict: the line gets the focus once the question has closed.
  const asked = useRef(false);
  useEffect(() => {
    if (askingReplace) asked.current = true;
    else if (asked.current) {
      asked.current = false;
      trigger.current?.focus();
    }
  }, [askingReplace]);
  if (!view) return null;
  if (view.unavailable) {
    if (![...items, ...nodes].some((i) => MEDIA_KINDS.has(i.kind))) return null;
    return (
      <Control title={BOARD_POD_UNAVAILABLE.short} Icon={CloudOffIcon} trigger={trigger}>
        <p>{BOARD_POD_UNAVAILABLE.sentence}</p>
        <ActionButton onClick={openPodSettings}>{BOARD_POD_UNAVAILABLE.action}</ActionButton>
      </Control>
    );
  }
  const media = plan && plan.mediaTotal > 0 ? describeBoardMedia(plan, summary?.paused ?? null) : null;
  const conflicts = boards?.summary().deleteConflicts ?? [];
  if (!board && !media && conflicts.length === 0) return null;
  const deleted = conflicts.length > 0;
  const problem = deleted || board?.tone === 'problem' || Boolean(media?.problem);
  // A check mark only when the board and every picture and video on its grid and canvas are on the pod.
  const partial = board?.tone === 'saved' && Boolean(plan && plan.mediaSaved < plan.mediaTotal);
  const Icon = problem ? CloudAlertIcon : !board || partial ? CloudIcon : ICONS[board.tone];
  const title = deleted && board?.tone !== 'problem'
    ? 'Deleted board: pod copy needs a choice'
    : board
      ? partial ? 'Board saved, some pictures are not' : board.short
      : 'Pictures on your pod';
  const outcome = taken && taken.boardId === boardId ? taken : null;
  const keeping = both && both.boardId === boardId ? both : null;
  return (
    <>
    <Control
      title={title}
      Icon={Icon}
      held={taking.asking || askingReplace}
      onClose={forgetTaken}
      attention={problem}
      trigger={trigger}
      announce={[board?.action === 'replace' ? `${board.short}. ${board.sentence}` : '', ...conflicts.map((c) => `The pod copy of ${boardName(c.name)} needs a choice.`)].filter(Boolean).join(' ')}
    >
      {board && board.sentence && <p>{board.sentence}</p>}
      {media && (
        <div>
          <p data-testid="board-pod-media">{media.summary}</p>
          {media.notes.length > 0 && (
            <ul className="mt-1 list-disc pl-4 text-base-fg/70">
              {media.notes.map((line) => <li key={line}>{line}</li>)}
            </ul>
          )}
        </div>
      )}
      {!board && media && <p>The board itself is not copied to your pod.</p>}
      {board?.detail && (
        <details className="text-base-fg/70">
          <summary className="cursor-pointer">What can a pod copy hold?</summary>
          <p className="mt-1">{board.detail}</p>
        </details>
      )}
      {board && boards && boardId && (
        <BoardAction key={boardId} action={board.action} boards={boards} boardId={boardId} lineButton={trigger}
          check={check}
          confirmReplace={(go) => setReplacing({ boardId, go })}
          both={keepBoth ? { busy: keeping?.busy === true, failure: keeping?.failure ?? null, done: keeping?.done ?? null, start: () => void startBoth(boardId) } : undefined}
          podVersion={takePodVersion ? {
            busy: taking.checking,
            failure: outcome?.failure ?? null,
            done: outcome !== null && outcome.failure === null,
            use: () => {
              setTaken(null);
              setBoth(null);
              taking.start({ boardId });
            },
          } : undefined}
        />
      )}
      {boards && deleted && <DeleteConflicts boards={boards} trigger={trigger} />}
    </Control>
    {/* Outside the popover, which closes on a press elsewhere. */}
    {taking.dialog}
    <ActionReminderModal
      isOpen={askingReplace}
      onClose={() => setReplacing(null)}
      title={TWO_VERSIONS_TEXT.keepHereTitle}
      message={<p className="text-sm text-base-fg/70">{TWO_VERSIONS_TEXT.keepHereConsequence}</p>}
      primaryActionText={TWO_VERSIONS_TEXT.keepHere}
      primaryActionIcon={CloudUploadIcon}
      primaryActionBtnClassName="bg-red text-white hover:bg-red/90"
      onPrimaryAction={() => {
        const go = replacing?.go;
        setReplacing(null);
        go?.();
      }}
      secondaryActionText={TWO_VERSIONS_TEXT.cancel}
      onSecondaryAction={() => setReplacing(null)}
    />
    </>
  );
}

const boardName = (name: string | undefined) => (name?.trim() ? `“${name}”` : 'a deleted board');

/** The deleted boards whose pod copy may have changed since ArtCraft wrote it: delete it too, or keep it. */
function DeleteConflicts({ boards, trigger }: { boards: NonNullable<PodMirrorView['boards']>; trigger: RefObject<HTMLButtonElement | null> }) {
  const reasonId = useId();
  const [errorCopyId, setErrorCopyId] = useState<string>();
  const { paused, deleteConflicts } = boards.summary();
  const choose = async (boardId: string, copyId: string, choice: 'keep' | 'delete') => {
    setErrorCopyId(undefined);
    try {
      if (choice === 'keep') await boards.keepPodCopy(boardId, copyId);
      else await boards.confirmDelete(boardId, copyId);
      trigger.current?.focus();
    } catch {
      setErrorCopyId(copyId);
    }
  };
  return (
    <div className="flex max-h-60 flex-col gap-3 overflow-y-auto border-t border-ui-divider pt-2">
      {paused && <p id={reasonId}>Deleting is paused. {sentenceOf(paused)}</p>}
      {deleteConflicts.map(({ boardId, copyId, name }) => (
        <div key={copyId} className="flex flex-col gap-1.5">
          <p>You deleted {boardName(name)}, but its pod copy may have changed since. Delete that copy too?</p>
          {errorCopyId === copyId && <p role="alert">{RECORD_ERROR}</p>}
          <div className="flex gap-2">
            <ActionButton
              aria-label={`Delete pod copy of ${boardName(name)}`}
              aria-disabled={paused !== null}
              aria-describedby={paused ? reasonId : undefined}
              onClick={() => { if (!paused) void choose(boardId, copyId, 'delete'); }}
            >
              Delete pod copy
            </ActionButton>
            <ActionButton aria-label={`Keep pod copy of ${boardName(name)}`} onClick={() => void choose(boardId, copyId, 'keep')}>
              Keep it
            </ActionButton>
          </div>
        </div>
      ))}
    </div>
  );
}

function ActionButton({ children, buttonRef, ...rest }: React.ButtonHTMLAttributes<HTMLButtonElement> & { buttonRef?: React.Ref<HTMLButtonElement> }) {
  return (
    <button
      ref={buttonRef}
      type="button"
      {...rest}
      className="w-fit rounded-lg bg-base-fg/10 px-2.5 py-1.5 text-xs font-medium text-base-fg transition-colors hover:bg-base-fg/20 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
    >
      {children}
    </button>
  );
}

function BoardAction({ action, boards, boardId, lineButton, podVersion, both, check, confirmReplace }: {
  action: BoardCopyAction;
  boards: NonNullable<PodMirrorView['boards']>;
  boardId: string;
  lineButton?: RefObject<HTMLButtonElement | null>;
  /** "Keep the one in my pod", offered on a conflict. */
  podVersion?: { busy: boolean; failure: string | null; done: boolean; use(): void };
  /** "Keep both", offered on a conflict. */
  both?: { busy: boolean; failure: string | null; done: string | null; start(): void };
  check?: BoardCheckView;
  /** Asks the person, and goes on when they agree. */
  confirmReplace(go: () => void): void;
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
  const offered = (action === 'assign' && !boards.assign) || (action === 'save-again' && !boards.saveAgain) || (action === 'check' && !check) ? null : action;
  const busy = podVersion?.busy === true || both?.busy === true;
  // Mounted empty before it has anything to say, so screen readers announce the text when it arrives.
  const recheckStatus = <span role="status" className="empty:hidden">{podVersion?.busy ? USE_POD_VERSION_TEXT.checking : both?.busy ? TWO_VERSIONS_TEXT.makingBoth : !offered && both?.done ? both.done : recheck ? recheckText(boards.stateOf(boardId), recheck.settled) : podVersion?.done && !offered ? USE_POD_VERSION_TEXT.done : ''}</span>;
  const run = async () => {
    if (!offered || busy) return;
    if (offered === 'assign') return boards.assign?.(boardId);
    if (offered === 'settings') return openPodSettings();
    if (offered === 'check') return check?.again();
    setRecheck(undefined);
    setError(undefined);
    const fail = (message: string, survivesWork: boolean) =>
      setError({ action: offered, message, state: copyStateKey(boards.stateOf(boardId)), survivesWork });
    try {
      if (offered === 'save-again') {
        await boards.saveAgain?.(boardId);
        return check?.again();
      }
      const result = await boards.retry(boardId, offered);
      if (result === 'conflict-changed') {
        fail(TWO_VERSIONS_TEXT.changedAgain, true);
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
        <div className="flex flex-wrap gap-2">
          <ActionButton buttonRef={trackAction} data-testid="board-pod-action" aria-disabled={busy || undefined} onClick={() => { if (offered === 'replace' && !busy) confirmReplace(() => void run()); else void run(); }}>
            {ACTION_TEXT[offered]}
          </ActionButton>
          {offered === 'replace' && podVersion && (
            <ActionButton aria-disabled={busy || undefined} onClick={() => { if (!busy) podVersion.use(); }}>
              {USE_POD_VERSION_TEXT.action}
            </ActionButton>
          )}
          {offered === 'replace' && both && (
            <ActionButton aria-disabled={busy || undefined} onClick={() => { if (!busy) both.start(); }}>
              {TWO_VERSIONS_TEXT.keepBoth}
            </ActionButton>
          )}
        </div>
      )}
      {recheckStatus}
      {offered && error && error.action === offered && <span role="alert">{error.message}</span>}
      {offered === 'replace' && (podVersion?.failure || both?.failure) && <span role="alert">{podVersion?.failure ?? both?.failure}</span>}
    </>
  );
}

const ACTION_TEXT: Record<Exclude<BoardCopyAction, null>, string> = {
  retry: 'Retry',
  replace: TWO_VERSIONS_TEXT.keepHere,
  assign: 'Save to my pod',
  check: 'Check now',
  'save-again': 'Save it to my pod again',
  settings: 'Open Settings',
};

/**
 * What a requested check of the pod copy says: requested while it runs, then the state it settled
 * in. Worded by that state alone: the copier can settle without a pod request (its record already
 * matches, another window wrote the copy, the board is refused), so it never says the pod was read.
 */
function recheckText(state: BoardCopyState | undefined, settled: string | undefined): string {
  if (!settled || !state) return 'Checking your pod again.';
  if (state.kind === 'saved') return 'Saved to your pod.';
  if (state.kind === 'failed' && state.reason === 'conflict') {
    return `The one in your pod is still different. Choose “${TWO_VERSIONS_TEXT.keepHere}” to replace it.`;
  }
  const text = describeBoardCopy(state, null);
  return text.sentence || `${text.short}.`;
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

/**
 * The icon button, its tooltip and its popover. The popover is a non-modal dialog directly after the
 * button, so Tab goes from one into the other. Escape and a press elsewhere close it; with focus here,
 * Escape is taken before the board's shortcuts see it. `announce` is spoken without opening anything.
 */
function Control({ title, Icon, attention = false, announce, held = false, onClose, trigger, children }: {
  title: string;
  Icon: LucideIcon;
  attention?: boolean;
  announce?: string;
  /** A question about what the popover shows is open on top of it: it stays, and leaves the keys alone. */
  held?: boolean;
  onClose?: () => void;
  trigger: RefObject<HTMLButtonElement | null>;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const headingId = useId();
  const wrapper = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open || held) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (wrapper.current?.contains(document.activeElement)) {
        event.stopPropagation();
        trigger.current?.focus();
      }
      setOpen(false);
    };
    const onPointerDown = (event: Event) => {
      if (!wrapper.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [open, held, trigger]);

  useEffect(() => {
    if (!open) onClose?.();
  }, [open, onClose]);

  return (
    <div ref={wrapper} className="relative flex">
      <Tooltip content={title} position="bottom" disabled={open} closeOnClick>
        <button
          ref={trigger}
          type="button"
          data-testid="board-pod-state"
          aria-label={title}
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
          className={`flex h-8 w-8 items-center justify-center rounded-xl transition-colors duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary ${attention ? 'text-status-warning hover:opacity-80' : 'text-base-fg/55 hover:text-base-fg'}`}
        >
          <Icon className="h-4 w-4" aria-hidden="true" />
        </button>
      </Tooltip>
      {/* Mounted empty, so a question about a deleted board is announced when it arrives. */}
      <span role="status" className="sr-only">{announce ?? ''}</span>
      {open && (
        <div
          role="dialog"
          aria-labelledby={headingId}
          data-testid="board-pod-detail"
          className="absolute right-0 top-full z-50 mt-2 flex w-72 flex-col gap-2 rounded-xl border border-ui-divider bg-ui-panel p-3 text-xs leading-relaxed text-base-fg shadow-lg"
        >
          <h2 id={headingId} className="text-sm font-semibold">{title}</h2>
          {children}
        </div>
      )}
    </div>
  );
}

function stateKey(state: ReturnType<NonNullable<ReturnType<typeof usePodMirrorView>>['stateOf']>): string {
  if (!state) return '-';
  return state.kind === 'saved' ? `s:${state.descriptionUrl}` : state.kind;
}
