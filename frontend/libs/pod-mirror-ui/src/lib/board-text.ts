// AUTHORED-BY Claude Opus 5.5
import type { RestoreFailure } from '@storyteller/pod-mirror';
import { noAnswerText } from './messages.js';

/** Why a read could not run: the session has ended (`sign-in`) or the code that reads could not load (`code`). */
export type BoardRestoreUnavailable = { ok: false; reason: 'sign-in' | 'code' };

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
  connect: {
    text: 'Boards you save to your pod open here, on any computer. A pod is online storage that belongs to you. Connect yours to see them.',
    action: 'Connect a pod',
    waiting: 'Connecting to your pod…',
  },
  openSettings: 'Open Settings',
  addToLibrary: 'Add to ArtCraft library',
  signIn: 'Sign in',
  anotherAddress: 'Use another address',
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

/** The notice when a board that was not edited here got the pod's newer version. */
export const boardUpdatedNotice = (name: string) => ({
  message: `“${plainName(name)}” was changed on another computer.`,
  reminder: 'The old version stays here until you decide.',
  keep: 'Keep the old one too',
  decline: 'Discard old version',
  reviewNext: 'Review next version',
  notDiscarded: 'ArtCraft could not discard the old version. Try again.',
  kept: (copyName: string) => `The version from this computer is now a board of its own: “${plainName(copyName)}”.`,
  notKept: 'ArtCraft could not save the old version. Make some space on this computer, then press “Keep the old one too” again.',
});

/** Why the list of boards could not be read. */
export function listFailureText(reason: 'offline' | 'forbidden' | 'failed' | BoardRestoreUnavailable['reason']): string {
  if (reason === 'offline') return noAnswerText();
  return reason === 'sign-in' ? BOARDS_ON_POD_TEXT.notConnected : BOARDS_ON_POD_TEXT.list[reason];
}

/** The sentence for a restore that did not happen. Nothing was changed in any of these cases. */
export function restoreFailureText(reason: RestoreFailure | BoardRestoreUnavailable['reason']): string {
  switch (reason) {
    case 'sign-in':
      return BOARDS_ON_POD_TEXT.notConnected;
    case 'offline':
      return noAnswerText();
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
