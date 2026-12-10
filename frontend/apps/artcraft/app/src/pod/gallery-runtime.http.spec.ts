// @vitest-environment node
import { describe, expect, it } from "vitest";
import { HTTP_POD_ROOT } from "./__fixtures__/http-pod";
import { scenario, WEB_ID } from "./__fixtures__/seeded-pod";
import { PAGE_SIZE } from "@storyteller/pod-gallery";
import { buildPodLibrary } from "./gallery-runtime";

async function readEverything(pod: Awaited<ReturnType<typeof scenario>>) {
  const library = await buildPodLibrary({ getFetch: () => pod.fetch, getSessionKey: () => WEB_ID, webId: WEB_ID, signal: new AbortController().signal });
  const page = await library.source.list({});
  return { library, page };
}

const READ_ONLY = new Set(["GET", "HEAD", "OPTIONS"]);

describe("opening and listing the pod library sends only reads", () => {
  for (const kind of ["empty", "index-only", "populated"] as const) {
    it(`on ${kind === "empty" ? "an empty pod" : kind === "index-only" ? "a pod with a type index but no library" : "a populated pod"}: GET, HEAD and OPTIONS only`, async () => {
      const pod = await scenario(kind);
      const before = pod.requests.length;
      const { page } = await readEverything(pod);
      expect(page.ok).toBe(true);
      const methods = pod.requests.slice(before).map((request) => request.method);
      expect(methods.length).toBeGreaterThan(0);
      expect(methods.filter((method) => !READ_ONLY.has(method))).toEqual([]);
      if (kind === "populated") expect(page.ok && page.value.items.map((item) => item.name)).toEqual(["Item 3", "Item 2", "Item 1"]);
      else expect(page.ok && page.value.items).toEqual([]);
    });
  }
});

const isContainer = (request: { url: string }) => request.url.endsWith("/");

describe("requests per page", () => {
  it("lists the pod's folders once for the whole gallery session, and pages after that read only descriptions", async () => {
    const pod = await scenario("populated", 120);
    const library = await buildPodLibrary({ getFetch: () => pod.fetch, getSessionKey: () => WEB_ID, webId: WEB_ID, signal: new AbortController().signal });
    library.invalidateListing?.();
    const counts: { page: number; gets: number; containerGets: number; heads: number }[] = [];
    let cursor: string | null = null;
    let pageNumber = 0;
    do {
      const before = pod.requests.length;
      const result = await library.source.list({ cursor });
      if (!result.ok) throw new Error(`list failed: ${result.error}`);
      const sent = pod.requests.slice(before);
      counts.push({ page: ++pageNumber, gets: sent.filter((r) => r.method === "GET").length, containerGets: sent.filter((r) => r.method === "GET" && isContainer(r)).length, heads: sent.filter((r) => r.method === "HEAD").length });
      cursor = result.value.next;
    } while (cursor !== null);
    expect(counts.length).toBe(3);
    // Page one walks the library, year and month folders and the month's listing.
    expect(counts[0]!.containerGets).toBeGreaterThan(0);
    // Later pages list nothing again: every container listing came from the cache.
    for (const later of counts.slice(1)) expect(later.containerGets).toBe(0);
    // Each page reads one description per item it returns (the store reads a few more than the page
    // needs, in its last batch), and nothing else: no media file is read to list.
    for (const entry of counts) expect(entry.gets - entry.containerGets).toBeLessThanOrEqual(PAGE_SIZE + 8);
    expect(counts[0]!.containerGets).toBe(3);
    expect(counts.reduce((sum, entry) => sum + entry.heads, 0)).toBe(0);
  });
});

describe("the loaders and the session's state", () => {
  const SOMEWHERE = `${HTTP_POD_ROOT}creative-assets/2026/06/x.png`;
  const open = async (pod: Awaited<ReturnType<typeof scenario>>, wrap: (inner: typeof fetch) => typeof fetch) =>
    buildPodLibrary({ getFetch: () => wrap(pod.fetch), getSessionKey: () => WEB_ID, webId: WEB_ID, signal: new AbortController().signal });

  it("a session that expires after opening makes tile and viewer reads fail as offline AND marks the session ended", async () => {
    const pod = await scenario("populated", 3);
    let expired = false;
    const library = await open(pod, (inner) => (async (input, init) => (expired ? Promise.reject(new Error("Session expired")) : inner(input, init))) as typeof fetch);
    expect(library.sessionEnded?.()).toBe(false);
    expired = true;
    for (const loader of [library.tileLoader, library.viewerLoader]) {
      const result = await loader.acquire(SOMEWHERE);
      expect(result.ok ? "ok" : result.error.code).toBe("offline");
    }
    // The tiles and the viewer turn that into "sign in again" by asking this.
    expect(library.sessionEnded?.()).toBe(true);
  });

  it("a 401 reaches the loaders as 'forbidden' and marks the session ended; a good answer later clears it", async () => {
    const pod = await scenario("populated", 3);
    let refuse = false;
    const library = await open(pod, (inner) => (async (input, init) => (refuse ? new Response(null, { status: 401 }) : inner(input, init))) as typeof fetch);
    refuse = true;
    const result = await library.tileLoader.acquire(SOMEWHERE);
    expect(result.ok ? "ok" : result.error.code).toBe("forbidden");
    expect(library.sessionEnded?.()).toBe(true);
    refuse = false;
    await library.source.list({});
    expect(library.sessionEnded?.()).toBe(false);
  });

  it("a plain network failure is not an ended session", async () => {
    const pod = await scenario("populated", 3);
    let down = false;
    const library = await open(pod, (inner) => (async (input, init) => (down ? Promise.reject(new TypeError("Failed to fetch")) : inner(input, init))) as typeof fetch);
    down = true;
    await library.tileLoader.acquire(SOMEWHERE);
    expect(library.sessionEnded?.()).toBe(false);
  });
});

describe("folders of the pod library", () => {
  // Items 1..6: odd ones in May 2026, even ones in June 2026.
  const across = () => scenario("populated", 6, (n) => (n % 2 === 0 ? 5 : 4));
  const openOn = (pod: Awaited<ReturnType<typeof scenario>>, getFetch: () => typeof fetch | null = () => pod.fetch) =>
    buildPodLibrary({ getFetch, getSessionKey: () => WEB_ID, webId: WEB_ID, signal: new AbortController().signal });
  async function monthsOf(library: Awaited<ReturnType<typeof openOn>>) {
    const listed = await library.source.list({});
    if (!listed.ok) throw new Error("list failed");
    const years = await library.source.folders!(null);
    if (!years.ok) throw new Error("years failed");
    const months = await library.source.folders!(years.value[0]!.ref);
    if (!months.ok) throw new Error("months failed");
    return { years: years.value, months: months.value };
  }

  it("offers the year and month folders the library holds, newest first, from listings the library page already made", async () => {
    const pod = await across();
    const library = await openOn(pod);
    await library.source.list({});
    const before = pod.requests.length;
    const years = await library.source.folders!(null);
    const months = years.ok ? await library.source.folders!(years.value[0]!.ref) : null;
    expect(years.ok && years.value.map((folder) => folder.name)).toEqual(["2026"]);
    expect(months?.ok && months.value.map((folder) => folder.name)).toEqual(["June", "May"]);
    // The library page listed the library, the year and the months: folders cost no request of their own.
    expect(pod.requests.length).toBe(before);
  });

  it("lists only the opened month's items, paging within it", async () => {
    const pod = await across();
    const library = await openOn(pod);
    const { months } = await monthsOf(library);
    const may = months.find((folder) => folder.name === "May")!;
    const names: (string | null)[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page = await library.source.listFolder!(may.ref, { cursor, limit: 2 });
      if (!page.ok) throw new Error(`folder page failed: ${page.error}`);
      names.push(...page.value.items.map((item) => item.name));
      cursor = page.value.next;
      pages++;
    } while (cursor !== null);
    expect(pages).toBeGreaterThan(1);
    expect(names).toEqual(["Item 5", "Item 3", "Item 1"]);
    // Only reads: listing and opening folders writes nothing.
    expect(pod.requests.filter((request) => !READ_ONLY.has(request.method))).toEqual([]);
  });

  it("refuses a folder another library listed, without a request", async () => {
    const pod = await across();
    const library = await openOn(pod);
    const other = await openOn(pod);
    const { months } = await monthsOf(other);
    const before = pod.requests.length;
    const page = await library.source.listFolder!(months[0]!.ref, {});
    const inner = await library.source.folders!(months[0]!.ref);
    expect(page.ok ? "ok" : page.error).toBe("not-found");
    expect(inner.ok ? "ok" : inner.error).toBe("not-found");
    expect(pod.requests.length).toBe(before);
  });

  it("says to sign in again when the session ends inside a folder", async () => {
    const pod = await across();
    let ended = false;
    const library = await openOn(pod, () => (ended ? null : pod.fetch));
    const { months } = await monthsOf(library);
    library.invalidateListing?.(); // a refresh: the folder is listed afresh
    ended = true;
    const page = await library.source.listFolder!(months[0]!.ref, {});
    expect(page.ok ? "ok" : page.error).toBe("sign-in");
  });
});
