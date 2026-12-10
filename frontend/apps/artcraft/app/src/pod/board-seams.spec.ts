// AUTHORED-BY Claude Opus 5.5
import { afterEach, describe, expect, it, vi } from "vitest";
import { guardBoardDelete, lateBoardSource, registerMoodboardSeam, setRunningBoardCopier } from "./board-seams";

afterEach(() => setRunningBoardCopier(null));

describe("board seams", () => {
  it("lists no boards until the mood board page registers, then tells the copier", () => {
    const listener = vi.fn();
    const off = lateBoardSource.subscribe(listener);
    const board = { id: "b1", name: "B", itemOrder: [], items: {}, sections: [] };
    const innerListeners = new Set<() => void>();
    registerMoodboardSeam({
      source: {
        list: () => [board],
        get: (id) => (id === "b1" ? board : undefined),
        canvasFor: () => null,
        subscribe: (l) => {
          innerListeners.add(l);
          return () => innerListeners.delete(l);
        },
      },
      assign: () => undefined,
    });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(lateBoardSource.list()).toEqual([board]);
    for (const l of innerListeners) l();
    expect(listener).toHaveBeenCalledTimes(2);
    off();
    expect(innerListeners.size).toBe(0);
  });

  it("keeps the board, with the reason, when the copier cannot record the delete", async () => {
    setRunningBoardCopier({ recordDelete: async () => { throw new Error("journal"); } });
    expect(await guardBoardDelete("b1", "not recorded")).toEqual({ ok: false, message: "not recorded" });
    const recorded: string[] = [];
    setRunningBoardCopier({ recordDelete: async (id) => { recorded.push(id); } });
    expect(await guardBoardDelete("b1", "not recorded")).toEqual({ ok: true });
    expect(recorded).toEqual(["b1"]);
  });
});
