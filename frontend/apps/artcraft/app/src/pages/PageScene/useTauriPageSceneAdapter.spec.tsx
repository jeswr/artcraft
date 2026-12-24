// AUTHORED-BY Claude Opus 5.6
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setSceneSink } from "~/pod/scene-seams";

const world = vi.hoisted(() => ({ signalScene: vi.fn(), requests: [] as { url: string; body: FormData }[], answer: { success: true, media_file_token: "m_saved" } as Record<string, unknown> }));
vi.mock("@storyteller/tauri-utils", () => ({
  FetchProxy: async (url: string, init: { body: FormData }) => {
    world.requests.push({ url, body: init.body });
    return { json: async () => world.answer };
  },
}));
vi.mock("@storyteller/tauri-api", () => ({ GenerateImage: vi.fn(), LoadWithoutCors: vi.fn() }));
vi.mock("@storyteller/api", () => ({ MediaFilesApi: class {}, UploadImageMedia: vi.fn(), StorytellerApiHostStore: { getInstance: () => ({ getApiSchemeAndHost: () => "https://api.example" }) } }));
vi.mock("@storyteller/ui-pagescene", () => ({ ToastTypes: {} }));
vi.mock("@storyteller/ui-upload-modal", () => ({ UploadModal3D: () => null, UploadModalImage: () => null, UploadModalSplat: () => null }));
vi.mock("~/api/GetCdnOrigin", () => ({ GetCdnOrigin: () => "" }));
vi.mock("~/api/BucketConfig", () => ({ BucketConfig: class {} }));
vi.mock("~/Classes/ApiManager", () => ({ MediaFilesApi: class {} }));
vi.mock("~/components/reusable/UploadModalMedia/uploadImage", () => ({ uploadImage: vi.fn() }));
vi.mock("~/components/reusable/UploadModalMedia/uploadPlane", () => ({ uploadPlaneFromMediaToken: vi.fn() }));
vi.mock("~/pages/Stores/TabState", () => ({ useTabStore: {} }));
vi.mock("~/signals/authentication/utilities", () => ({ setLogoutStates: vi.fn() }));
vi.mock("~/signals", () => ({ addToast: vi.fn(), authentication: {}, pageHeight: {}, pageWidth: {}, signalScene: world.signalScene }));
vi.mock("./sceneOutputAdapter", () => ({ sceneOutputAdapter: {} }));

import { useTauriPageSceneAdapter } from "./useTauriPageSceneAdapter";

const save = (sceneToken?: string) => renderHook(() => useTauriPageSceneAdapter()).result.current.saveScene({ saveJson: '{"scene":[]}', sceneTitle: "Harbour", sceneToken, sceneThumbnail: undefined });

beforeEach(() => {
  world.requests.length = 0;
  world.answer = { success: true, media_file_token: "m_saved" };
});
afterEach(() => {
  setSceneSink(null);
  cleanup();
});

it("saves to ArtCraft the same with a pod, without one, and with one whose copier breaks", async () => {
  const sinks = [null, vi.fn(), () => { throw new Error("copier broke"); }];
  for (const sink of sinks) {
    setSceneSink(sink);
    expect(await save()).toBe("m_saved");
    expect(await save("m_saved")).toBe("m_saved");
  }
  expect(world.requests.map(({ url }) => url)).toEqual(sinks.flatMap(() => ["https://api.example/v1/media_files/upload/new_scene", "https://api.example/v1/media_files/upload/saved_scene/m_saved"]));
});

it("hands the scene to the copier only once ArtCraft has it, under the token it got", async () => {
  const sink = vi.fn(() => expect(world.requests).toHaveLength(1));
  setSceneSink(sink);
  await save();
  expect(sink).toHaveBeenCalledWith({ token: "m_saved", title: "Harbour", json: '{"scene":[]}' });
  world.answer = { success: false };
  expect(await save()).toBe("");
  expect(sink).toHaveBeenCalledTimes(1);
});

// It was reported as a failed save: saving again made a second scene.
it.each([
  ["cannot be uploaded", () => Promise.reject(new Error("offline"))],
  ["is refused", async () => new Response(JSON.stringify({ success: false }))],
])("a scene whose cover %s is still saved", async (_how, answer) => {
  vi.stubGlobal("fetch", vi.fn(answer));
  const { saveScene } = renderHook(() => useTauriPageSceneAdapter()).result.current;
  expect(await saveScene({ saveJson: '{"scene":[]}', sceneTitle: "Harbour", sceneThumbnail: new Blob(["png"]) })).toBe("m_saved");
  expect(fetch).toHaveBeenCalled();
  vi.unstubAllGlobals();
});

// The late answer gave its token to the scene that had taken its place, and the next save wrote over it.
it("a scene whose load was replaced meanwhile does not become the open scene", async () => {
  const file = { maybe_title: "Late", maybe_creator_user: { user_token: "u" }, public_bucket_path: "/late.json" };
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ media_file: file, scene: [] }))));
  const { loadScene } = renderHook(() => useTauriPageSceneAdapter()).result.current;
  const load = new AbortController();
  const late = loadScene("m_late", { signal: load.signal });
  load.abort();
  await expect(late).rejects.toThrow();
  expect(world.signalScene).not.toHaveBeenCalled();
  await loadScene("m_late");
  expect(world.signalScene).toHaveBeenCalledWith(expect.objectContaining({ token: "m_late" }));
  vi.unstubAllGlobals();
});

// It used to be set first: saving after a failed load replaced that scene with the one still on the stage.
it.each([
  ["cannot be downloaded", () => new Response("", { status: 503 })],
  ["is not JSON", () => new Response("<html>")],
  ["is not a scene", () => new Response("{}")],
])("a scene whose file %s does not become the open scene", async (_name, answer) => {
  world.signalScene.mockClear();
  const file = { maybe_title: "X", maybe_creator_user: { user_token: "u" }, public_bucket_path: "/x.json" };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) =>
      url.includes("/v1/") ? new Response(JSON.stringify({ media_file: file })) : answer(),
    ),
  );
  const { loadScene } = renderHook(() => useTauriPageSceneAdapter()).result.current;
  await expect(loadScene("m_x")).rejects.toThrow();
  vi.unstubAllGlobals();
  expect(world.signalScene).not.toHaveBeenCalled();
});
