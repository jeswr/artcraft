// AUTHORED-BY Claude Opus 5.5
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MoodboardReference } from "../adapter";
import { useBoardLibraryStore } from "../boards/BoardLibraryStore";
import { type Board, type BoardImageItem, type BoardLinkItem, type BoardPodRef, toBoardPodRef } from "../boards/boardTypes";
import { BoardCard } from "../grid/BoardCard";
import { ItemInspector } from "../grid/ItemInspector";
import { PresentationView } from "../grid/PresentationView";
import { useMoodboardStore } from "../canvas/MoodboardStore";
import { addBoardCopy, copyBoard, dropBoardCopy, getCanvasSnapshotForBoard, importBoard, persistCanvasReplicaNow, replaceBoard, switchActiveBoard } from "./canvasBridge";
import { carryPodRefs, EMPTY_CANVAS_DOCUMENT, EXTERNAL_MEDIA_SRC, type MoodboardCanvasDocument, serializeMoodboardDocument } from "./documents";

const ASSET = "https://pod.example/alice/creative-assets/2026/12/a#it";
const ref = (value: unknown) => toBoardPodRef(value)!;

const placeholder: BoardImageItem = {
  id: "p", kind: "image", src: EXTERNAL_MEDIA_SRC, mediaId: null, naturalW: 10, naturalH: 10, caption: "", podRef: ref({ asset: ASSET }),
  sectionId: null, createdAt: 900, tags: [], aspect: 1, rating: 0,
};
const slot: BoardImageItem = { ...placeholder, id: "s", podRef: ref({ status: "not-copied", reason: "deleted" }) };
const link: BoardLinkItem = {
  id: "l", kind: "link", url: "https://example.org/page", title: "A page", description: "", image: "https://example.org/preview.png", inert: true,
  sectionId: null, createdAt: 901, tags: [], aspect: 1, rating: 0,
};
const restored = (id = "restored"): Board => ({
  id, name: "From the pod", createdAt: 0, updatedAt: 0, ownerId: "user_a",
  itemOrder: ["p", "s", "l"], items: { p: placeholder, s: slot, l: link }, sections: [],
});
const canvas: MoodboardCanvasDocument = {
  ...EMPTY_CANVAS_DOCUMENT,
  nodes: { n: { id: "n", kind: "image", src: EXTERNAL_MEDIA_SRC, mediaId: null, naturalW: 1, naturalH: 1, podRef: ref({ asset: ASSET }), parentId: null, x: 0, y: 0, width: 10, height: 10, rotation: 0, zIndex: 0 } },
  rootOrder: ["n"],
};

beforeEach(() => {
  localStorage.clear();
  useBoardLibraryStore.setState({ boards: {}, boardOrder: [], activeBoardId: null, selectedItemIds: new Set() });
});
afterEach(cleanup);

describe("the pod's version put over a board that is here", () => {
  const library = () => useBoardLibraryStore.getState();
  /** Two boards; the first has a note, an upload, a hosted token and a canvas note, and is on screen. */
  function boardsHere() {
    const id = library().createBoard("Here");
    const other = library().createBoard("Other");
    library().addTextItem(id, "mine");
    library().addImageItem(id, { src: "blob:mine", mediaId: null, naturalW: 1, naturalH: 1 });
    useBoardLibraryStore.setState((s) => ({ boards: { ...s.boards, [id]: { ...s.boards[id], remoteToken: "hosted-1" } } }));
    switchActiveBoard(id);
    useMoodboardStore.getState().addText({ x: 0, y: 0 });
    return { id, other };
  }
  const now = (id: string) => ({ board: library().boards[id], order: library().boardOrder, canvas: getCanvasSnapshotForBoard(id), other: library().boards });

  it("swaps grid and canvas in place, on screen and in storage, and lets go of what belonged to the old content", () => {
    const { id } = boardsHere();
    const before = now(id);
    const revoke = vi.fn();
    const hadRevoke = URL.revokeObjectURL;
    URL.revokeObjectURL = revoke;
    const heldNode = useMoodboardStore.getState().rootOrder[0];
    useMoodboardStore.getState().setSelection([heldNode]);
    useBoardLibraryStore.setState({ selectedItemIds: new Set([before.board.itemOrder[0]]) });
    expect(replaceBoard({ board: { ...restored(id), podCopyId: "copy-1" }, canvas })).toBe(true);
    const after = library().boards[id];
    expect(after).toMatchObject({ name: "From the pod", itemOrder: ["p", "s", "l"], podCopyId: "copy-1", origin: "pod", remoteToken: "hosted-1", createdAt: before.board.createdAt });
    expect(library().boardOrder).toEqual(before.order);
    expect(library().selectedItemIds.size).toBe(0);
    expect(revoke).toHaveBeenCalledWith("blob:mine");
    URL.revokeObjectURL = hadRevoke;
    // On screen: the pod's canvas, with no way back to the old one.
    const live = useMoodboardStore.getState();
    expect(live.rootOrder).toEqual(["n"]);
    expect(live.selectedIds.size).toBe(0);
    live.undo();
    expect(useMoodboardStore.getState().rootOrder).toEqual(["n"]);
    // And in this computer's storage.
    expect(JSON.parse(localStorage.getItem("artcraft_moodboard_library")!).state.boards[id].name).toBe("From the pod");
    persistCanvasReplicaNow();
    expect(getCanvasSnapshotForBoard(id)?.rootOrder).toEqual(["n"]);
  });

  it("does not touch the canvas on screen when another board is open", () => {
    const { id, other } = boardsHere();
    switchActiveBoard(other);
    useMoodboardStore.getState().addText({ x: 0, y: 0 });
    const shown = useMoodboardStore.getState().nodes;
    expect(replaceBoard({ board: restored(id), canvas })).toBe(true);
    expect(useMoodboardStore.getState().nodes).toBe(shown);
    switchActiveBoard(id);
    expect(useMoodboardStore.getState().rootOrder).toEqual(["n"]);
  });

  it.each([["canvas", true], ["library", true], ["canvas", false], ["library", false]])("leaves the board as it was when this computer cannot store the %s (on screen: %s)", (part, onScreen) => {
    const { id, other } = boardsHere();
    if (!onScreen) switchActiveBoard(other);
    persistCanvasReplicaNow();
    const before = now(id);
    const nodes = useMoodboardStore.getState().nodes;
    const storedCanvas = localStorage.getItem("artcraft_moodboard_canvas_v1");
    const real = Storage.prototype.setItem;
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
      if ((key === "artcraft_moodboard_library") === (part === "library")) throw new DOMException("full", "QuotaExceededError");
      real.call(this, key, value);
    });
    try {
      expect(replaceBoard({ board: restored(id), canvas })).toBe(false);
    } finally {
      setItem.mockRestore();
    }
    expect(library().boards[id]).toEqual(before.board);
    expect(useMoodboardStore.getState().nodes).toBe(nodes);
    // The pod canvas is not left in storage either, for the next start to pick up.
    expect(localStorage.getItem("artcraft_moodboard_canvas_v1")).toBe(storedCanvas);
    if (onScreen) switchActiveBoard(other);
    expect(before.canvas?.nodes).not.toEqual({});
    expect(getCanvasSnapshotForBoard(id)?.nodes).toEqual(before.canvas?.nodes);
  });

  it("copies the board on screen as a board of its own, and takes the copy back without a trace", () => {
    const { id } = boardsHere();
    useBoardLibraryStore.setState((s) => ({ boards: { ...s.boards, [id]: { ...s.boards[id], podCopyId: "copy-1" } } }));
    const before = now(id);
    expect(copyBoard(id, { id: "kept", name: "Here (kept)" })).toBe(true);
    const copy = library().boards.kept;
    expect(copy).toMatchObject({ name: "Here (kept)", items: before.board.items, itemOrder: before.board.itemOrder });
    expect(copy.podCopyId).toBeUndefined();
    expect(copy.remoteToken).toBeUndefined();
    expect(getCanvasSnapshotForBoard("kept")?.nodes).toEqual(before.canvas?.nodes);
    expect(library().activeBoardId).toBe(id);
    // What replaces the board afterwards does not reach the copy.
    expect(replaceBoard({ board: restored(id), canvas })).toBe(true);
    expect(library().boards.kept).toBe(copy);
    expect(getCanvasSnapshotForBoard("kept")?.nodes).toEqual(before.canvas?.nodes);
    dropBoardCopy("kept");
    expect(library().boards.kept).toBeUndefined();
    expect(getCanvasSnapshotForBoard("kept")).toBeNull();
    expect(copyBoard("gone", { id: "x", name: "x" })).toBe(false);
  });

  it("adds a board from what one was before it was replaced, with its canvas", () => {
    const { id } = boardsHere();
    const was = now(id);
    expect(replaceBoard({ board: restored(id), canvas })).toBe(true);
    expect(addBoardCopy(was, { id: "kept", name: "Here (kept)" })).toBe(true);
    expect(library().boards.kept).toMatchObject({ name: "Here (kept)", items: was.board.items, itemOrder: was.board.itemOrder });
    expect(getCanvasSnapshotForBoard("kept")?.nodes).toEqual(was.canvas?.nodes);
    expect(addBoardCopy(was, { id: "kept", name: "Twice" })).toBe(false);
    expect(library().boards.kept.name).toBe("Here (kept)");
  });

  it("refuses a board that is not in the library", () => {
    expect(replaceBoard({ board: restored("gone"), canvas })).toBe(false);
    expect(library().boards.gone).toBeUndefined();
  });
});

describe("a board brought back from the pod", () => {
  it("survives a save and reload of both stores with its pod references", async () => {
    expect(importBoard({ board: restored("again"), canvas })).toBe(true);
    // Not activated.
    expect(useBoardLibraryStore.getState().activeBoardId).toBeNull();
    const library = JSON.parse(localStorage.getItem("artcraft_moodboard_library")!);
    expect(library.state.boards.again.items.p.podRef).toEqual({ asset: ASSET });
    expect(library.state.boards.again.items.s.podRef).toEqual({ status: "not-copied", reason: "deleted" });
    // Reload: memory emptied (which also writes storage), then the saved library read back.
    useBoardLibraryStore.setState({ boards: {}, boardOrder: [] }, false);
    localStorage.setItem("artcraft_moodboard_library", JSON.stringify(library));
    await useBoardLibraryStore.persist.rehydrate();
    expect(useBoardLibraryStore.getState().boards.again?.items.p).toMatchObject({ src: EXTERNAL_MEDIA_SRC, podRef: { asset: ASSET } });
    expect(useBoardLibraryStore.getState().boards.again?.items.l).toMatchObject({ inert: true });

    vi.resetModules();
    const fresh = await import("./canvasBridge");
    expect(fresh.getCanvasForBoard("again")?.nodes.n).toMatchObject({ src: EXTERNAL_MEDIA_SRC, podRef: { asset: ASSET } });
  });

  it("keeps the store's ordering ahead of the restored items", () => {
    expect(useBoardLibraryStore.getState().insertBoard(restored())).toBe(true);
    const boardId = useBoardLibraryStore.getState().createBoard("Next");
    const next = useBoardLibraryStore.getState().addTextItem(boardId, "x");
    expect(useBoardLibraryStore.getState().boards[boardId].items[next].createdAt).toBeGreaterThan(901);
  });

  it("keeps ordering new items when a board arrives with an order number past the counter's range", () => {
    const huge = { ...placeholder, createdAt: Number.MAX_SAFE_INTEGER };
    expect(useBoardLibraryStore.getState().insertBoard({ ...restored(), items: { ...restored().items, p: huge } })).toBe(true);
    const boardId = useBoardLibraryStore.getState().createBoard("Next");
    const first = useBoardLibraryStore.getState().addTextItem(boardId, "x");
    const second = useBoardLibraryStore.getState().addTextItem(boardId, "y");
    const items = useBoardLibraryStore.getState().boards[boardId].items;
    expect(items[second].createdAt).toBeGreaterThan(items[first].createdAt);
  });

  it("refuses an id that is already in the library", () => {
    expect(useBoardLibraryStore.getState().insertBoard(restored())).toBe(true);
    const before = useBoardLibraryStore.getState().boards;
    expect(useBoardLibraryStore.getState().insertBoard({ ...restored(), name: "Other" })).toBe(false);
    expect(importBoard({ board: restored(), canvas })).toBe(false);
    expect(useBoardLibraryStore.getState().boards).toBe(before);
  });

  it("is not added when this computer's storage refuses it", () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    try {
      expect(importBoard({ board: restored(), canvas })).toBe(false);
      expect(useBoardLibraryStore.getState().boards.restored).toBeUndefined();
    } finally {
      setItem.mockRestore();
    }
  });

  it("never sends a pod reference to the hosted document", () => {
    const document = serializeMoodboardDocument({ board: restored(), canvas });
    expect(JSON.stringify(document)).not.toContain("podRef");
    expect(JSON.stringify(document)).not.toContain(ASSET);
    // The placeholders keep their place.
    expect(document.board.itemOrder).toEqual(["p", "s", "l"]);
    expect(Object.keys(document.canvas.nodes)).toEqual(["n"]);
  });

  it("keeps its pod references when the hosted copy is applied over it", () => {
    const hosted = serializeMoodboardDocument({ board: restored(), canvas });
    const applied = carryPodRefs(hosted, restored(), canvas);
    expect(applied.board.items.p).toMatchObject({ podRef: { asset: ASSET } });
    expect(applied.canvas.nodes.n).toMatchObject({ podRef: { asset: ASSET } });
    // An item of another kind under the same id does not inherit it.
    const changed = carryPodRefs({ ...hosted, board: { ...hosted.board, items: { ...hosted.board.items, p: { ...link, id: "p" } } } }, restored(), canvas);
    expect(changed.board.items.p).not.toHaveProperty("podRef");
  });

  it("shows an inert link as text: no anchor, no preview, no favicon", () => {
    const card = render(
      <BoardCard item={link} pos={{ id: "l", x: 0, y: 0, width: 200, height: 200 }} selected={false} onSelect={() => undefined} onOpen={() => undefined} onDelete={() => undefined} onUseReference={() => undefined} />,
    );
    expect(card.container.querySelector("a")).toBeNull();
    expect(card.container.querySelector("img")).toBeNull();
    expect(card.container.textContent).toContain("https://example.org/page");
    cleanup();
    const deck = render(<PresentationView items={[link]} onClose={() => undefined} />);
    expect(deck.container.querySelector("a")).toBeNull();
    expect(deck.container.querySelector("img")).toBeNull();
  });

  // Webview round 10, R10-1: "Item details" (a double-click on the card) rendered a real
  // `<a target=_blank>`, which handed the address to the system browser.
  it("shows an inert link as text in Item details too: no anchor, no preview, no favicon", () => {
    const noop = () => undefined;
    render(
      <ItemInspector item={link} hasPrev={false} hasNext={false} onPrev={noop} onNext={noop} onClose={noop}
        onAddTag={noop} onRemoveTag={noop} onSetRating={noop} onUseReference={noop} onAddPaletteToBoard={noop} onDelete={noop} />,
    );
    const dialog = document.body;
    expect(dialog.textContent).toContain("https://example.org/page");
    expect(dialog.querySelector("a")).toBeNull();
    expect(dialog.querySelector("img")).toBeNull();
    // The same link, not brought back from the pod, still opens as before.
    cleanup();
    render(
      <ItemInspector item={{ ...link, inert: undefined }} hasPrev={false} hasNext={false} onPrev={noop} onNext={noop} onClose={noop}
        onAddTag={noop} onRemoveTag={noop} onSetRating={noop} onUseReference={noop} onAddPaletteToBoard={noop} onDelete={noop} />,
    );
    expect(document.body.querySelector('a[href="https://example.org/page"]')).not.toBeNull();
  });

  // Final review at a881cf5, finding 4: the reader accepts any character the URL parser does, so a
  // restored address can hold a right-to-left override that reverses what the inert views print.
  it("prints a restored address with its invisible marks shown, not applied", () => {
    const noop = () => undefined;
    const url = "https://evil.example/\u202Egro.elpmaxe.www//:sptth\u200B";
    const marked: BoardLinkItem = { ...link, url, title: "" };
    const views = [
      () => render(<BoardCard item={marked} pos={{ id: "l", x: 0, y: 0, width: 200, height: 200 }} selected={false} onSelect={noop} onOpen={noop} onDelete={noop} onUseReference={noop} />),
      () => render(<PresentationView items={[marked]} onClose={noop} />),
      () => render(
        <ItemInspector item={marked} hasPrev={false} hasNext={false} onPrev={noop} onNext={noop} onClose={noop}
          onAddTag={noop} onRemoveTag={noop} onSetRating={noop} onUseReference={noop} onAddPaletteToBoard={noop} onDelete={noop} />,
      ),
    ];
    for (const view of views) {
      view();
      const text = document.body.textContent ?? "";
      expect(text).not.toMatch(/[\u202A-\u202E\u2066-\u2069\u200B-\u200F]/);
      expect(text).toContain("https://evil.example/[U+202E]gro.elpmaxe.www//:sptth[U+200B]");
      cleanup();
    }
    // The stored address is unchanged.
    expect(marked.url).toBe(url);
  });
});

// Compile-time guarantees: a pod reference is never a hosted token, URL or string.
export function compileTimeChecks(podRef: BoardPodRef, reference: MoodboardReference) {
  // @ts-expect-error a pod reference is not a string
  const asString: string = podRef;
  // @ts-expect-error a pod reference is not a reference URL
  reference.url = podRef;
  // @ts-expect-error a pod reference is not a media token
  reference.mediaToken = podRef;
  // @ts-expect-error a plain object is not a pod reference
  const forged: BoardPodRef = { asset: ASSET };
  return [asString, forged];
}
