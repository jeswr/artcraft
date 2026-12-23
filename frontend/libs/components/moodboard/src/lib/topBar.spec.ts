// AUTHORED-BY Claude Opus 5.6
import { describe, expect, it } from "vitest";
import { placeTopBar } from "./topBar";

// The corners as measured in the app: the switcher with Grid/Canvas (328 px, 380 with a long board
// name, 218 and 270 in its narrow form) and the pod icon with Present (138 px).
describe("placeTopBar", () => {
  it.each(["grid", "canvas"] as const)("never puts the %s toolbar under a corner island, 700 to 2560 px", (mode) => {
    for (let width = 700; width <= 2560; width += 10) {
      for (const left of [218, 270, 328, 380]) {
        const at = placeTopBar(mode, { width, left, right: 138 });
        const room = width - at.left - at.right;
        if (at.top === 0) {
          expect(at.left).toBeGreaterThan(12 + left);
          expect(at.right).toBeGreaterThan(12 + 138);
          expect(room).toBeGreaterThanOrEqual(mode === "grid" ? 622 : 612);
        }
      }
    }
  });

  it("centres on the workspace when there is room, and keeps one row at 1100 px", () => {
    const wide = placeTopBar("grid", { width: 1920, left: 328, right: 138 });
    expect(wide.left).toBe(wide.right);
    expect(placeTopBar("grid", { width: 1100, left: 270, right: 138 }).top).toBe(0);
    expect(placeTopBar("canvas", { width: 1100, left: 270, right: 138 }).top).toBe(0);
  });

  it("gives the toolbar its own row when a host fills the right corner", () => {
    expect(placeTopBar("grid", { width: 1280, left: 328, right: 520 })).toEqual({ left: 12, right: 12, top: 52 });
  });
});
