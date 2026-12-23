// AUTHORED-BY Claude Opus 5.6
import { mintPodAssetRef, podAssetKey, PodLibraryOpenError, type PodAsset, type PodLibrary } from "@storyteller/pod-gallery";
import { mintPodMediaAddress } from "@storyteller/pod-gallery/media";
import { type ExternalMediaTarget, type ExternalPicture, toBoardPodRef } from "@storyteller/ui-moodboard";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("konva", () => ({ default: { Util: {}, Node: class {}, Stage: class {} } }));
vi.mock("react-konva", () => ({}));

import { createBoardStills, STILL_TEXT, stillEdge } from "./board-stills";

const at = (n: number) => `https://pod.example/lib/2026/12/d${n}`;
const target = (n: number, kind: "image" | "video" = "image"): ExternalMediaTarget => ({ kind, podRef: toBoardPodRef({ asset: `${at(n)}#it` })! });
const canvas = (size = 10) => Object.assign(document.createElement("canvas"), { width: size, height: size });
const asset = (n: number, over: Partial<PodAsset> = {}): PodAsset => ({
  ref: mintPodAssetRef(at(n)), kind: "image", name: null, description: null, prompt: null, createdAt: null, declaredType: null, modelForm: null,
  content: mintPodMediaAddress(`${at(n)}.png`), thumbnail: mintPodMediaAddress(`${at(n)}-thumb.png`), ...over,
});
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const tileLoader = { name: "tile" };
const viewerLoader = { name: "viewer" };
let get: ReturnType<typeof vi.fn>;
let draw: ReturnType<typeof vi.fn>;
let ended: boolean;
let open: ReturnType<typeof vi.fn>;
const make = () => createBoardStills({ open: open as never, draw: async () => draw as never });

beforeEach(() => {
  ended = false;
  get = vi.fn(async () => ({ ok: true, value: asset(1) }));
  draw = vi.fn(async () => ({ ok: true, value: canvas() }));
  open = vi.fn(async () => ({ source: { get }, tileLoader, viewerLoader, sessionEnded: () => ended }) as unknown as PodLibrary);
});

describe("createBoardStills", () => {
  it("paints the thumbnail, reads a picture placed twice once, and releases nothing while it is shown", async () => {
    const stills = make();
    const seen: ExternalPicture[] = [];
    const first = stills.watch(target(1), (p) => seen.push(p));
    const second = vi.fn();
    stills.watch(target(1), second);
    await settle();
    expect(get).toHaveBeenCalledTimes(1);
    expect(draw).toHaveBeenCalledTimes(1);
    expect(draw.mock.calls[0]![0]).toBe(tileLoader);
    const painted = seen.at(-1)!.drawable!;
    expect(second).toHaveBeenLastCalledWith({ drawable: painted, note: null });
    first();
    expect(painted.width).toBe(10);
  });

  it("reads the picture itself when there is no usable thumbnail, but never a whole video", async () => {
    draw.mockImplementation(async (loader: unknown) => (loader === tileLoader ? { ok: false, error: "too-large" } : { ok: true, value: canvas() }));
    const stills = make();
    const seen = vi.fn();
    stills.watch(target(1), seen);
    await settle();
    expect(draw.mock.calls.map(([loader]) => loader)).toEqual([tileLoader, viewerLoader]);
    expect(seen.mock.lastCall![0].drawable).not.toBeNull();

    draw.mockClear();
    get.mockResolvedValue({ ok: true, value: asset(2, { kind: "video", thumbnail: null }) });
    const video = vi.fn();
    stills.watch(target(2, "video"), video);
    await settle();
    expect(draw).not.toHaveBeenCalled();
    expect(video).toHaveBeenLastCalledWith({ drawable: null, note: STILL_TEXT.video });
  });

  it("reads originals through the loader for pictures drawn small, and only a larger one through the viewer's", async () => {
    const originalTileLoader = { name: "original" };
    open.mockResolvedValue({ source: { get }, tileLoader, originalTileLoader, viewerLoader, sessionEnded: () => ended } as unknown as PodLibrary);
    get.mockResolvedValue({ ok: true, value: asset(1, { thumbnail: null }) });
    make().watch(target(1), vi.fn());
    await settle();
    expect(draw.mock.calls.map(([loader]) => loader)).toEqual([originalTileLoader]);

    draw.mockClear();
    draw.mockImplementation(async (loader: unknown) => (loader === originalTileLoader ? { ok: false, error: "too-large" } : { ok: true, value: canvas() }));
    const seen = vi.fn();
    make().watch(target(1), seen);
    await settle();
    expect(draw.mock.calls.map(([loader]) => loader)).toEqual([originalTileLoader, viewerLoader]);
    expect(seen.mock.lastCall![0].drawable).not.toBeNull();
  });

  it("reads large originals one at a time without holding up the other pictures", async () => {
    // Four large ones used to take every job while they waited for each other.
    const last = mintPodAssetRef(at(9));
    get.mockImplementation(async (ref: PodAsset["ref"]) => ({ ok: true, value: podAssetKey(ref) === podAssetKey(last) ? asset(9) : asset(1, { thumbnail: null }) }));
    draw.mockImplementation(async (loader: unknown) => (loader === tileLoader ? { ok: true, value: canvas() } : new Promise(() => undefined)));
    const stills = make();
    for (let n = 1; n <= 4; n++) stills.watch(target(n), vi.fn());
    const small = vi.fn();
    stills.watch(target(9), small);
    await settle();
    await settle();
    expect(draw.mock.calls.filter(([loader]) => loader === viewerLoader)).toHaveLength(1);
    expect(small.mock.lastCall![0].drawable).not.toBeNull();
  });

  it("reads again when closing the gallery emptied the loaders they share", async () => {
    // What the loader answers after `purge()`.
    draw.mockResolvedValueOnce({ ok: false, error: "purged" });
    const seen = vi.fn();
    make().watch(target(1), seen);
    await settle();
    expect(draw).toHaveBeenCalledTimes(2);
    expect(seen.mock.lastCall![0].drawable).not.toBeNull();
  });

  it("asks the pod nothing about a picture that was never on it", () => {
    const seen = vi.fn();
    make().watch({ kind: "image", podRef: toBoardPodRef({ status: "not-copied", reason: "deleted" })! }, seen);
    expect(seen).toHaveBeenCalledExactlyOnceWith({ drawable: null, note: STILL_TEXT.neverSaved });
    expect(open).not.toHaveBeenCalled();
  });

  it("says why there is no picture, and offers another try only where one can help", async () => {
    const said = async (setup: () => unknown) => {
      setup();
      const seen = vi.fn();
      make().watch(target(1), seen);
      await settle();
      const last = seen.mock.lastCall![0] as ExternalPicture;
      return [last.note, Boolean(last.retry)];
    };
    expect(await said(() => get.mockResolvedValue({ ok: false, error: "not-found" }))).toEqual([STILL_TEXT.gone, false]);
    expect(await said(() => get.mockResolvedValue({ ok: false, error: "offline" }))).toEqual([STILL_TEXT.offline, true]);
    expect(await said(() => (ended = true))).toEqual([STILL_TEXT.signIn, false]);
    // The pod's item is of another kind than the board says.
    expect(await said(() => get.mockResolvedValue({ ok: true, value: asset(1, { kind: "video" }) }))).toEqual([STILL_TEXT.unsupported, false]);
    expect(await said(() => open.mockRejectedValue(new PodLibraryOpenError("not-connected")))).toEqual([STILL_TEXT.signIn, false]);
  });

  it("tries again on request, and all that failed for being offline together", async () => {
    get.mockResolvedValue({ ok: false, error: "offline" });
    const stills = make();
    const seen = vi.fn();
    stills.watch(target(1), seen);
    await settle();
    (seen.mock.lastCall![0] as ExternalPicture).retry!();
    await settle();
    expect(get).toHaveBeenCalledTimes(2);
    get.mockResolvedValue({ ok: true, value: asset(1) });
    stills.retryFailed();
    await settle();
    expect(seen.mock.lastCall![0].drawable).not.toBeNull();
    stills.retryFailed();
    await settle();
    expect(get).toHaveBeenCalledTimes(3);
  });

  it("stops a read nothing waits for, and paints nothing for it afterwards", async () => {
    let answer!: (value: unknown) => void;
    draw.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    const stills = make();
    const seen = vi.fn();
    const release = stills.watch(target(1), seen);
    await settle();
    release();
    expect((draw.mock.calls[0]![2] as { signal: AbortSignal }).signal.aborted).toBe(true);
    const late = canvas();
    answer({ ok: true, value: late });
    await settle();
    expect(seen.mock.calls.every(([p]) => p.drawable === null)).toBe(true);
    expect(late.width).toBe(0);
  });

  it("keeps pictures nothing shows only up to a limit, the longest unused going first", async () => {
    const drawn: HTMLCanvasElement[] = [];
    draw.mockImplementation(async () => {
      const value = canvas();
      // 16 megapixels, without the memory.
      Object.defineProperties(value, { width: { value: 4000, writable: true }, height: { value: 4000, writable: true } });
      drawn.push(value);
      return { ok: true, value };
    });
    get.mockImplementation(async () => ({ ok: true, value: asset(1) }));
    const stills = make();
    for (const n of [1, 2]) {
      const release = stills.watch(target(n), () => undefined);
      await settle();
      release();
    }
    expect(drawn.map((c) => c.width)).toEqual([0, 4000]);
    // The kept one is shown without another read.
    const seen = vi.fn();
    stills.watch(target(2), seen);
    expect(seen).toHaveBeenCalledExactlyOnceWith({ drawable: drawn[1], note: null });
  });

  it("forgets every picture when the account changes", async () => {
    const stills = make();
    const seen = vi.fn();
    stills.watch(target(1), seen);
    await settle();
    const painted = seen.mock.lastCall![0].drawable as HTMLCanvasElement;
    stills.dispose();
    expect(painted.width).toBe(0);
  });

  it("paints smaller when the board shows many", () => {
    expect([1, 24, 25, 150, 151].map(stillEdge)).toEqual([1024, 1024, 512, 512, 256]);
  });
});
