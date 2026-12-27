import { createMediaLoader, type MediaLoader } from "@jeswr/pod-media-loader";
import type { HostedItem, HostedKind, HostedRelay, ImportOptions, RelayResult } from "@storyteller/pod-relay";
import { mintPodAssetRef, type PodAsset, type PodLibrary, type PodListPage, type PodSourceResult } from "@storyteller/pod-gallery";
import { mintPodMediaAddress } from "@storyteller/pod-gallery/media";
import type { MirrorSummary } from "@storyteller/pod-mirror";
import type { PodMirrorView } from "@storyteller/pod-mirror-ui";
import { Blob as NodeBlob } from "node:buffer";
import { vi } from "vitest";

/** A pod for tests: files by URL, the real media loader over them, and a count of every read. */
export const POD = "https://alice.example/creative-assets/2026/06/";

/** A PNG header with a real IHDR, so the loader's decompression-bomb guard can read its size. */
export function png(seed = 1, width = 16, height = 16): Uint8Array {
  const bytes = new Uint8Array(40);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(bytes.buffer).setUint32(16, width);
  new DataView(bytes.buffer).setUint32(20, height);
  bytes.set([8, 2, 0, 0, 0], 24);
  for (let i = 29; i < 40; i++) bytes[i] = (seed * 31 + i) & 0xff;
  return bytes;
}

/** The decompression-bomb GIF from the review: a 1x1 logical screen whose one frame claims 65535x65535. */
export function gifBomb(): Uint8Array {
  return Uint8Array.from([
    ...Array.from("GIF89a", (c) => c.charCodeAt(0)),
    1, 0, 1, 0, 0, 0, 0, // logical screen 1x1, no colour table
    0x2c, 0, 0, 0, 0, 0xff, 0xff, 0xff, 0xff, 0, // image descriptor 65535x65535
    2, 1, 0, // LZW minimum code size, one empty block, terminator
    0x3b,
  ]);
}

/** The smallest bytes the loader recognises as MP4 video. */
export function mp4(): Uint8Array {
  const bytes = new Uint8Array(32);
  bytes.set([0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0, 0x69, 0x73, 0x6f, 0x6d, 0x69, 0x73, 0x6f, 0x32]);
  return bytes;
}

export function asset(n: number, over: Partial<PodAsset> = {}): PodAsset {
  return {
    ref: mintPodAssetRef(`${POD}d${n}`),
    kind: "image",
    name: `Item ${n}`,
    description: null,
    prompt: null,
    createdAt: "2026-06-01T10:00:00.000Z",
    declaredType: "image/png",
    modelForm: null,
    content: mintPodMediaAddress(`${POD}b${n}.png`),
    thumbnail: mintPodMediaAddress(`${POD}b${n}-thumb.png`),
    ...over,
  };
}

export const thumbUrl = (n: number) => `${POD}b${n}-thumb.png`;
export const contentUrl = (n: number, ext = "png") => `${POD}b${n}.${ext}`;

export interface FakeFile {
  bytes: Uint8Array;
  /** The Content-Length the pod declares (default: the real size). */
  declared?: number | null;
}

export interface TestPodOptions {
  files?: Map<string, FakeFile>;
  tile?: Partial<Parameters<typeof createMediaLoader>[0]>;
  /** Set to have a loader for originals in the grid; without it such a tile shows its icon. */
  originals?: Partial<Parameters<typeof createMediaLoader>[0]>;
  viewer?: Partial<Parameters<typeof createMediaLoader>[0]>;
  save?: Partial<Parameters<typeof createMediaLoader>[0]>;
  getSessionKey?: () => string;
  /** What `source.get` answers (default: not found). */
  get?: (ref: PodAsset['ref']) => PodAsset | Promise<PodAsset>;
}

/** Counts, per loader, the holds taken and given back, so a test can say "everything was released". */
export function counted(loader: MediaLoader) {
  const counts = { acquired: 0, released: 0 };
  const acquire = loader.acquire.bind(loader);
  loader.acquire = async (url, options) => {
    const result = await acquire(url, options);
    if (!result.ok) return result;
    counts.acquired++;
    let once = false;
    const release = result.value.release;
    return {
      ok: true,
      value: {
        ...result.value,
        release: () => {
          if (!once) counts.released++;
          once = true;
          release();
        },
      },
    };
  };
  return counts;
}

export function testPod(pages: PodSourceResult<PodListPage>[], options: TestPodOptions = {}) {
  const files = options.files ?? new Map<string, FakeFile>();
  const reads: string[] = [];
  const storage = {
    root: POD,
    isWithinStorage: (url: string) => url.startsWith("https://alice.example/"),
    read: vi.fn(async (url: string) => {
      reads.push(url);
      const file = files.get(url);
      if (!file) throw Object.assign(new Error("not found"), { code: "not-found", status: 404 });
      return {
        url,
        status: 200 as const,
        etag: null,
        contentLength: file.declared === undefined ? file.bytes.byteLength : file.declared,
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(file.bytes);
            controller.close();
          },
        }),
      };
    }),
  };
  let created = 0;
  const objectUrls = { createObjectURL: vi.fn(() => `blob:test/${++created}`), revokeObjectURL: vi.fn() };
  const common = { storage: storage as never, scope: (url: string) => url.startsWith(POD), objectUrls, ...(options.getSessionKey ? { getSessionKey: options.getSessionKey } : {}) };
  const tileLoader = createMediaLoader({ ...common, maxBytes: 512 * 1024, maxTotalBytes: 64 * 1024 * 1024, maxEntries: 640, assumedBytes: 64 * 1024, maxPixels: 1_100_000, ...options.tile });
  const originalTileLoader = options.originals ? createMediaLoader({ ...common, maxBytes: 15 * 1024 * 1024, maxTotalBytes: 45 * 1024 * 1024, maxEntries: 6, maxConcurrent: 3, maxPixels: 25_000_000, ...options.originals }) : undefined;
  const viewerLoader = createMediaLoader({ ...common, maxBytes: 25 * 1024 * 1024, maxTotalBytes: 64 * 1024 * 1024, maxEntries: 4, maxConcurrent: 2, ...options.viewer });
  // The save loader's blobs are kept, so `fetchSavedBlob` can answer the read of its blob: URL.
  const savedBlobs = new Map<string, Blob>();
  const saveObjectUrls = {
    createObjectURL: vi.fn((blob: Blob) => {
      const url = `blob:save/${++created}`;
      savedBlobs.set(url, blob);
      return url;
    }),
    revokeObjectURL: vi.fn((url: string) => void savedBlobs.delete(url)),
  };
  const saveLoader = createMediaLoader({ ...common, objectUrls: saveObjectUrls, maxBytes: 50 * 1024 * 1024, maxTotalBytes: 100 * 1024 * 1024, maxEntries: 2, maxConcurrent: 1, ...options.save });
  /** A `fetch` for `vi.stubGlobal`: answers the save loader's blob: URLs as the webview would. */
  const fetchSavedBlob = async (url: string) => {
    const blob = savedBlobs.get(url);
    if (!blob) throw new TypeError("not a live blob URL");
    // Read jsdom's Blob through FileReader, then supply a Blob with the webview's arrayBuffer() API.
    const buffer = await new Promise<ArrayBuffer>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as ArrayBuffer);
      reader.onerror = () => reject(reader.error);
      reader.readAsArrayBuffer(blob);
    });
    return { blob: async () => new NodeBlob([buffer]) };
  };
  const tileCounts = counted(tileLoader);
  const viewerCounts = counted(viewerLoader);
  let index = 0;
  const source = {
    list: vi.fn(async () => pages[Math.min(index++, pages.length - 1)]!),
    get: vi.fn(async (ref: PodAsset["ref"]): Promise<PodSourceResult<PodAsset>> => (options.get ? { ok: true, value: await options.get(ref) } : { ok: false, error: "not-found" })),
  };
  const session = { ended: false };
  const library: PodLibrary = { source, tileLoader, ...(originalTileLoader ? { originalTileLoader } : {}), viewerLoader, saveLoader, invalidateListing: vi.fn(), sessionEnded: () => session.ended };
  return { session, library, source, storage, reads, objectUrls, tileLoader, originalTileLoader, viewerLoader, saveLoader, fetchSavedBlob, tileCounts, viewerCounts, files };
}

export function page(items: PodAsset[], next: string | null = null, unreadable = 0): PodSourceResult<PodListPage> {
  return { ok: true, value: { items, next, unreadable } };
}

/** Every thumbnail (and optionally every original) for items 1..n, as small PNGs. */
export function pngFiles(count: number, originals = true): Map<string, FakeFile> {
  const files = new Map<string, FakeFile>();
  for (let n = 1; n <= count; n++) {
    files.set(thumbUrl(n), { bytes: png(n + 100) });
    if (originals) files.set(contentUrl(n), { bytes: png(n) });
  }
  return files;
}

/** A whole still PNG by its bytes: the header, then image data before any animation control chunk. */
export function stillPng(seed = 1): Uint8Array {
  return Uint8Array.from([...png(seed).subarray(0, 33), 0, 0, 0, 1, 0x49, 0x44, 0x41, 0x54, 0, 0, 0, 0, 0]);
}

/** A GIF that loops (a NETSCAPE2.0 extension) with one 1x1 image: animated by its bytes. */
export function loopingGif(): Uint8Array {
  const out = [0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0, 0, 0, 0, 0x21, 0xff, 11, ...Array.from("NETSCAPE2.0", (c) => c.charCodeAt(0)), 3, 1, 0, 0, 0];
  out.push(0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x4c, 0x01, 0, 0x3b);
  return Uint8Array.from(out);
}

/** Lets the page read a loader's `blob:` URL back (the reduced-motion check does): each URL fetches the bytes it was made from. */
export function serveBlobs(pod: ReturnType<typeof testPod>) {
  const blobs = new Map<string, Blob>();
  pod.objectUrls.createObjectURL.mockImplementation(((blob: Blob) => {
    const url = `blob:test/${blobs.size + 1}`;
    blobs.set(url, blob);
    return url;
  }) as never);
  const bytesOf = (blob: Blob) =>
    new Promise<Uint8Array>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
      reader.readAsArrayBuffer(blob);
    });
  vi.stubGlobal("fetch", async (url: string) => {
    const blob = blobs.get(url);
    return new Response(blob ? await bytesOf(blob) : new Uint8Array(0));
  });
}

/** The system asks for reduced motion (or not). */
export function reducedMotion(on: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: on && query.includes("reduce"), addEventListener: () => undefined, removeEventListener: () => undefined }));
}

/**
 * A relay that uploads at once: item "Item 1" becomes `m_1`. `answer` replaces the result for an item, and
 * may wait; `already` says nothing had to be sent.
 */
export function fakeRelay({ answer, already = false }: { answer?: (asset: PodAsset, options: ImportOptions) => RelayResult<HostedItem> | null | Promise<RelayResult<HostedItem> | null>; already?: boolean } = {}) {
  const imports: { asset: PodAsset; options: ImportOptions }[] = [];
  const relay: HostedRelay = {
    import: async (asset, options) => {
      imports.push({ asset, options });
      options.onStage?.("reading");
      const own = await answer?.(asset, options);
      if (own) return own;
      const token = `m_${/\d+/.exec(asset.name ?? "")?.[0] ?? "x"}`;
      if (!already) {
        if (!(await options.confirm({ kind: asset.kind as HostedKind, size: 40, contentType: "image/png", name: asset.name }))) return { ok: false, error: "declined" };
        options.onStage?.("uploading");
      }
      return { ok: true, value: { mediaToken: token, url: `https://cdn.example/${token}`, kind: asset.kind as HostedKind } };
    },
    imported: async () => already,
    subscribe: () => () => undefined,
  };
  return { relay, imports };
}

/** The copier as the panel sees it: how the copy of the ArtCraft library stands, and `saved()` for an item that just arrived. */
export function fakeMirror({ library = 0, copying = "idle", paused = null }: { library?: number; copying?: MirrorSummary["import"]["state"]; paused?: MirrorSummary["paused"] } = {}) {
  const listeners = new Set<(descriptionUrl: string) => void>();
  const summary = { version: 1, running: true, paused, exposureTarget: null, counts: { saved: 0, pending: 0, failed: 0, skipped: 0, removing: 0, updating: 0, updateFailed: 0, updateNotCopied: 0 }, goneFromArtcraft: 0, mediaHostBlocked: false, import: { state: copying, pausedBy: null, walked: 0, total: null, queued: 0, saved: 0, skipped: 0, failed: 0, pending: 0, startedAt: null, finishedAt: null } } as unknown as MirrorSummary;
  const view = {
    summary: () => summary,
    subscribe: () => () => undefined,
    import: { estimate: async () => ({ total: library }) },
    onSaved: (listener: (descriptionUrl: string) => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  } as unknown as PodMirrorView;
  return Object.assign(view, { saved: (n: number) => listeners.forEach((listener) => listener(`${POD}d${n}`)) });
}

/** Lets jsdom decode and draw: `decode()` resolves and a canvas has a 2D context that does nothing. */
export function stubDrawing() {
  Object.defineProperty(HTMLImageElement.prototype, "decode", { configurable: true, value: async () => undefined });
  const context = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation((() => ({ drawImage: () => undefined })) as never);
  return {
    restore() {
      Reflect.deleteProperty(HTMLImageElement.prototype, "decode");
      context.mockRestore();
    },
  };
}
