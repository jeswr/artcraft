// AUTHORED-BY Claude Opus 5.5
//
// The canvas actions never store a non-finite number computed from extreme
// finite values (final review at a881cf5, finding 2): fit to content, group
// and pack keep the previous value instead.
import { beforeEach, describe, expect, it } from "vitest";
import { useMoodboardStore } from "./MoodboardStore";
import { computeAABB } from "./layout/geometry";
import { computePackPatches } from "./layout/packCollage";
import { MoodboardNode } from "./types";

const EDGE = 1.7e308;

describe("canvas actions over extreme values", () => {
  beforeEach(() => {
    useMoodboardStore.setState({
      nodes: {},
      rootOrder: [],
      selectedIds: new Set(),
      viewport: { zoom: 1, pan: { x: 0, y: 0 } },
      canvasSize: { width: 800, height: 600 },
    });
  });

  it("fit to content keeps the view when the fit is not finite", () => {
    load([img("a", -EDGE, -EDGE, 10, 10), img("b", EDGE, EDGE, 10, 10)]);
    const before = useMoodboardStore.getState().viewport;
    useMoodboardStore.getState().fitToContent();
    const after = useMoodboardStore.getState().viewport;
    expect(after).toEqual(before);
    // An ordinary board still fits.
    load([img("c", 0, 0, 100, 100), img("d", 2000, 1000, 100, 100)]);
    useMoodboardStore.getState().fitToContent();
    expect(useMoodboardStore.getState().viewport).not.toEqual(before);
  });

  it("group makes no group whose box is not finite", () => {
    load([img("a", -EDGE, 0, 10, 10), img("b", EDGE, 0, 10, 10)]);
    useMoodboardStore.getState().setSelection(["a", "b"]);
    expect(useMoodboardStore.getState().group()).toBeNull();
    const { nodes, rootOrder } = useMoodboardStore.getState();
    expect(rootOrder).toEqual(["a", "b"]);
    expect(Object.values(nodes).every(finiteGeometry)).toBe(true);
  });

  it("pack keeps a size when its computed value is not finite", () => {
    // A flipped node beside its unflipped twin sums a row's aspect to zero.
    const nodes = [
      img("a", 0, 0, 200, 100),
      img("b", 300, 0, -200, 100),
      img("c", 600, 0, 4000, 100),
    ];
    load(nodes);
    const bounds = computeAABB(nodes) ?? { x: 0, y: 0, width: 800, height: 600 };
    const patches = computePackPatches(nodes, bounds);
    // The layout itself computes a non-finite value here.
    expect(
      patches.some((p) =>
        Object.values(p.patch).some(
          (v) => typeof v === "number" && !Number.isFinite(v),
        ),
      ),
    ).toBe(true);
    useMoodboardStore.getState().applyLayoutPatches(patches);
    expect(
      Object.values(useMoodboardStore.getState().nodes).every(finiteGeometry),
    ).toBe(true);
  });
});

const load = (list: MoodboardNode[]) => {
  useMoodboardStore.setState({
    nodes: Object.fromEntries(list.map((n) => [n.id, n])),
    rootOrder: list.map((n) => n.id),
    selectedIds: new Set(),
  });
};

const finiteGeometry = (n: MoodboardNode): boolean =>
  [n.x, n.y, n.width, n.height, n.rotation].every(Number.isFinite);

const img = (
  id: string,
  x: number,
  y: number,
  width: number,
  height: number,
): MoodboardNode => ({
  id,
  kind: "image",
  parentId: null,
  x,
  y,
  width,
  height,
  rotation: 0,
  zIndex: 0,
  src: "",
  mediaId: null,
  naturalW: Math.abs(width),
  naturalH: height,
});
