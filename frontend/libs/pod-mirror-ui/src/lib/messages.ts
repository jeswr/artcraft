import { type FailureReason, type ItemState, type MirrorSummary, type PauseReason, type SkipReason, UPDATE_LEFT_ALONE } from '@storyteller/pod-mirror';
import type { MirrorUnavailableReason } from './view.js';

export type Tone = 'ok' | 'busy' | 'problem' | 'muted';

export interface PodStateText {
  /** The accessible name: starts with what the indicator says, so a visible label can match it. */
  label: string;
  tone: Tone;
  /** True when pressing retry makes sense. */
  retryable: boolean;
}

const FAILURES: Record<FailureReason, string> = {
  conflict: 'a different file already has this name in your pod',
  forbidden: 'your pod refused the write',
  unsupported: 'the file type is not supported',
  exposed: 'your pod library can be read by others',
  'invalid-description': 'the description could not be written',
  'bytes-unavailable': 'the file could not be downloaded',
  'cdn-blocked': 'the download was blocked before ArtCraft could read it',
  'hosted-unavailable': 'ArtCraft could not be reached',
  offline: 'you are offline',
  store: 'your pod could not save it',
  unexpected: 'something went wrong',
  'description-gone': 'the copy in your pod could not be found',
  'shared-copy': 'other items share this copy',
  'edit-refused': "this item's pod description cannot be changed safely, so it was left as it is",
};

/** Reasons an update of a saved copy can end for, where the sentence for a first save would mislead. */
const UPDATE_FAILURES: Record<FailureReason, string> = {
  ...FAILURES,
  conflict: 'the copy in your pod kept changing',
  unsupported: 'this version of ArtCraft cannot change it yet',
  'invalid-description': 'the copy in your pod could not be read',
  'shared-copy': 'other items share this copy, so its title is left as it is',
};

const SKIPS: Record<SkipReason, string> = {
  'audio-unsupported': 'audio is not supported yet',
  scene: 'project files are not copied as media; 3D scenes have their own pod copy',
  project: 'ArtCraft does not copy this kind of project file',
  intermediate: 'it is a working file',
  'unsupported-type': 'this file type is not supported',
  'too-large': 'the file is larger than 100 MB, the most ArtCraft copies to a pod',
  'too-large-for-pod': 'your pod refused it for its size',
  'bad-date': 'ArtCraft could not read when it was made',
  'hosted-deleted': 'it was already deleted',
  'removed-by-person': 'you deleted the pod copy',
};

const PAUSES: Record<PauseReason, string> = {
  offline: 'waiting for a connection',
  session: 'waiting for the pod to reconnect',
  exposed: 'your pod library can be read by others',
  'exposure-unknown': 'ArtCraft could not confirm that your pod library is private',
  'storage-unsafe': 'your pod is not set up for private copies',
  'storage-refused': 'your pod could not be read as you',
  'store-unavailable': 'waiting for your pod',
  'journal-closed': 'ArtCraft needs to be reloaded',
  stopped: 'copying is not running',
};

/**
 * What one item's state says. While the mirror is paused, an item that is waiting says so
 * instead of "Saving": nothing is being saved.
 */
export function describePodState(state: ItemState, paused: PauseReason | null = null): PodStateText {
  switch (state.kind) {
    case 'saved':
      // An item added from the pod whose pod item is gone: only this ArtCraft copy is left. Nothing to retry.
      if (state.originalMissing) return { label: 'Not in your pod any more: the pod item this was added from is gone. ArtCraft keeps this copy.', tone: 'muted', retryable: false };
      // A change that was deliberately not copied is information, not a problem, and a retry changes nothing.
      if (state.updateFailed && UPDATE_LEFT_ALONE.has(state.updateFailed)) return { label: `Saved to pod; the change was not copied: ${UPDATE_FAILURES[state.updateFailed]}`, tone: 'muted', retryable: false };
      if (state.updateFailed) return { label: `Saved to pod, but the change was not: ${UPDATE_FAILURES[state.updateFailed]}`, tone: 'problem', retryable: true };
      if (state.update && paused) return { label: `Saved to pod, change waiting: ${PAUSES[paused]}`, tone: 'muted', retryable: false };
      if (state.update) return { label: 'Saved to pod, updating the change', tone: 'busy', retryable: false };
      return { label: 'Saved to pod', tone: 'ok', retryable: false };
    case 'pending':
      if (paused) return { label: `Paused, not yet saved to pod: ${PAUSES[paused]}`, tone: 'muted', retryable: false };
      if (state.lastError) return { label: `Will try again to save to pod: ${FAILURES[state.lastError]}`, tone: 'muted', retryable: false };
      return { label: 'Saving to pod', tone: 'busy', retryable: false };
    case 'failed':
      return { label: `Not saved to pod: ${FAILURES[state.reason]}`, tone: 'problem', retryable: true };
    case 'skipped':
      return { label: `Not saved to pod: ${SKIPS[state.reason]}`, tone: 'muted', retryable: state.reason === 'bad-date' };
    case 'removing':
      if (paused) return { label: `Paused, not yet removed from pod: ${PAUSES[paused]}`, tone: 'muted', retryable: false };
      return { label: 'Removing from pod', tone: 'busy', retryable: false };
    case 'remove-failed':
      return { label: `Not removed from pod: ${FAILURES[state.reason]}`, tone: 'problem', retryable: true };
  }
}

/** The short words for a pause, as an item's badge shows them after "Paused, not yet saved to pod: ". */
export function pauseReasonText(reason: PauseReason): string {
  return PAUSES[reason];
}

/** The sentence for a pause, as Settings and the top bar show it. */
export function describePause(reason: PauseReason): string {
  switch (reason) {
    case 'exposed':
      return 'Paused: your pod library can be read by others. Make it private, then check again.';
    case 'exposure-unknown':
      return 'Paused: ArtCraft could not confirm that your pod library is private.';
    case 'storage-unsafe':
      return 'Paused: a new folder in your pod would be open to others, or ArtCraft could not check. Make new folders private in your pod, then check again.';
    case 'storage-refused':
      return 'Paused: your pod did not accept your sign-in, so ArtCraft cannot check that it is private. Check that your profile says where your pod is, then close and reopen ArtCraft.';
    case 'journal-closed':
      return 'Paused: another ArtCraft window took over saving. Reload ArtCraft to go on.';
    case 'stopped':
      return 'Not running.';
    // Also the first seconds of every connection, so it must not read as something gone wrong.
    case 'store-unavailable':
      return 'Waiting for your pod to answer…';
    default:
      return `Paused: ${PAUSES[reason]}.`;
  }
}

/** Pauses that end by themselves. Every other pause needs the person. */
const PASSING: ReadonlySet<PauseReason> = new Set(['offline', 'session', 'store-unavailable', 'stopped']);

export interface CopyStatus {
  tone: Tone;
  text: string;
  /** While work is being saved: how many of `total` are settled. `total` is null when not known yet. */
  progress?: { done: number; total: number | null };
}

const many = (n: number, one: string, more: string): string => `${n} ${n === 1 ? one : more}`;

/** One line for how the copy to the pod is going. It says "all" only once the whole library was copied. */
export function describeCopy({ paused, counts, mediaHostBlocked, import: run }: MirrorSummary): CopyStatus {
  const problems = [
    counts.failed > 0 && `${many(counts.failed, 'item', 'items')} couldn't be saved or removed.`,
    counts.updateFailed > 0 && `${many(counts.updateFailed, 'change', 'changes')} couldn't be saved.`,
  ].filter(Boolean);
  const importing = run.state === 'running';
  const waiting = counts.pending + counts.removing + counts.updating;
  const total = importing ? run.total : counts.saved + counts.pending;
  const done = importing ? Math.max(0, (total === null ? run.walked : Math.min(run.walked, total)) - run.pending) : counts.saved;
  const progress = importing || counts.pending > 0 ? { progress: { done, total } } : {};
  if (paused && paused !== 'stopped') return { tone: paused === 'store-unavailable' ? 'busy' : PASSING.has(paused) ? 'muted' : 'problem', text: describePause(paused), ...progress };
  if (mediaHostBlocked) return { tone: 'problem', text: "Waiting: ArtCraft's media files cannot be reached from this app right now. ArtCraft keeps trying.", ...progress };
  if (problems.length > 0) return { tone: 'problem', text: problems.join(' '), ...progress };
  if (importing) return { tone: 'busy', text: total === null ? 'Copying your library…' : `Copying your library: ${done} of ${total} done`, ...progress };
  if (counts.pending > 0) return { tone: 'busy', text: `Saving to your pod: ${done} of ${total} done`, ...progress };
  if (waiting > 0) return { tone: 'busy', text: `Updating ${many(waiting, 'item', 'items')} in your pod…` };
  if (counts.saved === 0) return { tone: 'ok', text: 'Connected. New work is saved to your pod.' };
  const whole = run.state === 'done' && run.failed === 0 && counts.skipped === (counts.projects ?? 0) && counts.updateNotCopied === 0;
  return { tone: 'ok', text: `${whole && counts.saved > 1 ? 'All ' : ''}${many(counts.saved, 'item', 'items')} saved to your pod` };
}

/** What was deliberately left out of the copy, or null. Information, not a problem. Project files are not media: scenes have a line of their own. */
export function describeNotCopied({ counts }: MirrorSummary): string | null {
  const skipped = counts.skipped - (counts.projects ?? 0);
  const parts = [
    skipped > 0 && `${many(skipped, 'item', 'items')} not copied, for example because of type or size, or because you deleted the pod copy.`,
    counts.updateNotCopied > 0 && `${many(counts.updateNotCopied, 'change', 'changes')} not copied; the copy in your pod was left as it is.`,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(' ') : null;
}

/** The sentence for a pod check that found much of the library missing from the pod. */
export function describeLibraryMissing(found: { missing: number; checked: number }): string {
  return `ArtCraft could not find ${found.missing} of the ${found.checked} items it checked on your pod. They may have been moved or removed, or your pod may not be answering properly. Nothing has been changed. Copy again saves them once more.`;
}

/** What Settings says when copying cannot run here, by what failed (see `PodMirrorView.unavailableReason`). */
export const MIRROR_UNAVAILABLE_TEXT: Record<MirrorUnavailableReason, string> = {
  load: "Nothing is being saved to your pod: ArtCraft's pod features could not be loaded. Reopen ArtCraft to try again.",
  journal: 'Nothing is being saved to your pod: the record ArtCraft keeps on this computer of what was copied could not be opened.',
  start: 'Nothing new is being saved to your pod: copying could not start. Your ArtCraft library and what is already in your pod are not affected.',
};
