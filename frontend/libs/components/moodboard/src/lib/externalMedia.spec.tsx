// AUTHORED-BY Claude Opus 5.6
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The canvas engine needs a real canvas; what it is given to draw does not.
vi.mock("konva", () => ({ default: { Util: {}, Node: class {}, Stage: class {}, Animation: class { start() {} stop() {} } } }));
vi.mock("react-konva", async () => {
  const { createElement: h, forwardRef } = await import("react");
  const box = (name: string) => forwardRef((p: { image?: unknown; text?: string }, _ref) => {
    if (name === "Image") drawn.push(p.image);
    return h("div", { "data-konva": name }, p.text);
  });
  return Object.fromEntries(["Rect", "Image", "Text", "Group"].map((n) => [n, box(n)]));
});
const drawn = vi.hoisted(() => [] as unknown[]);

import { useBoardLibraryStore } from "./boards/BoardLibraryStore";
import { type Board, type BoardImageItem, toBoardPodRef } from "./boards/boardTypes";
import { useMoodboardHistoryStore } from "./canvas/MoodboardHistoryStore";
import { useMoodboardStore } from "./canvas/MoodboardStore";
import { ImageNode } from "./canvas/nodes/ImageNode";
import { VideoNode } from "./canvas/nodes/VideoNode";
import { PodSelectionBar } from "./canvas/overlays/PodSelectionBar";
import type { ImageNode as ImageNodeData, VideoNode as VideoNodeData } from "./canvas/types";
import { type ExternalMediaHost, ExternalMediaProvider, type ExternalPicture } from "./externalMedia";
import { BoardCard } from "./grid/BoardCard";
import { ItemInspector } from "./grid/ItemInspector";
import { PresentationView } from "./grid/PresentationView";
import { getCanvasForBoard, importBoard } from "./persistence/canvasBridge";
import { EMPTY_CANVAS_DOCUMENT, EXTERNAL_MEDIA_SRC } from "./persistence/documents";
import { applyLibraryTwins } from "./persistence/externalTwins";

const ref = (n: number) => toBoardPodRef({ asset: `https://pod.example/lib/2026/12/a${n}#it` })!;
const item = (n: number, over: Partial<BoardImageItem> = {}): BoardImageItem => ({
  id: `i${n}`, kind: "image", src: EXTERNAL_MEDIA_SRC, mediaId: null, naturalW: 10, naturalH: 10, caption: `Picture ${n}`, podRef: ref(n),
  sectionId: null, createdAt: n, tags: [], aspect: 1, rating: 0, ...over,
});
const node = (n: number, over: Partial<ImageNodeData> = {}): ImageNodeData => ({
  id: `n${n}`, kind: "image", src: EXTERNAL_MEDIA_SRC, mediaId: null, naturalW: 1, naturalH: 1, podRef: ref(n), parentId: null, x: 0, y: 0, width: 200, height: 100, rotation: 0, zIndex: 0, ...over,
});
const painted = () => Object.assign(document.createElement("canvas"), { width: 4, height: 4 });

/** A host whose pictures the test sets, and which records what was released. */
function fakeHost() {
  const watching = new Set<(p: ExternalPicture) => void>();
  const run = vi.fn();
  const host: ExternalMediaHost = {
    watch: vi.fn((_target, onChange) => {
      watching.add(onChange);
      onChange({ drawable: null, note: null });
      return () => void watching.delete(onChange);
    }),
    Detail: ({ kind, label }) => <p>whole {kind} {label}</p>,
    add: { label: "Add to library", canAdd: (t) => "asset" in t.podRef, run },
  };
  return { host, run, watching, show: (p: ExternalPicture) => act(() => [...watching].forEach((w) => w(p))) };
}
const noop = () => undefined;
const card = (i: BoardImageItem, onUseReference = noop) => (
  <BoardCard item={i} pos={{ id: i.id, x: 0, y: 0, width: 200, height: 200 }} selected={false} onSelect={noop} onOpen={noop} onDelete={noop} onUseReference={onUseReference} />
);

beforeEach(() => {
  drawn.length = 0;
  localStorage.clear();
  useBoardLibraryStore.setState({ boards: {}, boardOrder: [], activeBoardId: null, selectedItemIds: new Set() });
  useMoodboardStore.setState({ nodes: {}, rootOrder: [], selectedIds: new Set() });
  useMoodboardHistoryStore.getState().clear();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage: noop } as never);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("a picture that is only on the pod", () => {
  it("is painted on its grid card, says why when it cannot be, and is released with the card", () => {
    const { host, show, watching } = fakeHost();
    const retry = vi.fn();
    const { unmount } = render(<ExternalMediaProvider value={host}>{card(item(1))}</ExternalMediaProvider>);
    expect(document.querySelector("img")).toBeNull();
    show({ drawable: null, note: "Can't reach your pod", retry });
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(retry).toHaveBeenCalledTimes(1);
    show({ drawable: painted(), note: null });
    expect(screen.getByRole("img", { name: "Picture 1" }).tagName).toBe("CANVAS");
    unmount();
    expect(watching.size).toBe(0);
  });

  it("offers adding it, not using it as a reference, on the card and in Item details", () => {
    const { host, run } = fakeHost();
    const target = { kind: "image", podRef: ref(1) };
    render(<ExternalMediaProvider value={host}>{card(item(1))}</ExternalMediaProvider>);
    expect(screen.queryByRole("button", { name: "Use as reference" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Add to library" }));
    expect(run).toHaveBeenLastCalledWith([target]);
    cleanup();
    render(
      <ExternalMediaProvider value={host}>
        <ItemInspector item={item(1)} hasPrev={false} hasNext={false} onPrev={noop} onNext={noop} onClose={noop}
          onAddTag={noop} onRemoveTag={noop} onSetRating={noop} onUseReference={noop} onAddPaletteToBoard={noop} onDelete={noop} />
      </ExternalMediaProvider>,
    );
    expect(screen.getByText("whole image Picture 1")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Use as reference" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Add to library" }));
    expect(run).toHaveBeenCalledTimes(2);
    cleanup();
    // One that was never saved to the pod has nothing to add.
    render(<ExternalMediaProvider value={host}>{card(item(2, { podRef: toBoardPodRef({ status: "pending" })! }))}</ExternalMediaProvider>);
    expect(screen.queryByRole("button", { name: "Add to library" })).toBeNull();
  });

  it("is shown whole in the presentation", () => {
    render(<ExternalMediaProvider value={fakeHost().host}><PresentationView items={[item(1)]} onClose={noop} /></ExternalMediaProvider>);
    expect(screen.getByText("whole image Picture 1")).toBeTruthy();
  });

  it("is drawn on the canvas from what the host painted, a video too, with no player made for it", () => {
    const { host, show, watching } = fakeHost();
    const create = vi.spyOn(document, "createElement");
    const video = { ...node(2), id: "v", kind: "video", muted: true, loop: true, autoplay: true } as unknown as VideoNodeData;
    const { unmount } = render(
      <ExternalMediaProvider value={host}>
        <ImageNode node={node(1)} draggable selected={false} onSelect={noop} />
        <VideoNode node={video} draggable selected={false} onSelect={noop} />
      </ExternalMediaProvider>,
    );
    show({ drawable: null, note: "No longer on your pod" });
    expect(screen.getAllByText("No longer on your pod")).toHaveLength(2);
    const drawable = painted();
    drawn.length = 0;
    show({ drawable, note: null });
    expect(drawn).toEqual([drawable, drawable]);
    expect(create.mock.calls.some(([tag]) => tag === "video")).toBe(false);
    unmount();
    expect(watching.size).toBe(0);
  });

  it("is offered below the canvas while the selection holds one, in a group too, each file once", () => {
    const { host, run } = fakeHost();
    useMoodboardStore.setState({
      nodes: {
        g: { id: "g", kind: "group", childIds: ["n1", "n2", "again"], parentId: null, x: 0, y: 0, width: 1, height: 1, rotation: 0, zIndex: 0 },
        n1: node(1, { parentId: "g" }), n2: node(2, { parentId: "g" }), again: { ...node(1), id: "again", parentId: "g" }, own: node(3, { mediaId: "m_3" }),
      },
    });
    render(<ExternalMediaProvider value={host}><PodSelectionBar /></ExternalMediaProvider>);
    expect(screen.queryByRole("button")).toBeNull();
    act(() => useMoodboardStore.getState().setSelection(["own"]));
    expect(screen.queryByRole("button")).toBeNull();
    act(() => useMoodboardStore.getState().setSelection(["g"]));
    fireEvent.click(screen.getByRole("button", { name: "Add to library (2)" }));
    expect(run.mock.calls[0]![0]).toHaveLength(2);
  });
});

describe("applyLibraryTwins", () => {
  const board = (id: string, items: BoardImageItem[]): Board => ({ id, name: id, createdAt: 0, updatedAt: 0, itemOrder: items.map((i) => i.id), items: Object.fromEntries(items.map((i) => [i.id, i])), sections: [] });
  const twinOf = (n: number) => (t: { podRef: unknown }) => (JSON.stringify(t.podRef) === JSON.stringify(ref(n)) ? { mediaId: `m_${n}`, src: `https://cdn.example/${n}.png` } : undefined);

  it("makes the picture ordinary on every board, stored canvas, live canvas and undo step, keeping its pod reference", () => {
    const canvas = { ...EMPTY_CANVAS_DOCUMENT, nodes: { n1: node(1), n2: node(2) }, rootOrder: ["n1", "n2"] };
    expect(importBoard({ board: board("a", [item(1), item(2)]), canvas })).toBe(true);
    expect(importBoard({ board: board("b", [item(1)]), canvas: null })).toBe(true);
    const live = useMoodboardStore.getState();
    useMoodboardStore.setState({ nodes: { n1: node(1) }, rootOrder: ["n1"] });
    live.setSelection(["n1"]);
    live.deleteSelected();
    const before = useBoardLibraryStore.getState().boards.a!;

    expect(applyLibraryTwins(twinOf(1))).toBe(3);
    const { boards } = useBoardLibraryStore.getState();
    const ordinary = { mediaId: "m_1", src: "https://cdn.example/1.png", podRef: ref(1) };
    expect(boards.a!.items.i1).toMatchObject(ordinary);
    expect(boards.b!.items.i1).toMatchObject(ordinary);
    expect(boards.a!.items.i2).toBe(before.items.i2);
    expect(boards.a!.updatedAt).toBe(before.updatedAt);
    expect(getCanvasForBoard("a")!.nodes.n1).toMatchObject(ordinary);
    expect(getCanvasForBoard("a")!.nodes.n2).toMatchObject({ mediaId: null });
    // Undoing the delete brings back the ordinary picture, not the pod one.
    act(() => useMoodboardStore.getState().undo());
    expect(useMoodboardStore.getState().nodes.n1).toMatchObject(ordinary);
  });

  // Seen in a browser run: storage was full, the write threw, and the canvas was never changed.
  it("still changes the canvas when this computer's storage refuses the board", () => {
    importBoard({ board: board("a", [item(1)]), canvas: null });
    useMoodboardStore.setState({ nodes: { n1: node(1) } });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    expect(applyLibraryTwins(twinOf(1))).toBe(2);
    expect(useBoardLibraryStore.getState().boards.a!.items.i1).toMatchObject({ mediaId: "m_1" });
    expect(useMoodboardStore.getState().nodes.n1).toMatchObject({ mediaId: "m_1" });
  });

  it("changes nothing for an ordinary item, and nothing at all without a twin", () => {
    importBoard({ board: board("a", [item(1, { mediaId: "m_mine", src: "https://cdn.example/mine.png" }), item(2)]), canvas: null });
    const { boards } = useBoardLibraryStore.getState();
    expect(applyLibraryTwins(twinOf(1))).toBe(0);
    expect(useBoardLibraryStore.getState().boards).toBe(boards);
  });
});
