// AUTHORED-BY Claude Opus 5.6
import type { LocalBoardEdits, RestoreFailure, TakePodVersionResult } from '@storyteller/pod-mirror';
import { ActionReminderModal } from '@storyteller/ui-action-reminder-modal';
import { CloudDownloadIcon } from 'lucide-react';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { type BoardRestoreUnavailable, plainName, restoreFailureText } from './board-text.js';

export const USE_POD_VERSION_TEXT = {
  action: 'Keep the one in my pod',
  title: 'Keep the one in your pod?',
  changed: 'Changed in your pod',
  openPod: 'Open the one in my pod',
  openLocal: 'Open the one on this computer',
  checking: 'Reading the board in your pod…',
  cancel: 'Cancel',
  again: 'You changed this board again, so nothing was replaced.',
  done: 'This board now shows the one from your pod.',
} as const;

/** What the person loses, by name. */
export const usePodVersionConsequence = (name: string) =>
  `The changes you made to “${plainName(name)}” on this computer that are not in your pod will be lost. You cannot undo this.`;

/** Asks for the pod's version of one board (`takePodVersion`), first without and then with the person's answer. */
export type TakePodVersion<Target> = (
  target: Target,
  confirmed: LocalBoardEdits | undefined,
  signal: AbortSignal,
) => Promise<TakePodVersionResult | BoardRestoreUnavailable>;

export type PodVersionTaken = Extract<TakePodVersionResult, { outcome: 'replaced' | 'here' }>;

type Asking = { name: string; edits: LocalBoardEdits; again: boolean; busy: boolean; failure: string | null };

/**
 * "Keep the one in my pod": the other answer than "Keep this one" when a board differs from its pod
 * copy. Reads the pod first; asks only when edits made here would be lost, and asks again when the
 * board was edited while the question was open. `dialog` is the question, to render outside anything
 * that closes on a press elsewhere. A result that comes after `cancel` is still reported: past its
 * point of no return the replacement always completes.
 */
export function useTakePodVersion<Target>({ take, onDone, onFailed }: {
  take: TakePodVersion<Target> | undefined;
  onDone(result: PodVersionTaken, target: Target): void;
  /** Said where the action was pressed; a failure after the question is said in the question. */
  onFailed(message: string, target: Target): void;
}): { start(target: Target): void; cancel(): void; checking: boolean; asking: boolean; dialog: ReactNode } {
  const [checking, setChecking] = useState(false);
  const [asking, setAsking] = useState<Asking | null>(null);
  const run = useRef<{ target: Target; controller: AbortController } | null>(null);
  const latest = useRef({ take, onDone, onFailed });
  latest.current = { take, onDone, onFailed };

  const request = useCallback(async (target: Target, question: Asking | null) => {
    const { take: ask } = latest.current;
    if (!ask) return;
    const mine = { target, controller: new AbortController() };
    run.current = mine;
    if (question) setAsking({ ...question, busy: true, failure: null });
    else setChecking(true);
    const result = await ask(target, question?.edits, mine.controller.signal).catch((): BoardRestoreUnavailable => ({ ok: false, reason: 'code' }));
    const current = run.current === mine;
    if (current) setChecking(false);
    if (result.ok && result.outcome !== 'confirm') {
      if (current) setAsking(null);
      latest.current.onDone(result, target);
      return;
    }
    if (!current) return;
    if (result.ok) {
      setAsking({ name: result.name, edits: result.edits, again: question !== null, busy: false, failure: null });
      return;
    }
    const message = takeFailureText(result.reason);
    if (question) setAsking({ ...question, busy: false, failure: message });
    else latest.current.onFailed(message, target);
  }, []);

  const cancel = useCallback(() => {
    run.current?.controller.abort();
    run.current = null;
    setChecking(false);
    setAsking(null);
  }, []);
  useEffect(() => () => {
    run.current?.controller.abort();
    run.current = null;
  }, []);

  // The words stay while the dialog fades out.
  const words = useRef<Asking | null>(null);
  if (asking) words.current = asking;
  const said = words.current;

  const dialog = (
    <ActionReminderModal
      isOpen={asking !== null}
      onClose={cancel}
      title={USE_POD_VERSION_TEXT.title}
      message={
        <div className="flex flex-col gap-2 text-sm text-base-fg/70">
          <p>{said ? usePodVersionConsequence(said.name) : ''}</p>
          {/* Mounted empty, so screen readers announce what is put in it. */}
          <p role="alert" className="empty:hidden">{said?.failure ?? (said?.again && !said.busy ? USE_POD_VERSION_TEXT.again : '')}</p>
        </div>
      }
      primaryActionText={USE_POD_VERSION_TEXT.action}
      primaryActionIcon={CloudDownloadIcon}
      primaryActionBtnClassName="bg-red text-white hover:bg-red/90"
      onPrimaryAction={() => {
        const target = run.current?.target;
        if (asking && !asking.busy && target !== undefined) void request(target, asking);
      }}
      secondaryActionText={USE_POD_VERSION_TEXT.cancel}
      onSecondaryAction={cancel}
      isLoading={asking?.busy === true}
    />
  );
  return { start: (target) => void request(target, null), cancel, checking, asking: asking !== null, dialog };
}

/** Why the pod version was not taken. Nothing was changed in any of these cases. */
function takeFailureText(reason: RestoreFailure | BoardRestoreUnavailable['reason']): string {
  switch (reason) {
    case 'gone':
      return 'This board is no longer on your pod. Your version is still here.';
    case 'journal':
      return 'ArtCraft could not update its local record, so nothing was replaced. Try again or restart ArtCraft.';
    default:
      return restoreFailureText(reason);
  }
}
