// AUTHORED-BY Claude Opus 5.6
import type { MediaErrorCode, MediaLoader } from '@jeswr/pod-media-loader';
import { type PodMediaAddress, unwrapPodMediaAddress } from './address.js';

/** Why no still came back: the loader's own code, `aborted`, or `unsupported-type` for a file that is no picture. */
export type PodStillResult = { ok: true; value: HTMLCanvasElement } | { ok: false; error: MediaErrorCode };

/**
 * One pod picture painted onto a canvas of its own, at most `maxEdge` pixels on its longer side, for
 * a caller that draws pictures itself (a mood board's canvas) and cannot place a sealed element. The
 * file is read through `loader`, painted once, and its `blob:` URL is released before this answers, so
 * neither the canvas nor the answer carries a URL. The first frame of an animation is painted. The type
 * is the one the loader sniffed in the bytes: anything but a picture is refused.
 */
export async function drawPodStill(
  loader: MediaLoader,
  address: PodMediaAddress,
  { maxEdge, signal }: { maxEdge: number; signal?: AbortSignal },
): Promise<PodStillResult> {
  const acquired = await loader.acquire(unwrapPodMediaAddress(address), signal ? { signal } : {});
  if (!acquired.ok) return { ok: false, error: acquired.error.code };
  const { url, contentType, release } = acquired.value;
  const image = new Image();
  try {
    if (signal?.aborted) return { ok: false, error: 'aborted' };
    if (!contentType.startsWith('image/')) return { ok: false, error: 'unsupported-type' };
    image.src = url;
    await image.decode();
    if (signal?.aborted) return { ok: false, error: 'aborted' };
    const { naturalWidth: width, naturalHeight: height } = image;
    const scale = Math.min(1, maxEdge / Math.max(width, height, 1));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const context = canvas.getContext('2d');
    if (!context) return { ok: false, error: 'failed' };
    context.imageSmoothingQuality = 'high';
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return { ok: true, value: canvas };
  } catch {
    return { ok: false, error: signal?.aborted ? 'aborted' : 'failed' };
  } finally {
    image.removeAttribute('src');
    release();
  }
}
