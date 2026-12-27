// @vitest-environment jsdom
import type { ReplacedBoard } from "@storyteller/pod-mirror";
import { afterEach, expect, it, vi } from "vitest";
import { answerBoardOffer, nextBoardOffer, withBoardOffer } from "./board-offers";

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

it("saves the previous grid and live canvas before replacement and finds them after a reload", async () => {
  const before = board();
  const swap = vi.fn(() => nextBoardOffer("artist") !== null);
  expect(withBoardOffer("Forest", before, swap)).toBe(true);
  expect(swap).toHaveBeenCalledOnce();
  const first = nextBoardOffer("artist")!;
  expect(first).toMatchObject({ name: "Forest", replaced: before });
  expect(nextBoardOffer("someone else")).toBeNull();
  vi.resetModules();
  const reloaded = await import("./board-offers");
  expect(reloaded.nextBoardOffer("artist")).toEqual(first);
  const keep = vi.fn(() => false);
  expect(reloaded.answerBoardOffer(first, keep)).toBe(false);
  expect(reloaded.nextBoardOffer("artist")).toEqual(first);
  keep.mockReturnValue(true);
  expect(reloaded.answerBoardOffer(first, keep)).toBe(true);
  expect(keep).toHaveBeenCalledTimes(2);
  expect(reloaded.nextBoardOffer("artist")).toBeNull();
  // A second window answering an already resolved offer cannot make a duplicate.
  reloaded.answerBoardOffer(first, keep);
  expect(keep).toHaveBeenCalledTimes(2);
});

it("queues successive updates separately, even for the same board, until each has an answer", () => {
  const swap = () => true;
  expect(withBoardOffer("Forest", board(), swap)).toBe(true);
  const first = nextBoardOffer("artist")!;
  expect(withBoardOffer("Dawn", board("Forest"), swap)).toBe(true);
  expect(nextBoardOffer("artist")).toEqual(first);
  expect(answerBoardOffer(first, null)).toBe(true);
  const second = nextBoardOffer("artist")!;
  expect(second).toMatchObject({ name: "Dawn", replaced: { board: { name: "Forest" } } });
  expect(second.id).not.toBe(first.id);
  expect(answerBoardOffer(second, null)).toBe(true);
  expect(nextBoardOffer("artist")).toBeNull();
});

it("never replaces a board if it cannot save the offer and does not offer a swap that failed", () => {
  const swap = vi.fn(() => true);
  vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => { throw new Error("full"); });
  expect(withBoardOffer("Forest", board(), swap)).toBe(false);
  expect(swap).not.toHaveBeenCalled();
  expect(withBoardOffer("Forest", board(), () => false)).toBe(false);
  expect(nextBoardOffer("artist")).toBeNull();
});

function board(name = "Woods"): ReplacedBoard {
  return {
    board: { id: "b1", ownerId: "artist", name, itemOrder: ["note"], items: { note: { id: "note", kind: "text", text: "Harbour" } }, sections: [] },
    canvas: { nodes: { line: { kind: "line", id: "line", x: 123 } }, rootOrder: ["line"] },
    copyName: name + " (from this computer)",
  };
}
