// AUTHORED-BY Claude Opus 5.6
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mintPodMediaAddress } from './address.js';
import { drawPodStill } from './still.js';
import { fakeLoader } from './testing.js';

const address = mintPodMediaAddress('https://pod.example/lib/2026/06/b1.png');
const drawImage = vi.fn();

/** jsdom decodes and paints nothing: say how large the picture is, and record what is painted. */
function stub(width: number, height: number, decode: () => Promise<void> = async () => undefined) {
  const images: HTMLImageElement[] = [];
  Object.defineProperty(HTMLImageElement.prototype, 'decode', { configurable: true, value(this: HTMLImageElement) { images.push(this); return decode(); } });
  vi.spyOn(HTMLImageElement.prototype, 'naturalWidth', 'get').mockReturnValue(width);
  vi.spyOn(HTMLImageElement.prototype, 'naturalHeight', 'get').mockReturnValue(height);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((() => ({ drawImage })) as never);
  return images;
}
function loaderWith(contentType = 'image/png') {
  const release = vi.fn();
  const loader = fakeLoader();
  loader.acquire.mockResolvedValue({ ok: true, value: { url: 'blob:secret', contentType, bytes: 1, release } });
  return { loader, release };
}

afterEach(() => {
  vi.restoreAllMocks();
  drawImage.mockReset();
  delete (HTMLImageElement.prototype as { decode?: unknown }).decode;
});

describe('drawPodStill', () => {
  it('paints the picture at the size asked for, and releases its URL before answering', async () => {
    const images = stub(4000, 1000);
    const { loader, release } = loaderWith();
    const still = await drawPodStill(loader, address, { maxEdge: 1000 });
    if (!still.ok) throw new Error(still.error);
    expect([still.value.width, still.value.height]).toEqual([1000, 250]);
    expect(drawImage).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
    expect(images[0]!.hasAttribute('src')).toBe(false);
    expect(still.value.outerHTML).not.toContain('blob:');
  });

  it('never enlarges a small picture', async () => {
    stub(16, 8);
    const still = await drawPodStill(loaderWith().loader, address, { maxEdge: 1000 });
    expect(still.ok && [still.value.width, still.value.height]).toEqual([16, 8]);
  });

  it('refuses a file that is not a picture, one that does not decode and one that was stopped, always releasing', async () => {
    stub(10, 10);
    const video = loaderWith('video/mp4');
    expect(await drawPodStill(video.loader, address, { maxEdge: 10 })).toEqual({ ok: false, error: 'unsupported-type' });
    expect(video.release).toHaveBeenCalledTimes(1);

    stub(10, 10, async () => { throw new Error('bad'); });
    const broken = loaderWith();
    expect(await drawPodStill(broken.loader, address, { maxEdge: 10 })).toEqual({ ok: false, error: 'failed' });
    expect(broken.release).toHaveBeenCalledTimes(1);

    const abort = new AbortController();
    stub(10, 10, async () => abort.abort());
    const stopped = loaderWith();
    expect(await drawPodStill(stopped.loader, address, { maxEdge: 10, signal: abort.signal })).toEqual({ ok: false, error: 'aborted' });
    expect(stopped.release).toHaveBeenCalledTimes(1);
    expect(drawImage).not.toHaveBeenCalled();
  });

  it('answers the loader’s own reason', async () => {
    const loader = fakeLoader();
    loader.acquire.mockResolvedValue({ ok: false, error: { code: 'too-large', message: 'x' } } as never);
    expect(await drawPodStill(loader, address, { maxEdge: 10 })).toEqual({ ok: false, error: 'too-large' });
  });
});
