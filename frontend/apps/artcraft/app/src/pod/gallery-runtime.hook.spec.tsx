// @vitest-environment node
// The SDK's store opens only in Node's own realm (as in the other runtime specs), so the DOM the
// hook renders into is a JSDOM window set up here rather than the jsdom environment.
import type { PodFolder, PodGalleryAccess } from "@storyteller/pod-gallery";
import { afterAll, describe, expect, it } from "vitest";
import { HTTP_POD_ROOT } from "./__fixtures__/http-pod";
import { scenario, WEB_ID } from "./__fixtures__/seeded-pod";
import { buildPodLibrary } from "./gallery-runtime";

// jsdom ships no type declarations here; only its constructor and window are used.
const jsdomModule: string = "jsdom";
const { JSDOM } = (await import(/* @vite-ignore */ jsdomModule)) as { JSDOM: new (html: string) => { window: Window & typeof globalThis } };
const dom = new JSDOM("<!doctype html><html><body></body></html>");
Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
const { act, cleanup, renderHook, waitFor } = await import("@testing-library/react");
const { usePodAssets } = await import("@storyteller/pod-gallery");
afterAll(() => {
  cleanup();
  dom.window.close();
});

const isContainer = (request: { url: string }) => request.url.endsWith("/");

/**
 * The pod-gallery README's request claims, checked through the hook the panel uses (not only
 * through the bare source): moving between the library and its folders costs no listing request;
 * only a refresh lists the pod again.
 */
describe("requests while moving between folders in the gallery", () => {
  it("clears a tile's session refusal on folder change, reuses the cached listings, and lists afresh on refresh", async () => {
    // Items 1..6: odd ones in May 2026, even ones in June 2026.
    const pod = await scenario("populated", 6, (n) => (n % 2 === 0 ? 5 : 4));
    let fetchPod: typeof fetch = pod.fetch;
    const library = await buildPodLibrary({ getFetch: () => fetchPod, getSessionKey: () => WEB_ID, webId: WEB_ID, signal: new AbortController().signal });
    const access: PodGalleryAccess = { sessionKey: WEB_ID, open: async () => library };
    const view = renderHook(({ folder }: { folder: PodFolder | null }) => usePodAssets(access, folder), { initialProps: { folder: null as PodFolder | null } });
    const ready = async () => {
      await waitFor(() => expect(view.result.current.state.status).toBe("ready"));
      const state = view.result.current.state;
      if (state.status !== "ready") throw new Error("not ready");
      return state;
    };
    const containerGetsSince = (mark: number) => pod.requests.slice(mark).filter((request) => request.method === "GET" && isContainer(request)).length;

    let mark = pod.requests.length;
    const top = await ready();
    expect(top.items).toHaveLength(6);
    // The library, the year and its two months.
    expect(containerGetsSince(mark)).toBe(4);

    fetchPod = async () => new Response(null, { status: 401 });
    const tile = await library.tileLoader.acquire(`${HTTP_POD_ROOT}creative-assets/2026/06/x.png`);
    expect(tile.ok).toBe(false);
    expect(library.sessionEnded?.()).toBe(true);
    fetchPod = pod.fetch;

    mark = pod.requests.length;
    view.rerender({ folder: top.folders[0]! });
    const year = await ready();
    expect(year.folders.map((folder) => folder.name)).toEqual(["June", "May"]);
    expect(pod.requests.length).toBe(mark); // a year from the cached listings: no request at all
    expect(library.sessionEnded?.()).toBe(false);

    mark = pod.requests.length;
    view.rerender({ folder: year.folders[1]! });
    const may = await ready();
    expect(may.items.map((item) => item.name)).toEqual(["Item 5", "Item 3", "Item 1"]);
    // The month's listing came from the cache; only its descriptions were read.
    expect(containerGetsSince(mark)).toBe(0);
    expect(pod.requests.slice(mark).filter((request) => request.method === "GET")).toHaveLength(3);

    mark = pod.requests.length;
    view.rerender({ folder: null });
    const back = await ready();
    expect(back.items).toHaveLength(6);
    expect(containerGetsSince(mark)).toBe(0); // back to the library: no folder walk again

    mark = pod.requests.length;
    act(() => view.result.current.refresh());
    await waitFor(() => expect(containerGetsSince(mark)).toBe(4));
    await ready();
  });
});
