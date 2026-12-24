// @vitest-environment jsdom
// AUTHORED-BY Claude Opus 5.6
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { type PodMirrorView, usePodMirrorView } from "@storyteller/pod-mirror-ui";
import type { PodSession, PodSessionState } from "@storyteller/pod-session";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const world = vi.hoisted(() => {
  const user = { username: "alice_hosted", user_token: "user_alice" };
  return {
    userInfo: { value: user, peek: () => user },
    order: [] as string[],
    boardsFail: false,
    scenesFail: false,
    boardsStopping: undefined as Promise<void> | undefined,
    copier: { sceneSaved: vi.fn(), forget: vi.fn(async () => void world.order.push("forget scenes")), summary: vi.fn(), subscribe: vi.fn(() => () => undefined) },
  };
});
vi.mock("~/signals", () => ({ authentication: { userInfo: world.userInfo } }));
vi.mock("@preact/signals-react/runtime", () => ({ useSignals: () => undefined }));
vi.mock("./pod-runtimes", () => ({
  forgetSceneRecords: async (account: unknown) => void world.order.push(`forget records ${JSON.stringify(account)}`),
  startPodMirror: async () => ({
    mirror: { summary: () => ({ version: 1 }), subscribe: () => () => undefined, forgetAccount: async () => void world.order.push("forget media") },
    deleteItem: async () => "deleted",
    dispose: async () => void world.order.push("stop media"),
  }),
  startSceneMirror: async () => {
    if (world.scenesFail) throw new Error("no records");
    return { scenes: world.copier, dispose: async () => void world.order.push("stop scenes") };
  },
  startBoardMirror: async () => {
    if (world.boardsFail) throw new Error("no journal");
    return { boards: { recordDelete: vi.fn(), summary: vi.fn() }, assign: vi.fn(), dispose: async () => (await world.boardsStopping, void world.order.push("stop boards")) };
  },
}));

import { PodMirrorHost } from "./PodMirrorHost";
import { sceneSaved } from "./scene-seams";

const session = { getState: () => state, subscribe: () => () => undefined } as unknown as PodSession;
const state = { kind: "connected", webId: "https://alice.example/#me" } as PodSessionState;
const scene = { token: "m_1", title: "Harbour", json: "{}" };

let view: PodMirrorView | null = null;
const Grab = () => ((view = usePodMirrorView()), null);
const show = () => render(<PodMirrorHost session={session}><Grab /></PodMirrorHost>);

beforeEach(() => {
  world.order.length = 0;
  world.boardsFail = world.scenesFail = false;
  world.copier.sceneSaved.mockClear();
});
afterEach(cleanup);

it("hands saved scenes to the copier while it runs, also when boards cannot be copied", async () => {
  sceneSaved(scene);
  world.boardsFail = true;
  const page = show();
  await waitFor(() => expect(view?.scenes).toBe(world.copier));
  sceneSaved(scene);
  expect(world.copier.sceneSaved).toHaveBeenCalledTimes(1);
  page.unmount();
  await waitFor(() => expect(world.order).toEqual(["stop scenes", "stop media"]));
  sceneSaved(scene);
  expect(world.copier.sceneSaved).toHaveBeenCalledTimes(1);
});

it("says that scenes are not copied when their copier could not start, and runs the others", async () => {
  world.scenesFail = true;
  const page = show();
  await waitFor(() => expect(view?.boards).toBeDefined());
  expect(view?.scenes).toBe("failed");
  page.unmount();
  await waitFor(() => expect(world.order).toEqual(["stop boards", "stop media"]));
});

// The next account's saves went to the old one's copier while its boards were still stopping.
it("stops taking and copying scenes at once, however long the boards take to stop", async () => {
  let stopped: () => void = () => undefined;
  world.boardsStopping = new Promise((resolve) => (stopped = resolve));
  const page = show();
  await waitFor(() => expect(view?.boards).toBeDefined());
  page.unmount();
  sceneSaved(scene);
  expect(world.copier.sceneSaved).not.toHaveBeenCalled();
  await waitFor(() => expect(world.order).toEqual(["stop scenes"]));
  stopped();
  world.boardsStopping = undefined;
  await waitFor(() => expect(world.order).toEqual(["stop scenes", "stop boards", "stop media"]));
});

it("forgets the scenes also when their copier did not start", async () => {
  world.scenesFail = true;
  show();
  await waitFor(() => expect(view?.scenes).toBe("failed"));
  await act(async () => view?.forgetAccount());
  expect(world.order.slice(0, 2)).toEqual([`forget records ${JSON.stringify({ webId: state.kind === "connected" && state.webId, ownerId: "user_alice" })}`, "forget media"]);
});

it("forgets scenes with the account", async () => {
  show();
  await waitFor(() => expect(view?.scenes).toBe(world.copier));
  await act(async () => view?.forgetAccount());
  expect(world.order.slice(0, 2)).toEqual(["forget scenes", "forget media"]);
});

// The old mirror had stopped, and no new one started: nothing was copied until a restart.
it("starts copying afresh even when the scenes could not be forgotten", async () => {
  show();
  await waitFor(() => expect(view?.scenes).toBe(world.copier));
  const before = view;
  world.copier.forget.mockRejectedValueOnce(new Error("no database"));
  await act(async () => void (await view?.forgetAccount().catch(() => undefined)));
  expect(world.order).toContain("forget media");
  await waitFor(() => {
    expect(world.order).toContain("stop media");
    expect(view?.scenes).toBe(world.copier);
    expect(view).not.toBe(before);
  });
});
