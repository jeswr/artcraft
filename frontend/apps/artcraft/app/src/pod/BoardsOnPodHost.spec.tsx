// @vitest-environment jsdom
// AUTHORED-BY Claude Opus 5.5
import { PodGalleryProvider, type PodGalleryAccess } from "@storyteller/pod-gallery";
import { BOARDS_ON_POD_TEXT, SCENES_ON_POD_TEXT, type PodMirrorView, PodMirrorViewProvider } from "@storyteller/pod-mirror-ui";
import { setPodSettingsOpener, type PodSession, PodSessionProvider, type PodSessionState } from "@storyteller/pod-session";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { BoardChecker } from "@storyteller/pod-mirror";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextBoardOffer } from "./board-offers";
import { registerMoodboardSeam } from "./board-seams";
import { BoardsOnPodHost, useBoardsOnPodOffered, useBoardOnScreen } from "./BoardsOnPodHost";
import { PodGalleryHost } from "./PodGalleryHost";
import { ScenesOnPodHost } from "./ScenesOnPodHost";

const world = vi.hoisted(() => ({
  user: { value: { username: "alice_hosted", user_token: "U:alice" } as { username: string; user_token: string } | null },
  taken: [] as unknown[],
  checked: [] as string[],
  answer: { ok: true, outcome: "same" } as unknown,
  notices: [] as { message: string }[],
  opened: [] as { deps: Record<string, unknown>; close: ReturnType<typeof import("vitest").vi.fn> }[],
}));
vi.mock("~/signals", () => ({ authentication: { userInfo: world.user } }));
vi.mock("@preact/signals-react/runtime", () => ({ useSignals: () => undefined }));
vi.mock("./pod-session", () => ({ podSession: { getBackgroundFetch: () => null } }));
vi.mock("@storyteller/ui-moodboard", () => ({ EXTERNAL_MEDIA_SRC: "data:image/svg+xml,placeholder" }));
vi.mock("./mirror-notice", () => ({ resumeBoardOffers: vi.fn(), showBoardUpdated: (name: string, replaced: { copyName: string }) => world.notices.push({ message: `“${name}” ${replaced.copyName}` }) }));
const runtimes = () => ({
  BoardChecker,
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
      checkPodVersion: async (boardId: string) => {
        world.checked.push(boardId);
        return world.answer;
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
  world.checked.length = 0;
  world.notices.length = 0;
  world.answer = { ok: true, outcome: "same" };
  world.user.value = { username: "alice_hosted", user_token: "U:alice" };
});
afterEach(() => {
  cleanup();
  vi.resetModules();
});

/** A session where pods can be used and none is connected. */
const noPodSession = () => ({
  configCheck: () => "ok",
  inPodMode: () => false,
  finishing: () => false,
  getState: () => ({ kind: "disconnected" }),
  subscribe: () => () => undefined,
}) as unknown as PodSession;

/** A copier whose boards are all saved. */
function savedBoards(): PodMirrorView {
  const summary = { version: 0, paused: null, pendingDeletes: 0, deleteConflicts: [] };
  return {
    stateOf: () => undefined,
    boards: { stateOf: () => ({ kind: "saved" }), summary: () => summary, subscribe: () => () => undefined, noteConflict: async () => undefined },
  } as unknown as PodMirrorView;
}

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
  it("shows nothing where ArtCraft cannot use pods", () => {
    render(
      <PodGalleryProvider access={null}>
        <Page />
      </PodGalleryProvider>,
    );
    expect(screen.queryByRole("button", { name: BOARDS_ON_POD_TEXT.menu })).toBeNull();
  });

  it("is offered without a pod, reads nothing, and leads to connecting one", async () => {
    const settings = vi.fn();
    const stop = setPodSettingsOpener(settings);
    render(
      <PodSessionProvider session={noPodSession()} startNow={false}>
        <PodGalleryProvider access={null}>
          <Page />
        </PodGalleryProvider>
      </PodSessionProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: BOARDS_ON_POD_TEXT.menu }));
    fireEvent.click(await screen.findByRole("button", { name: BOARDS_ON_POD_TEXT.connect.action }));
    expect(settings).toHaveBeenCalledTimes(1);
    expect(world.opened).toHaveLength(0);
    stop();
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
      const take = useBoardOnScreen(null).takePodVersion;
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
    const deps = world.opened[0]!.deps as { local(id: string): unknown; replace(parts: unknown, previous?: unknown): boolean };
    expect(deps.local("b1")).toEqual({ board, canvas: null });
    expect(deps.replace({ board })).toBe(true);
    expect(replace).toHaveBeenCalledWith({ board });
    expect(nextBoardOffer(board.ownerId)).toBeNull();
    const previous = { board: { ...board, name: "Before" }, canvas: null, copyName: "Before (from this computer)" };
    expect(deps.replace({ board: { ...board, name: "After" } }, previous)).toBe(true);
    expect(nextBoardOffer(board.ownerId)).toMatchObject({ name: "After", replaced: previous });
    localStorage.clear();
  });

  it("asks the pod once about the board that comes on screen, and says so when the newer version took its place", async () => {
    world.answer = { ok: true, outcome: "updated", name: "Forest", replaced: { board: { id: "b1", name: "Woods" }, canvas: null, copyName: "Woods (from this computer)" } };
    const mirror = savedBoards();
    function OnScreen({ id }: { id: string | null }) {
      return <p>{useBoardOnScreen(id).check?.state ?? "no pod"}</p>;
    }
    const at = (id: string | null) => (
      <PodGalleryProvider access={access}>
        <PodMirrorViewProvider view={mirror}><OnScreen id={id} /></PodMirrorViewProvider>
      </PodGalleryProvider>
    );
    const view = render(at(null));
    await act(async () => undefined);
    expect(world.checked).toEqual([]);
    view.rerender(at("b1"));
    expect(await screen.findByText("current")).toBeTruthy();
    expect(world.notices.map((n) => n.message).join()).toContain("“Forest”");
    // Back and forth within a minute, and back to the window: no second read.
    view.rerender(at(null));
    view.rerender(at("b1"));
    act(() => void window.dispatchEvent(new Event("focus")));
    await act(async () => undefined);
    expect(world.checked).toEqual(["b1"]);
  });

  it("notes two different versions as a conflict, and never calls an unanswered board current", async () => {
    const mirror = savedBoards();
    const noted = vi.spyOn(mirror.boards!, "noteConflict" as never);
    function OnScreen({ id }: { id: string }) {
      return <p>{useBoardOnScreen(id).check?.state}</p>;
    }
    const at = (id: string) => (
      <PodGalleryProvider access={access}>
        <PodMirrorViewProvider view={mirror}><OnScreen id={id} /></PodMirrorViewProvider>
      </PodGalleryProvider>
    );
    world.answer = { ok: false, reason: "network" };
    const view = render(at("b1"));
    expect(await screen.findByText("unreached")).toBeTruthy();
    expect(noted).not.toHaveBeenCalled();
    world.answer = { ok: true, outcome: "differs" };
    view.rerender(at("b2"));
    await waitFor(() => expect(noted).toHaveBeenCalledWith("b2"));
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

// Both dialogs said "Sign in" while a sign-in was part-way, and pressing it did nothing.
describe.each([
  ["boards", () => <BoardsOnPodHost open onOpenChange={() => undefined} />],
  ["scenes", () => <ScenesOnPodHost apply={async () => true} onClose={() => undefined} />],
])("a sign-in that is part-way, in the dialog with the %s", (_, dialog) => {
  function show(state: PodSessionState, canSignInAgain = false) {
    const session = {
      ...noPodSession(),
      inPodMode: () => true,
      getState: () => state,
      canSignInAgain: () => canSignInAgain,
      canTryAnotherAddress: () => false,
      signInAgain: vi.fn(),
      openBrowser: vi.fn(),
    };
    render(
      <PodSessionProvider session={session as unknown as PodSession} startNow={false}>
        <PodGalleryHost session={session as unknown as PodSession}>{dialog()}</PodGalleryHost>
      </PodSessionProvider>,
    );
    return session;
  }
  const noSignIn = () => expect(screen.queryByRole("button", { name: SCENES_ON_POD_TEXT.signIn })).toBeNull();

  it("opens the browser from here once the provider is known", () => {
    const session = show({ kind: "confirm-provider", provider: "https://idp.example" });
    noSignIn();
    fireEvent.click(screen.getByRole("button", { name: "Sign in at https://idp.example" }));
    expect(session.openBrowser).toHaveBeenCalledTimes(1);
    expect(session.signInAgain).not.toHaveBeenCalled();
  });

  it("leads to Settings for an address that needs permission", () => {
    const settings = vi.fn();
    const stop = setPodSettingsOpener(settings);
    show({ kind: "needs-approval", origin: "https://idp.example", phase: "sign-in", purpose: "sign-in" });
    noSignIn();
    expect(screen.getByText(/permission to contact https:\/\/idp\.example/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open Settings" }));
    expect(settings).toHaveBeenCalledTimes(1);
    stop();
  });

  it("says to finish in the browser, with nothing to press", () => {
    show({ kind: "signing-in", issuer: "https://pod.example", provider: "https://idp.example" });
    expect(screen.getByText(/Finish signing in at https:\/\/idp\.example/)).toBeTruthy();
    noSignIn();
  });

  it("still offers Sign in where that starts one", () => {
    const session = show({ kind: "error", error: "session-ended" }, true);
    fireEvent.click(screen.getByRole("button", { name: SCENES_ON_POD_TEXT.signIn }));
    expect(session.signInAgain).toHaveBeenCalledTimes(1);
  });
});
