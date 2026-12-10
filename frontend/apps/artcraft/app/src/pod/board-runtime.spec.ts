import { IDBFactory } from "fake-indexeddb";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BOARD_DB_NAME, BOARD_DB_VERSION, openBoardJournal } from "@storyteller/pod-mirror";
import { boardCopyStatus, recordBoardDeletion } from "./board-runtime";

const account = { webId: "https://pod.example/#me", ownerId: "alice" };
afterEach(() => vi.unstubAllGlobals());

describe("board deletes without a running copier", () => {
  it("allows an owned board to be deleted when IndexedDB is absent", async () => {
    vi.stubGlobal("indexedDB", undefined);
    expect(await boardCopyStatus("b1", account.ownerId)).toBe("none");
    await expect(recordBoardDeletion("b1", account.ownerId, "Study")).resolves.toBeUndefined();
  });

  it.each([true, false])("leaves a never-created database absent (enumeration available: %s)", async (enumerate) => {
    const factory = new IDBFactory();
    const databases = factory.databases.bind(factory);
    if (!enumerate) Object.defineProperty(factory, "databases", { value: undefined });
    vi.stubGlobal("indexedDB", factory);
    expect(await boardCopyStatus("b1", account.ownerId)).toBe("none");
    await recordBoardDeletion("b1", account.ownerId, "Study");
    expect(await databases()).toEqual([]);
  });

  it("records a disconnected owner's delete in an existing journal before the first pairing", async () => {
    vi.stubGlobal("indexedDB", new IDBFactory());
    (await openBoardJournal()).close();
    await recordBoardDeletion("b1", account.ownerId, "Study");
    const journal = await openBoardJournal();
    try {
      expect(await journal.create({
        ...account, webId: "another-webid", boardId: "b1", storageRoot: "root", copyId: "late-copy",
        state: "active", attempts: 0, createdAt: 1, updatedAt: 1, firstCopiedAt: 1,
      })).toEqual({ blocked: "deleted" });
    } finally {
      journal.close();
    }
  });

  it("refuses the local delete when an existing journal is too new to update", async () => {
    const factory = new IDBFactory();
    vi.stubGlobal("indexedDB", factory);
    await new Promise<void>((resolve, reject) => {
      const open = factory.open(BOARD_DB_NAME, BOARD_DB_VERSION + 1);
      open.onsuccess = () => { open.result.close(); resolve(); };
      open.onerror = () => reject(open.error);
    });
    await expect(recordBoardDeletion("b1", account.ownerId, "Study")).rejects.toMatchObject({ kind: "newer-version" });
  });
});
