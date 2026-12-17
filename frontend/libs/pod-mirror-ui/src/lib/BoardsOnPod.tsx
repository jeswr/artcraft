// AUTHORED-BY Claude Opus 5.5
import type { PodBoardHandle, PodBoardList, PodBoardRow, RestoreFailure, RestoreResult } from '@storyteller/pod-mirror';
import { useCallback, useEffect, useId, useRef, useState } from 'react';

/**
 * "Boards on my pod" (design phase 3, restore): a button and a modal dialog that list the ArtCraft
 * mood boards on the person's pod and bring one back to this computer. Nothing is read until the
 * dialog opens; "Refresh" reads again. Every pod string is shown as React text, never as markup, and
 * nothing here follows, fetches or logs it.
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
   * Set when the pod session has ended and can be signed in to again (the person's click only).
   * `problem`: the session's own sentence when it is not connected for another reason than an
   * ended session (a stored sign-in that could not be restored, as when the provider cannot be
   * reached); the dialog then does not say the session has ended. `ended`: the session did end;
   * without it the dialog says only that ArtCraft is not connected, which is true whatever the
   * cause (webview round 11, R11-2).
   */
  signedOut: { signInAgain(): void; problem?: string | null; ended?: boolean } | null;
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
  button: 'Boards on my pod',
  heading: 'Boards on my pod',
  intro:
    'These are the mood boards ArtCraft saved to your pod. Bringing one back copies its layout, text, links and colours to this computer. Its pictures and videos stay on your pod. A board brought back is kept on this computer and your pod only; it is not uploaded to your ArtCraft account.',
  loading: 'Reading the list of boards from your pod…',
  empty: 'There are no ArtCraft mood boards on your pod.',
  bringBack: 'Bring back',
  here: 'Already on this computer',
  open: 'Open',
  deleting: 'You deleted this board in ArtCraft. Its pod copy is waiting to be removed.',
  otherAccount: 'Saved from a different ArtCraft account on this computer. Sign in to that account to bring it back.',
  noAccount: 'Sign in to your ArtCraft account to bring a board back. ArtCraft keeps a board in step with its pod copy only for a signed-in account.',
  signedOut: 'Your pod session has ended, so ArtCraft cannot read your boards.',
  notConnected: 'ArtCraft is not connected to your pod, so it cannot read your boards.',
  signInAgain: 'Sign in again',
  tryAgain: 'Try again',
  refresh: 'Refresh',
  close: 'Close',
  openBoard: 'Open board',
  dismiss: 'Dismiss',
  linksInert: 'Links came back as plain text. ArtCraft does not open them or load their previews.',
  rewrite: 'ArtCraft will update the pod copy once to match this version.',
  localOnly: 'It is kept on this computer and your pod, and is not uploaded to your ArtCraft account.',
  list: {
    offline: 'ArtCraft could not reach your pod. Check your connection and try again.',
    forbidden: 'Your pod did not let ArtCraft read the folder that holds your boards.',
    failed: 'ArtCraft could not read the list of boards from your pod.',
    code: 'ArtCraft could not load the part of the app that reads your pod. Restart ArtCraft and try again.',
  },
  restore: {
    gone: 'This board is no longer on your pod.',
    pending: 'This board is still being saved to your pod. Try again in a minute.',
    changed: 'This board changed on your pod while ArtCraft was reading it, so it was not brought back. Try again.',
    format: 'This board was saved in a format this version of ArtCraft does not open.',
    invalid: "This board's pod copy did not pass ArtCraft's checks, so it was not opened.",
    mismatch: 'The two files of this board on your pod do not agree. Another app may have changed it, so ArtCraft did not open it.',
    'no-copy-id':
      'This board was saved by an earlier version of ArtCraft, which did not record how to pair it with another computer. Open ArtCraft on the computer that saved it and it will update the pod copy; then it can be brought back here.',
    cancelled: 'Bringing the board back was stopped before anything changed.',
    journal: 'ArtCraft could not update its local record, so the board was not brought back. Try again or restart ArtCraft.',
    local: 'ArtCraft could not add the board on this computer. Nothing on your pod was changed.',
    offline: 'ArtCraft could not reach your pod. Check your connection and try again.',
    forbidden: 'Your pod did not let ArtCraft read this board.',
    failed: 'ArtCraft could not read this board from your pod.',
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

const media = (n: number) => (n === 0 ? 'No pictures or videos' : n === 1 ? '1 picture or video on your pod' : `${n} pictures and videos on your pod`);

/** The sentence for a restore that did not happen. Nothing was changed in any of these cases. */
export function restoreFailureText(reason: RestoreFailure | BoardRestoreUnavailable['reason']): string {
  switch (reason) {
    case 'sign-in':
      return BOARDS_ON_POD_TEXT.signedOut;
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

/** "a", "a and b", "a, b and c". */
const listed = (parts: string[]) => (parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`);

/** The lines that say what came back, in the order the design gives; only those that apply, and no zero counts. */
export function restoredText(result: Extract<RestoreResult, { outcome: 'restored' }>): string[] {
  const { report } = result;
  const lines = [`“${plainName(result.name)}” is back on this computer.`, BOARDS_ON_POD_TEXT.localOnly];
  const kinds = [
    report.texts > 0 ? count(report.texts, 'text note', 'text notes') : '',
    report.links > 0 ? count(report.links, 'link', 'links') : '',
    report.colours > 0 ? count(report.colours, 'colour', 'colours') : '',
  ].filter((part) => part !== '');
  if (kinds.length > 0) lines.push(`${listed(kinds)} came back.`);
  if (report.fromLibrary > 0) {
    lines.push(report.media === 1
      ? 'Its picture or video came back from your ArtCraft library.'
      : `${report.fromLibrary} of ${report.media} pictures and videos came back from your ArtCraft library.`);
  }
  if (report.placeholders > 0) {
    lines.push(report.placeholders === 1
      ? '1 picture or video is on your pod but not in your ArtCraft library on this computer. It is shown as a grey placeholder and stays on your pod.'
      : `${report.placeholders} pictures and videos are on your pod but not in your ArtCraft library on this computer. They are shown as grey placeholders and stay on your pod.`);
  }
  if (report.neverSaved > 0) {
    lines.push(report.neverSaved === 1
      ? '1 picture or video was never saved to your pod. Only its place came back.'
      : `${report.neverSaved} pictures and videos were never saved to your pod. Only their places came back.`);
  }
  if (report.links > 0) lines.push(BOARDS_ON_POD_TEXT.linksInert);
  if (result.rewrite) lines.push(BOARDS_ON_POD_TEXT.rewrite);
  return lines;
}

type ListState =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'failed'; reason: 'offline' | 'forbidden' | 'failed' | 'code' | 'sign-in' }
  | { kind: 'listed'; list: Extract<PodBoardList, { ok: true }> };

type Outcome =
  | { kind: 'working'; name: string }
  | { kind: 'done'; lines: string[]; boardId: string }
  | { kind: 'failed'; message: string };

type Done = Extract<Outcome, { kind: 'done' }>;

/**
 * A restore that completed after the view that started it had gone (review finding 4): the next
 * `BoardsOnPod` to mount shows it. Past the point of no return a restore always completes, so its
 * outcome must reach the person.
 */
let unannounced: { account: string | undefined; done: Done } | null = null;

/**
 * The button and the dialog. Render it only while a pod is connected or can be signed in to again.
 * A restore belongs to this component, not to the dialog: closing the dialog stops a restore that has
 * not yet reached its point of no return (nothing changes), and a restore that completes after the
 * dialog closed is shown in a notice beside the button, with "Open board".
 */
export function BoardsOnPod({ view }: { view: BoardRestoreView }) {
  const [open, setOpen] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [notice, setNotice] = useState(false);
  const [here, setHere] = useState<Map<PodBoardHandle, string>>(new Map());
  const button = useRef<HTMLButtonElement>(null);
  const isOpen = useRef(false);
  isOpen.current = open;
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
    setOpen(false);
    // A result read in the dialog is not repeated; one still on its way is shown in the notice.
    setOutcome((current) => (current?.kind === 'working' ? current : null));
    // Focus goes back to the control that opened the dialog.
    queueMicrotask(() => button.current?.focus());
  }, []);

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
    const done: Done =
      result.outcome === 'restored'
        ? { kind: 'done', lines: restoredText(result), boardId: result.boardId }
        : { kind: 'done', lines: [`“${plainName(result.name)}” is already on this computer.`], boardId: result.boardId };
    if (!mounted.current) {
      if (result.outcome === 'restored') unannounced = { account: view.account, done };
      return;
    }
    setHere((previous) => new Map(previous).set(row.handle, result.boardId));
    setOutcome(done);
    if (!isOpen.current && result.outcome === 'restored') setNotice(true);
  }, [view]);

  const openBoard = useCallback((boardId: string) => {
    view.open(boardId);
    setNotice(false);
    setOutcome(null);
  }, [view]);

  const dismiss = useCallback(() => {
    setNotice(false);
    // The pressed button goes with the notice: focus moves to the control the notice belongs to.
    queueMicrotask(() => button.current?.focus());
  }, []);

  const shown = notice && !open && outcome?.kind === 'done' ? outcome : null;
  return (
    <>
      <button
        ref={button}
        type="button"
        aria-haspopup="dialog"
        onClick={() => {
          setNotice(false);
          setOpen(true);
        }}
        className="rounded-lg px-2.5 py-1.5 text-xs font-medium text-base-fg/80 hover:text-base-fg focus-visible:outline focus-visible:outline-2"
      >
        {BOARDS_ON_POD_TEXT.button}
      </button>
      {open && (
        <BoardsOnPodDialog
          view={view}
          onClose={close}
          outcome={outcome}
          here={here}
          onBringBack={bringBack}
          onOpenBoard={(boardId) => {
            openBoard(boardId);
            close();
          }}
        />
      )}
      <div className={shown ? 'fixed bottom-4 right-4 z-50 flex max-w-sm flex-col gap-2 rounded-xl border border-ui-divider bg-ui-panel p-3 text-sm text-base-fg shadow-lg' : undefined}>
        {/* Mounted empty, so screen readers announce a restore that completed after the dialog closed.
            Only the sentences are in the status region; the buttons sit beside it. */}
        <div role="status" aria-live="polite" className="flex flex-col gap-2">
          {shown?.lines.map((line) => <p key={line}>{line}</p>)}
        </div>
        {shown && (
          <div className="flex justify-end gap-2">
            <button type="button" className="rounded px-2 py-1 underline focus-visible:outline" onClick={() => openBoard(shown.boardId)}>
              {BOARDS_ON_POD_TEXT.openBoard}
            </button>
            <button type="button" className="rounded px-2 py-1 underline focus-visible:outline" onClick={dismiss}>
              {BOARDS_ON_POD_TEXT.dismiss}
            </button>
          </div>
        )}
      </div>
    </>
  );
}

function BoardsOnPodDialog({ view, onClose, outcome, here, onBringBack, onOpenBoard }: {
  view: BoardRestoreView;
  onClose(): void;
  outcome: Outcome | null;
  here: ReadonlyMap<PodBoardHandle, string>;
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
      const focusable = Array.from(dialog.current.querySelectorAll<HTMLElement>('button:not([disabled])'));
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

  const openBoard = onOpenBoard;

  // When a restore started here finishes, focus moves to its result (rule 21): the "Open board"
  // button, or the sentence that says why not. The pressed row button may be gone by then.
  const openBoardButton = useRef<HTMLButtonElement>(null);
  const failure = useRef<HTMLParagraphElement>(null);
  const awaiting = useRef(false);
  const bringBack = (row: PodBoardRow) => {
    awaiting.current = true;
    onBringBack(row);
  };
  useEffect(() => {
    if (!awaiting.current || !outcome || outcome.kind === 'working') return;
    awaiting.current = false;
    if (outcome.kind === 'done') openBoardButton.current?.focus();
    else failure.current?.focus();
  }, [outcome]);

  const working = outcome?.kind === 'working';
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
      <div
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby={headingId}
        className="flex max-h-[80vh] w-[32rem] max-w-[90vw] flex-col gap-3 overflow-auto rounded-xl border border-ui-divider bg-ui-panel p-4 text-sm text-base-fg shadow-lg"
      >
        <h2 id={headingId} ref={heading} tabIndex={-1} className="text-base font-semibold focus:outline-none">
          {BOARDS_ON_POD_TEXT.heading}
        </h2>
        <p>{BOARDS_ON_POD_TEXT.intro}</p>
        {view.signedOut && (
          <div>
            <p>
              {view.signedOut.problem
                ? `${BOARDS_ON_POD_TEXT.notConnected} ${view.signedOut.problem}`
                : view.signedOut.ended
                  ? BOARDS_ON_POD_TEXT.signedOut
                  : BOARDS_ON_POD_TEXT.notConnected}
            </p>
            <button type="button" className="underline focus-visible:outline" onClick={() => view.signedOut?.signInAgain()}>
              {BOARDS_ON_POD_TEXT.signInAgain}
            </button>
          </div>
        )}
        {view.storageUnknown && <p>{view.storageUnknown}</p>}
        {view.blocked && <p role="alert">{view.blocked}</p>}
        {reads && !view.canRestore && <p>{BOARDS_ON_POD_TEXT.noAccount}</p>}
        {list.kind === 'loading' && <p role="status">{BOARDS_ON_POD_TEXT.loading}</p>}
        {list.kind === 'failed' && (
          <div role="alert">
            <p>{list.reason === 'sign-in' ? BOARDS_ON_POD_TEXT.signedOut : BOARDS_ON_POD_TEXT.list[list.reason]}</p>
          </div>
        )}
        {list.kind === 'failed' && list.reason !== 'code' && list.reason !== 'sign-in' && (
          <button type="button" className="self-start underline focus-visible:outline" onClick={() => void load()}>
            {BOARDS_ON_POD_TEXT.tryAgain}
          </button>
        )}
        {list.kind === 'listed' && list.list.rows.length === 0 && <p>{BOARDS_ON_POD_TEXT.empty}</p>}
        {list.kind === 'listed' && list.list.rows.length > 0 && (
          <ul className="flex flex-col gap-2">
            {list.list.rows.map((row, index) => (
              <BoardRow
                key={index}
                row={row}
                hereId={here.get(row.handle) ?? (row.state === 'here' ? row.boardId : undefined)}
                canRestore={view.canRestore}
                working={working}
                onBringBack={() => bringBack(row)}
                onOpen={openBoard}
              />
            ))}
          </ul>
        )}
        {list.kind === 'listed' && <Counts list={list.list} />}
        {/* Mounted empty, so screen readers announce what is put in it; it stays until the dialog closes. */}
        <div aria-live="polite">
          {outcome?.kind === 'working' && <p>{`Bringing back “${outcome.name}”…`}</p>}
          {outcome?.kind === 'done' && outcome.lines.map((line) => <p key={line}>{line}</p>)}
        </div>
        {outcome?.kind === 'failed' && (
          <p ref={failure} role="alert" tabIndex={-1} className="focus:outline-none">
            {outcome.message}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          {outcome?.kind === 'done' && (
            <button ref={openBoardButton} type="button" className="rounded px-2 py-1 underline focus-visible:outline" onClick={() => openBoard(outcome.boardId)}>
              {BOARDS_ON_POD_TEXT.openBoard}
            </button>
          )}
          {reads && (
            <button type="button" className="rounded px-2 py-1 underline focus-visible:outline" disabled={list.kind === 'loading' || working} onClick={() => void load()}>
              {BOARDS_ON_POD_TEXT.refresh}
            </button>
          )}
          <button type="button" className="rounded px-2 py-1 underline focus-visible:outline" onClick={onClose}>
            {BOARDS_ON_POD_TEXT.close}
          </button>
        </div>
      </div>
    </div>
  );
}

function BoardRow({ row, hereId, canRestore, working, onBringBack, onOpen }: {
  row: PodBoardRow;
  hereId: string | undefined;
  canRestore: boolean;
  working: boolean;
  onBringBack(): void;
  onOpen(boardId: string): void;
}) {
  const name = plainName(row.name);
  return (
    <li className="rounded-lg border border-ui-divider p-2">
      <p className="font-medium break-words">{name}</p>
      {row.savedAt && <p className="text-xs text-base-fg/70">{`Last saved ${row.savedAt.toLocaleString()}`}</p>}
      <p className="text-xs text-base-fg/70">{media(row.media)}</p>
      {hereId !== undefined ? (
        <p className="text-xs">
          {BOARDS_ON_POD_TEXT.here}{' '}
          <button type="button" aria-label={`${BOARDS_ON_POD_TEXT.open} ${name}`} className="underline focus-visible:outline" onClick={() => onOpen(hereId)}>
            {BOARDS_ON_POD_TEXT.open}
          </button>
        </p>
      ) : row.state === 'deleting' ? (
        <p className="text-xs">{BOARDS_ON_POD_TEXT.deleting}</p>
      ) : row.state === 'other-account' ? (
        <p className="text-xs">{BOARDS_ON_POD_TEXT.otherAccount}</p>
      ) : canRestore ? (
        // aria-disabled, not disabled, while a restore runs: a disabled button loses focus to the page.
        <button
          type="button"
          aria-label={`${BOARDS_ON_POD_TEXT.bringBack} ${name}`}
          aria-disabled={working}
          className="text-xs underline focus-visible:outline aria-disabled:opacity-50"
          onClick={() => {
            if (!working) onBringBack();
          }}
        >
          {BOARDS_ON_POD_TEXT.bringBack}
        </button>
      ) : null}
    </li>
  );
}

function Counts({ list }: { list: Extract<PodBoardList, { ok: true }> }) {
  const lines: string[] = [];
  if (list.notBoards > 0) {
    lines.push(list.notBoards === 1
      ? '1 other document in the same folder is not an ArtCraft mood board and is not shown.'
      : `${list.notBoards} other documents in the same folder are not ArtCraft mood boards and are not shown.`);
  }
  if (list.pending > 0) {
    lines.push(`${count(list.pending, 'board is', 'boards are')} still being saved to your pod. Refresh in a minute.`);
  }
  if (list.unreadable > 0) lines.push(`${count(list.unreadable, 'board', 'boards')} on your pod could not be read.`);
  if (list.more > 0) lines.push(`Showing the 200 most recently saved boards; ${list.more} more ${list.more === 1 ? 'is' : 'are'} not shown.`);
  if (lines.length === 0) return null;
  return (
    <div className="text-xs text-base-fg/70">
      {lines.map((line) => <p key={line}>{line}</p>)}
    </div>
  );
}
