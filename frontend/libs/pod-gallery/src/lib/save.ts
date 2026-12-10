// AUTHORED-BY Claude Opus 5.5
import { defaultSniff, SNIFF_WINDOW } from '@jeswr/pod-media-loader';
import type { PodLibrary } from './library.js';
import { readPodOriginal } from './read.js';
import { POD_SAVE_MAX_BYTES, type PodDiskSaver, podSaveFileName } from './saveFile.js';
import type { PodAsset } from './types.js';

/**
 * A closed set: no message, URL or server text. `sign-in`: the pod session ended or was refused.
 * `write-failed`: the app could not write the file (nothing was saved). `write-unconfirmed`: the app
 * gave no clear answer, so the file may or may not have been written. `unavailable`: this library
 * or window cannot save (nothing was saved).
 */
export type PodSaveErrorKind =
  | 'offline'
  | 'sign-in'
  | 'forbidden'
  | 'not-found'
  | 'too-large'
  | 'busy'
  | 'failed'
  | 'write-failed'
  | 'write-unconfirmed'
  | 'unavailable'
  | 'aborted';

export type PodSaveResult = { ok: true; outcome: 'saved' | 'cancelled' } | { ok: false; error: PodSaveErrorKind };

/**
 * Saves one pod item's original to the person's computer. The page reads the bytes itself, through
 * the library's save loader (the pod session's own fetch, inside the library only, capped at
 * `POD_SAVE_MAX_BYTES`), and hands the BYTES to the app's saver, which shows the native save dialog.
 * No URL reaches the app, so nothing without the pod session's credentials is asked to fetch it, and
 * nothing hosted is involved.
 *
 * Takes a `PodAsset` (its content is an opaque address), never a string, so a hosted URL cannot be
 * passed. The suggested name comes from the item's name and the type SNIFFED in the bytes.
 * Nothing is handed over when the read failed, was cut short by an ended session, or is over the cap.
 */
export async function savePodOriginal(library: PodLibrary, asset: PodAsset, saver: PodDiskSaver, options: { signal?: AbortSignal } = {}): Promise<PodSaveResult> {
  const { signal } = options;
  const loader = library.saveLoader;
  if (!loader) return { ok: false, error: 'unavailable' };
  const sessionEnded = () => library.sessionEnded?.() === true;
  const read = await readPodOriginal(loader, asset.content, { ...(signal ? { signal } : {}), sessionEnded });
  if (!read.ok) return { ok: false, error: read.error };
  // A read that finished while the session was ending is not trusted to be the whole file.
  if (sessionEnded()) return { ok: false, error: 'sign-in' };
  if (read.value.bytes.size > POD_SAVE_MAX_BYTES) return { ok: false, error: 'too-large' };
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await read.value.bytes.arrayBuffer());
  } catch {
    return { ok: false, error: 'failed' };
  }
  if (signal?.aborted) return { ok: false, error: 'aborted' };
  const sniffed = defaultSniff(bytes.subarray(0, SNIFF_WINDOW), bytes.byteLength);
  const suggestedName = podSaveFileName(asset.name, sniffed?.extension);
  let answer: Awaited<ReturnType<PodDiskSaver['save']>>;
  try {
    answer = await saver.save({ bytes, suggestedName });
  } catch {
    // The request may have reached the app and the file may be in place: do not say nothing was saved.
    return { ok: false, error: 'write-unconfirmed' };
  }
  switch (answer) {
    case 'saved':
    case 'cancelled':
      return { ok: true, outcome: answer };
    case 'too-large':
      return { ok: false, error: 'too-large' };
    case 'failed':
      return { ok: false, error: 'write-failed' };
    case 'refused':
      return { ok: false, error: 'unavailable' };
    default:
      return { ok: false, error: 'write-unconfirmed' };
  }
}
