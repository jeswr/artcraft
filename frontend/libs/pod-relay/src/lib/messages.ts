import type { ImportPreview, ImportStage, RelayErrorKind } from './types.js';

/** The action's name, in our own words. */
export const ADD_LABEL = 'Add to ArtCraft library';
/** What an item that was added already says, instead of the action. */
export const IMPORTED_LABEL = 'In your ArtCraft library';
export const CONFIRM_TITLE = 'Upload this file to ArtCraft?';
export const CONFIRM_YES = 'Upload to ArtCraft';
export const CONFIRM_NO = 'Cancel';
export const CANCEL_IMPORT = 'Cancel upload';

/**
 * Said before the first upload. It is a statement of fact about where the bytes go, not a choice
 * of words to make the step easy to click through.
 */
export const CONFIRM_BODY =
  "This sends a copy of the file to ArtCraft's servers, which are not your pod. ArtCraft will keep it in your ArtCraft library, sent as a private item. Your pod keeps the original, and ArtCraft will not copy it back to your pod.";

export function describeSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

/** "Photo, image/png, 1.2 MiB": what will be sent. The name is the pod's own text and is shown as text. */
export function describePreview(preview: ImportPreview): string {
  const kind = preview.kind === 'image' ? 'Image' : 'Video';
  return `${kind}, ${preview.contentType}, ${describeSize(preview.size)}`;
}

/** Spoken through the live region as the import moves. */
export const STAGE_TEXT: Record<ImportStage, string> = {
  reading: 'Reading the file from your pod',
  checking: 'Checking the file',
  confirming: 'Waiting for your answer',
  uploading: 'Uploading to ArtCraft',
  recording: 'Finishing up',
};

export const SUCCESS_TEXT = 'Added to your ArtCraft library. It now shows in the ArtCraft gallery.';
export const ALREADY_TEXT = 'This file is already in your ArtCraft library.';

/** One closed sentence per failure. No pod text, URL, token or server message is ever shown. */
export const ERROR_TEXT: Record<RelayErrorKind, string> = {
  declined: 'Nothing was uploaded.',
  aborted: 'Cancelled. Nothing more was uploaded.',
  'not-signed-in': 'Sign in to your pod and to ArtCraft, then try again. Nothing was uploaded.',
  'account-changed': 'The account changed while this was running. If the file was uploaded, it went to the account you started with.',
  offline: "Your pod can't be reached, so nothing was uploaded. Check your connection and try again.",
  forbidden: 'Your pod refused to give ArtCraft this file. Nothing was uploaded.',
  'not-found': 'This file is no longer in your pod. Nothing was uploaded.',
  busy: "ArtCraft is busy reading another file. Wait a moment and try again. Nothing was uploaded.",
  'too-large': "This file is too large to add to ArtCraft. Nothing was uploaded.",
  'unsupported-type': "This file isn't a picture or video type ArtCraft can add. Nothing was uploaded.",
  'no-hosted-path': "ArtCraft can't add this kind of file from your pod yet (3D models and audio are not supported). Nothing was uploaded.",
  'read-failed': "Couldn't read this file from your pod. Nothing was uploaded.",
  'journal-unavailable': "ArtCraft couldn't save its local record of this, so it did not upload anything.",
  'upload-failed': "ArtCraft's servers did not accept the file. Try again in a moment.",
  'hosted-unavailable': "ArtCraft's servers could not be reached to finish this. If the file was uploaded, trying again will not upload it twice.",
};
