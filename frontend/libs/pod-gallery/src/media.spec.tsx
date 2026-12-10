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
function fakeLoader(contentType = 'image/png', blobUrl = BLOB) {
  const holds = { acquired: 0, released: 0 };
  const loader = {
    acquire: vi.fn(async () => {
      holds.acquired++;
      return { ok: true as const, value: { url: blobUrl, contentType, bytes: 10, release: () => void holds.released++ } };
    }),
    subscribe: () => () => undefined,
  } as unknown as MediaLoader;
  return { loader, holds };
}

/**
 * Every string reachable from a value, through objects, arrays and React element props. A DOM
 * element's URL lives in prototype accessors that `Object.values` does not list, so `src`,
 * `currentSrc` and the `src` attribute are read from any element found.
 */
function strings(value: unknown, seen = new Set<unknown>()): string[] {
  if (typeof value === 'string') return [value];
  if (value === null || (typeof value !== 'object' && typeof value !== 'function') || seen.has(value)) return [];
  seen.add(value);
  if (isValidElement(value)) {
    const props = strings(value.props, seen);
    if (typeof value.type !== 'function') return props;
    let output: unknown;
    try {
      // A render-prop consumer can call a function component directly, outside React.
      output = (value.type as (props: unknown) => unknown)(value.props);
    } catch (error) {
      return [...props, String(error), ...strings(error, seen)];
    }
    return [...props, ...strings(output, seen)];
  }
  const found: string[] = [];
  if (typeof Element !== 'undefined' && value instanceof Element) {
    const node = value as Element & { src?: unknown; currentSrc?: unknown };
    found.push(...strings(node.src, seen), ...strings(node.currentSrc, seen), ...strings(node.getAttribute('src'), seen));
  }
  return [...found, ...Object.values(value as Record<string, unknown>).flatMap((v) => strings(v, seen))];
}

/**
 * Lets jsdom reach the still-frame path: `decode()` resolves, a 2D canvas draws, and (unless
 * `bitmap` is false) `createImageBitmap` makes a bitmap. Returns what was drawn and decoded.
 */
function stubFrameSupport({ bitmap = true, decode = async () => undefined }: { bitmap?: boolean; decode?: () => Promise<void> } = {}) {
  const drawn: unknown[] = [];
  const decoded: HTMLImageElement[] = [];
  const bitmaps: { width: number; height: number; close: ReturnType<typeof vi.fn> }[] = [];
  Object.defineProperty(HTMLImageElement.prototype, 'decode', {
    configurable: true,
    value(this: HTMLImageElement) {
      decoded.push(this);
      return decode();
    },
  });
  const getContext = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((() => ({ drawImage: (source: unknown) => void drawn.push(source) })) as never);
  if (bitmap) {
    vi.stubGlobal('createImageBitmap', vi.fn(async () => {
      const made = { width: 4, height: 3, close: vi.fn() };
      bitmaps.push(made);
      return made;
    }));
  } else vi.stubGlobal('createImageBitmap', undefined);
  return {
    drawn,
    decoded,
    bitmaps,
    restore() {
      Reflect.deleteProperty(HTMLImageElement.prototype, 'decode');
      getContext.mockRestore();
    },
  };
}

let frameSupport: ReturnType<typeof stubFrameSupport> | null = null;
afterEach(() => {
  frameSupport?.restore();
  frameSupport = null;
});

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
    for (const view of seen.views) expect(strings(view).filter((s) => s.includes('blob:'))).toEqual([]);
    expect(strings(seen.views).join(' ')).not.toContain('pod.example');
  });

  it.each(['image/png', 'video/mp4', 'audio/mpeg'])('keeps the %s URL out of component output even when hooks can run', async (type) => {
    const output: ReactNode[] = [];
    function Inspect({ media }: { media: ReactNode }) {
      let element = media;
      while (isValidElement(element) && typeof element.type === 'function') {
        element = (element.type as (props: unknown) => ReactNode)(element.props);
        output.push(element);
      }
      return <>{element}</>;
    }
    const mounted = render(
      <PodOriginal loader={fakeLoader(type).loader} address={mintPodMediaAddress('https://pod.example/file')} label="Preview">
        {(view) => view.media && <Inspect media={view.media} />}
      </PodOriginal>,
    );
    await waitFor(() => expect(mounted.container.querySelector('img, video, audio')?.getAttribute('src')).toBe(BLOB));
    expect(output.length).toBeGreaterThan(0);
    expect(strings(output).join(' ')).not.toContain(BLOB);
  });

  it.each([['video', 'video/mp4'], ['audio', 'audio/mpeg']])('PodOriginal %s has no URL in its view or recursively called components', async (kind, type) => {
    const { loader } = fakeLoader(type);
    const seen = capture<PodOriginalView>();
    render(<PodOriginal loader={loader} address={mintPodMediaAddress('https://pod.example/v.mp4')} label="Clip">{seen.render}</PodOriginal>);
    await waitFor(() => expect(document.querySelector(kind)?.getAttribute('src')).toBe(BLOB));
    expect(seen.views.at(-1)?.kind).toBe(kind);
    for (const view of seen.views) expect(strings(view).filter((s) => s.includes('blob:'))).toEqual([]);
  });
});

describe('the still frame hands out no URL either', () => {
  for (const bitmap of [true, false]) {
    it(`with reduced motion, an animation's first frame (${bitmap ? 'an ImageBitmap' : 'the sealed image'}) is drawn on a canvas and no view, prop or element carries the blob URL`, async () => {
      reducedMotion(true);
      frameSupport = stubFrameSupport({ bitmap });
      vi.stubGlobal('fetch', vi.fn(async () => new Response(ANIMATED_GIF)));
      const seen = capture<PodImageView>();
      render(<PodImage loader={fakeLoader('image/gif').loader} address={mintPodMediaAddress('https://pod.example/t.gif')} alt="Loop" reducedMotion="respect">{seen.render}</PodImage>);
      await waitFor(() => expect(document.querySelector('canvas[data-pod-still-frame]')).not.toBeNull());
      expect(document.querySelector('img')).toBeNull();
      expect(seen.views.at(-1)?.motionHidden).toBe(false);
      expect(seen.views.at(-1)?.motionStilled).toBe('animated');
      // The frame was drawn from the bitmap where one could be made, else from the decoded image.
      expect(frameSupport.drawn).toHaveLength(1);
      if (bitmap) {
        expect(frameSupport.drawn[0]).toBe(frameSupport.bitmaps[0]);
        // The decoded image no longer holds the URL.
        expect(frameSupport.decoded[0]?.getAttribute('src')).toBeNull();
      } else expect(frameSupport.drawn[0]).toBe(frameSupport.decoded[0]);
      for (const view of seen.views) expect(strings(view).filter((s) => s.includes('blob:'))).toEqual([]);
      const canvas = document.querySelector('canvas') as HTMLCanvasElement;
      expect(canvas.getAttribute('src')).toBeNull();
      expect(canvas.outerHTML).not.toContain('blob:');
      expect(canvas.getAttribute('aria-label')).toBe('Loop');
    });
  }

  it('the walker does find a URL held by an element prop (so the tests above can fail)', () => {
    const image = new Image();
    image.src = BLOB;
    expect(strings({ props: { image } })).toContain(BLOB);
    const Inner = () => <img src={BLOB} alt="" />;
    const Outer = () => <Inner />;
    expect(strings(<Outer />)).toContain(BLOB);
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
    const view = render(<PodImage loader={loader} address={mintPodMediaAddress('https://pod.example/t.png')} alt="Tile" />);
    const img = await screen.findByAltText('Tile');
    expect(img.getAttribute('src')).toBe(BLOB);
    view.unmount();
    expect(img.hasAttribute('src')).toBe(false);
    expect(holds.acquired).toBe(1);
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
    await waitFor(() => expect(seen.views.at(-1)?.motionHidden).toBe('animated'));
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
    // Unreadable is not "animated": the caller says it may be animated.
    await waitFor(() => expect(seen.views.at(-1)?.motionHidden).toBe('unchecked'));
  });

  it('a URL revoked or purged during the check ends hidden, with no unhandled rejection', async () => {
    reducedMotion(true);
    frameSupport = stubFrameSupport({ decode: () => Promise.reject(new DOMException('revoked', 'EncodingError')) });
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('Failed to fetch'))));
    const seen = capture<PodImageView>();
    render(<PodImage loader={fakeLoader('image/gif').loader} address={mintPodMediaAddress('https://pod.example/t.gif')} alt="" reducedMotion="respect">{seen.render}</PodImage>);
    await waitFor(() => expect(seen.views.at(-1)?.motionHidden).toBe('unchecked'));
    expect(seen.views.at(-1)?.media).toBeNull();
    expect(frameSupport.decoded[0]?.getAttribute('src')).toBeNull();
  });

  it('stops the check on unmount: the fetch is aborted and no decode starts', async () => {
    reducedMotion(true);
    frameSupport = stubFrameSupport();
    let signal: AbortSignal | undefined;
    vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => {
      signal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
    }));
    const view = render(<PodImage loader={fakeLoader('image/gif').loader} address={mintPodMediaAddress('https://pod.example/t.gif')} alt="" reducedMotion="respect" />);
    await waitFor(() => expect(signal).toBeDefined());
    view.unmount();
    expect(signal?.aborted).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(frameSupport.decoded).toEqual([]);
  });

  it('playAnimation overrides reduced motion: the animation plays and its bytes are not read', async () => {
    reducedMotion(true);
    const fetch = vi.fn(async () => new Response(ANIMATED_GIF));
    vi.stubGlobal('fetch', fetch);
    const seen = capture<PodOriginalView>();
    render(<PodOriginal loader={fakeLoader('image/gif').loader} address={mintPodMediaAddress('https://pod.example/o.gif')} label="Loop" reducedMotion="respect" playAnimation>{seen.render}</PodOriginal>);
    await screen.findByAltText('Loop');
    expect(fetch).not.toHaveBeenCalled();
    expect(seen.views.at(-1)).toMatchObject({ motionHidden: false, motionStilled: false });
    expect(strings(seen.views).join(' ')).not.toContain(BLOB);
  });

  it('PodOriginal with reducedMotion="respect" holds an animation back like PodImage, and never checks a video', async () => {
    reducedMotion(true);
    const fetch = vi.fn(async () => new Response(ANIMATED_GIF));
    vi.stubGlobal('fetch', fetch);
    const seen = capture<PodOriginalView>();
    render(<PodOriginal loader={fakeLoader('image/gif').loader} address={mintPodMediaAddress('https://pod.example/o.gif')} label="Loop" reducedMotion="respect">{seen.render}</PodOriginal>);
    await waitFor(() => expect(seen.views.at(-1)?.motionHidden).toBe('animated'));
    expect(document.querySelector('img')).toBeNull();
    cleanup();
    fetch.mockClear();
    render(<PodOriginal loader={fakeLoader('video/mp4').loader} address={mintPodMediaAddress('https://pod.example/v.mp4')} label="Clip" reducedMotion="respect" />);
    await screen.findByLabelText('Clip');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('reuses the first frame across play and pause and disposes each bitmap with its URL', async () => {
    reducedMotion(true);
    frameSupport = stubFrameSupport();
    const fetch = vi.fn(async () => new Response(ANIMATED_GIF));
    vi.stubGlobal('fetch', fetch);
    const first = fakeLoader('image/gif');
    const second = fakeLoader('image/gif', 'blob:test/2');
    const address = mintPodMediaAddress('https://pod.example/o.gif');
    const picture = (loader: MediaLoader, playing: boolean) => (
      <PodOriginal loader={loader} address={address} label="Loop" reducedMotion="respect" playAnimation={playing} />
    );
    const mounted = render(picture(first.loader, false));
    await waitFor(() => expect(frameSupport?.drawn).toHaveLength(1));
    mounted.rerender(picture(first.loader, true));
    await screen.findByAltText('Loop');
    mounted.rerender(picture(first.loader, false));
    await waitFor(() => expect(frameSupport?.drawn).toHaveLength(2));
    expect(frameSupport.drawn[1]).toBe(frameSupport.drawn[0]);
    expect(frameSupport.decoded).toHaveLength(1);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(frameSupport.bitmaps[0]!.close).not.toHaveBeenCalled();

    mounted.rerender(picture(second.loader, false));
    await waitFor(() => expect(frameSupport?.drawn).toHaveLength(3));
    expect(frameSupport.bitmaps[0]!.close).toHaveBeenCalledTimes(1);
    expect(frameSupport.bitmaps[1]!.close).not.toHaveBeenCalled();
    mounted.unmount();
    expect(frameSupport.bitmaps[1]!.close).toHaveBeenCalledTimes(1);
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
