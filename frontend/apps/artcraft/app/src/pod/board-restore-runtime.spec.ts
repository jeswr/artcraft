// @vitest-environment node
// AUTHORED-BY Claude Opus 5.5
import "fake-indexeddb/auto";
import { createMemoryJournal, type ExposureCheck } from "@jeswr/pod-media-store";
import { openProjectDocumentStore } from "@jeswr/pod-media-store/documents";
import { createTypeIndex } from "@jeswr/pod-type-index";
import { createMemoryStorage } from "@jeswr/storage-client/memory";
import { buildPodBoardContent, type LocalBoardParts, openCreativeAssetStore } from "@storyteller/pod-mirror";
import type { PodSession } from "@storyteller/pod-session";
import { describe, expect, it, vi } from "vitest";
import { HTTP_POD_ROOT, httpPod } from "./__fixtures__/http-pod";
import { scenario, WEB_ID } from "./__fixtures__/seeded-pod";
import { openBoardRestore } from "./board-restore-runtime";

// The hosted client needs a browser window; these tests make no hosted call (no username).
vi.mock("./mirror-hosted", () => ({ createHostedClient: () => ({}) }));

const READ_ONLY = new Set(["GET", "HEAD", "OPTIONS"]);

function sessionOver(podFetch: typeof fetch) {
  const getBackgroundFetch = vi.fn((_reader?: string) => podFetch);
  const getFetch = vi.fn(() => podFetch);
  return { session: { getBackgroundFetch, getFetch } as unknown as PodSession, getBackgroundFetch, getFetch };
}

function runtimeOver(pod: { fetch: typeof fetch }, inserted: LocalBoardParts[] = [], here: Partial<Parameters<typeof openBoardRestore>[0]> = {}) {
  const reads = sessionOver(pod.fetch);
  const opened = openBoardRestore({
    session: reads.session,
    webId: WEB_ID,
    ownerId: "user_a",
    username: null,
    stateOf: () => undefined,
    boards: { get: () => undefined },
    insert: (parts) => {
      inserted.push(parts);
      return true;
    },
    local: () => undefined,
    replace: () => false,
    placeholderSrc: "data:image/svg+xml,x",
    ...here,
  });
  return { ...reads, opened };
}

describe("Boards on my pod: reads", () => {
  for (const kind of ["empty", "index-only", "populated"] as const) {
    it(`on ${kind === "populated" ? "a pod with a library and no boards" : "a pod with no library"}: an empty list, reads only, no library created`, async () => {
      const pod = await scenario(kind);
      const { opened, getBackgroundFetch, getFetch } = runtimeOver(pod);
      const runtime = await opened;
      const result = await runtime.list();
      runtime.close();
      expect(result).toMatchObject({ ok: true, rows: [] });
      expect(pod.requests.length).toBeGreaterThan(0);
      expect(pod.requests.filter((r) => !READ_ONLY.has(r.method))).toEqual([]);
      expect(getBackgroundFetch.mock.calls.every(([reader]) => reader === "gallery")).toBe(true);
      expect(getFetch).not.toHaveBeenCalled();
    });
  }

  it("brings a board back with reads only", async () => {
    const pod = await podWithBoard();
    const inserted: LocalBoardParts[] = [];
    const { opened, getFetch } = runtimeOver(pod, inserted);
    const runtime = await opened;
    const listed = await runtime.list();
    if (!listed.ok) throw new Error(listed.reason);
    expect(listed.rows.map((r) => r.name)).toEqual(["Colour studies"]);
    const before = pod.requests.length;
    const result = await runtime.restore(listed.rows[0]!.handle);
    runtime.close();
    expect(result).toMatchObject({ ok: true, outcome: "restored" });
    expect(inserted.map((p) => p.board.name)).toEqual(["Colour studies"]);
    expect(pod.requests.slice(before).filter((r) => !READ_ONLY.has(r.method))).toEqual([]);
    expect(getFetch).not.toHaveBeenCalled();
  });

  it("puts the pod's version over the board that is here, with reads only", async () => {
    const pod = await podWithBoard();
    const library = new Map<string, LocalBoardParts>();
    const { opened, getFetch } = runtimeOver(pod, [], {
      insert: (parts) => Boolean(library.set(parts.board.id, parts)),
      boards: { get: (id) => library.get(id)?.board },
      local: (id) => library.get(id) as never,
      replace: (parts) => library.has(parts.board.id) && Boolean(library.set(parts.board.id, parts)),
    });
    const runtime = await opened;
    const listed = await runtime.list();
    if (!listed.ok) throw new Error(listed.reason);
    const restored = await runtime.restore(listed.rows[0]!.handle);
    if (!restored.ok || !("boardId" in restored)) throw new Error("restore");
    const boardId = restored.boardId!;
    await pod.rename("Changed elsewhere");
    const again = await runtime.list();
    if (!again.ok) throw new Error(again.reason);
    expect(again.rows).toMatchObject([{ state: "here", boardId, changed: true }]);
    const before = pod.requests.length;
    expect(await runtime.takePodVersion({ handle: again.rows[0]!.handle })).toMatchObject({ ok: true, outcome: "replaced", boardId });
    runtime.close();
    expect(library.get(boardId)!.board.name).toBe("Changed elsewhere");
    expect(library.size).toBe(1);
    expect(pod.requests.slice(before).filter((r) => !READ_ONLY.has(r.method))).toEqual([]);
    expect(getFetch).not.toHaveBeenCalled();
  });

  it("brings the board on screen up to the pod's version by itself, never over an edit, and with reads only", async () => {
    const pod = await podWithBoard();
    const library = new Map<string, LocalBoardParts>();
    const { opened, getFetch } = runtimeOver(pod, [], {
      insert: (parts) => Boolean(library.set(parts.board.id, parts)),
      boards: { get: (id) => library.get(id)?.board },
      local: (id) => library.get(id) as never,
      replace: (parts) => library.has(parts.board.id) && Boolean(library.set(parts.board.id, parts)),
    });
    const runtime = await opened;
    const listed = await runtime.list();
    if (!listed.ok) throw new Error(listed.reason);
    const restored = await runtime.restore(listed.rows[0]!.handle);
    if (!restored.ok || !("boardId" in restored)) throw new Error("restore");
    const boardId = restored.boardId!;
    const signal = new AbortController().signal;
    expect(await runtime.checkPodVersion(boardId, signal)).toMatchObject({ ok: true, outcome: "same" });
    await pod.rename("Changed elsewhere");
    const before = pod.requests.length;
    expect(await runtime.checkPodVersion(boardId, signal)).toMatchObject({ ok: true, outcome: "updated", name: "Changed elsewhere" });
    expect(library.get(boardId)!.board.name).toBe("Changed elsewhere");
    expect(pod.requests.slice(before).filter((r) => !READ_ONLY.has(r.method))).toEqual([]);
    // Edited here, then changed there again: nothing here is replaced.
    const mine = library.get(boardId)!;
    library.set(boardId, { ...mine, board: { ...mine.board, name: "Mine" } });
    await pod.rename("Theirs");
    expect(await runtime.checkPodVersion(boardId, signal)).not.toMatchObject({ outcome: "updated" });
    expect(library.get(boardId)!.board.name).toBe("Mine");
    runtime.close();
    expect(getFetch).not.toHaveBeenCalled();
  });

  it("sees a library that was made after the pod was first read", async () => {
    const empty = await scenario("empty");
    let now: { fetch: typeof fetch } = empty;
    const { opened } = runtimeOver({ fetch: (input, init) => now.fetch(input, init) });
    const runtime = await opened;
    expect(await runtime.list()).toMatchObject({ ok: true, rows: [] });
    now = await podWithBoard();
    const later = await runtime.list();
    runtime.close();
    expect(later).toMatchObject({ ok: true, rows: [{ name: "Colour studies" }] });
  });

  it("says sign in again when the session has ended", async () => {
    const pod = await podWithBoard();
    const ended = { getBackgroundFetch: vi.fn(() => null), getFetch: vi.fn() } as unknown as PodSession;
    const runtime = await openBoardRestore({
      session: ended, webId: WEB_ID, ownerId: "user_a", username: null, stateOf: () => undefined,
      boards: { get: () => undefined }, insert: () => true, local: () => undefined, replace: () => false, placeholderSrc: "",
    });
    expect(await runtime.list()).toEqual({ ok: false, reason: "sign-in" });
    expect(await runtime.takePodVersion({ boardId: "b1" })).toEqual({ ok: false, reason: "sign-in" });
    runtime.close();
    expect(pod.requests).toEqual([]);
  });
});

async function podWithBoard() {
  const data = createMemoryStorage({ protocol: "solid", root: HTTP_POD_ROOT });
  await data.write(`${HTTP_POD_ROOT}profile/card`, `<${WEB_ID}> a <http://xmlns.com/foaf/0.1/Person>.`, { contentType: "text/turtle", ifMatch: "*" });
  const typeIndex = createTypeIndex({ storage: data, features: data.features, profile: WEB_ID });
  const exposure: ExposureCheck = async () => "private";
  const media = await openCreativeAssetStore({ storage: data, features: data.features, typeIndex, exposure, journal: createMemoryJournal() });
  if (!media.ok) throw new Error("media");
  const library = await media.value.ensureLibrary({});
  if (!library.ok || !library.value.url) throw new Error("library");
  const documents = openProjectDocumentStore({ storage: data, typeIndex, exposure, libraryUrl: library.value.url });
  if (!documents.ok) throw new Error("documents");
  const board = {
    id: "b1", name: "Colour studies", ownerId: "user_a", itemOrder: ["t"], sections: [],
    items: { t: { id: "t", kind: "text", text: "warm", sectionId: null, createdAt: 1, tags: [], aspect: 1, rating: 0 } },
  };
  const built = await buildPodBoardContent(board, null, () => undefined, HTTP_POD_ROOT, "copy-1234-abcd");
  if (!built.ok) throw new Error("built");
  const put = await documents.value.put({ localId: "copy-1234-abcd", name: built.name, hasPart: built.hasPart, json: built.json, schemaVersion: "artcraft-mood-board/1", dateCreated: new Date(), dateModified: new Date() });
  if (!put.ok) throw new Error(put.error.reason);
  let { version } = put.value;
  return Object.assign(httpPod(data), {
    /** Another computer saves the board under a new name. */
    async rename(name: string) {
      const renamed = await buildPodBoardContent({ ...board, name }, null, () => undefined, HTTP_POD_ROOT, "copy-1234-abcd");
      if (!renamed.ok) throw new Error("built");
      const saved = await documents.value.put({ localId: "copy-1234-abcd", name, hasPart: renamed.hasPart, json: renamed.json, schemaVersion: "artcraft-mood-board/1", dateCreated: new Date(), dateModified: new Date(), ifMatch: version });
      if (!saved.ok) throw new Error(saved.error.reason);
      version = saved.value.version;
    },
  });
}
