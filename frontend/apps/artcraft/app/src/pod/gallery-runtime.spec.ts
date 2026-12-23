import { beforeEach, describe, expect, it, vi } from "vitest";

const sdk = vi.hoisted(() => ({
  createPodClient: vi.fn(),
  createTypeIndex: vi.fn(() => ({ findAll: vi.fn(), register: vi.fn() })),
  openCreativeAssetStore: vi.fn(),
  createMediaLoader: vi.fn(() => ({ acquire: vi.fn(), purge: vi.fn(), subscribe: vi.fn() })),
}));
vi.mock("@jeswr/storage-client", () => ({ createPodClient: sdk.createPodClient }));
vi.mock("@jeswr/pod-type-index", () => ({ createTypeIndex: sdk.createTypeIndex }));
vi.mock("@jeswr/pod-media-loader", () => ({ createMediaLoader: sdk.createMediaLoader }));
vi.mock("@storyteller/pod-mirror", () => ({ openCreativeAssetStore: sdk.openCreativeAssetStore, DEFAULT_MAX_BYTES: 100 * 1024 * 1024 }));

import { MAX_MOUNTED_TILES, POD_SAVE_MAX_BYTES, type PodAsset } from "@storyteller/pod-gallery";
import { mintPodMediaAddress, savePodOriginal } from "@storyteller/pod-gallery/media";
import { buildPodLibrary, IMPORT_LIMITS, ORIGINAL_TILE_LIMITS, SAVE_LIMITS, TILE_LIMITS, VIEWER_LIMITS } from "./gallery-runtime";

const WEB_ID = "https://alice.example/profile/card#me";
const ROOT = "https://alice.example/";
const signal = new AbortController().signal;
const build = (getFetch: () => typeof fetch | null, abort: AbortSignal = signal) => buildPodLibrary({ getFetch, getSessionKey: () => WEB_ID, webId: WEB_ID, signal: abort });
const someFetch = () => vi.fn() as unknown as typeof fetch;

function fakeStore(library: string | null = `${ROOT}creative-assets/`) {
  return { library, isInsideLibrary: (url: string) => library !== null && url.startsWith(library), list: vi.fn(), get: vi.fn(), put: vi.fn(), remove: vi.fn() };
}

beforeEach(() => {
  vi.clearAllMocks();
  sdk.createPodClient.mockResolvedValue({ storage: { root: ROOT }, features: { protocol: "solid" } });
});

/** The source's methods that only read: listing the library, one item, and the folder listings. */
const READ_ONLY_SOURCE_KEYS = new Set(["list", "get", "folders", "listFolder"]);
const WRITE_LIKE = /put|update|remove|delete|write|attach|withdraw|resume|sweep|ensure|import|create|move|copy/i;

describe("opening the pod library for viewing", () => {
  it("uses the session's fetch for the pod client and the type index, and nothing else", async () => {
    const podFetch = vi.fn(async () => new Response(null, { status: 200 })) as unknown as typeof fetch;
    sdk.openCreativeAssetStore.mockResolvedValue({ ok: true, value: fakeStore() });
    await build(() => podFetch);
    const clientFetch = (sdk.createPodClient.mock.calls[0]![0] as { fetch: typeof fetch; storage: string });
    expect(clientFetch.storage).toBe("https://alice.example/profile/card");
    expect(sdk.createTypeIndex).toHaveBeenCalledWith(expect.objectContaining({ profile: WEB_ID }));
    // The same wrapper serves both, and it passes requests to the session's fetch (looked up per request).
    expect(((sdk.createTypeIndex.mock.calls as unknown as [{ fetch: unknown }][])[0]![0]).fetch).toBe(clientFetch.fetch);
    await clientFetch.fetch("https://alice.example/x");
    expect(podFetch).toHaveBeenCalledTimes(1);
  });

  it("cannot write: the exposure probe says unknown and the library offers only reads (list, get and the folder listings)", async () => {
    const store = fakeStore();
    sdk.openCreativeAssetStore.mockResolvedValue({ ok: true, value: store });
    const library = await build(() => someFetch());
    const deps = sdk.openCreativeAssetStore.mock.calls[0]?.[0] as { exposure: (url: string) => Promise<string>; allowUnknownExposureFor?: unknown };
    await expect(deps.exposure(`${ROOT}creative-assets/`)).resolves.toBe("unknown");
    expect(deps.allowUnknownExposureFor).toBeUndefined();
    // Every method is a known read, and none is named like a write: a write method added later fails here.
    const keys = Object.keys(library.source);
    expect(keys.filter((key) => !READ_ONLY_SOURCE_KEYS.has(key))).toEqual([]);
    expect(keys.filter((key) => WRITE_LIKE.test(key))).toEqual([]);
    expect(keys).toEqual(expect.arrayContaining(["folders", "get", "list", "listFolder"]));
  });

  it("builds a tile loader for thumbnails and a viewer loader for originals, scoped to the library the store found", async () => {
    sdk.openCreativeAssetStore.mockResolvedValue({ ok: true, value: fakeStore() });
    const library = await build(() => someFetch());
    const calls = sdk.createMediaLoader.mock.calls as unknown as [Record<string, unknown>][];
    expect(calls).toHaveLength(5);
    const [tile, small, viewer, reader, saver] = [calls[0]![0], calls[1]![0], calls[2]![0], calls[3]![0], calls[4]![0]];
    expect(library.tileLoader).toBeDefined();
    expect(library.viewerLoader).not.toBe(library.tileLoader);
    // The grid: image types only, thumbnail-sized reads, entries bounded by the mounted-tile cap.
    expect(tile).toMatchObject({ ...TILE_LIMITS, allow: [...TILE_LIMITS.allow] });
    expect(TILE_LIMITS.maxEntries).toBe(MAX_MOUNTED_TILES * 2);
    expect(TILE_LIMITS.maxBytes).toBeLessThanOrEqual(2 * 1024 * 1024);
    // Originals drawn small in the grid: images only, few at once, whole files that fit the budget together.
    expect(small).toMatchObject({ ...ORIGINAL_TILE_LIMITS, allow: [...TILE_LIMITS.allow] });
    expect(ORIGINAL_TILE_LIMITS.maxBytes * ORIGINAL_TILE_LIMITS.maxConcurrent).toBeLessThanOrEqual(ORIGINAL_TILE_LIMITS.maxTotalBytes);
    expect(library.originalTileLoader).toBeDefined();
    // The viewer: the loader's default type list (no allow, no sniffer), a handful of entries.
    expect(viewer).toMatchObject(VIEWER_LIMITS);
    expect(viewer).not.toHaveProperty("allow");
    expect(viewer).not.toHaveProperty("sniff");
    expect(VIEWER_LIMITS.maxEntries).toBeLessThanOrEqual(4);
    // The import's reader: the mirror's own size ceiling, one read at a time, scoped like the others.
    expect(reader).toMatchObject(IMPORT_LIMITS);
    // Whatever was copied to the pod can also be opened from it.
    expect(VIEWER_LIMITS.maxBytes).toBeGreaterThanOrEqual(IMPORT_LIMITS.maxBytes);
    expect(IMPORT_LIMITS.maxConcurrent).toBe(1);
    expect(library.importLoader).toBeDefined();
    // The save-to-computer reader: the save cap, one read at a time, scoped like the others.
    expect(saver).toMatchObject(SAVE_LIMITS);
    expect(SAVE_LIMITS.maxBytes).toBe(POD_SAVE_MAX_BYTES);
    expect(SAVE_LIMITS.maxConcurrent).toBe(1);
    expect(library.saveLoader).toBeDefined();
    expect(library.saveLoader).not.toBe(library.viewerLoader);
    for (const options of [tile, small, viewer, reader, saver]) {
      expect(options).not.toHaveProperty("sniff");
      const scope = options!.scope as (url: string) => boolean;
      expect(scope(`${ROOT}creative-assets/2026/06/a.png`)).toBe(true);
      expect(scope(`${ROOT}profile/card`)).toBe(false);
      expect((options!.getSessionKey as () => string)()).toBe(WEB_ID);
    }
  });

  it("refuses, in the save loader's scope, an address minted from a hosted URL, so nothing is fetched or saved", async () => {
    // `mintPodMediaAddress` is public, so hosted code could brand any URL: the scope is what stops it.
    const actual = await vi.importActual<typeof import("@jeswr/pod-media-loader")>("@jeswr/pod-media-loader");
    sdk.createMediaLoader.mockImplementation(((options: Parameters<typeof actual.createMediaLoader>[0]) => actual.createMediaLoader(options)) as never);
    sdk.openCreativeAssetStore.mockResolvedValue({ ok: true, value: fakeStore() });
    const read = vi.fn();
    sdk.createPodClient.mockResolvedValue({ storage: { root: ROOT, read, readStream: read, fetch: read }, features: { protocol: "solid" } });
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    try {
      const library = await build(() => someFetch());
      const hosted = { ref: "x", kind: "image", name: "a", description: null, prompt: null, createdAt: null, declaredType: null, content: mintPodMediaAddress("https://cdn.example/media/abc.png"), thumbnail: null } as unknown as PodAsset;
      const save = vi.fn();
      const result = await savePodOriginal(library, hosted, { save });
      expect(result.ok).toBe(false);
      // The refusal is the scope's, not some other failure.
      const direct = await library.saveLoader!.acquire("https://cdn.example/media/abc.png", { inert: true });
      expect(direct.ok ? null : direct.error.code).toBe("out-of-scope");
      expect(save).not.toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("reports a store that would not open as a closed word", async () => {
    sdk.openCreativeAssetStore.mockResolvedValue({ ok: false, error: { kind: "offline", reason: "storage" } });
    await expect(build(() => someFetch())).rejects.toMatchObject({ kind: "offline" });
    sdk.openCreativeAssetStore.mockResolvedValue({ ok: false, error: { kind: "forbidden", reason: "storage" } });
    await expect(build(() => someFetch())).rejects.toMatchObject({ kind: "forbidden" });
    sdk.openCreativeAssetStore.mockResolvedValue({ ok: false, error: { kind: "failed", reason: "storage" } });
    await expect(build(() => someFetch())).rejects.toMatchObject({ kind: "failed" });
  });

  it("does not let an error's text out", async () => {
    sdk.createPodClient.mockRejectedValue(new Error("https://alice.example/secret?token=abc"));
    const error = await build(() => someFetch()).catch((caught: unknown) => caught);
    expect((error as Error).message).toMatch(/^(failed|offline)$/);
  });
});

describe("a session that has ended is 'sign in again', never 'offline'", () => {
  /** The pod client asks for the profile, then fails with a message that carries a secret URL. */
  const failsAfterRequest = () =>
    sdk.createPodClient.mockImplementation(async (options: { fetch: typeof fetch }) => {
      await options.fetch("https://alice.example/profile/card").catch(() => undefined);
      throw new Error("https://alice.example/secret?token=abc");
    });

  it("when the pod answers 401", async () => {
    failsAfterRequest();
    const getFetch = () => (async () => new Response(null, { status: 401 })) as typeof fetch;
    await expect(build(getFetch)).rejects.toMatchObject({ kind: "sign-in" });
  });

  it("when the session's fetch says the session expired or changed", async () => {
    failsAfterRequest();
    for (const message of ["Session expired", "Session changed during authentication"]) {
      const getFetch = () => (async () => Promise.reject(new Error(message))) as typeof fetch;
      await expect(build(getFetch)).rejects.toMatchObject({ kind: "sign-in" });
    }
  });

  it("when the session has gone by the time a request is made", async () => {
    failsAfterRequest();
    await expect(build(() => null)).rejects.toMatchObject({ kind: "sign-in" });
  });

  it("but not when the network is merely down", async () => {
    failsAfterRequest();
    const getFetch = () => (async () => Promise.reject(new TypeError("Failed to fetch"))) as typeof fetch;
    await expect(build(getFetch)).rejects.toMatchObject({ kind: "failed" });
  });

  it("maps a listing that fails after a refusal to sign-in, and clears it when the listing starts again", async () => {
    sdk.createPodClient.mockResolvedValue({ storage: { root: ROOT }, features: { protocol: "solid" } });
    const store = { ...fakeStore(), list: vi.fn(async () => ({ ok: false, error: { kind: "failed" } })) };
    sdk.openCreativeAssetStore.mockResolvedValue({ ok: true, value: store });
    const library = await build(() => async () => new Response(null, { status: 401 }));
    const podFetch = (sdk.createPodClient.mock.calls[0]![0] as { fetch: typeof fetch }).fetch;
    await podFetch("https://alice.example/x");
    await expect(library.source.list({})).resolves.toEqual({ ok: false, error: "sign-in" });
    library.resetSessionProblem?.();
    await expect(library.source.list({})).resolves.toEqual({ ok: false, error: "failed" });
  });
});
