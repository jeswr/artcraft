// @vitest-environment jsdom
// AUTHORED-BY Claude Opus 5.5
import type { MediaLoader } from '@jeswr/pod-media-loader';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { isValidElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as media from './media.js';
import { mintPodMediaAddress, PodImage, type PodImageView, PodOriginal, type PodOriginalView } from './media.js';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const BLOB = 'blob:test/1';

/** A loader that hands out one `blob:` URL of the given sniffed type, and counts holds. */
function fakeLoader(contentType = 'image/png') {
  const holds = { acquired: 0, released: 0 };
  const loader = {
    acquire: vi.fn(async () => {
      holds.acquired++;
      return { ok: true as const, value: { url: BLOB, contentType, bytes: 10, release: () => void holds.released++ } };
    }),
    subscribe: () => () => undefined,
  } as unknown as MediaLoader;
  return { loader, holds };
}

/** Every string reachable from a value, through objects, arrays and React element props. */
function strings(value: unknown, seen = new Set<unknown>()): string[] {
  if (typeof value === 'string') return [value];
  if (value === null || typeof value !== 'object' || seen.has(value)) return [];
  seen.add(value);
  if (isValidElement(value)) return strings((value as { props: unknown }).props, seen);
  return Object.values(value as Record<string, unknown>).flatMap((v) => strings(v, seen));
}

function capture<V>(): { views: V[]; render: (view: V) => ReactNode } {
  const views: V[] = [];
  return { views, render: (view) => (views.push(view), (view as { media: ReactNode }).media) };
}

function reducedMotion(on: boolean) {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: on && query.includes('reduce'), addEventListener: () => undefined, removeEventListener: () => undefined }));
}

const ANIMATED_GIF = Uint8Array.from([
  ...Array.from('GIF89a', (c) => c.charCodeAt(0)), 1, 0, 1, 0, 0, 0, 0,
  0x21, 0xff, 11, ...Array.from('NETSCAPE2.0', (c) => c.charCodeAt(0)), 3, 1, 0, 0, 0, 0x3b,
]);
const STILL_PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 1, ...Array.from('IDAT', (c) => c.charCodeAt(0)), 0, 0, 0, 0, 0]);

describe('the media entry point hands out no URL', () => {
  it('exports no hook or accessor that returns a string URL', () => {
    const names = Object.keys(media);
    for (const hidden of ['usePodMedia', 'usePodOriginal', 'unwrapPodMediaAddress', 'useMedia']) expect(names).not.toContain(hidden);
  });

  it('PodImage reports a status, an error code, a retry and an element, none of which carries the blob URL', async () => {
    const { loader } = fakeLoader();
    const seen = capture<PodImageView>();
    render(<PodImage loader={loader} address={mintPodMediaAddress('https://pod.example/t.png')} alt="">{seen.render}</PodImage>);
    await waitFor(() => expect(document.querySelector('img')).not.toBeNull());
    const ready = seen.views.at(-1) as PodImageView;
    expect(ready.status).toBe('ready');
    // @ts-expect-error the view has no url
    expect(ready.url).toBeUndefined();
    for (const view of seen.views) expect(strings(view).filter((s) => s.startsWith('blob:'))).toEqual([]);
    expect(strings(seen.views).join(' ')).not.toContain('pod.example');
  });

  it('PodOriginal reports what the bytes are and carries no URL either', async () => {
    const { loader } = fakeLoader('video/mp4');
    const seen = capture<PodOriginalView>();
    render(<PodOriginal loader={loader} address={mintPodMediaAddress('https://pod.example/v.mp4')} label="Clip">{seen.render}</PodOriginal>);
    await waitFor(() => expect(document.querySelector('video')).not.toBeNull());
    expect(seen.views.at(-1)?.kind).toBe('video');
    for (const view of seen.views) expect(strings(view).filter((s) => s.startsWith('blob:'))).toEqual([]);
  });
});

describe('the elements keep their guarantees', () => {
  it('a picture cannot be dragged out and has no context menu', async () => {
    render(<PodImage loader={fakeLoader().loader} address={mintPodMediaAddress('https://pod.example/t.png')} alt="A fox" />);
    const img = await screen.findByAltText('A fox');
    expect(img.getAttribute('src')).toBe(BLOB);
    expect(img.getAttribute('draggable')).toBe('false');
    expect(fireEvent.contextMenu(img)).toBe(false);
    expect(fireEvent.dragStart(img)).toBe(false);
  });

  it('a video has no download, remote-playback or picture-in-picture entry; an audio has no download or remote playback', async () => {
    render(<PodOriginal loader={fakeLoader('video/mp4').loader} address={mintPodMediaAddress('https://pod.example/v.mp4')} label="Clip" />);
    const video = await screen.findByLabelText('Clip');
    expect(video.tagName).toBe('VIDEO');
    expect(video.getAttribute('controlslist')).toContain('nodownload');
    expect(video.getAttribute('controlslist')).toContain('noremoteplayback');
    expect(video.hasAttribute('disablepictureinpicture')).toBe(true);
    expect(fireEvent.contextMenu(video)).toBe(false);
    cleanup();
    render(<PodOriginal loader={fakeLoader('audio/mpeg').loader} address={mintPodMediaAddress('https://pod.example/a.mp3')} label="Song" />);
    const audio = await screen.findByLabelText('Song');
    expect(audio.tagName).toBe('AUDIO');
    expect(audio.getAttribute('controlslist')).toContain('nodownload');
    expect(audio.getAttribute('controlslist')).toContain('noremoteplayback');
    expect(fireEvent.contextMenu(audio)).toBe(false);
  });

  it('a file of a type that is not media gets no element', async () => {
    const seen = capture<PodOriginalView>();
    render(<PodOriginal loader={fakeLoader('application/octet-stream').loader} address={mintPodMediaAddress('https://pod.example/x')} label="X">{seen.render}</PodOriginal>);
    await waitFor(() => expect(seen.views.at(-1)?.kind).toBe('other'));
    expect(seen.views.at(-1)?.media).toBeNull();
  });

  it('gives its hold back on unmount', async () => {
    const { loader, holds } = fakeLoader();
    const view = render(<PodImage loader={loader} address={mintPodMediaAddress('https://pod.example/t.png')} alt="" />);
    await waitFor(() => expect(holds.acquired).toBe(1));
    view.unmount();
    expect(holds.released).toBe(holds.acquired);
  });
});

describe('animated pictures and reduced motion', () => {
  it('plays an animation, without reading its bytes, when reduced motion is not requested', async () => {
    reducedMotion(false);
    const fetch = vi.fn(async () => new Response(ANIMATED_GIF));
    vi.stubGlobal('fetch', fetch);
    render(<PodImage loader={fakeLoader('image/gif').loader} address={mintPodMediaAddress('https://pod.example/t.gif')} alt="Loop" reducedMotion="respect" />);
    await screen.findByAltText('Loop');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('with reduced motion, does not show an animation it cannot freeze, and says so to the caller', async () => {
    reducedMotion(true);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(ANIMATED_GIF)));
    const seen = capture<PodImageView>();
    render(<PodImage loader={fakeLoader('image/gif').loader} address={mintPodMediaAddress('https://pod.example/t.gif')} alt="Loop" reducedMotion="respect">{seen.render}</PodImage>);
    await waitFor(() => expect(seen.views.at(-1)?.motionHidden).toBe(true));
    expect(document.querySelector('img')).toBeNull();
    // No frame of it was ever on screen while the bytes were checked.
    expect(seen.views.some((view) => view.media !== null)).toBe(false);
  });

  it('with reduced motion, shows a still picture once its bytes say it is still', async () => {
    reducedMotion(true);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(STILL_PNG)));
    render(<PodImage loader={fakeLoader('image/png').loader} address={mintPodMediaAddress('https://pod.example/t.png')} alt="Still" reducedMotion="respect" />);
    await screen.findByAltText('Still');
  });

  it('with reduced motion, treats unreadable bytes as motion: not shown', async () => {
    reducedMotion(true);
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('blocked'))));
    const seen = capture<PodImageView>();
    render(<PodImage loader={fakeLoader('image/png').loader} address={mintPodMediaAddress('https://pod.example/t.png')} alt="" reducedMotion="respect">{seen.render}</PodImage>);
    await waitFor(() => expect(seen.views.at(-1)?.motionHidden).toBe(true));
  });

  it('a viewer image (no reducedMotion) plays whatever the system setting', async () => {
    reducedMotion(true);
    const fetch = vi.fn(async () => new Response(ANIMATED_GIF));
    vi.stubGlobal('fetch', fetch);
    render(<PodOriginal loader={fakeLoader('image/gif').loader} address={mintPodMediaAddress('https://pod.example/o.gif')} label="Loop" />);
    await screen.findByAltText('Loop');
    expect(fetch).not.toHaveBeenCalled();
  });
});
