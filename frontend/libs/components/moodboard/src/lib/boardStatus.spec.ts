// AUTHORED-BY Claude Opus 5.5
import { describe, expect, it } from "vitest";
import { boardStatusFor } from "./boardStatus";
import type { Board } from "./boards/boardTypes";

describe("boardStatusFor", () => {
  const board = { id: "b1" } as unknown as Board;
  const slot = (b: Board) => `status for ${b.id}`;

  it("shows the host status in Grid view", () => {
    expect(boardStatusFor("grid", board, slot)).toBe("status for b1");
  });

  it("shows the host status in Canvas view too, since it covers the grid and the canvas (D4)", () => {
    expect(boardStatusFor("canvas", board, slot)).toBe("status for b1");
  });

  it("shows nothing without a board or a slot", () => {
    expect(boardStatusFor("grid", null, slot)).toBeNull();
    expect(boardStatusFor("grid", board, undefined)).toBeNull();
    expect(boardStatusFor("canvas", null, slot)).toBeNull();
    expect(boardStatusFor("canvas", board, undefined)).toBeNull();
  });
});
