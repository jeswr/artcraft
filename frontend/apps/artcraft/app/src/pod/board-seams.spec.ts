// AUTHORED-BY Claude Opus 5.5
import { afterEach, describe, expect, it, vi } from "vitest";
import { boardDeleteNotice, guardBoardDelete, lateBoardSource, registerMoodboardSeam, setRunningBoardCopier } from "./board-seams";

const account = { webId: "https://pod.example/#me", ownerId: "alice" };
const board = { id: "b1", name: "B", ownerId: account.ownerId, itemOrder: [], items: {}, sections: [] };
const fallback = vi.hoisted(() => vi.fn());
vi.mock("./pod-runtimes", () => ({ recordBoardDeletion: fallback }));
afterEach(() => {
  setRunningBoardCopier(null);
  fallback.mockReset();
});

describe("board seams", () => {
  it("lists no boards until the mood board page registers, then tells the copier", () => {
    const listener = vi.fn();
    const off = lateBoardSource.subscribe(listener);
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
    registerBoard();
    setRunningBoardCopier({ ...account, recordDelete: async () => { throw new Error("journal"); } });
    expect(await guardBoardDelete("b1", account, "not recorded")).toEqual({ ok: false, message: "not recorded" });
    const recorded: string[] = [];
    setRunningBoardCopier({ ...account, recordDelete: async (id) => { recorded.push(id); } });
    expect(await guardBoardDelete("b1", account, "not recorded")).toEqual({ ok: true });
    expect(recorded).toEqual(["b1"]);
  });

  it("leaves other accounts' copies alone and sends a fallback delete only to the current account", async () => {
    registerBoard();
    expect(boardDeleteNotice("b1", null)).toContain("All pod copies of this board are kept");
    expect(boardDeleteNotice("b1", { ...account, ownerId: "bob" })).toContain("All pod copies of this board are kept");
    expect(boardDeleteNotice("b1", account)).toMatch(/signed-in pod for deletion.*Other accounts’ pod copies are kept/);
    const staleRecorder = vi.fn();
    setRunningBoardCopier({ ...account, webId: "https://other.example/#me", recordDelete: staleRecorder });
    expect(await guardBoardDelete("b1", null, "failure")).toEqual({ ok: true });
    expect(await guardBoardDelete("b1", { ...account, ownerId: "bob" }, "failure")).toEqual({ ok: true });
    expect(fallback).not.toHaveBeenCalled();
    expect(await guardBoardDelete("b1", account, "failure")).toEqual({ ok: true });
    expect(fallback).toHaveBeenCalledExactlyOnceWith("b1", account);
    expect(staleRecorder).not.toHaveBeenCalled();
    fallback.mockRejectedValueOnce(new Error("journal unavailable"));
    expect(await guardBoardDelete("b1", account, "failure")).toEqual({ ok: false, message: "failure" });
  });
});

function registerBoard() {
  registerMoodboardSeam({
    source: { list: () => [board], get: () => board, canvasFor: () => null, subscribe: () => () => undefined },
    assign: () => undefined,
  });
}
