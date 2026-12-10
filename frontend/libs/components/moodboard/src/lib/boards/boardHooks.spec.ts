// AUTHORED-BY Claude Opus 5.5
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useBoardLibraryStore } from "./BoardLibraryStore";
import { boardDeletePrompt, setBoardPodHooks } from "./boardHooks";
import { deleteBoardEverywhere } from "../persistence/moodboardSync";

let release: () => void = () => undefined;

beforeEach(() => {
  useBoardLibraryStore.setState({ boards: {}, boardOrder: [], activeBoardId: null, selectedItemIds: new Set() });
});
afterEach(() => release());

describe("board pod hooks", () => {
  it("stamps a new board with the signed-in account, and leaves it unowned without one (D1)", () => {
    release = setBoardPodHooks({ ownerId: () => "user_alice" });
    const owned = useBoardLibraryStore.getState().createBoard("Mine");
    release();
    const unowned = useBoardLibraryStore.getState().createBoard("Before sign-in");
    const boards = useBoardLibraryStore.getState().boards;
    expect(boards[owned].ownerId).toBe("user_alice");
    expect(boards[unowned].ownerId ?? null).toBeNull();
  });

  it("assigns an unowned board, but never takes another account's board", () => {
    const store = useBoardLibraryStore.getState();
    const unowned = store.createBoard("Legacy");
    store.assignBoardOwner(unowned, "user_alice");
    release = setBoardPodHooks({ ownerId: () => "user_bob" });
    const bobs = useBoardLibraryStore.getState().createBoard("Bob's");
    useBoardLibraryStore.getState().assignBoardOwner(bobs, "user_alice");
    const boards = useBoardLibraryStore.getState().boards;
    expect(boards[unowned].ownerId).toBe("user_alice");
    expect(boards[bobs].ownerId).toBe("user_bob");
  });

  it("keeps the board when the delete guard cannot record the pod delete (D2)", async () => {
    const id = useBoardLibraryStore.getState().createBoard("Keep me");
    release = setBoardPodHooks({ beforeDelete: async () => ({ ok: false, message: "not recorded" }) });
    expect(await deleteBoardEverywhere(id)).toEqual({ ok: false, message: "not recorded" });
    expect(useBoardLibraryStore.getState().boards[id]).toBeDefined();
    release = setBoardPodHooks({ beforeDelete: async () => { throw new Error("db"); } });
    expect((await deleteBoardEverywhere(id)).ok).toBe(false);
    expect(useBoardLibraryStore.getState().boards[id]).toBeDefined();
  });

  it("waits for the board’s copy notice and leaves a local-only prompt alone", async () => {
    const local = await boardDeletePrompt("b1", "Study");
    release = setBoardPodHooks({ deleteNotice: async (id) => id === "b1" ? "" : "Recorded copies will be queued." });
    expect(await boardDeletePrompt("b1", "Study")).toBe(local);
    expect(await boardDeletePrompt("b2", "Study")).toContain("Recorded copies will be queued.");
  });

  it("deletes the board only after the guard has recorded it", async () => {
    const id = useBoardLibraryStore.getState().createBoard("Delete me");
    const seen: boolean[] = [];
    release = setBoardPodHooks({
      beforeDelete: async (boardId) => {
        seen.push(Boolean(useBoardLibraryStore.getState().boards[boardId]));
        return { ok: true };
      },
    });
    expect(await deleteBoardEverywhere(id)).toEqual({ ok: true });
    expect(seen).toEqual([true]);
    expect(useBoardLibraryStore.getState().boards[id]).toBeUndefined();
  });
});
