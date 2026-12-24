// AUTHORED-BY Claude Opus 5.6
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ExternalScenes } from "../../adapter";
import { EngineContext } from "../../contexts/EngineContext/EngineContext";
import type Editor from "../../engine/editor";
import { ControlsTopButtons } from "./ControlsTopButtons";

vi.mock("../../contexts/EngineContext/EngineContext", async () => {
  const { createContext } = await import("react");
  return { EngineContext: createContext(null) };
});
vi.mock("./LoadUserScenes", () => ({ LoadUserScenes: () => null }));

// The menu watches its button's size; jsdom has no layout.
vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);

afterEach(cleanup);

function show(externalScenes?: ExternalScenes) {
  const calls: string[] = [];
  const editor = {
    adapter: { onSceneTitleChange: vi.fn(() => void calls.push("title")) },
    cameraController: { changeRenderCameraAspectRatio: vi.fn() },
    applyJson: vi.fn(async () => {
      calls.push("apply");
      return { applied: true };
    }),
  };
  render(
    <EngineContext.Provider value={editor as unknown as Editor}>
      <ControlsTopButtons externalScenes={externalScenes} />
    </EngineContext.Provider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "File" }));
  return { editor, calls };
}

it("has no item for scenes from elsewhere unless the host offers it", () => {
  show();
  expect(screen.queryByText("Open from my pod…")).toBeNull();
  expect(screen.getByText("Load my scene")).toBeTruthy();
});

it("opens a scene from elsewhere as a new one, so a save cannot write over the open scene", async () => {
  const onRequest = vi.fn<ExternalScenes["onRequest"]>();
  const { editor, calls } = show({ label: "Open from my pod…", onRequest });
  fireEvent.click(screen.getByText("Open from my pod…"));
  expect(editor.applyJson).not.toHaveBeenCalled();
  let opened: boolean | undefined;
  await act(async () => {
    opened = await onRequest.mock.calls[0]?.[0]({ title: "Harbour", json: "{}" });
  });
  expect(opened).toBe(true);
  expect(editor.adapter.onSceneTitleChange).toHaveBeenCalledWith(
    expect.objectContaining({ title: "Harbour", token: undefined }),
  );
  // The old token is gone before the stage changes.
  expect(calls).toEqual(["title", "apply"]);
});
