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

  it("shows nothing in Canvas view, whose nodes are not board items (review 4)", () => {
    expect(boardStatusFor("canvas", board, slot)).toBeNull();
  });

  it("shows nothing without a board or a slot", () => {
    expect(boardStatusFor("grid", null, slot)).toBeNull();
    expect(boardStatusFor("grid", board, undefined)).toBeNull();
  });
});
