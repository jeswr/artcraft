// AUTHORED-BY Claude Opus 5.5
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MoodboardReference } from "../adapter";
import { useBoardLibraryStore } from "../boards/BoardLibraryStore";
import { type Board, type BoardImageItem, type BoardLinkItem, type BoardPodRef, toBoardPodRef } from "../boards/boardTypes";
import { BoardCard } from "../grid/BoardCard";
import { ItemInspector } from "../grid/ItemInspector";
import { PresentationView } from "../grid/PresentationView";
import { importBoard } from "./canvasBridge";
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
