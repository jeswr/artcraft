// AUTHORED-BY Claude Opus 5.5
import type { LocalBoardParts } from "@storyteller/pod-mirror";
import type { HostedRelay } from "@storyteller/pod-relay";
import type { BoardImageItem } from "@storyteller/ui-moodboard";
import { describe, expect, it, vi } from "vitest";

// The canvas engine needs a real canvas; the conversion does not.
vi.mock("konva", () => ({ default: { Util: {}, Node: class {}, Stage: class {} } }));
vi.mock("react-konva", () => ({}));

import { useBoardLibraryStore, useMoodboardStore } from "@storyteller/ui-moodboard";
import { moodboardSeam, moodboardSource, toMoodboard } from "./moodboardBoardSource";

const ASSET = "https://pod.example/alice/creative-assets/2026/12/a#it";

const parts = (): LocalBoardParts => ({
  board: {
    id: "restored", name: "From the pod", ownerId: "user_a", itemOrder: ["p"], sections: [],
    items: { p: { id: "p", kind: "image", src: "data:x", mediaId: null, podRef: { asset: ASSET }, naturalW: 1, naturalH: 1, caption: "", sectionId: null, createdAt: 1, tags: [], aspect: 1, rating: 0 } },
  },
  canvas: {
    nodes: { n: { id: "n", kind: "image", src: "data:x", mediaId: null, podRef: { status: "pending" }, parentId: null, x: 0, y: 0, width: 1, height: 1, rotation: 0, zIndex: 0, naturalW: 1, naturalH: 1 } },
    rootOrder: ["n"],
  },
  report: { texts: 0, links: 0, colours: 0, media: 2, fromLibrary: 0, placeholders: 1, neverSaved: 1 },
});

describe("a board brought back from the pod, as the mood board stores it", () => {
  it("keeps every pod reference and fills the canvas settings the pod copy left out", () => {
    const { board, canvas } = toMoodboard(parts());
    expect(board.items.p).toMatchObject({ podRef: { asset: ASSET }, mediaId: null });
    expect(canvas?.nodes.n).toMatchObject({ podRef: { status: "pending" } });
    expect(canvas?.viewport).toBeDefined();
    expect(canvas?.rootOrder).toEqual(["n"]);
  });
});

describe("the copy id of a board's pod copy (webview round 10, R10-4)", () => {
  it("is kept on a board brought back from the pod", () => {
    const withCopy = parts();
    withCopy.board.podCopyId = "copy-1234-abcd";
    expect(toMoodboard(withCopy).board.podCopyId).toBe("copy-1234-abcd");
  });

  it("is recorded on the board without counting as an edit for the copier or the hosted sync", () => {
    const store = useBoardLibraryStore.getState();
    const id = store.createBoard("Kept");
    const before = useBoardLibraryStore.getState().boards[id]!;
    const source = moodboardSource();
    const heard: (readonly string[] | undefined)[] = [];
    const off = source.subscribe((ids) => heard.push(ids));
    source.recordCopyId?.(id, "copy-1234-abcd");
    off();
    const after = useBoardLibraryStore.getState().boards[id]!;
    expect(after.podCopyId).toBe("copy-1234-abcd");
    expect(after.updatedAt).toBe(before.updatedAt);
    expect(after.needsSync).toBe(before.needsSync);
    expect(heard).toEqual([]);
    useBoardLibraryStore.getState().deleteBoard(id);
  });
});

describe("looking around on the canvas (finding 2)", () => {
  it("is not reported to the copier, and neither is the hosted sync's own flag; an edit is", () => {
    const id = useBoardLibraryStore.getState().createBoard("Panned");
    useBoardLibraryStore.getState().setActiveBoard(id);
    const heard: (readonly string[] | undefined)[] = [];
    const off = moodboardSource().subscribe((ids) => heard.push(ids));
    useMoodboardStore.setState({ viewport: { zoom: 2, pan: { x: 30, y: 4 } } });
    useBoardLibraryStore.setState((s) => ({ boards: { ...s.boards, [id]: { ...s.boards[id]!, needsSync: true } } }));
    expect(heard).toEqual([]);
    useMoodboardStore.getState().addText({ x: 0, y: 0 });
    expect(heard).toContainEqual([id]);
    off();
    useBoardLibraryStore.getState().deleteBoard(id);
  });
});

describe("the pod's version over a board that is here", () => {
  it("replaces that board through the page's seam, and the copier hears of it", () => {
    const id = useBoardLibraryStore.getState().createBoard("Here");
    const heard: string[] = [];
    const off = moodboardSource().subscribe((ids) => heard.push(...(ids ?? [])));
    const podVersion = parts();
    expect(moodboardSeam().replace?.({ ...podVersion, board: { ...podVersion.board, id } })).toBe(true);
    off();
    expect(useBoardLibraryStore.getState().boards[id]).toMatchObject({ name: "From the pod", items: { p: { podRef: { asset: ASSET } } } });
    expect(heard).toContain(id);
    expect(moodboardSeam().replace?.({ ...podVersion, board: { ...podVersion.board, id: "gone" } })).toBe(false);
    useBoardLibraryStore.getState().deleteBoard(id);
  });
});

// Compile-time: a restored item's pod reference can never reach the hosted side.
export function compileTimeChecks(item: BoardImageItem, relay: HostedRelay) {
  // @ts-expect-error a pod reference is not a hosted token
  const token: string = item.podRef;
  // @ts-expect-error a pod reference is not a pod asset the relay can import
  void relay.import(item.podRef, {} as Parameters<HostedRelay["import"]>[1]);
  return token;
}
