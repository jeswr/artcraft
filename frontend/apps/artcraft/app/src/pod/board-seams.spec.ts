// AUTHORED-BY Claude Opus 5.5
import { afterEach, describe, expect, it, vi } from "vitest";
import { boardDeleteNotice, guardBoardDelete, lateBoardSource, registerMoodboardSeam, setRunningBoardCopier } from "./board-seams";

const account = { webId: "https://pod.example/#me", ownerId: "alice" };
const board = { id: "b1", name: "B", ownerId: account.ownerId, itemOrder: [], items: {}, sections: [] };
const fallback = vi.hoisted(() => vi.fn());
const status = vi.hoisted(() => vi.fn());
vi.mock("./pod-runtimes", () => ({ recordBoardDeletion: fallback, boardCopyStatus: status }));
afterEach(() => {
  setRunningBoardCopier(null);
  fallback.mockReset();
  status.mockReset();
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
    expect(await guardBoardDelete("b1", "not recorded")).toEqual({ ok: false, message: "not recorded" });
    const recorded: string[] = [];
    setRunningBoardCopier({ ...account, recordDelete: async (id) => { recorded.push(id); } });
    expect(await guardBoardDelete("b1", "not recorded")).toEqual({ ok: true });
    expect(recorded).toEqual(["b1"]);
  });

  it("records a disconnected delete for the stamped owner even if a different copier is running", async () => {
    registerBoard();
    const staleRecorder = vi.fn();
    setRunningBoardCopier({ ownerId: "bob", recordDelete: staleRecorder });
    expect(await guardBoardDelete("b1", "failure")).toEqual({ ok: true });
    expect(fallback).toHaveBeenCalledExactlyOnceWith("b1", board.ownerId, board.name);
    expect(staleRecorder).not.toHaveBeenCalled();
    fallback.mockRejectedValueOnce(new Error("journal unavailable"));
    expect(await guardBoardDelete("b1", "failure")).toEqual({ ok: false, message: "failure" });
  });

  it("says the copy goes later when a disconnected board has recorded copies, and explains damaged records", async () => {
    registerBoard();
    status.mockResolvedValueOnce("recorded");
    expect(await boardDeleteNotice("b1", false)).toMatch(/pod copy is deleted too, the next time ArtCraft can reach that pod/);
    expect(status).toHaveBeenCalledWith("b1", board.ownerId);
    status.mockResolvedValueOnce("damaged");
    expect(await boardDeleteNotice("b1", false)).toContain("a copy may remain on your pod");
  });

  it("omits the pod notice without a connection or a recorded copy", async () => {
    registerBoard();
    status.mockResolvedValueOnce("none");
    expect(await boardDeleteNotice("b1", false)).toBe("");
  });

  it("deletes an unstamped board locally without opening the journal", async () => {
    registerBoard(null);
    expect(await boardDeleteNotice("b1", false)).toBe("");
    expect(await guardBoardDelete("b1", "failure")).toEqual({ ok: true });
    expect(status).not.toHaveBeenCalled();
    expect(fallback).not.toHaveBeenCalled();
  });
});

function registerBoard(ownerId: string | null = board.ownerId) {
  const owned = { ...board, ownerId };
  registerMoodboardSeam({
    source: { list: () => [owned], get: () => owned, canvasFor: () => null, subscribe: () => () => undefined },
    assign: () => undefined,
  });
}
