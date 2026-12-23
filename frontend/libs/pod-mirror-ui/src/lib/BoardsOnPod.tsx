// AUTHORED-BY Claude Opus 5.5
import type { PodBoardHandle, PodBoardList, PodBoardRow, RestoreFailure, RestoreResult } from '@storyteller/pod-mirror';
import { Button } from '@storyteller/ui-button';
import { type ReactNode, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';

/**
 * "Open from my pod" (design phase 3, restore): a modal dialog that lists the ArtCraft mood boards on
 * the person's pod and opens one on this computer. The board menu opens it. Nothing is read until
 * then; "Refresh" reads again. Every pod string is shown as React text, never as markup, and nothing
 * here follows, fetches or logs it.
 */

/** Why a read could not run: the session has ended (`sign-in`) or the code that reads could not load (`code`). */
export type BoardRestoreUnavailable = { ok: false; reason: 'sign-in' | 'code' };

/** What the dialog needs from the app. */
export interface BoardRestoreView {
  load(signal?: AbortSignal): Promise<PodBoardList | BoardRestoreUnavailable>;
  restore(handle: PodBoardHandle, signal?: AbortSignal): Promise<RestoreResult | BoardRestoreUnavailable>;
  /** Shows a board of the library. */
  open(boardId: string): void;
  /** False without a signed-in ArtCraft account: the list shows, nothing can be brought back. */
  canRestore: boolean;
  /**
   * Set when there is no pod session and the person can sign in (their click only). `problem`: the
   * session's own sentence when it knows why. The dialog never says that a session ended: at launch
   * with the provider unreachable it did not (webview round 11, R11-2).
   */
  signedOut: { signInAgain(): void; problem?: string | null } | null;
  /** The gallery's sentence for an address this window may not contact yet. */
  blocked: string | null;
  /** The gallery's sentence for an account whose storage is not known. */
  storageUnknown: string | null;
  /**
   * Who the view reads and restores for (the WebID and the ArtCraft user). A restore that completed
   * after its view had gone is shown only to a view for the same account.
   */
  account?: string;
}

export const BOARDS_ON_POD_TEXT = {
  menu: 'Open from my pod…',
  heading: 'Open a board from your pod',
  loading: 'Reading your boards…',
  empty: 'No mood boards on your pod yet.',
  open: 'Open',
  opening: 'Opening…',
  here: 'On this computer',
  deleting: 'Deleted in ArtCraft. Its pod copy is waiting to be removed.',
  otherAccount: 'Saved from another ArtCraft account. Sign in to that account to open it.',
  noAccount: 'Sign in to ArtCraft to open a board.',
  notConnected: 'Sign in to your pod to see your boards.',
  signIn: 'Sign in',
  tryAgain: 'Try again',
  refresh: 'Refresh',
  close: 'Close',
  openBoard: 'Open board',
  dismiss: 'Dismiss',
  how: 'How this works',
  howDetail:
    'An opened board is kept on this computer and on your pod, not in your ArtCraft account. ArtCraft saves your changes to the same pod copy. Links come back as plain text: ArtCraft does not visit them.',
  linksInert: 'Its links are shown as text.',
  list: {
    offline: 'ArtCraft could not reach your pod. Check your connection.',
    forbidden: 'Your pod did not let ArtCraft read your boards.',
    failed: 'ArtCraft could not read your boards.',
    code: 'Part of ArtCraft did not load. Restart ArtCraft and try again.',
  },
  restore: {
    gone: 'This board is no longer on your pod.',
    pending: 'This board is still being saved. Try again in a minute.',
    changed: 'This board changed while ArtCraft was reading it. Try again.',
    format: 'This board needs a different version of ArtCraft.',
    invalid: "This board's pod copy did not pass ArtCraft's checks, so it was not opened.",
    mismatch: "This board's files on your pod do not match each other, so it was not opened. Another app may have changed one of them.",
    'no-copy-id': 'An earlier version of ArtCraft saved this board. Open it once on the computer that saved it, then try again here.',
    cancelled: 'Stopped. Nothing was changed.',
    journal: 'ArtCraft could not update its local record, so the board was not opened. Try again or restart ArtCraft.',
    local: 'ArtCraft could not save the board on this computer. Nothing on your pod was changed.',
    offline: 'ArtCraft could not reach your pod. Check your connection.',
    forbidden: 'Your pod did not let ArtCraft read this board.',
    failed: 'ArtCraft could not read this board.',
  },
} as const;

/**
 * A board name from the pod as the dialog shows it, inside its own sentences and button names: without
 * control characters or bidirectional embeddings, overrides and isolates, which could reorder the
 * words around it (review finding 11). The list's names come from the board's description, which no
 * check has read; a restored board's name has passed the restore checks, which refuse these.
 */
export function plainName(name: string): string {
  const plain = name.replace(/[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g, '');
  return plain.trim() === '' ? 'Untitled board' : plain;
}

const media = (n: number) => (n === 0 ? 'No pictures or videos' : n === 1 ? '1 picture or video' : `${n} pictures and videos`);

/** The sentence for a restore that did not happen. Nothing was changed in any of these cases. */
export function restoreFailureText(reason: RestoreFailure | BoardRestoreUnavailable['reason']): string {
  switch (reason) {
    case 'sign-in':
      return BOARDS_ON_POD_TEXT.notConnected;
    case 'code':
      return BOARDS_ON_POD_TEXT.list.code;
    case 'no-account':
      return BOARDS_ON_POD_TEXT.noAccount;
    case 'deleting':
      return BOARDS_ON_POD_TEXT.deleting;
    case 'other-account':
      return BOARDS_ON_POD_TEXT.otherAccount;
    default:
      return BOARDS_ON_POD_TEXT.restore[reason];
  }
}

/** `n` and the noun, singular for one. */
const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * What differs from the saved board, once it is open; nothing for a board that came back whole.
 * Pictures that are on the pod but not in the ArtCraft library show from the pod.
 */
export function restoredNotes(result: Extract<RestoreResult, { outcome: 'restored' }>): string[] {
  const { report } = result;
  const lines: string[] = [];
  if (report.placeholders > 0) {
    lines.push(`${count(report.placeholders, 'picture or video is', 'pictures and videos are')} shown from your pod. Add ${report.placeholders === 1 ? 'it' : 'them'} to your ArtCraft library to use ${report.placeholders === 1 ? 'it' : 'them'} in ArtCraft.`);
  }
  if (report.neverSaved > 0) {
    lines.push(`${count(report.neverSaved, 'picture or video was', 'pictures and videos were')} never saved to your pod, so only ${report.neverSaved === 1 ? 'its place is' : 'their places are'} left.`);
  }
  if (report.links > 0) lines.push(BOARDS_ON_POD_TEXT.linksInert);
  return lines;
}

type ListState =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'failed'; reason: 'offline' | 'forbidden' | 'failed' | 'code' | 'sign-in' }
  | { kind: 'listed'; list: Extract<PodBoardList, { ok: true }> };

type Outcome =
  | { kind: 'working'; name: string }
  /** `open`: the board is on screen; otherwise the notice offers to open it. */
  | { kind: 'done'; name: string; notes: string[]; boardId: string; open: boolean }
  | { kind: 'failed'; message: string };

type Done = Extract<Outcome, { kind: 'done' }>;

/**
 * A restore that completed after the view that started it had gone (review finding 4): the next
 * `BoardsOnPod` to mount shows it. Past the point of no return a restore always completes, so its
 * outcome must reach the person.
 */
let unannounced: { account: string | undefined; done: Done } | null = null;

/**
 * The dialog and the notice that follows it. Render it only while a pod is connected or can be signed
 * in to. `open` is the board menu's: focus goes back to whatever had it when the dialog opened. An
 * opened board goes on screen and closes the dialog. Closing the dialog stops a restore that has not
 * yet reached its point of no return (nothing changes); one that completes after that does not take
 * over the screen: a notice offers "Open board".
 */
export function BoardsOnPod({ view, open, onOpenChange }: { view: BoardRestoreView; open: boolean; onOpenChange(open: boolean): void }) {
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [notice, setNotice] = useState(false);
  const returnFocus = useRef<HTMLElement | null>(null);
  const isOpen = useRef(false);
  isOpen.current = open;
  useLayoutEffect(() => {
    // Before the dialog's own effect moves focus to its heading (a child's layout effects run first,
    // so the heading is focused in a passive effect).
    if (open) {
      returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setNotice(false);
    }
  }, [open]);
  const mounted = useRef(false);
  const restoring = useRef<AbortController | null>(null);

  useEffect(() => {
    mounted.current = true;
    // Kept for the account it was made for only: another account's view drops it unseen
    // (delta review 4). The board itself is in this computer's library either way.
    if (unannounced && unannounced.account === view.account) {
      setOutcome(unannounced.done);
      setNotice(true);
    }
    unannounced = null;
    return () => {
      mounted.current = false;
      restoring.current?.abort();
    };
  }, []);

  const close = useCallback(() => {
    restoring.current?.abort();
    onOpenChange(false);
    // A result read in the dialog is not repeated; one still on its way is shown in the notice.
    setOutcome((current) => (current?.kind === 'working' ? current : null));
    // Focus goes back to the control that opened the dialog.
    queueMicrotask(() => returnFocus.current?.focus());
  }, [onOpenChange]);

  const bringBack = useCallback(async (row: PodBoardRow) => {
    restoring.current?.abort();
    const controller = new AbortController();
    restoring.current = controller;
    setNotice(false);
    setOutcome({ kind: 'working', name: plainName(row.name) });
    const result = await view.restore(row.handle, controller.signal).catch((): BoardRestoreUnavailable => ({ ok: false, reason: 'code' }));
    if (restoring.current === controller) restoring.current = null;
    if (!result.ok) {
      // Every failure leaves the library as it was: say why only while the dialog is open.
      if (!mounted.current) return;
      setOutcome(isOpen.current ? { kind: 'failed', message: restoreFailureText(result.reason) } : null);
      return;
    }
    const show = mounted.current && isOpen.current;
    const done: Done = {
      kind: 'done',
      name: plainName(result.name),
      notes: result.outcome === 'restored' ? restoredNotes(result) : [],
      boardId: result.boardId,
      open: show,
    };
    if (!mounted.current) {
      if (result.outcome === 'restored') unannounced = { account: view.account, done };
      return;
    }
    if (show) {
      view.open(result.boardId);
      close();
    }
    if (show || result.outcome === 'restored') {
      setOutcome(done);
      setNotice(true);
    } else setOutcome(null);
  }, [view, close]);

  const openBoard = useCallback((boardId: string) => {
    view.open(boardId);
    setNotice(false);
    setOutcome(null);
  }, [view]);

  const dismiss = useCallback(() => {
    setNotice(false);
    // The pressed button goes with the notice: focus moves to the control the notice belongs to.
    queueMicrotask(() => returnFocus.current?.focus());
  }, []);

  const shown = notice && !open && outcome?.kind === 'done' ? outcome : null;
  // A board that came back whole needs no card: it is on screen. Screen readers still hear it.
  const card = shown !== null && (!shown.open || shown.notes.length > 0);
  return (
    <>
      {open && (
        <BoardsOnPodDialog
          view={view}
          onClose={close}
          outcome={outcome}
          onBringBack={bringBack}
          onOpenBoard={(boardId) => {
            openBoard(boardId);
            close();
          }}
        />
      )}
      <div className={card ? 'fixed bottom-4 right-4 z-50 flex max-w-sm flex-col gap-2 rounded-xl border border-ui-divider bg-ui-panel p-3 text-sm text-base-fg shadow-lg' : 'sr-only'}>
        {/* Mounted empty, so screen readers announce what is put in it. Only the sentences are in the
            status region; the buttons sit beside it. */}
        <div role="status" className="flex flex-col gap-1">
          {shown && <p className="font-medium">{shown.open ? `“${shown.name}” is open.` : `“${shown.name}” is on this computer.`}</p>}
          {shown?.notes.map((line) => <p key={line}>{line}</p>)}
        </div>
        {shown && card && (
          <div className="flex justify-end gap-2">
            {!shown.open && (
              <Button variant="primary" onClick={() => openBoard(shown.boardId)}>
                {BOARDS_ON_POD_TEXT.openBoard}
              </Button>
            )}
            <Button variant="secondary" onClick={dismiss}>
              {BOARDS_ON_POD_TEXT.dismiss}
            </Button>
          </div>
        )}
      </div>
    </>
  );
}

function BoardsOnPodDialog({ view, onClose, outcome, onBringBack, onOpenBoard }: {
  view: BoardRestoreView;
  onClose(): void;
  outcome: Outcome | null;
  onBringBack(row: PodBoardRow): void;
  onOpenBoard(boardId: string): void;
}) {
  const headingId = useId();
  const dialog = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const [list, setList] = useState<ListState>({ kind: 'idle' });
  const life = useRef<AbortController>(new AbortController());
  const reads = !view.signedOut && !view.storageUnknown;

  const load = useCallback(async () => {
    setList({ kind: 'loading' });
    const result = await view.load(life.current.signal).catch((): BoardRestoreUnavailable => ({ ok: false, reason: 'code' }));
    if (life.current.signal.aborted) return;
    setList(result.ok ? { kind: 'listed', list: result } : { kind: 'failed', reason: result.reason });
  }, [view]);

  useEffect(() => {
    heading.current?.focus();
    const controller = life.current;
    return () => controller.abort();
  }, []);

  const latestLoad = useRef(load);
  latestLoad.current = load;
  useEffect(() => {
    // Read on open, and again whenever reading becomes possible (signing in again while the dialog
    // is open); "Refresh" reads again.
    if (reads) void latestLoad.current();
  }, [reads]);

  useEffect(() => {
    // Escape closes the dialog before board shortcuts see it; Tab stays inside the dialog.
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key !== 'Tab' || !dialog.current) return;
      const focusable = Array.from(dialog.current.querySelectorAll<HTMLElement>('button:not([disabled]), summary'));
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (!first || !last) {
        event.preventDefault();
        return;
      }
      const active = document.activeElement;
      if (event.shiftKey && (active === first || active === heading.current || !dialog.current.contains(active))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (active === last || !dialog.current.contains(active))) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  // A restore that failed moves focus to the reason; one that worked closes the dialog.
  const failure = useRef<HTMLParagraphElement>(null);
  const awaiting = useRef(false);
  const bringBack = (row: PodBoardRow) => {
    awaiting.current = true;
    onBringBack(row);
  };
  useEffect(() => {
    if (!awaiting.current || outcome?.kind !== 'failed') return;
    awaiting.current = false;
    failure.current?.focus();
  }, [outcome]);

  const working = outcome?.kind === 'working';
  const [started, setStarted] = useState<PodBoardHandle | null>(null);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
      <div
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby={headingId}
        className="flex max-h-[80vh] w-[30rem] max-w-[90vw] flex-col gap-3 rounded-xl border border-ui-divider bg-ui-panel p-4 text-sm text-base-fg shadow-lg"
      >
        <h2 id={headingId} ref={heading} tabIndex={-1} className="text-base font-semibold focus:outline-none">
          {BOARDS_ON_POD_TEXT.heading}
        </h2>
        {view.signedOut && (
          <Action label={BOARDS_ON_POD_TEXT.signIn} onPress={() => view.signedOut?.signInAgain()}>
            <p>{view.signedOut.problem ? `${view.signedOut.problem} ` : ''}{BOARDS_ON_POD_TEXT.notConnected}</p>
          </Action>
        )}
        {view.storageUnknown && <p>{view.storageUnknown}</p>}
        {view.blocked && <p role="alert">{view.blocked}</p>}
        {reads && !view.canRestore && <p>{BOARDS_ON_POD_TEXT.noAccount}</p>}
        {list.kind === 'loading' && <p role="status" className="text-base-fg/70">{BOARDS_ON_POD_TEXT.loading}</p>}
        {list.kind === 'failed' && (
          <Action
            label={BOARDS_ON_POD_TEXT.tryAgain}
            onPress={list.reason === 'code' || list.reason === 'sign-in' ? undefined : () => void load()}
          >
            <p role="alert">{list.reason === 'sign-in' ? BOARDS_ON_POD_TEXT.notConnected : BOARDS_ON_POD_TEXT.list[list.reason]}</p>
          </Action>
        )}
        {list.kind === 'listed' && list.list.rows.length === 0 && <p className="text-base-fg/70">{BOARDS_ON_POD_TEXT.empty}</p>}
        {list.kind === 'listed' && list.list.rows.length > 0 && (
          <ul className="-mx-1 flex min-h-0 flex-col gap-1 overflow-y-auto px-1">
            {list.list.rows.map((row, index) => (
              <BoardRow
                key={index}
                row={row}
                canRestore={view.canRestore}
                working={working}
                opening={working && started === row.handle}
                onBringBack={() => {
                  setStarted(row.handle);
                  bringBack(row);
                }}
                onOpen={onOpenBoard}
              />
            ))}
          </ul>
        )}
        {list.kind === 'listed' && <Counts list={list.list} />}
        {/* Mounted empty, so screen readers announce what is put in it. */}
        <div aria-live="polite" className="sr-only">
          {outcome?.kind === 'working' && <p>{`Opening “${outcome.name}”…`}</p>}
        </div>
        {outcome?.kind === 'failed' && (
          <p ref={failure} role="alert" tabIndex={-1} className="focus:outline-none">
            {outcome.message}
          </p>
        )}
        <details className="text-xs text-base-fg/70">
          <summary className="w-fit cursor-pointer rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-primary">{BOARDS_ON_POD_TEXT.how}</summary>
          <p className="mt-1">{BOARDS_ON_POD_TEXT.howDetail}</p>
        </details>
        <div className="flex justify-end gap-2">
          {reads && (
            <Button variant="ghost" disabled={list.kind === 'loading' || working} onClick={() => void load()}>
              {BOARDS_ON_POD_TEXT.refresh}
            </Button>
          )}
          <Button variant="secondary" onClick={onClose}>
            {BOARDS_ON_POD_TEXT.close}
          </Button>
        </div>
      </div>
    </div>
  );
}

/** A sentence and the one thing to do about it. */
function Action({ children, label, onPress }: { children: ReactNode; label: string; onPress?: () => void }) {
  return (
    <div className="flex items-center justify-between gap-3">
      {children}
      {onPress && <Button variant="primary" className="shrink-0" onClick={onPress}>{label}</Button>}
    </div>
  );
}

function BoardRow({ row, canRestore, working, opening, onBringBack, onOpen }: {
  row: PodBoardRow;
  canRestore: boolean;
  working: boolean;
  opening: boolean;
  onBringBack(): void;
  onOpen(boardId: string): void;
}) {
  const name = plainName(row.name);
  const hereId = row.state === 'here' ? row.boardId : undefined;
  const blocked = row.state === 'deleting' ? BOARDS_ON_POD_TEXT.deleting : row.state === 'other-account' ? BOARDS_ON_POD_TEXT.otherAccount : null;
  const about = [row.savedAt && `Saved ${row.savedAt.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}`, media(row.media), hereId !== undefined && BOARDS_ON_POD_TEXT.here];
  return (
    <li className="flex items-center gap-3 rounded-lg px-2 py-2 hover:bg-base-fg/5">
      <div className="min-w-0 flex-1">
        <p className="truncate font-medium" title={name}>{name}</p>
        <p className="text-xs text-base-fg/60">{about.filter(Boolean).join(' · ')}</p>
        {blocked && <p className="text-xs text-base-fg/60">{blocked}</p>}
      </div>
      {!blocked && (hereId !== undefined || canRestore) && (
        // aria-disabled, not disabled, while a restore runs: a disabled button loses focus to the page.
        <Button
          variant="secondary"
          aria-label={`${BOARDS_ON_POD_TEXT.open} ${name}`}
          aria-disabled={working}
          className="shrink-0 aria-disabled:opacity-50"
          onClick={() => {
            if (working) return;
            if (hereId !== undefined) onOpen(hereId);
            else onBringBack();
          }}
        >
          {opening ? BOARDS_ON_POD_TEXT.opening : BOARDS_ON_POD_TEXT.open}
        </Button>
      )}
    </li>
  );
}

function Counts({ list }: { list: Extract<PodBoardList, { ok: true }> }) {
  const lines: string[] = [];
  if (list.pending > 0) lines.push(`${count(list.pending, 'board is', 'boards are')} still being saved. Refresh in a minute.`);
  if (list.unreadable > 0) lines.push(`${count(list.unreadable, 'board', 'boards')} could not be read.`);
  if (list.more > 0) lines.push(`Showing the 200 most recent boards; ${list.more} more ${list.more === 1 ? 'is' : 'are'} not shown.`);
  if (lines.length === 0) return null;
  return (
    <div className="text-xs text-base-fg/60">
      {lines.map((line) => <p key={line}>{line}</p>)}
    </div>
  );
}
