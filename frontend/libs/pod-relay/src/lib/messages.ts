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
  "This sends a copy of the file, and the name shown below, to ArtCraft's servers, which are not your pod. ArtCraft will keep it in your ArtCraft library. ArtCraft is asked to keep it private to your account, but ArtCraft's servers decide that and ArtCraft does not confirm it. Your pod keeps the original, and ArtCraft will not copy it back to your pod.";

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
  starting: 'Getting ready to upload',
  uploading: 'Uploading to ArtCraft',
  recording: 'Finishing up',
};

/**
 * The gallery hides uploads from "All" until "Show uploads" is ticked (a stored preference), so the text
 * says where the item is rather than promising it is in view.
 */
export const SUCCESS_TEXT = 'Added to your ArtCraft library as an upload. In the ArtCraft gallery it is under "Uploaded", or shown with "Show uploads".';
export const ALREADY_TEXT = 'This file is already in your ArtCraft library. Nothing was uploaded.';

/** One closed sentence per failure. No pod text, URL, token or server message is ever shown. */
export const ERROR_TEXT: Record<RelayErrorKind, string> = {
  declined: 'Nothing was uploaded.',
  aborted: 'Cancelled. Nothing was uploaded.',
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
  'upload-failed': 'ArtCraft did not confirm the upload. The file may or may not have arrived: if it did, it is an upload in your ArtCraft library, under "Uploaded" in the ArtCraft gallery, or shown with "Show uploads". Trying again sends the same upload request.',
  'upload-may-finish': 'The upload had already started when it was cancelled, so the file may still arrive. If it does, it is an upload in your ArtCraft library, under "Uploaded" in the ArtCraft gallery, or shown with "Show uploads".',
  'uploaded-unconfirmed': 'The file was uploaded to ArtCraft, but ArtCraft could not finish confirming it here. It should be an upload in your ArtCraft library, under "Uploaded" in the ArtCraft gallery, or shown with "Show uploads".',
  'hosted-unavailable': "ArtCraft's servers could not be reached to check an earlier upload. Nothing new was uploaded. Try again in a moment.",
  unexpected: 'Something went wrong in ArtCraft before the upload started. Nothing was uploaded. Try again.',
};

export const describeError = (kind: RelayErrorKind): string => ERROR_TEXT[kind];
