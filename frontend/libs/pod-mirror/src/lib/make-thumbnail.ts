/** What a thumbnail can be made from. */
export type ThumbnailSource = 'image' | 'video';

/**
 * Makes a small WebP, JPEG or PNG of an item from its own bytes, or `undefined` when this webview cannot.
 * `slow`: it gave up waiting, which a busy computer can cause, so another try may work.
 */
export type MakeThumbnail = (bytes: Blob, kind: ThumbnailSource, signal: AbortSignal) => Promise<Blob | 'slow' | undefined>;

/** The longest side of a made thumbnail; the same as the width asked of the hosted ones. */
export const THUMBNAIL_SIDE = 512;
/** A PNG is kept only up to this size; the "My pod" gallery shows thumbnails up to 512 KiB. */
const MAX_PNG_BYTES = 400 * 1024;
const QUALITY = 0.8;
const TIMEOUT_MS = 15_000;
const VIDEO_LOOKS = 6;

/** The size that fits in a square of `side` with the shape kept; a small picture is not enlarged. */
export function fitWithin(width: number, height: number, side = THUMBNAIL_SIDE): { width: number; height: number } {
  const scale = Math.min(1, side / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/**
 * The webview's own decoder draws the picture, or a video's first frame, into a small canvas. An
 * `<img>` is used because it applies the EXIF orientation in every webview the app runs in, and its
 * `naturalWidth` is the turned width. The bytes are only ever a `blob:` address (allowed for images
 * and media by the app's content policy) that is revoked before this returns. It never throws, and
 * gives up after a while: a decoder that hangs must not hold a copying slot.
 */
export const makeThumbnail: MakeThumbnail = async (bytes, kind, signal) => {
  if (typeof document === 'undefined' || typeof URL.createObjectURL !== 'function' || signal.aborted) return undefined;
  const giveUp = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]);
  const address = URL.createObjectURL(bytes);
  let video: HTMLVideoElement | undefined;
  try {
    if (kind === 'image') {
      const image = new Image();
      await loaded(image, 'load', giveUp, () => (image.src = address));
      return await encodeSmall(draw(image, image.naturalWidth, image.naturalHeight));
    }
    const element = (video = document.createElement('video'));
    element.muted = true;
    element.playsInline = true;
    element.preload = 'auto';
    await loaded(element, 'loadeddata', giveUp, () => (element.src = address));
    // WebKitGTK says a frame is loaded before it can be drawn, and draws nothing: a video has no
    // see-through frame, so look again, a moment into it, rather than keep an empty picture.
    for (let look = 0; look < VIDEO_LOOKS; look++) {
      const frame = draw(element, element.videoWidth, element.videoHeight);
      if (!frame || !seeThrough(frame)) return await encodeSmall(frame);
      element.currentTime = 0.1 * (look + 1);
      await new Promise((resolve) => setTimeout(resolve, 150));
      if (giveUp.aborted) return 'slow';
    }
    return undefined;
  } catch {
    return giveUp.aborted ? 'slow' : undefined;
  } finally {
    if (video) {
      video.removeAttribute('src');
      video.load();
    }
    URL.revokeObjectURL(address);
  }
};

function loaded(element: HTMLElement, event: string, signal: AbortSignal, begin: () => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error('not shown'));
    element.addEventListener(event, () => resolve(), { once: true });
    element.addEventListener('error', fail, { once: true });
    signal.addEventListener('abort', fail, { once: true });
    begin();
  });
}

interface Drawn {
  canvas: HTMLCanvasElement;
  context: CanvasRenderingContext2D;
}

function draw(source: HTMLImageElement | HTMLVideoElement, width: number, height: number): Drawn | undefined {
  if (!(width > 0 && height > 0)) return undefined;
  const canvas = document.createElement('canvas');
  const size = fitWithin(width, height);
  canvas.width = size.width;
  canvas.height = size.height;
  const context = canvas.getContext('2d');
  if (!context) return undefined;
  context.imageSmoothingQuality = 'high';
  context.drawImage(source, 0, 0, size.width, size.height);
  return { canvas, context };
}

async function encodeSmall(drawn: Drawn | undefined): Promise<Blob | undefined> {
  if (!drawn) return undefined;
  const { canvas, context } = drawn;
  // A webview that cannot write WebP (WebKit) answers with a PNG, which keeps transparency but is
  // large for a photo: it is kept only for a small, see-through picture.
  const first = await encode(canvas, 'image/webp');
  if (first?.type === 'image/webp') return first;
  if (first?.type === 'image/png' && first.size <= MAX_PNG_BYTES && seeThrough(drawn)) return first;
  context.globalCompositeOperation = 'destination-over';
  context.fillStyle = '#fff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  const jpeg = await encode(canvas, 'image/jpeg');
  return jpeg?.type === 'image/jpeg' ? jpeg : undefined;
}

const encode = (canvas: HTMLCanvasElement, type: string): Promise<Blob | null> => new Promise((resolve) => canvas.toBlob(resolve, type, QUALITY));

/** Whether any pixel inside the outermost one is see-through (scaling softens the very edge of an opaque picture). */
function seeThrough({ canvas, context }: Drawn): boolean {
  const { width, height } = canvas;
  if (width < 3 || height < 3) return false;
  const { data } = context.getImageData(1, 1, width - 2, height - 2);
  for (let at = 3; at < data.length; at += 4) if ((data[at] as number) < 255) return true;
  return false;
}
