// AUTHORED-BY Claude Opus 5.5
import { describe, expect, it } from "vitest";
import { forEachGridDot, MAX_GRID_DOTS } from "./gridDots";

const stage = { x: 0, y: 0, width: 800, height: 600 };

function dots(viewport: typeof stage, spacing: number, zoom: number): { returned: number; visited: number } {
  let visited = 0;
  const returned = forEachGridDot(viewport, spacing, zoom, () => {
    visited++;
  });
  return { returned, visited };
}

describe("the dotted grid", () => {
  it("draws the grid ArtCraft writes, one dot per step inside the viewport", () => {
    const { returned, visited } = dots(stage, 32, 1);
    expect(visited).toBe(returned);
    // 0..800 by 32 and 0..600 by 32, both ends included.
    expect(visited).toBe(26 * 19);
  });

  it.each<[string, number, number, typeof stage?]>([
    ["a spacing far below a pixel", 1e-12, 1],
    ["a spacing below float resolution", 1e-300, 1],
    ["a denormal spacing", 5e-324, 1],
    ["a huge viewport", 32, 1, { x: -1e300, y: -1e300, width: 1e300, height: 1e300 }],
    ["a viewport far from the origin", 1, 1, { x: 1e300, y: 1e300, width: 800, height: 600 }],
  ])("stays bounded for %s", (_, spacing, zoom, viewport = stage) => {
    const { visited } = dots(viewport, spacing, zoom);
    expect(visited).toBeLessThanOrEqual(MAX_GRID_DOTS);
  });

  it.each([
    ["a zero spacing", 0, 1],
    ["a negative spacing", -32, 1],
    ["a NaN spacing", Number.NaN, 1],
    ["an infinite spacing", Number.POSITIVE_INFINITY, 1],
    ["a zero zoom", 32, 0],
    ["a NaN zoom", 32, Number.NaN],
  ] as const)("draws nothing for %s", (_, spacing, zoom) => {
    expect(dots(stage, spacing, zoom).visited).toBe(0);
  });

  it("draws nothing for a viewport that is not finite", () => {
    expect(dots({ ...stage, width: Number.POSITIVE_INFINITY }, 32, 1).visited).toBe(0);
    expect(dots({ ...stage, x: Number.NaN }, 32, 1).visited).toBe(0);
  });
});
