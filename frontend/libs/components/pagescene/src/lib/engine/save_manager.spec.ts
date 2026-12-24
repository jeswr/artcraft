// AUTHORED-BY Claude Opus 5.6
import { expect, it, vi } from "vitest";
import { SaveManager, type SaveManagerDeps } from "./save_manager";

vi.mock("../proxy/storyteller_proxy_scene", () => ({
  StoryTellerProxyScene: class {
    loadFromSceneJson = async () => undefined;
  },
}));

const manager = (loadSceneState: SaveManagerDeps["loadSceneState"]) => {
  const deps = { bus: { emit: vi.fn() }, getCamera: () => null, loadSceneState } as Record<string, unknown>;
  return new SaveManager(new Proxy(deps, { get: (target, key) => target[key as string] ?? (() => undefined) }) as unknown as SaveManagerDeps);
};

it("tells a hosted load that another scene took its place, and reports no error for it", async () => {
  let signal: AbortSignal | undefined;
  const saves = manager((_token, given) => {
    signal = given;
    return new Promise((_resolve, reject) => given.addEventListener("abort", () => reject(given.reason)));
  });
  const hosted = saves.loadScene("m_hosted");
  expect(signal?.aborted).toBe(false);
  expect(await saves.loadCache("{}")).toEqual({ applied: true });
  expect(signal?.aborted).toBe(true);
  expect(await hosted).toEqual({ applied: false });
});

it("reports a hosted load that failed by itself", async () => {
  await expect(manager(() => Promise.reject(new Error("no such scene"))).loadScene("m_1")).rejects.toThrow("no such scene");
});

// A save that threw used to leave "Loading Editor Engine" over the stage for ever.
it("takes the loader away when a save fails, and lets the caller know of the failure", async () => {
  const loader: boolean[] = [];
  const deps = {
    bus: { emit: (event: { visible: boolean }) => loader.push(event.visible) },
    getRenderer: () => null,
    getCameras: () => [],
    saveSceneState: () => Promise.reject(new Error("upload failed")),
  } as Record<string, unknown>;
  const saves = new SaveManager(new Proxy(deps, { get: (target, key) => target[key as string] ?? (() => undefined) }) as unknown as SaveManagerDeps);
  vi.spyOn(saves, "getSceneJson").mockReturnValue({} as never);
  await expect(saves.saveScene({ sceneTitle: "Harbour", sceneGenerationMetadata: {} as never })).rejects.toThrow("upload failed");
  expect(loader).toEqual([true, false]);
});
