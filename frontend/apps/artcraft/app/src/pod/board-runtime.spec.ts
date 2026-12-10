import { IDBFactory } from "fake-indexeddb";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BOARD_DB_NAME, BOARD_DB_VERSION } from "@storyteller/pod-mirror";
import { recordBoardDeletion } from "./board-runtime";

const account = { webId: "https://pod.example/#me", ownerId: "alice" };
afterEach(() => vi.unstubAllGlobals());

describe("board deletes without a running copier", () => {
  it("allows local deletion when IndexedDB is absent", async () => {
    vi.stubGlobal("indexedDB", undefined);
    await expect(recordBoardDeletion("b1", account)).resolves.toBeUndefined();
  });

  it.each([true, false])("leaves a never-created database absent (enumeration available: %s)", async (enumerate) => {
    const factory = new IDBFactory();
    const databases = factory.databases.bind(factory);
    if (!enumerate) Object.defineProperty(factory, "databases", { value: undefined });
    vi.stubGlobal("indexedDB", factory);
    await recordBoardDeletion("b1", account);
    expect(await databases()).toEqual([]);
  });

  it("refuses the local delete when an existing journal is too new to update", async () => {
    const factory = new IDBFactory();
    vi.stubGlobal("indexedDB", factory);
    await new Promise<void>((resolve, reject) => {
      const open = factory.open(BOARD_DB_NAME, BOARD_DB_VERSION + 1);
      open.onsuccess = () => { open.result.close(); resolve(); };
      open.onerror = () => reject(open.error);
    });
    await expect(recordBoardDeletion("b1", account)).rejects.toMatchObject({ kind: "newer-version" });
  });
});
