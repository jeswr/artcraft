import { type FailureReason, type ItemState, type PauseReason, type SkipReason, UPDATE_LEFT_ALONE } from '@storyteller/pod-mirror';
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
  scene: 'scene files are not copied',
  intermediate: 'it is a working file',
  'unsupported-type': 'this file type is not supported',
  'too-large': 'the file is larger than 50 MB, the most ArtCraft copies to a pod',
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

/** The sentence for a pause, as the settings line shows it. */
export function describePause(reason: PauseReason): string {
  switch (reason) {
    case 'exposed':
      return 'Paused: your pod library can be read by others. Make it private, then check again.';
    case 'exposure-unknown':
      return 'Paused: ArtCraft could not confirm that your pod library is private.';
    case 'storage-unsafe':
      return "Paused: the top level of your pod can be read by others, or ArtCraft could not check it, so no library was created. Nothing more is saved or created in your pod until that is fixed. Check again once it is.";
    case 'storage-refused':
      return "Paused: your pod did not accept ArtCraft's requests as you, so ArtCraft could not read your pod as you or check that it is private. Nothing more is saved or created in your pod until then. If your profile does not say where your pod's storage is, add it, then close and reopen ArtCraft: ArtCraft reads your profile only when you sign in or reopen it. Otherwise your pod refused your sign-in: check again once that is fixed.";
    case 'journal-closed':
      return 'Paused: another ArtCraft window updated the local record of your pod copies. Reload ArtCraft to go on.';
    case 'stopped':
      return 'Not running.';
    default:
      return `Paused: ${PAUSES[reason]}.`;
  }
}

/** The sentence for a pod check that found much of the library missing from the pod. */
export function describeLibraryMissing(found: { missing: number; checked: number }): string {
  return `ArtCraft could not find ${found.missing} of the ${found.checked} items it checked on your pod. This can mean the library was moved or removed, or that your pod is not answering properly. Nothing has been changed. Copy again saves them to your pod once more.`;
}

/** What Settings says when copying cannot run here, by what failed (see `PodMirrorView.unavailableReason`). */
export const MIRROR_UNAVAILABLE_TEXT: Record<MirrorUnavailableReason, string> = {
  load: "Copying to your pod is unavailable: the code for ArtCraft's pod features could not be loaded. Reopen ArtCraft to try again.",
  journal: 'Copying to your pod is unavailable on this computer: the record ArtCraft keeps of what was copied could not be opened.',
  start: 'Copying to your pod could not start: ArtCraft hit an error while starting it. New items are not copied to your pod; your ArtCraft library and what is already on your pod are not affected.',
};
