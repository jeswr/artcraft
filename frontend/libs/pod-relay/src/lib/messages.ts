import type { UploadOutcome, UploadProgress } from './usePodUploads.js';
import type { ImportStage, RelayErrorKind } from './types.js';

export const ADD_LABEL = 'Add to ArtCraft library';
/** Beside every control that uploads: where the bytes go is on the action itself, not in a dialog after it. */
export const UPLOAD_NOTE = "Uploads a copy, with its name, to your ArtCraft library. Items already there aren't uploaded again.";
/** Behind "How this works". Private visibility is requested and never verified, so it is not promised. */
export const UPLOAD_DETAIL =
  "The copy goes to ArtCraft's servers, which are not your pod. ArtCraft asks for it to be private to your account; its servers decide that. Your pod keeps the original, and the copy is not saved back to it.";

export const STAGE_TEXT: Record<ImportStage, string> = {
  reading: 'Reading from your pod',
  checking: 'Checking the file',
  confirming: 'Checking the file',
  starting: 'Getting ready to upload',
  uploading: 'Uploading to ArtCraft',
  recording: 'Finishing up',
};

/** "Uploading to ArtCraft (2 of 3)". */
export function describeProgress({ done, total, stage }: UploadProgress): string {
  const step = STAGE_TEXT[stage ?? 'reading'];
  return total > 1 ? `${step} (${done + 1} of ${total})` : step;
}

/** The gallery hides uploads from "All" until "Show uploads" is ticked, so the text says where the item is. */
const WHERE = 'under "Uploaded", or with "Show uploads" ticked';
export const SUCCESS_TEXT = `Added to your ArtCraft library (${WHERE}).`;
export const ALREADY_TEXT = 'Already in your ArtCraft library. Nothing was uploaded.';

/** One closed sentence per failure. No pod text, URL, token or server message is ever shown. */
export const ERROR_TEXT: Record<RelayErrorKind, string> = {
  declined: 'Nothing was uploaded.',
  aborted: 'Cancelled. Nothing was uploaded.',
  'not-signed-in': 'Sign in to your pod and to ArtCraft, then try again. Nothing was uploaded.',
  'account-changed': 'The account changed while this was running. If the file was uploaded, it went to the account you started with.',
  offline: "Can't reach your pod. Nothing was uploaded.",
  forbidden: 'Your pod refused access to the file. Nothing was uploaded.',
  'not-found': 'The file is no longer in your pod. Nothing was uploaded.',
  busy: 'ArtCraft is still reading another file. Try again in a moment. Nothing was uploaded.',
  'too-large': 'The file is too large for ArtCraft. Nothing was uploaded.',
  'unsupported-type': "ArtCraft doesn't take this file type. Nothing was uploaded.",
  'no-hosted-path': "ArtCraft can't take 3D models from your pod yet. Nothing was uploaded.",
  'read-failed': "Couldn't read the file from your pod. Nothing was uploaded.",
  'journal-unavailable': "ArtCraft couldn't save its local record of this, so nothing was uploaded.",
  'upload-failed': `ArtCraft did not confirm the upload. The file may or may not have arrived; if it did, it is in your ArtCraft library (${WHERE}).`,
  'upload-may-finish': `Cancelled after the upload had started. The file may still arrive in your ArtCraft library (${WHERE}).`,
  'uploaded-unconfirmed': `The file was uploaded, but ArtCraft couldn't confirm it here. Look in your ArtCraft library (${WHERE}).`,
  'hosted-unavailable': "Can't reach ArtCraft to check an earlier upload. Nothing new was uploaded.",
  unexpected: 'Something went wrong before the upload started. Nothing was uploaded.',
};

export const describeError = (kind: RelayErrorKind): string => ERROR_TEXT[kind];

/** Each different reason once, with how many items it stopped when there was more than one item. */
export function describeFailures({ items, failures }: Pick<UploadOutcome, 'items' | 'failures'>): string {
  const total = items.length + failures.length;
  const reasons = new Map<RelayErrorKind, number>();
  for (const { error } of failures) reasons.set(error, (reasons.get(error) ?? 0) + 1);
  // A cancel is one thing the person did, not one failure per item.
  if (total === 1 || (reasons.size === 1 && reasons.has('aborted') && items.length === 0)) return failures[0] ? ERROR_TEXT[failures[0].error] : '';
  return [...reasons].map(([error, count]) => `${count} of ${total}: ${ERROR_TEXT[error]}`).join(' ');
}

/** What is said when a view closed while its upload was running; empty when there is nothing the person needs to know. */
export function describeAway(outcome: UploadOutcome): string {
  if (outcome.sent > 0) return SUCCESS_TEXT;
  const open = outcome.failures.find(({ error }) => error === 'upload-may-finish' || error === 'uploaded-unconfirmed' || error === 'upload-failed' || error === 'account-changed');
  return open ? ERROR_TEXT[open.error] : '';
}
