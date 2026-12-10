// AUTHORED-BY Claude Opus 5.5
import type { MediaErrorCode, MediaLoader } from '@jeswr/pod-media-loader';
import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { PodMediaAddress } from './address.js';
import { ANIMATION_PREFIX_BYTES, detectAnimation } from './animation.js';
import { usePodMedia, usePodOriginal } from './useMedia.js';

/**
 * Components that put a pod file on screen without ever handing its `blob:` URL to the caller.
 * They acquire through a media loader, draw the element themselves and report only a status, an
 * error code, a retry function and the element to place. The element they hand out carries a
 * sealed token, not the URL, so no prop of anything these components return is the URL string.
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
 * Why reduced motion held a picture back: `animated` when its bytes say it is an animation,
 * `unchecked` when they could not be read or decided (it may be animated, or may be still).
 */
export type PodMotionHold = 'animated' | 'unchecked';

export interface PodMotionView {
  /**
   * Set when reduced motion held the picture back and no still frame could be drawn: `media` is
   * null and the caller shows its generic tile (or a placeholder) instead. False otherwise.
   */
  readonly motionHidden: false | PodMotionHold;
  /** Set when `media` is the picture's first frame, drawn still because of reduced motion. False otherwise. */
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

const opened = (source: Sealed): string | undefined => sealedUrls.get(source);

/** `<img>` over a sealed source: not draggable, no context menu. */
function PodImg({ source, alt, className }: { source: Sealed; alt: string; className?: string }) {
  return <img src={opened(source)} alt={alt} {...noDrag} className={className} />;
}

/** `<video>` over a sealed source: no download, remote-playback or picture-in-picture entry. */
export function PodVideo({ source, label, className }: { source: Sealed; label: string; className?: string }) {
  return (
    // eslint-disable-next-line jsx-a11y/media-has-caption -- the pod's own file; there is no caption track to offer
    <video
      src={opened(source)}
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
  // eslint-disable-next-line jsx-a11y/media-has-caption -- the pod's own file; there is no caption track to offer
  return <audio src={opened(source)} controls controlsList="nodownload noremoteplayback" {...noDrag} className={className} aria-label={label} />;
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
  children = (view) => view.media,
}: {
  loader: MediaLoader;
  address: PodMediaAddress | null;
  alt: string;
  className?: string;
  reducedMotion?: 'respect' | 'ignore';
  playAnimation?: boolean;
  children?: (view: PodImageView) => ReactNode;
}) {
  const loaded = usePodMedia(loader, address);
  const reduce = usePrefersReducedMotion() && reducedMotion === 'respect' && !playAnimation;
  const url = loaded.status === 'ready' ? loaded.url : undefined;
  const motion = useMotionCheck(url, reduce);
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
  return { status, media, motionHidden, motionStilled };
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
  children = (view) => view.media,
}: {
  loader: MediaLoader;
  address: PodMediaAddress | null;
  label: string;
  className?: string;
  reducedMotion?: 'respect' | 'ignore';
  playAnimation?: boolean;
  children?: (view: PodOriginalView) => ReactNode;
}) {
  const original = usePodOriginal(loader, address);
  const url = original.status === 'ready' ? original.url : undefined;
  const source = useSealed(url);
  const type = original.contentType ?? '';
  const kind: PodOriginalKind | undefined =
    source === null ? undefined : type.startsWith('image/') ? 'image' : type.startsWith('video/') ? 'video' : type.startsWith('audio/') ? 'audio' : 'other';
  const reduce = usePrefersReducedMotion() && reducedMotion === 'respect' && !playAnimation;
  const motion = useMotionCheck(kind === 'image' ? url : undefined, reduce);
  const status: PodMediaStatus = original.status === 'ready' && source === null ? 'error' : original.status;
  let shown: { status: PodMediaStatus; media: ReactNode; motionHidden: false | PodMotionHold; motionStilled: false | PodMotionHold } = { status, media: null, motionHidden: false, motionStilled: false };
  if (source !== null) {
    if (kind === 'image') shown = picture(status, source, motion, label, className);
    else if (kind === 'video') shown.media = <PodVideo source={source} label={label} className={className} />;
    else if (kind === 'audio') shown.media = <PodAudio source={source} label={label} className={className} />;
  }
  const errorCode = status === 'error' ? (original.error?.code ?? 'failed') : undefined;
  return <>{children({ ...shown, errorCode, retry: original.retry, kind })}</>;
}

/**
 * A decoded first frame behind an opaque token. The drawable (an `ImageBitmap`, which carries no
 * URL, or where that cannot be made the decoded `HTMLImageElement`, whose `src` IS the URL) sits
 * in a module-private map, so neither reaches the caller through the element's props.
 */
interface SealedFrame {
  readonly frame: true;
}
const sealedFrames = new WeakMap<SealedFrame, { readonly drawable: CanvasImageSource; readonly width: number; readonly height: number }>();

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

type Motion = { state: 'none' } | { state: 'checking' } | { state: 'play' } | { state: 'frame'; frame: SealedFrame; reason: PodMotionHold } | { state: 'hidden'; reason: PodMotionHold };

/**
 * Without reduced motion every picture plays; with it, an animation becomes a still frame or
 * nothing. The check stops (its `fetch` aborted, no decode started) once the URL changes, reduced
 * motion is turned off or the component unmounts.
 */
function useMotionCheck(url: string | undefined, reduce: boolean): Motion {
  const [checked, setChecked] = useState<{ url: string; motion: Motion } | null>(null);
  useEffect(() => {
    if (url === undefined || !reduce) return;
    const abort = new AbortController();
    void (async () => {
      const prefix = await readPrefix(url, abort.signal);
      if (abort.signal.aborted) return;
      // Unreadable bytes are treated like an animation: no motion is shown when it is not known.
      const animation = prefix ? detectAnimation(prefix) : 'unknown';
      if (animation === 'still') return setChecked({ url, motion: { state: 'play' } });
      const frame = await firstFrame(url, abort.signal);
      if (abort.signal.aborted) return;
      const reason: PodMotionHold = animation === 'animated' ? 'animated' : 'unchecked';
      setChecked({ url, motion: frame ? { state: 'frame', frame, reason } : { state: 'hidden', reason } });
    })();
    return () => abort.abort();
  }, [url, reduce]);
  if (url === undefined) return { state: 'none' };
  if (!reduce) return { state: 'play' };
  return checked?.url === url ? checked.motion : { state: 'checking' };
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
  let sealed: { drawable: CanvasImageSource; width: number; height: number } = { drawable: image, width: image.naturalWidth, height: image.naturalHeight };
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
