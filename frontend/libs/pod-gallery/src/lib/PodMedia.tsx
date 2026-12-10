// AUTHORED-BY Claude Opus 5.5
import type { MediaErrorCode, MediaLoader } from '@jeswr/pod-media-loader';
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { PodMediaAddress } from './address.js';
import { type Animation, ANIMATION_PREFIX_BYTES, detectAnimation } from './animation.js';
import { usePodMedia, usePodOriginal } from './useMedia.js';

/**
 * With the library's trusted media loader, a render-prop caller receives a view and a sealed
 * element. A layout effect sets the DOM source. A loader can access the URLs it acquires.
 */

export type PodMediaStatus = 'idle' | 'loading' | 'ready' | 'error' | 'over-budget';

export interface PodMediaView {
  readonly status: PodMediaStatus;
  /** Why it failed, while `error` (`over-budget` while `over-budget`). A closed set: no URL or server text. */
  readonly errorCode: MediaErrorCode | undefined;
  readonly retry: () => void;
  /** The element to place while `ready`; null otherwise. */
  readonly media: ReactNode;
}

/**
 * Why playback controls apply: `animated` when its bytes say it is an animation,
 * `unchecked` when they could not be read or decided (it may be animated, or may be still).
 */
export type PodMotionHold = 'animated' | 'unchecked';

export interface PodMotionView {
  /** The byte check found an animation or could not rule one out. */
  readonly canToggleAnimation: boolean;
  /**
   * Set when playback is paused and no still frame could be drawn: `media` is
   * null and the caller shows its generic tile (or a placeholder) instead. False otherwise.
   */
  readonly motionHidden: false | PodMotionHold;
  /** Set when `media` is the picture's first frame, drawn while playback is paused. False otherwise. */
  readonly motionStilled: false | PodMotionHold;
}

export interface PodImageView extends PodMediaView, PodMotionView {}

export type PodOriginalKind = 'image' | 'video' | 'audio' | 'other';

export interface PodOriginalView extends PodMediaView, PodMotionView {
  /** Chosen from the type the loader SNIFFED in the bytes, never from the pod's declared one. */
  readonly kind: PodOriginalKind | undefined;
}

/** Keeps a picture from being dragged out or saved from its menu. */
const noDrag = {
  draggable: false,
  onDragStart: (event: { preventDefault(): void }) => event.preventDefault(),
  onContextMenu: (event: { preventDefault(): void }) => event.preventDefault(),
} as const;

/** A `blob:` URL behind an opaque token: what a sealed element's props carry instead of the URL. */
interface Sealed {
  readonly sealed: true;
}
const sealedUrls = new WeakMap<Sealed, string>();

function useSealed(url: string | undefined): Sealed | null {
  return useMemo(() => {
    if (url === undefined) return null;
    const token = Object.freeze({}) as Sealed;
    sealedUrls.set(token, url);
    return token;
  }, [url]);
}

function useMediaSource<T extends HTMLImageElement | HTMLMediaElement>(source: Sealed) {
  const ref = useRef<T | null>(null);
  useLayoutEffect(() => {
    const node = ref.current;
    const url = sealedUrls.get(source);
    if (!node || url === undefined) return;
    node.src = url;
    return () => node.removeAttribute('src');
  }, [source]);
  // A retained JSX element cannot expose the mounted node through a public ref.current.
  return useCallback((node: T | null) => { ref.current = node; }, []);
}

/** `<img>` over a sealed source: not draggable, no context menu. */
function PodImg({ source, alt, className }: { source: Sealed; alt: string; className?: string }) {
  const ref = useMediaSource<HTMLImageElement>(source);
  return <img ref={ref} alt={alt} {...noDrag} className={className} />;
}

/** `<video>` over a sealed source: no download, remote-playback or picture-in-picture entry. */
export function PodVideo({ source, label, className }: { source: Sealed; label: string; className?: string }) {
  const ref = useMediaSource<HTMLVideoElement>(source);
  return (
    // eslint-disable-next-line jsx-a11y/media-has-caption -- the pod's own file; there is no caption track to offer
    <video
      ref={ref}
      controls
      controlsList="nodownload noremoteplayback"
      disablePictureInPicture
      disableRemotePlayback
      {...noDrag}
      className={className}
      aria-label={label}
    />
  );
}

/** `<audio>` over a sealed source: no download or remote-playback entry in its controls. */
export function PodAudio({ source, label, className }: { source: Sealed; label: string; className?: string }) {
  const ref = useMediaSource<HTMLAudioElement>(source);
  // eslint-disable-next-line jsx-a11y/media-has-caption -- the pod's own file; there is no caption track to offer
  return <audio ref={ref} controls controlsList="nodownload noremoteplayback" {...noDrag} className={className} aria-label={label} />;
}

/**
 * One picture (a thumbnail, or an image the caller knows is a picture), through `loader`.
 * An animated GIF, WebP, APNG or AVIF plays. With `reducedMotion="respect"` and the person's
 * system asking for reduced motion, the bytes are checked (the first 64 KiB of the file the loader
 * holds; never the declared type or the name): an animation is shown as its first frame, drawn
 * once on a canvas (`motionStilled`), or, where that cannot be done, not at all (`motionHidden`).
 * `playAnimation` lets the person override that (a "Play animation" toggle in the caller).
 */
export function PodImage({
  loader,
  address,
  alt,
  className,
  reducedMotion = 'ignore',
  playAnimation = false,
  playback,
  children = (view) => view.media,
}: {
  loader: MediaLoader;
  address: PodMediaAddress | null;
  alt: string;
  className?: string;
  reducedMotion?: 'respect' | 'ignore';
  playAnimation?: boolean;
  /** A viewer checks for animation in both playback states. */
  playback?: Playback;
  children?: (view: PodImageView) => ReactNode;
}) {
  const loaded = usePodMedia(loader, address);
  const url = loaded.status === 'ready' ? loaded.url : undefined;
  const motion = useMotionCheck(url, reducedMotion === 'respect', playAnimation, playback);
  const source = useSealed(url);
  const shown = picture(loaded.status, source, motion, alt, className);
  const errorCode = loaded.status === 'over-budget' ? 'over-budget' : loaded.status === 'error' ? (loaded.error?.code ?? 'failed') : undefined;
  return <>{children({ ...shown, errorCode, retry: loaded.retry })}</>;
}

/** The element for a loaded picture under the motion check, and what the check held back. */
function picture(loaded: PodMediaStatus, source: Sealed | null, motion: Motion, alt: string, className: string | undefined) {
  let status = loaded;
  let media: ReactNode = null;
  if (status === 'ready') {
    if (motion.state === 'checking' || source === null) status = 'loading';
    else if (motion.state === 'play') media = <PodImg source={source} alt={alt} className={className} />;
    else if (motion.state === 'frame') media = <StillFrame frame={motion.frame} alt={alt} className={className} />;
  }
  const motionHidden: false | PodMotionHold = status === 'ready' && motion.state === 'hidden' ? motion.reason : false;
  const motionStilled: false | PodMotionHold = status === 'ready' && motion.state === 'frame' ? motion.reason : false;
  return { status, media, motionHidden, motionStilled, canToggleAnimation: Boolean(motion.reason) };
}

/**
 * The whole file of one item, for a viewer: `<img>`, `<video>` or `<audio>` by the type the loader
 * sniffed. Anything else is `kind: "other"` with no element. An image follows the same motion
 * rules as `PodImage`: with `reducedMotion="respect"` and reduced motion requested, an animation is
 * shown as its first frame (or not at all) until `playAnimation` is set; otherwise it plays.
 */
export function PodOriginal({
  loader,
  address,
  label,
  className,
  reducedMotion = 'ignore',
  playAnimation = false,
  playback,
  children = (view) => view.media,
}: {
  loader: MediaLoader;
  address: PodMediaAddress | null;
  label: string;
  className?: string;
  reducedMotion?: 'respect' | 'ignore';
  playAnimation?: boolean;
  /** A viewer checks for animation in both playback states. */
  playback?: Playback;
  children?: (view: PodOriginalView) => ReactNode;
}) {
  const original = usePodOriginal(loader, address);
  const url = original.status === 'ready' ? original.url : undefined;
  const source = useSealed(url);
  const type = original.contentType ?? '';
  const kind: PodOriginalKind | undefined =
    source === null ? undefined : type.startsWith('image/') ? 'image' : type.startsWith('video/') ? 'video' : type.startsWith('audio/') ? 'audio' : 'other';
  const motion = useMotionCheck(kind === 'image' ? url : undefined, reducedMotion === 'respect', playAnimation, playback);
  const status: PodMediaStatus = original.status === 'ready' && source === null ? 'error' : original.status;
  const shown = kind === 'image' ? picture(status, source, motion, label, className)
    : { status, media: null, motionHidden: false as const, motionStilled: false as const, canToggleAnimation: false };
  let media = shown.media;
  if (source && kind === 'video') media = <PodVideo source={source} label={label} className={className} />;
  if (source && kind === 'audio') media = <PodAudio source={source} label={label} className={className} />;
  const errorCode = status === 'error' ? (original.error?.code ?? 'failed') : undefined;
  return <>{children({ ...shown, media, errorCode, retry: original.retry, kind })}</>;
}

/**
 * A decoded first frame behind an opaque token. The drawable (an `ImageBitmap`, which carries no
 * URL, or where that cannot be made the decoded `HTMLImageElement`, whose `src` IS the URL) sits
 * in a module-private map, so neither reaches the caller through the element's props.
 */
interface SealedFrame {
  readonly frame: true;
}
const sealedFrames = new WeakMap<SealedFrame, { readonly drawable: HTMLImageElement | ImageBitmap; readonly width: number; readonly height: number }>();

/** The first frame of an animation, drawn once. No URL is kept on the element or in its props. */
function StillFrame({ frame, alt, className }: { frame: SealedFrame; alt: string; className?: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    const node = canvas.current;
    const sealed = sealedFrames.get(frame);
    if (!node || !sealed) return;
    node.width = sealed.width;
    node.height = sealed.height;
    node.getContext('2d')?.drawImage(sealed.drawable, 0, 0);
  }, [frame]);
  return <canvas ref={canvas} role={alt ? 'img' : undefined} aria-label={alt || undefined} aria-hidden={alt ? undefined : true} {...noDrag} className={className} data-pod-still-frame />;
}

type Playback = 'play' | 'pause';
type Motion =
  | { state: 'checking' | 'play'; reason?: PodMotionHold }
  | { state: 'frame'; frame: SealedFrame; reason: PodMotionHold }
  | { state: 'hidden'; reason: PodMotionHold };

function useMotionCheck(url: string | undefined, respect: boolean, playAnimation: boolean, playback?: Playback): Motion {
  const reduce = usePrefersReducedMotion() && respect;
  const paused = playback === undefined ? reduce && !playAnimation : playback === 'pause';
  const [checked, setChecked] = useState<{ url: string; animation: Animation } | null>(null);
  const [decoded, setDecoded] = useState<{ url: string; frame: SealedFrame | null } | null>(null);

  // Viewers inspect every picture. Tiles only inspect under reduced motion.
  const inspect = playback !== undefined || (reduce && (paused || checked?.url === url));
  const checkUrl = inspect ? url : undefined;
  useEffect(() => {
    if (checkUrl === undefined) return;
    const abort = new AbortController();
    void readPrefix(checkUrl, abort.signal).then((prefix) => {
      if (!abort.signal.aborted) setChecked({ url: checkUrl, animation: prefix ? detectAnimation(prefix) : 'unknown' });
    });
    return () => {
      abort.abort();
      setChecked(null);
    };
  }, [checkUrl]);

  const animation = checked && checked.url === checkUrl ? checked.animation : undefined;
  const reason = animation === 'animated' ? 'animated' : animation === 'unknown' ? 'unchecked' : undefined;
  // Decode on the first pause. Keep the decoded frame (or the fallback) for later pauses.
  const frameUrl = reason && (paused || decoded?.url === url) ? url : undefined;
  useEffect(() => {
    if (frameUrl === undefined) return;
    const abort = new AbortController();
    let held: SealedFrame | null = null;
    void firstFrame(frameUrl, abort.signal).then((frame) => {
      if (abort.signal.aborted) {
        if (frame) releaseFrame(frame);
        return;
      }
      held = frame;
      setDecoded({ url: frameUrl, frame });
    });
    return () => {
      abort.abort();
      if (held) releaseFrame(held);
      setDecoded(null);
    };
  }, [frameUrl]);

  if (checkUrl !== undefined && animation === undefined) return { state: 'checking' };
  if (url === undefined || !paused || animation === 'still') return { state: 'play', reason };
  if (!reason || !decoded || decoded.url !== frameUrl) return { state: 'checking', reason };
  return decoded.frame ? { state: 'frame', frame: decoded.frame, reason } : { state: 'hidden', reason };
}

/** The first bytes of a `blob:` URL the loader holds (same origin; `connect-src` admits `blob:`). */
async function readPrefix(url: string, signal: AbortSignal): Promise<Uint8Array | null> {
  try {
    const response = await fetch(url, { signal });
    const reader = response.body?.getReader();
    if (!reader) return new Uint8Array(await response.arrayBuffer()).subarray(0, ANIMATION_PREFIX_BYTES);
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (size < ANIMATION_PREFIX_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
    }
    void reader.cancel().catch(() => undefined);
    const bytes = new Uint8Array(Math.min(size, ANIMATION_PREFIX_BYTES));
    let at = 0;
    for (const chunk of chunks) {
      if (at >= bytes.length) break;
      const part = chunk.subarray(0, bytes.length - at);
      bytes.set(part, at);
      at += part.byteLength;
    }
    return bytes;
  } catch {
    return null;
  }
}

/**
 * The decoded picture, sealed for one canvas draw; null where decoding or a 2D canvas is not
 * available, the URL no longer decodes (revoked or purged), or the check was stopped. Where the
 * webview can make an `ImageBitmap`, the frame is kept as that and the image's `src` is cleared,
 * so nothing that holds the frame holds the URL.
 */
async function firstFrame(url: string, signal: AbortSignal): Promise<SealedFrame | null> {
  if (typeof HTMLImageElement === 'undefined' || typeof HTMLImageElement.prototype.decode !== 'function') return null;
  if (typeof HTMLCanvasElement === 'undefined' || !hasCanvas2d()) return null;
  const image = new Image();
  const forget = () => image.removeAttribute('src');
  image.src = url;
  try {
    await image.decode();
  } catch {
    forget();
    return null;
  }
  if (signal.aborted) return forget(), null;
  let sealed: { drawable: HTMLImageElement | ImageBitmap; width: number; height: number } = { drawable: image, width: image.naturalWidth, height: image.naturalHeight };
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(image);
      sealed = { drawable: bitmap, width: bitmap.width, height: bitmap.height };
      forget();
    } catch {
      // Keep the decoded image itself; it stays sealed in the module map.
    }
  }
  if (signal.aborted) {
    if (sealed.drawable !== image) (sealed.drawable as ImageBitmap).close?.();
    forget();
    return null;
  }
  const token = Object.freeze({}) as SealedFrame;
  sealedFrames.set(token, sealed);
  return token;
}

function releaseFrame(frame: SealedFrame) {
  const sealed = sealedFrames.get(frame);
  if (!sealed) return;
  sealedFrames.delete(frame);
  if (sealed.drawable instanceof HTMLImageElement) sealed.drawable.removeAttribute('src');
  else sealed.drawable.close();
}

function hasCanvas2d(): boolean {
  try {
    return document.createElement('canvas').getContext('2d') !== null;
  } catch {
    return false;
  }
}

const REDUCED_MOTION = '(prefers-reduced-motion: reduce)';

/** Follows the system setting while mounted; false where `matchMedia` does not exist. */
export function usePrefersReducedMotion(): boolean {
  const query = () => (typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia(REDUCED_MOTION) : null);
  const [reduce, setReduce] = useState(() => query()?.matches ?? false);
  useEffect(() => {
    const list = query();
    if (!list) return;
    setReduce(list.matches);
    const onChange = () => setReduce(list.matches);
    list.addEventListener?.('change', onChange);
    return () => list.removeEventListener?.('change', onChange);
  }, []);
  return reduce;
}
