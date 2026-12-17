// AUTHORED-BY Claude Opus 5.5
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MoodboardAdapter, MoodboardPersistenceAdapter, RemoteBoardMeta } from "../adapter";
import type { Board, BoardImageItem } from "../boards/boardTypes";
import type { MoodboardCanvasDocument } from "./documents";

// Hosted sync over a fake persistence adapter. Each test loads the modules afresh: the sync
// controller keeps its phase and account in module state.

const USER = "user_a";
const ASSET = "https://pod.example/alice/creative-assets/2026/12/a#it";

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetModules();
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

async function load() {
  const library = await import("../boards/BoardLibraryStore");
  const types = await import("../boards/boardTypes");
  const sync = await import("./moodboardSync");
  const bridge = await import("./canvasBridge");
  const documents = await import("./documents");
  return { ...library, ...types, ...sync, ...bridge, ...documents };
}

type Modules = Awaited<ReturnType<typeof load>>;

function fakeHost(rows: RemoteBoardMeta[] = [], hosted: Record<string, string> = {}) {
  let tokens = 0;
  const persistence = {
    getUserId: () => USER,
    saveBoard: vi.fn(async (_: { token: string | null; name: string; documentJson: string }) => ({ success: true, token: `tok_${++tokens}` })),
    listBoards: vi.fn(async () => ({ success: true, boards: rows })),
    loadBoard: vi.fn(async (token: string) => ({ success: true, documentJson: hosted[token] })),
    deleteBoard: vi.fn(async (_: string) => true),
  } satisfies MoodboardPersistenceAdapter;
  const adapter: MoodboardAdapter = { sendToGeneration: () => undefined, persistence };
  return { persistence, adapter };
}

async function start(m: Modules, adapter: MoodboardAdapter) {
  const hook = renderHook(() => m.useMoodboardSync(adapter));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  return hook;
}

/** Lets the autosave debounce and any retry run. */
async function settle() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(10_000);
  });
}

function fromPod(m: Modules, id = "restored"): { board: Board; canvas: MoodboardCanvasDocument } {
  const picture: BoardImageItem = {
    id: "p", kind: "image", src: m.EXTERNAL_MEDIA_SRC, mediaId: null, naturalW: 10, naturalH: 10, caption: "pod caption",
    podRef: m.toBoardPodRef({ asset: ASSET })!, sectionId: null, createdAt: 1, tags: [], aspect: 1, rating: 0,
  };
  return {
    board: {
      id, name: "From the pod", createdAt: 0, updatedAt: 0, ownerId: USER, sections: [],
      itemOrder: ["p", "t"], items: { p: picture, t: { id: "t", kind: "text", text: "pod text", sectionId: null, createdAt: 2, tags: [], aspect: 1, rating: 0 } },
    },
    canvas: { ...m.EMPTY_CANVAS_DOCUMENT },
  };
}

const sentFor = (persistence: ReturnType<typeof fakeHost>["persistence"], text: string) =>
  persistence.saveBoard.mock.calls.filter(([args]) => args.name.includes(text) || args.documentJson.includes(text));

describe("a board brought back from the pod stays out of hosted sync (review finding 3)", () => {
  it("is never saved, created or deleted on the host, while an ordinary board syncs as before", async () => {
    const m = await load();
    const { persistence, adapter } = fakeHost();
    await start(m, adapter);
    expect(m.importBoard(fromPod(m))).toBe(true);
    expect(m.useBoardLibraryStore.getState().boards.restored?.origin).toBe("pod");
    await settle();

    // Edit, rename, switch to it and press Save, then delete it.
    act(() => {
      m.useBoardLibraryStore.getState().addTextItem("restored", "an edit");
      m.useBoardLibraryStore.getState().renameBoard("restored", "Renamed pod board");
      m.switchActiveBoard("restored");
      m.flushNow();
    });
    await settle();
    expect(m.useBoardLibraryStore.getState().boards.restored?.needsSync).not.toBe(true);
    expect(m.useBoardLibraryStore.getState().boards.restored?.remoteToken).toBeUndefined();
    await act(async () => {
      await m.deleteBoardEverywhere("restored");
    });
    await settle();
    expect(m.useBoardLibraryStore.getState().boards.restored).toBeUndefined();

    // An ordinary board with content is pushed once, as before.
    act(() => {
      const id = m.useBoardLibraryStore.getState().createBoard("Ordinary");
      m.useBoardLibraryStore.getState().addTextItem(id, "ordinary text");
    });
    await settle();

    expect(sentFor(persistence, "pod")).toEqual([]);
    expect(sentFor(persistence, "Renamed")).toEqual([]);
    expect(persistence.deleteBoard).not.toHaveBeenCalled();
    expect(sentFor(persistence, "Ordinary")).toHaveLength(1);
    expect(persistence.saveBoard).toHaveBeenCalledTimes(1);
  });

  it("is not pushed after a restart, even when it was left marked as needing sync", async () => {
    const first = await load();
    expect(first.importBoard(fromPod(first))).toBe(true);
    // A durable dirty flag from any source, and a content-bearing board without a hosted row.
    first.useBoardLibraryStore.getState().markBoardNeedsSync("restored");
    expect(first.useBoardLibraryStore.getState().boards.restored?.origin).toBe("pod");

    vi.resetModules();
    const m = await load();
    await m.useBoardLibraryStore.persist.rehydrate();
    expect(m.useBoardLibraryStore.getState().boards.restored?.origin).toBe("pod");
    const { persistence, adapter } = fakeHost();
    await start(m, adapter);
    await settle();
    expect(persistence.saveBoard).not.toHaveBeenCalled();
  });

  it("is not written over by a hosted copy that carries its token", async () => {
    const m = await load();
    expect(m.importBoard(fromPod(m))).toBe(true);
    // As if an earlier build had uploaded it: the hosted row now holds other content.
    m.useBoardLibraryStore.getState().setBoardRemoteToken("restored", "tok_old");
    const other: Board = { ...fromPod(m).board, name: "Hosted version", itemOrder: [], items: {} };
    const hosted = { tok_old: JSON.stringify(m.serializeMoodboardDocument({ board: other, canvas: m.EMPTY_CANVAS_DOCUMENT })) };
    const { persistence, adapter } = fakeHost([{ token: "tok_old", name: "Hosted version", updatedAt: "2026-12-16T00:00:00Z" }], hosted);
    await start(m, adapter);
    await settle();
    const board = m.useBoardLibraryStore.getState().boards.restored!;
    expect(board.name).toBe("From the pod");
    expect(board.itemOrder).toEqual(["p", "t"]);
    expect(persistence.loadBoard).not.toHaveBeenCalled();
    expect(persistence.saveBoard).not.toHaveBeenCalled();
  });
});

describe("a pod board that carries a hosted token (delta review 8)", () => {
  it("is deleted here without a hosted delete", async () => {
    const m = await load();
    expect(m.importBoard(fromPod(m))).toBe(true);
    // As if an earlier build had uploaded it: the board now carries a hosted token.
    m.useBoardLibraryStore.getState().setBoardRemoteToken("restored", "tok_old");
    const { persistence, adapter } = fakeHost();
    await start(m, adapter);
    await act(async () => {
      await m.deleteBoardEverywhere("restored");
    });
    await settle();
    expect(m.useBoardLibraryStore.getState().boards.restored).toBeUndefined();
    expect(persistence.deleteBoard).not.toHaveBeenCalled();
  });
});

describe("hosted hydration over a board with pod references (review finding 9)", () => {
  it("keeps this computer's pod references when the hosted copy is applied", async () => {
    const m = await load();
    // A board that holds pod references and also has a hosted row (one restored by an earlier build,
    // before restored boards were kept out of hosted sync): an ordinary board, not marked "pod".
    const { board, canvas } = fromPod(m, "legacy");
    const node = { id: "n", kind: "image" as const, src: m.EXTERNAL_MEDIA_SRC, mediaId: null, naturalW: 1, naturalH: 1, podRef: m.toBoardPodRef({ asset: ASSET })!, parentId: null, x: 0, y: 0, width: 1, height: 1, rotation: 0, zIndex: 0 };
    const withNode = { ...canvas, nodes: { n: node }, rootOrder: ["n"] };
    expect(m.useBoardLibraryStore.getState().insertBoard({ ...board, remoteToken: "tok_l", needsSync: false })).toBe(true);
    m.setCanvasForBoard("legacy", withNode);
    const hostedCopy = JSON.stringify(m.serializeMoodboardDocument({ board: { ...board, name: "Renamed on the host" }, canvas: withNode }));
    expect(hostedCopy).not.toContain(ASSET);
    const { persistence, adapter } = fakeHost([{ token: "tok_l", name: "Renamed on the host", updatedAt: "2026-12-16T00:00:00Z" }], { tok_l: hostedCopy });
    await start(m, adapter);
    await settle();
    expect(persistence.loadBoard).toHaveBeenCalledWith("tok_l");
    const hydrated = m.useBoardLibraryStore.getState().boards.legacy!;
    // The hosted copy was applied...
    expect(hydrated.name).toBe("Renamed on the host");
    // ...and the pod references stayed, so the pod copy keeps its members.
    expect(hydrated.items.p).toMatchObject({ podRef: { asset: ASSET } });
    expect(m.getCanvasForBoard("legacy")?.nodes.n).toMatchObject({ podRef: { asset: ASSET } });
  });
});

describe("a pod reference inside a hosted document (review finding 12)", () => {
  it("is dropped, never trusted", async () => {
    const m = await load();
    const doc = m.serializeMoodboardDocument({ board: fromPod(m).board, canvas: m.EMPTY_CANVAS_DOCUMENT });
    // A hosted document changed on the server side to carry pod references.
    const tampered = JSON.parse(JSON.stringify(doc)) as Record<string, any>;
    tampered.board.items.p.podRef = { asset: ASSET };
    tampered.canvas.nodes = { n: { id: "n", kind: "image", src: "https://cdn.example/n.png", mediaId: "m_n", naturalW: 1, naturalH: 1, podRef: { asset: ASSET }, parentId: null, x: 0, y: 0, width: 1, height: 1, rotation: 0, zIndex: 0 } };
    tampered.canvas.rootOrder = ["n"];
    const read = m.deserializeMoodboardDocument(JSON.stringify(tampered))!;
    expect(read.board.items.p).not.toHaveProperty("podRef");
    expect(read.canvas.nodes.n).not.toHaveProperty("podRef");

    const { adapter } = fakeHost([{ token: "tok_h", name: "Hosted", updatedAt: "2026-12-16T00:00:00Z" }], { tok_h: JSON.stringify(tampered) });
    await start(m, adapter);
    await settle();
    const hydrated = Object.values(m.useBoardLibraryStore.getState().boards).find((b) => b.remoteToken === "tok_h")!;
    expect(hydrated.items.p).toBeDefined();
    expect(JSON.stringify(hydrated)).not.toContain(ASSET);
    expect(JSON.stringify(m.getCanvasForBoard(hydrated.id))).not.toContain(ASSET);
  });
});
