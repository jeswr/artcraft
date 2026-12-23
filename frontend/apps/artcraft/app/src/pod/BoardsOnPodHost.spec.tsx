// @vitest-environment jsdom
// AUTHORED-BY Claude Opus 5.5
import { PodGalleryProvider, type PodGalleryAccess } from "@storyteller/pod-gallery";
import { BOARDS_ON_POD_TEXT } from "@storyteller/pod-mirror-ui";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerMoodboardSeam } from "./board-seams";
import { BoardsOnPodHost, useBoardsOnPodOffered, useTakePodVersionOfBoard } from "./BoardsOnPodHost";

const world = vi.hoisted(() => ({
  user: { value: { username: "alice_hosted", user_token: "U:alice" } as { username: string; user_token: string } | null },
  taken: [] as unknown[],
  opened: [] as { deps: Record<string, unknown>; close: ReturnType<typeof import("vitest").vi.fn> }[],
}));
vi.mock("~/signals", () => ({ authentication: { userInfo: world.user } }));
vi.mock("@preact/signals-react/runtime", () => ({ useSignals: () => undefined }));
vi.mock("./pod-session", () => ({ podSession: { getBackgroundFetch: () => null } }));
vi.mock("@storyteller/ui-moodboard", () => ({ EXTERNAL_MEDIA_SRC: "data:image/svg+xml,placeholder" }));
const runtimes = () => ({
  openBoardRestore: async (deps: Record<string, unknown>) => {
    const close = vi.fn();
    world.opened.push({ deps, close });
    return {
      list: async () => ({ ok: true, rows: [], notBoards: 0, pending: 0, unreadable: 0, more: false }),
      restore: async () => ({ ok: false, reason: "gone" }),
      takePodVersion: async (target: unknown) => {
        world.taken.push(target);
        return { ok: false, reason: "gone" };
      },
      close,
    };
  },
});
vi.mock("./pod-runtimes", () => runtimes());

const access: PodGalleryAccess = { sessionKey: "https://alice.example/profile#me", open: async () => ({}) as never };

beforeEach(() => {
  world.opened.length = 0;
  world.taken.length = 0;
  world.user.value = { username: "alice_hosted", user_token: "U:alice" };
});
afterEach(() => {
  cleanup();
  vi.resetModules();
});

/** The page's part: the board menu's entry, offered while the host says so, and the host. */
function Page() {
  const [open, setOpen] = useState(false);
  const offered = useBoardsOnPodOffered();
  return (
    <>
      {offered && <button type="button" onClick={() => setOpen(true)}>{BOARDS_ON_POD_TEXT.menu}</button>}
      <BoardsOnPodHost open={open} onOpenChange={setOpen} />
    </>
  );
}

describe("BoardsOnPodHost", () => {
  it("shows nothing without a connected pod or a session to sign in to again", () => {
    render(
      <PodGalleryProvider access={null}>
        <Page />
      </PodGalleryProvider>,
    );
    expect(screen.queryByRole("button", { name: BOARDS_ON_POD_TEXT.menu })).toBeNull();
  });

  it("reads the connected account through one runtime, adds through the page's seam, and closes it when the page goes", async () => {
    const restore = vi.fn(() => true);
    registerMoodboardSeam({ source: { list: () => [], get: () => undefined, canvasFor: () => null, subscribe: () => () => undefined }, assign: () => undefined, restore });
    const view = render(
      <PodGalleryProvider access={access}>
        <Page />
      </PodGalleryProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: BOARDS_ON_POD_TEXT.menu }));
    expect(await screen.findByText(BOARDS_ON_POD_TEXT.empty)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: BOARDS_ON_POD_TEXT.refresh }));
    await waitFor(() => expect(screen.getByText(BOARDS_ON_POD_TEXT.empty)).toBeTruthy());
    expect(world.opened).toHaveLength(1);
    const deps = world.opened[0]!.deps;
    expect(deps.webId).toBe(access.sessionKey);
    expect(deps.ownerId).toBe("U:alice");
    (deps.insert as (parts: unknown) => boolean)({ board: {}, canvas: null });
    expect(restore).toHaveBeenCalledTimes(1);
    view.unmount();
    await waitFor(() => expect(world.opened[0]!.close).toHaveBeenCalled());
  });

  it("offers the pod's version of the board on screen only with a pod and an ArtCraft account, and takes it through the page's seam", async () => {
    const board = { id: "b1", ownerId: "U:alice" };
    const replace = vi.fn(() => true);
    registerMoodboardSeam({ source: { list: () => [board], get: () => board, canvasFor: () => null, subscribe: () => () => undefined } as never, assign: () => undefined, replace });
    function Conflict() {
      const take = useTakePodVersionOfBoard();
      return take ? <button type="button" onClick={() => void take({ boardId: "b1" }, undefined, new AbortController().signal)}>take</button> : <p>none</p>;
    }
    const at = (value: PodGalleryAccess | null) => <PodGalleryProvider access={value}><Conflict /></PodGalleryProvider>;
    const view = render(at(null));
    expect(screen.getByText("none")).toBeTruthy();
    world.user.value = null;
    view.rerender(at({ ...access }));
    expect(screen.getByText("none")).toBeTruthy();
    world.user.value = { username: "alice_hosted", user_token: "U:alice" };
    view.rerender(at({ ...access }));
    fireEvent.click(screen.getByRole("button", { name: "take" }));
    await waitFor(() => expect(world.taken).toEqual([{ boardId: "b1" }]));
    const deps = world.opened[0]!.deps as { local(id: string): unknown; replace(parts: unknown): boolean };
    expect(deps.local("b1")).toEqual({ board, canvas: null });
    expect(deps.replace({ board })).toBe(true);
    expect(replace).toHaveBeenCalledWith({ board });
  });

  it("says the reading code did not load, and tries to load it again on the next read", async () => {
    vi.resetModules();
    vi.doMock("./pod-runtimes", () => {
      throw new Error("chunk did not load");
    });
    render(
      <PodGalleryProvider access={access}>
        <Page />
      </PodGalleryProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: BOARDS_ON_POD_TEXT.menu }));
    expect(await screen.findByText(BOARDS_ON_POD_TEXT.list.code)).toBeTruthy();
    vi.resetModules();
    vi.doMock("./pod-runtimes", () => runtimes());
    fireEvent.click(screen.getByRole("button", { name: BOARDS_ON_POD_TEXT.refresh }));
    expect(await screen.findByText(BOARDS_ON_POD_TEXT.empty)).toBeTruthy();
  });
});
