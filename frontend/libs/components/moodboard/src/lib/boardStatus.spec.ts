// AUTHORED-BY Claude Opus 5.5
import { describe, expect, it } from "vitest";
import { boardStatusFor, offersHostedSave } from "./boardStatus";
import type { Board } from "./boards/boardTypes";

describe("boardStatusFor", () => {
  const board = { id: "b1" } as unknown as Board;
  const slot = (b: Board | null) => `status for ${b?.id ?? "no board"}`;

  it("shows the host status in Grid view", () => {
    expect(boardStatusFor("grid", board, slot)).toBe("status for b1");
  });

  it("shows the host status in Canvas view too, since it covers the grid and the canvas (D4)", () => {
    expect(boardStatusFor("canvas", board, slot)).toBe("status for b1");
  });

  it("asks the host with no board too, and shows nothing without a slot", () => {
    expect(boardStatusFor("grid", null, slot)).toBe("status for no board");
    expect(boardStatusFor("canvas", undefined, slot)).toBe("status for no board");
    expect(boardStatusFor("grid", board, undefined)).toBeNull();
  });
});

describe("offersHostedSave (delta review 8)", () => {
  it("offers the hosted save control for an ordinary board with sync on, never for a pod board", () => {
    const ordinary = { id: "b1" } as unknown as Board;
    const fromPod = { id: "b2", origin: "pod" } as unknown as Board;
    expect(offersHostedSave(true, ordinary)).toBe(true);
    expect(offersHostedSave(true, fromPod)).toBe(false);
    expect(offersHostedSave(false, ordinary)).toBe(false);
  });
});
