// AUTHORED-BY Claude Opus 5.6
import type { OpenedPodScene, OpenSceneFailure, PodSceneHandle, PodSceneList, PodSceneRow } from '@storyteller/pod-mirror';
import { openPodSettings } from '@storyteller/pod-session';
import { Button } from '@storyteller/ui-button';
import { Modal } from '@storyteller/ui-modal';
import { type KeyboardEvent, type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { type PodNotConnected, pressStep, stepOf } from './not-connected.js';
import { count, type PodScenesUnavailable, sceneFailureText, sceneLosses, SCENES_ON_POD_TEXT as TEXT } from './scene-text.js';

/**
 * "Open from my pod" in the 3D Stage: lists the scenes on the person's pod and opens one as a new,
 * unsaved scene. Nothing is read until the dialog opens. When something will be missing from the
 * scene, it says so and asks before the stage is replaced. Pod strings are shown as React text.
 */

export type PodSceneToOpen = Extract<OpenedPodScene, { ok: true }> & {
  /** How many of its media this ArtCraft account cannot load; null when that could not be checked. */
  missing: number | null;
};

/** What the dialog needs from the app. */
export interface ScenesOnPodView {
  load(signal: AbortSignal): Promise<PodSceneList | PodScenesUnavailable>;
  open(handle: PodSceneHandle, signal: AbortSignal): Promise<PodSceneToOpen | { ok: false; reason: OpenSceneFailure } | PodScenesUnavailable>;
  /** Replaces the stage; false when it was not. */
  apply(scene: { title: string; json: string }): Promise<boolean>;
  /** Set when there is no pod session and the person can sign in (their click only). */
  signedOut: { signInAgain(): void; problem?: string | null; /** Leads to typing another address, where the one that was tried may be wrong. */ anotherAddress?: (() => void) | null } | null;
  /** Set when no pod is connected: how to connect one, that it is on its way, or where its sign-in stands. */
  notConnected?: PodNotConnected | null;
  /** The sentence for an address this window may not contact yet. */
  blocked: string | null;
  /** The sentence for an account whose storage is not known. */
  storageUnknown: string | null;
}

type State =
  | { kind: 'idle' | 'loading' }
  | { kind: 'failed'; message: string }
  | { kind: 'listed'; list: Extract<PodSceneList, { ok: true }>; opening?: PodSceneHandle; problem?: string; ask?: PodSceneToOpen };

export function ScenesOnPod({ view, onClose }: { view: ScenesOnPodView; onClose(): void }) {
  const [state, setState] = useState<State>({ kind: 'idle' });
  /** A scene is being built: a second press would cancel it. */
  const [applying, setApplying] = useState(false);
  const life = useRef<AbortController | null>(null);
  const question = useRef<HTMLDivElement>(null);
  const { notConnected = null } = view;
  const step = stepOf(notConnected, TEXT.connect.waiting);
  const stepText = useRef<HTMLParagraphElement>(null);
  const anotherAddress = view.signedOut?.anotherAddress;
  // Closed first: one Escape would close this dialog together with what opens on top of it.
  const leaveFor = (next: () => void) => {
    onClose();
    next();
  };
  const reads = !view.signedOut && !view.storageUnknown && !notConnected;

  const load = useCallback(async () => {
    const signal = life.current?.signal;
    if (!signal) return;
    setState({ kind: 'loading' });
    const list = await view.load(signal).catch((): PodScenesUnavailable => ({ ok: false, reason: 'code' }));
    if (!signal.aborted) setState(list.ok ? { kind: 'listed', list } : { kind: 'failed', message: sceneFailureText(list.reason) });
  }, [view]);

  const latestLoad = useRef(load);
  latestLoad.current = load;
  useEffect(() => {
    // Read on open, and again once reading becomes possible (signing in while the dialog is open).
    life.current = new AbortController();
    const controller = life.current;
    if (reads) void latestLoad.current();
    return () => controller.abort();
  }, [reads]);

  const asking = state.kind === 'listed' ? state.ask : undefined;
  useEffect(() => {
    if (asking) question.current?.focus();
  }, [asking]);

  const apply = async (scene: PodSceneToOpen) => {
    setApplying(true);
    const applied = await view.apply({ title: scene.name, json: scene.json }).catch(() => false);
    setApplying(false);
    if (applied) onClose();
    else setState((now) => (now.kind === 'listed' ? { ...now, opening: undefined, ask: undefined, problem: TEXT.notApplied } : now));
  };

  const open = async (row: PodSceneRow) => {
    const signal = life.current?.signal;
    if (state.kind !== 'listed' || state.opening || !signal) return;
    setState({ ...state, opening: row.handle, problem: undefined });
    const scene = await view.open(row.handle, signal).catch((): PodScenesUnavailable => ({ ok: false, reason: 'code' }));
    // Closing the dialog stops here: the stage was not touched.
    if (signal.aborted) return;
    if (!scene.ok) setState({ ...state, opening: undefined, problem: sceneFailureText(scene.reason) });
    else if (sceneLosses(scene).length > 0) setState({ ...state, opening: undefined, problem: undefined, ask: scene });
    else await apply(scene);
  };

  return (
    <Modal isOpen onClose={onClose} title={TEXT.heading} className="w-[30rem] max-w-[90vw]">
      {/* Keys pressed here are not shortcuts of the stage behind, which listens on the document. */}
      <div className="flex max-h-[65vh] flex-col gap-3 text-sm text-base-fg" onKeyDown={keepFromStage}>
        {asking ? (
          <div ref={question} tabIndex={-1} role="group" aria-label={`Opening ${asking.name}`} className="flex flex-col gap-3 focus:outline-none">
            <p className="font-medium">“{asking.name}” will not be complete:</p>
            <ul className="flex list-disc flex-col gap-1 pl-5">
              {sceneLosses(asking).map((line) => <li key={line}>{line}</li>)}
            </ul>
            <p>{TEXT.keeps}</p>
            <div role="status" className="text-base-fg/70 empty:hidden">{applying ? TEXT.opening : null}</div>
            <div className="flex justify-end gap-2">
              <Button variant="secondary" disabled={applying} onClick={() => setState((now) => (now.kind === 'listed' ? { ...now, ask: undefined } : now))}>{TEXT.back}</Button>
              <Button variant="primary" aria-disabled={applying} className="border border-ui-divider aria-disabled:opacity-50" onClick={() => !applying && void apply(asking)}>{TEXT.openAnyway}</Button>
            </div>
          </div>
        ) : (
          <>
            {view.signedOut && (
              <Step
                label={TEXT.signIn}
                onPress={() => view.signedOut?.signInAgain()}
                other={anotherAddress && { label: TEXT.anotherAddress, press: () => leaveFor(anotherAddress) }}
              >
                <p>{view.signedOut.problem ? `${view.signedOut.problem} ` : ''}{TEXT.notConnected}</p>
              </Step>
            )}
            {step && (
              <Step label={step.action?.label ?? ''} onPress={step.action && (() => pressStep(step.action, leaveFor, stepText.current))}>
                <p ref={stepText} role="status" tabIndex={-1} className="min-w-0 break-words focus:outline-none">{step.status}</p>
              </Step>
            )}
            {notConnected && notConnected !== 'connecting' && 'connect' in notConnected && (
              <Step label={TEXT.connect.action} onPress={() => leaveFor(notConnected.connect)}>
                <p>{TEXT.connect.text}</p>
              </Step>
            )}
            {view.storageUnknown && <Step label={TEXT.openSettings} onPress={() => leaveFor(openPodSettings)}><p>{view.storageUnknown}</p></Step>}
            {view.blocked && <Step label={TEXT.openSettings} onPress={() => leaveFor(openPodSettings)}><p role="alert">{view.blocked}</p></Step>}
            {/* Mounted empty, so screen readers announce what is put in it. */}
            <div role="status" className="text-base-fg/70 empty:hidden">
              {state.kind === 'loading' ? TEXT.loading : state.kind === 'listed' && state.opening ? TEXT.opening : null}
            </div>
            {state.kind === 'failed' && reads && (
              <div className="flex items-center justify-between gap-3">
                <p role="alert">{state.message}</p>
                <Button variant="primary" className="shrink-0 border border-ui-divider" onClick={() => void load()}>{TEXT.tryAgain}</Button>
              </div>
            )}
            {state.kind === 'listed' && <Listed state={state} onOpen={(row) => void open(row)} />}
            {!notConnected && <details className="text-xs text-base-fg/70">
              <summary className="w-fit cursor-pointer rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-primary">{TEXT.how}</summary>
              <p className="mt-1">{TEXT.howDetail}</p>
            </details>}
            <div className="flex justify-end gap-2">
              {reads && (
                <Button variant="ghost" disabled={state.kind === 'loading' || (state.kind === 'listed' && state.opening !== undefined)} onClick={() => void load()}>
                  {TEXT.refresh}
                </Button>
              )}
              <Button variant="secondary" onClick={onClose}>{TEXT.close}</Button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}

/** A sentence and what to do about it. */
function Step({ children, label, onPress, other }: { children: ReactNode; label: string; onPress?: (() => void) | null; other?: { label: string; press(): void } | null }) {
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

function Listed({ state: { list, opening, problem }, onOpen }: { state: Extract<State, { kind: 'listed' }>; onOpen(row: PodSceneRow): void }) {
  // What is pending or unreadable may be a board: its kind cannot be told.
  const notes = [
    list.pending > 0 && `${count(list.pending, 'item is', 'items are')} still being saved. Refresh in a minute.`,
    list.unreadable > 0 && `${count(list.unreadable, 'item', 'items')} on your pod could not be read.`,
    list.more > 0 && `Showing the ${list.rows.length} most recent scenes; ${list.more} more ${list.more === 1 ? 'is' : 'are'} not shown.`,
  ].filter((line): line is string => line !== false);
  return (
    <>
      {problem && <p role="alert">{problem}</p>}
      {list.rows.length === 0 ? (
        <p className="text-base-fg/70">{TEXT.empty}</p>
      ) : (
        <>
          <p>{TEXT.replaces}</p>
          <ul className="-mx-1 flex min-h-0 flex-col gap-1 overflow-y-auto px-1">
            {list.rows.map((row, index) => (
              <li key={index} className="flex items-center gap-3 rounded-lg px-2 py-2 hover:bg-base-fg/5">
                <div className="min-w-0 flex-1">
                  <p className="truncate font-medium" title={row.name}>{row.name}</p>
                  {row.savedAt && <p className="text-xs text-base-fg/60">Saved {row.savedAt.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</p>}
                </div>
                {/* aria-disabled, not disabled, while one opens: a disabled button loses focus to the page. */}
                <Button variant="secondary" aria-label={`${TEXT.open} ${row.name}`} aria-disabled={opening !== undefined} className="shrink-0 aria-disabled:opacity-50" onClick={() => onOpen(row)}>
                  {opening === row.handle ? TEXT.opening : TEXT.open}
                </Button>
              </li>
            ))}
          </ul>
        </>
      )}
      {notes.length > 0 && <div className="text-xs text-base-fg/60">{notes.map((line) => <p key={line}>{line}</p>)}</div>}
    </>
  );
}

function keepFromStage(event: KeyboardEvent): void {
  // Escape goes on to the modal, which listens on the window.
  if (event.key !== 'Escape') event.nativeEvent.stopPropagation();
}
