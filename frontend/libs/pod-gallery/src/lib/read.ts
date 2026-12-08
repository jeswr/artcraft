import type { MediaLoader } from '@jeswr/pod-media-loader';
import { type PodMediaAddress, unwrapPodMediaAddress } from './address.js';

/** A closed set: no message, URL or server text. `sign-in`: the pod session ended or was refused. */
export type PodReadErrorKind = 'offline' | 'sign-in' | 'forbidden' | 'not-found' | 'too-large' | 'busy' | 'aborted' | 'failed';

export type PodReadResult = { ok: true; value: { bytes: Blob } } | { ok: false; error: PodReadErrorKind };

/**
 * Reads the whole file at a pod address through a media loader: inside the library's storage only,
 * bounded by the loader's byte limit, counted against its budget. It is for the one caller that
 * needs the bytes themselves (the import into the hosted library), never for display: the loader
 * is asked in its `inert` mode, so a type it would not show is still read, and the CALLER must
 * sniff and decide what the bytes are.
 */
export async function readPodOriginal(
  loader: MediaLoader,
  address: PodMediaAddress,
  options: { signal?: AbortSignal; sessionEnded?: () => boolean } = {},
): Promise<PodReadResult> {
  const { signal, sessionEnded } = options;
  const acquired = await loader.acquire(unwrapPodMediaAddress(address), { inert: true, ...(signal ? { signal } : {}) });
  if (!acquired.ok) {
    const code = acquired.error.code;
    if (signal?.aborted || code === 'aborted' || code === 'purged') return { ok: false, error: 'aborted' };
    if ((code === 'offline' || code === 'forbidden' || code === 'failed') && sessionEnded?.() === true) return { ok: false, error: 'sign-in' };
    if (code === 'offline' || code === 'forbidden' || code === 'not-found' || code === 'too-large') return { ok: false, error: code };
    return { ok: false, error: code === 'over-budget' ? 'busy' : 'failed' };
  }
  const handle = acquired.value;
  try {
    const response = await fetch(handle.url, signal ? { signal } : {});
    const bytes = await response.blob();
    return { ok: true, value: { bytes } };
  } catch {
    return { ok: false, error: signal?.aborted ? 'aborted' : 'failed' };
  } finally {
    handle.release();
    // The one reader keeps nothing: the entry (up to the import's size ceiling) is not left cached.
    loader.invalidate(unwrapPodMediaAddress(address));
  }
}
