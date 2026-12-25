// AUTHORED-BY Claude Opus 5.5
import type { PodBoardHandle, PodBoardList, PodBoardRow, RestoreReport, RestoreResult } from '@storyteller/pod-mirror';
import { openPodSettings } from '@storyteller/pod-session';
import { Button } from '@storyteller/ui-button';
import { type ReactNode, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { BOARDS_ON_POD_TEXT, type BoardRestoreUnavailable, plainName, listFailureText, restoreFailureText } from './board-text.js';
import { type PodNotConnected, pressStep, stepOf } from './not-connected.js';
import { type PodVersionTaken, type TakePodVersion, USE_POD_VERSION_TEXT, useTakePodVersion } from './UsePodVersion.js';

/**
 * "Open from my pod" (design phase 3, restore): a modal dialog that lists the ArtCraft mood boards on
 * the person's pod and opens one on this computer. The board menu opens it. Nothing is read until
 * then; "Refresh" reads again. Every pod string is shown as React text, never as markup, and nothing
 * here follows, fetches or logs it.
 */

export { BOARDS_ON_POD_TEXT, type BoardRestoreUnavailable, plainName, restoreFailureText };

/** What the dialog needs from the app. */
export interface BoardRestoreView {
  load(signal?: AbortSignal): Promise<PodBoardList | BoardRestoreUnavailable>;
  restore(handle: PodBoardHandle, signal?: AbortSignal): Promise<RestoreResult | BoardRestoreUnavailable>;
  /** Puts the pod's version over the board that is already here; asks first when edits would be lost. */
  takePodVersion: TakePodVersion<{ handle: PodBoardHandle }>;
  /** Shows a board of the library. */
  open(boardId: string): void;
  /** False without a signed-in ArtCraft account: the list shows, nothing can be brought back. */
  canRestore: boolean;
  /**
   * Set when there is no pod session and the person can sign in (their click only). `problem`: the
   * session's own sentence when it knows why. The dialog never says that a session ended: at launch
   * with the provider unreachable it did not (webview round 11, R11-2).
   */
  signedOut: { signInAgain(): void; problem?: string | null; /** Leads to typing another address, where the one that was tried may be wrong. */ anotherAddress?: (() => void) | null } | null;
  /** Set when no pod is connected: how to connect one, that it is on its way, or where its sign-in stands. */
  notConnected?: PodNotConnected | null;
  /** Offers to add the pictures of a board that is on screen to the ArtCraft library, where that can be done. */
  addToLibrary?: ((boardId: string) => void) | null;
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

const media = (n: number) => (n === 0 ? 'No pictures or videos' : n === 1 ? '1 picture or video' : `${n} pictures and videos`);

/** `n` and the noun, singular for one. */
const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * What differs from the saved board, once it is open; nothing for a board that came back whole.
 * Pictures that are on the pod but not in the ArtCraft library show from the pod.
 */
export function restoredNotes(result: { report: RestoreReport }): string[] {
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
  | { kind: 'done'; name: string; notes: string[]; boardId: string; open: boolean; addable: boolean }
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

  // What a board that came from the pod leads to: on screen while the dialog is open, else a notice.
  const arrived = useRef<(result: Extract<RestoreResult, { ok: true }> | PodVersionTaken) => void>(() => undefined);
  const taking = useTakePodVersion<{ handle: PodBoardHandle }>({
    take: view.takePodVersion,
    onDone: (result) => arrived.current(result),
    onFailed: (message) => setOutcome(isOpen.current ? { kind: 'failed', message } : null),
  });
  const { cancel: cancelTaking } = taking;

  const close = useCallback(() => {
    restoring.current?.abort();
    cancelTaking();
    onOpenChange(false);
    // A result read in the dialog is not repeated; one still on its way is shown in the notice.
    setOutcome((current) => (current?.kind === 'working' ? current : null));
    // Focus goes back to the control that opened the dialog.
    queueMicrotask(() => returnFocus.current?.focus());
  }, [onOpenChange, cancelTaking]);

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
    arrived.current(result);
  }, [view]);

  arrived.current = (result) => {
    const cameBack = result.outcome !== 'here';
    const show = mounted.current && isOpen.current;
    const done: Done = {
      kind: 'done',
      name: plainName(result.name),
      notes: result.outcome === 'here' ? [] : restoredNotes(result),
      boardId: result.boardId,
      open: show,
      addable: result.outcome !== 'here' && result.report.placeholders > 0,
    };
    if (!mounted.current) {
      if (cameBack) unannounced = { account: view.account, done };
      return;
    }
    if (show) {
      view.open(result.boardId);
      close();
    }
    if (show || cameBack) {
      setOutcome(done);
      setNotice(true);
    } else setOutcome(null);
  };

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

  const addPictures = (boardId: string) => {
    openBoard(boardId);
    // The button that is pressed goes with the notice; the dialog that follows returns focus here.
    returnFocus.current?.focus();
    view.addToLibrary?.(boardId);
  };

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
          onTakePodVersion={(row) => {
            setNotice(false);
            setOutcome(null);
            taking.start({ handle: row.handle });
          }}
          reading={taking.checking}
          asking={taking.asking}
          onOpenBoard={(boardId) => {
            openBoard(boardId);
            close();
          }}
        />
      )}
      {taking.dialog}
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
              <Button variant="primary" className="border border-ui-divider" onClick={() => openBoard(shown.boardId)}>
                {BOARDS_ON_POD_TEXT.openBoard}
              </Button>
            )}
            {shown.addable && view.addToLibrary && (
              <Button variant={shown.open ? 'primary' : 'secondary'} onClick={() => addPictures(shown.boardId)}>
                {BOARDS_ON_POD_TEXT.addToLibrary}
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

function BoardsOnPodDialog({ view, onClose, outcome, onBringBack, onTakePodVersion, reading, asking, onOpenBoard }: {
  view: BoardRestoreView;
  onClose(): void;
  outcome: Outcome | null;
  onBringBack(row: PodBoardRow): void;
  onTakePodVersion(row: PodBoardRow): void;
  /** The pod's version of a board that is here is being read the pod. */
  reading: boolean;
  /** Its question is open on top of this dialog and has the keyboard. */
  asking: boolean;
  onOpenBoard(boardId: string): void;
}) {
  const headingId = useId();
  const dialog = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const [list, setList] = useState<ListState>({ kind: 'idle' });
  const life = useRef<AbortController>(new AbortController());
  const { notConnected = null } = view;
  const step = stepOf(notConnected, BOARDS_ON_POD_TEXT.connect.waiting);
  const stepText = useRef<HTMLParagraphElement>(null);
  const anotherAddress = view.signedOut?.anotherAddress;
  // Closed first: the dialog would keep Tab and Escape from what opens on top of it.
  const leaveFor = (next: () => void) => {
    onClose();
    next();
  };
  const reads = !view.signedOut && !view.storageUnknown && !notConnected;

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
    if (asking) return undefined;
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
  }, [onClose, asking]);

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

  const working = outcome?.kind === 'working' || reading;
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
          <Action
            label={BOARDS_ON_POD_TEXT.signIn}
            onPress={() => view.signedOut?.signInAgain()}
            other={anotherAddress && { label: BOARDS_ON_POD_TEXT.anotherAddress, press: () => leaveFor(anotherAddress) }}
          >
            <p>{view.signedOut.problem ? `${view.signedOut.problem} ` : ''}{BOARDS_ON_POD_TEXT.notConnected}</p>
          </Action>
        )}
        {step && (
          <Action label={step.action?.label ?? ''} onPress={step.action && (() => pressStep(step.action, leaveFor, stepText.current))}>
            <p ref={stepText} role="status" tabIndex={-1} className="min-w-0 break-words focus:outline-none">{step.status}</p>
          </Action>
        )}
        {notConnected && notConnected !== 'connecting' && 'connect' in notConnected && (
          <Action
            label={BOARDS_ON_POD_TEXT.connect.action}
            onPress={() => leaveFor(notConnected.connect)}
          >
            <p>{BOARDS_ON_POD_TEXT.connect.text}</p>
          </Action>
        )}
        {view.storageUnknown && <Action label={BOARDS_ON_POD_TEXT.openSettings} onPress={() => leaveFor(openPodSettings)}><p>{view.storageUnknown}</p></Action>}
        {view.blocked && <Action label={BOARDS_ON_POD_TEXT.openSettings} onPress={() => leaveFor(openPodSettings)}><p role="alert">{view.blocked}</p></Action>}
        {reads && !view.canRestore && <p>{BOARDS_ON_POD_TEXT.noAccount}</p>}
        {list.kind === 'loading' && <p role="status" className="text-base-fg/70">{BOARDS_ON_POD_TEXT.loading}</p>}
        {list.kind === 'failed' && (
          <Action
            label={BOARDS_ON_POD_TEXT.tryAgain}
            onPress={list.reason === 'code' || list.reason === 'sign-in' ? undefined : () => void load()}
          >
            <p role="alert">{listFailureText(list.reason)}</p>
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
                onTakePodVersion={() => {
                  setStarted(row.handle);
                  awaiting.current = true;
                  onTakePodVersion(row);
                }}
                onOpen={onOpenBoard}
              />
            ))}
          </ul>
        )}
        {list.kind === 'listed' && <Counts list={list.list} />}
        {/* Mounted empty, so screen readers announce what is put in it. */}
        <div aria-live="polite" className="sr-only">
          {reading && <p>{USE_POD_VERSION_TEXT.checking}</p>}
          {outcome?.kind === 'working' && <p>{`Opening “${outcome.name}”…`}</p>}
        </div>
        {outcome?.kind === 'failed' && (
          <p ref={failure} role="alert" tabIndex={-1} className="focus:outline-none">
            {outcome.message}
          </p>
        )}
        {!notConnected && <details className="text-xs text-base-fg/70">
          <summary className="w-fit cursor-pointer rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-primary">{BOARDS_ON_POD_TEXT.how}</summary>
          <p className="mt-1">{BOARDS_ON_POD_TEXT.howDetail}</p>
        </details>}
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

/** A sentence and what to do about it. */
function Action({ children, label, onPress, other }: { children: ReactNode; label: string; onPress?: (() => void) | null; other?: { label: string; press(): void } | null }) {
  return (
    <div className="flex items-center justify-between gap-3">
      {children}
      <div className="flex shrink-0 flex-col items-end gap-2">
        {onPress && <Button variant="primary" className="border border-ui-divider" onClick={onPress}>{label}</Button>}
        {other && <Button variant="secondary" onClick={other.press}>{other.label}</Button>}
      </div>
    </div>
  );
}

function BoardRow({ row, canRestore, working, opening, onBringBack, onTakePodVersion, onOpen }: {
  row: PodBoardRow;
  canRestore: boolean;
  working: boolean;
  opening: boolean;
  onBringBack(): void;
  onTakePodVersion(): void;
  onOpen(boardId: string): void;
}) {
  const name = plainName(row.name);
  const hereId = row.state === 'here' ? row.boardId : undefined;
  // The board here is not the one on the pod: say so, and never open it as if it were.
  const changed = hereId !== undefined && row.changed === true;
  const take = changed && canRestore;
  const blocked = row.state === 'deleting' ? BOARDS_ON_POD_TEXT.deleting : row.state === 'other-account' ? BOARDS_ON_POD_TEXT.otherAccount : null;
  const about = [row.savedAt && `Saved ${row.savedAt.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}`, media(row.media), hereId !== undefined && BOARDS_ON_POD_TEXT.here, changed && USE_POD_VERSION_TEXT.changed];
  const openText = changed ? USE_POD_VERSION_TEXT.openLocal : BOARDS_ON_POD_TEXT.open;
  return (
    <li className="flex flex-wrap items-center gap-3 rounded-lg px-2 py-2 hover:bg-base-fg/5">
      <div className="min-w-0 flex-1">
        <p className="truncate font-medium" title={name}>{name}</p>
        <p className="text-xs text-base-fg/60">{about.filter(Boolean).join(' · ')}</p>
        {blocked && <p className="text-xs text-base-fg/60">{blocked}</p>}
      </div>
      {take && (
        <Button
          variant="primary"
          aria-label={`${USE_POD_VERSION_TEXT.openPod}: ${name}`}
          aria-disabled={working}
          className="shrink-0 aria-disabled:opacity-50"
          onClick={() => {
            if (!working) onTakePodVersion();
          }}
        >
          {opening ? BOARDS_ON_POD_TEXT.opening : USE_POD_VERSION_TEXT.openPod}
        </Button>
      )}
      {!blocked && (hereId !== undefined || canRestore) && (
        // aria-disabled, not disabled, while a restore runs: a disabled button loses focus to the page.
        <Button
          variant="secondary"
          aria-label={changed ? `${openText}: ${name}` : `${openText} ${name}`}
          aria-disabled={working}
          className="shrink-0 aria-disabled:opacity-50"
          onClick={() => {
            if (working) return;
            if (hereId !== undefined) onOpen(hereId);
            else onBringBack();
          }}
        >
          {opening && !take ? BOARDS_ON_POD_TEXT.opening : openText}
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
