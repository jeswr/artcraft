// @vitest-environment jsdom
// AUTHORED-BY Claude Opus 5.6
import type { MediaLoader, MediaLoaderEvent } from '@jeswr/pod-media-loader';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mintPodMediaAddress } from './address.js';
import type { PodImageView } from './PodMedia.js';
import { SHRUNK_CONCURRENT, shrink, shrunkSide } from './shrunk.js';
import { PodTilePicture } from './TilePicture.js';

const BIG = { width: 4000, height: 2000 };
beforeEach(() => {
  Object.defineProperty(HTMLImageElement.prototype, 'decode', { configurable: true, value: async () => undefined });
  Object.defineProperty(HTMLImageElement.prototype, 'naturalWidth', { configurable: true, get: () => BIG.width });
  Object.defineProperty(HTMLImageElement.prototype, 'naturalHeight', { configurable: true, get: () => BIG.height });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((() => ({ drawImage: () => undefined })) as never);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  for (const name of ['decode', 'naturalWidth', 'naturalHeight']) Reflect.deleteProperty(HTMLImageElement.prototype, name);
});

type Answer = string | { code: string };

/** A loader that waits for `open()` before each answer, counting what is held. */
function fakeLoader(answer: (url: string) => Answer = () => 'blob:x') {
  const listeners = new Set<(event: MediaLoaderEvent) => void>();
  const waiting: (() => void)[] = [];
  const state = { held: 0, most: 0, asked: [] as string[], gated: false };
  const loader = {
    acquire: async (url: string) => {
      state.asked.push(url);
      state.held++;
      state.most = Math.max(state.most, state.held);
      if (state.gated) await new Promise<void>((resolve) => waiting.push(resolve));
      const said = answer(url);
      if (typeof said !== 'string') {
        state.held--;
        return { ok: false, error: { code: said.code, message: '' } };
      }
      return { ok: true, value: { url: said, contentType: 'image/png', bytes: 1, release: () => void state.held-- } };
    },
    invalidate: vi.fn(),
    subscribe: (listener: (event: MediaLoaderEvent) => void) => (listeners.add(listener), () => listeners.delete(listener)),
  };
  return { loader: loader as unknown as MediaLoader, state, invalidate: loader.invalidate, open: () => waiting.splice(0).forEach((go) => go()), purge: () => listeners.forEach((one) => one('purge')) };
}
const live = () => new AbortController().signal;
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('drawing an original small', () => {
  it('draws it to the size asked, lets the file go, and serves it from the drawing next time', async () => {
    const f = fakeLoader();
    const first = await shrink(f.loader, 'u1', 256, live());
    expect(first.ok && [first.picture.width, first.picture.height]).toEqual([256, 128]);
    expect(f.state.held).toBe(0);
    expect(f.invalidate).toHaveBeenCalledWith('u1');
    await shrink(f.loader, 'u1', 256, live());
    expect(f.state.asked).toEqual(['u1']);
  });

  it('reads a few at a time, and never one that was given up before its turn', async () => {
    const f = fakeLoader();
    f.state.gated = true;
    const gone = new AbortController();
    const all = ['a', 'b', 'c', 'd', 'e'].map((url) => shrink(f.loader, url, 128, url === 'd' ? gone.signal : live()));
    expect(f.state.asked).toEqual(['a', 'b', 'c']);
    gone.abort();
    f.state.gated = false;
    f.open();
    const done = await Promise.all(all);
    expect(done.map((one) => one.ok)).toEqual([true, true, true, false, true]);
    expect(f.state.asked).toEqual(['a', 'b', 'c', 'e']);
    expect(f.state.most).toBe(SHRUNK_CONCURRENT);
  });

  it('forgets every drawing when the loader is purged, also one still being made', async () => {
    const f = fakeLoader();
    await shrink(f.loader, 'u1', 128, live());
    f.state.gated = true;
    const late = shrink(f.loader, 'u2', 128, live());
    f.purge();
    f.state.gated = false;
    f.open();
    expect(await late).toEqual({ ok: false, code: 'purged' });
    await shrink(f.loader, 'u1', 128, live());
    expect(f.state.asked).toEqual(['u1', 'u2', 'u1']);
  });

  it('keeps a bounded number of drawings, dropping the least recently used', async () => {
    const f = fakeLoader();
    // 512 x 256 each: 61 fit in 8 million pixels.
    for (let i = 0; i < 62; i++) await shrink(f.loader, `u${i}`, 512, live());
    f.state.asked.length = 0;
    await shrink(f.loader, 'u61', 512, live());
    await shrink(f.loader, 'u0', 512, live());
    expect(f.state.asked).toEqual(['u0']);
  });

  it('picks a drawing size for the tile and the screen', () => {
    expect([shrunkSide(80, 1), shrunkSide(200, 1), shrunkSide(200, 2), shrunkSide(900, 3)]).toEqual([128, 256, 512, 512]);
  });
});

describe('the picture on a tile', () => {
  const content = mintPodMediaAddress('https://pod.example/full.png');
  const thumbnail = mintPodMediaAddress('https://pod.example/thumb.png');
  function show(thumb: Answer | null, original: Answer = 'blob:full', kind: 'image' | 'video' = 'image') {
    const tile = fakeLoader(() => thumb ?? 'blob:none');
    const full = fakeLoader(() => original);
    let view!: PodImageView;
    render(
      <PodTilePicture library={{ tileLoader: tile.loader, originalTileLoader: full.loader }} asset={{ kind, content, thumbnail: thumb === null ? null : thumbnail }} size={100}>
        {(next) => ((view = next), next.media)}
      </PodTilePicture>,
    );
    return { full, view: () => view };
  }

  it('is the thumbnail when that can be shown, and the original is not read', async () => {
    const { full, view } = show('blob:thumb');
    await waitFor(() => expect(view().status).toBe('ready'));
    expect(document.querySelector('img')).toBeTruthy();
    expect(full.state.asked).toEqual([]);
  });

  it.each([[null], [{ code: 'not-found' }], [{ code: 'too-large' }], [{ code: 'unsupported-type' }]])('is the original drawn small when the thumbnail is %o', async (thumb) => {
    const { full, view } = show(thumb);
    await waitFor(() => expect(view().status).toBe('ready'));
    expect(document.querySelector('canvas')).toBeTruthy();
    expect(full.state.held).toBe(0);
    // Neither the page nor the element's props lead to the file's address.
    expect(document.body.innerHTML).not.toContain('blob:');
    expect(Object.keys((view().media as { props: object }).props)).toEqual(['picture', 'className']);
  });

  it('does not read originals to work around a pod that cannot be reached, nor for a video', async () => {
    const offline = show({ code: 'offline' });
    await waitFor(() => expect(offline.view().errorCode).toBe('offline'));
    expect(offline.full.state.asked).toEqual([]);
    cleanup();
    const video = show(null, 'blob:full', 'video');
    await act(flush);
    expect(video.view().media).toBeNull();
    expect(video.full.state.asked).toEqual([]);
  });

  it('says why the original could not be shown, and tries again', async () => {
    let answer: Answer = { code: 'offline' };
    const full = fakeLoader(() => answer);
    let view!: PodImageView;
    render(
      <PodTilePicture library={{ tileLoader: fakeLoader().loader, originalTileLoader: full.loader }} asset={{ kind: 'image', content, thumbnail: null }} size={100}>
        {(next) => ((view = next), next.media)}
      </PodTilePicture>,
    );
    await waitFor(() => expect(view.errorCode).toBe('offline'));
    answer = 'blob:full';
    act(() => view.retry());
    await waitFor(() => expect(view.status).toBe('ready'));
  });
});
