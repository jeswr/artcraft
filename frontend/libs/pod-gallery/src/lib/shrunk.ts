// AUTHORED-BY Claude Opus 5.6
// Internal to `TilePicture.tsx`: it handles `blob:` URLs. Do not export it from `media.ts`.
import type { MediaErrorCode, MediaLoader } from '@jeswr/pod-media-loader';

/** A picture drawn small. It carries no URL and no file bytes. */
export type Shrunk = HTMLCanvasElement;

export type ShrunkResult = { readonly ok: true; readonly picture: Shrunk } | { readonly ok: false; readonly code: MediaErrorCode };

/** The longest side a picture is drawn at: the smallest of these that fills the tile. */
const SIDES = [128, 256, 512] as const;
/** Pixels of drawn pictures kept for one loader: 32 MB, about 120 tiles at 256 pixels a side. */
export const SHRUNK_MAX_PIXELS = 8_000_000;
/** Originals read and decoded at once. */
export const SHRUNK_CONCURRENT = 3;

/** `cssSize` is the tile's side in CSS pixels. */
export function shrunkSide(cssSize: number, ratio = typeof devicePixelRatio === 'number' ? devicePixelRatio : 1): number {
  return SIDES.find((side) => side >= cssSize * Math.min(ratio, 2)) ?? SIDES[SIDES.length - 1]!;
}

interface Job {
  readonly run: () => Promise<void>;
  readonly signal: AbortSignal;
}

interface Shelf {
  readonly pictures: Map<string, Shrunk>;
  pixels: number;
  readonly queue: Job[];
  running: number;
}

const shelves = new WeakMap<MediaLoader, Shelf>();

/** The pictures drawn from one loader. They go when the loader is purged: gallery closed, signed out, another account. */
function shelfOf(loader: MediaLoader): Shelf {
  let shelf = shelves.get(loader);
  if (!shelf) {
    const made: Shelf = { pictures: new Map(), pixels: 0, queue: [], running: 0 };
    loader.subscribe((event) => {
      if (event !== 'purge') return;
      made.pictures.clear();
      made.pixels = 0;
    });
    shelves.set(loader, made);
    shelf = made;
  }
  return shelf;
}

function keep(shelf: Shelf, key: string, picture: Shrunk): void {
  shelf.pictures.set(key, picture);
  shelf.pixels += picture.width * picture.height;
  for (const [oldKey, old] of shelf.pictures) {
    if (shelf.pixels <= SHRUNK_MAX_PIXELS || oldKey === key) break;
    shelf.pictures.delete(oldKey);
    shelf.pixels -= old.width * old.height;
  }
}

function pump(shelf: Shelf): void {
  while (shelf.running < SHRUNK_CONCURRENT) {
    const job = shelf.queue.shift();
    if (!job) return;
    if (job.signal.aborted) continue; // scrolled away before its turn: never read
    shelf.running++;
    void job.run().finally(() => {
      shelf.running--;
      pump(shelf);
    });
  }
}

/**
 * Reads the original at `url`, draws it at most `side` pixels on its longest side, and lets the file go
 * at once, so a grid of originals costs a few small pictures and never more than a few files in memory.
 * The loader's own limits (bytes, pixels, sniffed type, scope) decide what is read at all.
 */
export function shrink(loader: MediaLoader, url: string, side: number, signal: AbortSignal): Promise<ShrunkResult> {
  const shelf = shelfOf(loader);
  const key = `${side} ${url}`;
  const kept = shelf.pictures.get(key);
  if (kept) {
    // Used again: last to be dropped.
    shelf.pictures.delete(key);
    shelf.pictures.set(key, kept);
    return Promise.resolve({ ok: true, picture: kept });
  }
  return new Promise((resolve) => {
    signal.addEventListener('abort', () => resolve({ ok: false, code: 'aborted' }), { once: true });
    const run = async () => {
      let purged = false;
      const unsubscribe = loader.subscribe((event) => {
        if (event === 'purge') purged = true;
      });
      try {
        const read = await loader.acquire(url, { signal });
        if (!read.ok) return resolve({ ok: false, code: read.error.code });
        let picture: Shrunk | null;
        try {
          picture = signal.aborted ? null : await draw(read.value.url, side);
        } finally {
          read.value.release();
          loader.invalidate(url);
        }
        if (purged) return resolve({ ok: false, code: 'purged' });
        if (!picture) return resolve({ ok: false, code: 'unsupported-type' });
        keep(shelf, key, picture);
        resolve({ ok: true, picture });
      } catch {
        resolve({ ok: false, code: 'failed' });
      } finally {
        unsubscribe();
      }
    };
    shelf.queue.push({ run, signal });
    pump(shelf);
  });
}

/** Null when the picture does not decode or cannot be drawn. */
async function draw(blobUrl: string, side: number): Promise<Shrunk | null> {
  if (typeof HTMLImageElement === 'undefined' || typeof HTMLImageElement.prototype.decode !== 'function') return null;
  const image = new Image();
  image.src = blobUrl;
  try {
    await image.decode();
    const scale = Math.min(1, side / Math.max(image.naturalWidth, image.naturalHeight, 1));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const context = canvas.getContext('2d');
    if (!context) return null;
    context.imageSmoothingQuality = 'high';
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas;
  } catch {
    return null;
  } finally {
    image.removeAttribute('src');
  }
}
