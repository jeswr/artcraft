// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { usePodDeleter } from "@storyteller/pod-gallery";
import { usePodMirrorSummary, usePodMirrorView } from "@storyteller/pod-mirror-ui";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const world = vi.hoisted(() => {
  const username = { value: { username: "alice_hosted" } as { username: string } | null, peek: () => world.username.value };
  return {
    username,
    fakeMirror,
    started: [] as { webId: string; username: string; mirror: ReturnType<typeof fakeMirror>; dispose: ReturnType<typeof vi.fn> }[],
    loads: 0,
    startFails: false,
    startError: null as Error | null,
    gate: null as Promise<void> | null,
    deleteItem: vi.fn(async () => "deleted" as const),
    // How the next mirror to start will stop (used once); null for at once.
    disposeImpl: null as (() => Promise<void>) | null,
  };
  function fakeMirror() {
    const summary = { version: 1, running: true, paused: null, exposureTarget: null, counts: { saved: 0, pending: 0, failed: 0, skipped: 0, removing: 0, updating: 0, updateFailed: 0, updateNotCopied: 0 }, goneFromArtcraft: 0, mediaHostBlocked: false, import: { state: "idle", pausedBy: null, walked: 0, total: null, queued: 0, saved: 0, skipped: 0, failed: 0, pending: 0, startedAt: null, finishedAt: null } };
    return { stateOf: vi.fn(), summary: vi.fn(() => summary), subscribe: vi.fn(() => () => undefined), retry: vi.fn(), retryAllFailed: vi.fn(), recheckExposure: vi.fn(), confirmPrivate: vi.fn(), forgetAccount: vi.fn(async () => undefined), removeGoneFromPod: vi.fn(async () => 3), copiesDeletedWith: vi.fn(async () => 2), copiesKeptForOthers: vi.fn(async () => 1), estimateImport: vi.fn(async () => ({ total: 7 })), startImport: vi.fn(async () => true), pauseImport: vi.fn(async () => undefined), resumeImport: vi.fn(async () => true), cancelImport: vi.fn(async () => undefined) };
  }
});
vi.mock("~/signals", () => ({ authentication: { userInfo: world.username } }));
vi.mock("@preact/signals-react/runtime", () => ({ useSignals: () => undefined }));
// Use the real lazy entry while isolating the mirror from the other runtimes it exports.
vi.mock("./gallery-runtime", () => ({ buildPodLibrary: vi.fn() }));
vi.mock("./relay-runtime", () => ({ startRelay: vi.fn() }));
vi.mock("./mirror-runtime", () => {
  world.loads++;
  return {
    startPodMirror: async (deps: { webId: string; username: string }) => {
      if (world.gate) await world.gate;
      if (world.startFails) throw world.startError ?? new Error("no journal");
      const mirror = world.fakeMirror();
      const entry = { webId: deps.webId, username: deps.username, mirror, dispose: vi.fn(world.disposeImpl ?? (async () => undefined)) };
      world.disposeImpl = null;
      world.started.push(entry);
      return { mirror, deleteItem: world.deleteItem, dispose: entry.dispose };
    },
  };
});

import type { PodSession, PodSessionState } from "@storyteller/pod-session";
import { PodMirrorHost } from "./PodMirrorHost";

function fakePodSession(initial: PodSessionState) {
  let state = initial;
  const listeners = new Set<() => void>();
  const session = { getState: () => state, subscribe: (l: () => void) => (listeners.add(l), () => listeners.delete(l)), getFetch: () => null, getBackgroundFetch: () => null } as unknown as PodSession;
  return { session, set: (next: PodSessionState) => act(() => { state = next; for (const l of listeners) l(); }) };
}
const connected = (webId: string) => ({ kind: "connected", webId }) as PodSessionState;
const ALICE = "https://alice.example/profile/card#me";

function Probe() {
  const view = usePodMirrorView();
  const summary = usePodMirrorSummary();
  return (
    <>
      <p data-testid="probe">{view ? (view.unavailable ? "unavailable" : "mirror") : "none"}:{summary ? "summary" : "-"}</p>
      <p data-testid="reason">{view?.unavailableReason ?? ""}</p>
    </>
  );
}

beforeEach(() => {
  world.username.value = { username: "alice_hosted" };
  world.started.length = 0;
  world.startFails = false;
  world.startError = null;
  world.gate = null;
  world.disposeImpl = null;
});
afterEach(cleanup);

describe("the host that runs the mirror", () => {
  it("builds nothing, and loads nothing, without a connected pod", async () => {
    const pod = fakePodSession({ kind: "disconnected" } as PodSessionState);
    render(<PodMirrorHost session={pod.session}><Probe /></PodMirrorHost>);
    await act(async () => undefined);
    expect(world.started).toEqual([]);
    expect(world.loads).toBe(0);
    expect(screen.getByTestId("probe").textContent).toBe("none:-");
  });

  it("builds nothing without a hosted user, even with a pod", async () => {
    world.username.value = null;
    const pod = fakePodSession(connected(ALICE));
    render(<PodMirrorHost session={pod.session}><Probe /></PodMirrorHost>);
    await act(async () => undefined);
    expect(world.started).toEqual([]);
    expect(world.loads).toBe(0);
  });

  // The tests above check that nothing loads the lazy chunk. From here on it is loaded: its first import
  // is transformed on demand, and under load that took longer than a test waits, so its late start was
  // then counted in the next test.
  it("loads the lazy chunk", async () => {
    expect((await import("./pod-runtimes")).startPodMirror).toBeTypeOf("function");
  }, 60_000);

  it("starts no mirror while the pod's storage is unknown, and starts one once a reopen finds it", async () => {
    // Every request would go out anonymous and be refused; Settings says why instead.
    const pod = fakePodSession({ kind: "connected", webId: ALICE, storageUnknown: "no-storage-declared" } as PodSessionState);
    render(<PodMirrorHost session={pod.session}><Probe /></PodMirrorHost>);
    await act(async () => undefined);
    expect(world.started).toEqual([]);
    expect(screen.getByTestId("probe").textContent).toBe("none:-");
    pod.set(connected(ALICE));
    await waitFor(() => expect(screen.getByTestId("probe").textContent).toBe("mirror:summary"));
    expect(world.started.map((s) => s.webId)).toEqual([ALICE]);
  });

  it("starts one mirror for the connected WebID and hosted user, and shows it below", async () => {
    const pod = fakePodSession(connected(ALICE));
    render(<PodMirrorHost session={pod.session}><Probe /></PodMirrorHost>);
    await waitFor(() => expect(screen.getByTestId("probe").textContent).toBe("mirror:summary"));
    expect(world.started.map((s) => [s.webId, s.username])).toEqual([[ALICE, "alice_hosted"]]);
  });

  it("hands the import controls to the settings, wired to this mirror", async () => {
    const pod = fakePodSession(connected(ALICE));
    let controls: ReturnType<typeof usePodMirrorView> = null;
    const Grab = () => { controls = usePodMirrorView(); return null; };
    render(<PodMirrorHost session={pod.session}><Grab /></PodMirrorHost>);
    await waitFor(() => expect(controls?.import).toBeDefined());
    expect(await controls!.import!.estimate()).toEqual({ total: 7 });
    await controls!.import!.start(7);
    expect(world.started[0].mirror.startImport).toHaveBeenCalledWith(7);
    await controls!.import!.cancel();
    expect(world.started[0].mirror.cancelImport).toHaveBeenCalledTimes(1);
  });

  it("lets the delete question ask which pod copies go and which stay for another account", async () => {
    const pod = fakePodSession(connected(ALICE));
    let view: ReturnType<typeof usePodMirrorView> = null;
    const Grab = () => { view = usePodMirrorView(); return null; };
    render(<PodMirrorHost session={pod.session}><Grab /></PodMirrorHost>);
    await waitFor(() => expect(view?.copiesDeletedWith).toBeDefined());
    expect(await view!.copiesDeletedWith!(["m_1", "m_2"])).toBe(2);
    expect(await view!.copiesKeptForOthers!(["m_1", "m_2"])).toBe(1);
    expect(world.started[0].mirror.copiesKeptForOthers).toHaveBeenCalledWith(["m_1", "m_2"]);
  });

  it("offers deleting a pod item only while the mirror runs", async () => {
    const pod = fakePodSession(connected(ALICE));
    let deleter: ReturnType<typeof usePodDeleter> = null;
    const Grab = () => { deleter = usePodDeleter(); return null; };
    render(<PodMirrorHost session={pod.session}><Grab /></PodMirrorHost>);
    expect(deleter).toBeNull();
    await waitFor(() => expect(deleter).toBe(world.deleteItem));
    pod.set({ kind: "disconnected" } as PodSessionState);
    expect(deleter).toBeNull();
  });

  it("stops the mirror and removes the view when the pod disconnects", async () => {
    const pod = fakePodSession(connected(ALICE));
    render(<PodMirrorHost session={pod.session}><Probe /></PodMirrorHost>);
    await waitFor(() => expect(world.started).toHaveLength(1));
    pod.set({ kind: "disconnected" } as PodSessionState);
    await waitFor(() => expect(world.started[0].dispose).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId("probe").textContent).toBe("none:-");
  });

  it("replaces the mirror when the pod account changes, stopping the first", async () => {
    const pod = fakePodSession(connected(ALICE));
    render(<PodMirrorHost session={pod.session}><Probe /></PodMirrorHost>);
    await waitFor(() => expect(world.started).toHaveLength(1));
    pod.set(connected("https://bob.example/profile/card#me"));
    await waitFor(() => expect(world.started).toHaveLength(2));
    expect(world.started[0].dispose).toHaveBeenCalledTimes(1);
    expect(world.started[1].webId).toBe("https://bob.example/profile/card#me");
  });

  it("starts the next mirror only after the previous one has stopped", async () => {
    const pod = fakePodSession(connected(ALICE));
    render(<PodMirrorHost session={pod.session}><Probe /></PodMirrorHost>);
    await waitFor(() => expect(world.started).toHaveLength(1));
    let stop: () => void = () => undefined;
    world.started[0].dispose.mockImplementation(() => new Promise<void>((resolve) => (stop = resolve)));
    pod.set(connected("https://bob.example/profile/card#me"));
    await waitFor(() => expect(world.started[0].dispose).toHaveBeenCalledTimes(1));
    await act(async () => undefined);
    expect(world.started).toHaveLength(1);
    await act(async () => stop());
    await waitFor(() => expect(world.started).toHaveLength(2));
    expect(world.started[1].webId).toBe("https://bob.example/profile/card#me");
  });

  it("starts one mirror under StrictMode, whose effects mount, clean up and mount again", async () => {
    // The app renders in StrictMode. The first effect run is cleaned up before it gets past waiting
    // for the (already stopped) previous run, so it never starts a mirror of its own.
    const pod = fakePodSession(connected(ALICE));
    render(<StrictMode><PodMirrorHost session={pod.session}><Probe /></PodMirrorHost></StrictMode>);
    await waitFor(() => expect(screen.getByTestId("probe").textContent).toBe("mirror:summary"));
    await act(async () => undefined);
    expect(world.started.map((s) => s.webId)).toEqual([ALICE]);
    expect(world.started[0].dispose).not.toHaveBeenCalled();
  });

  it("starts the next mirror only after one that was still starting has stopped", async () => {
    let open: () => void = () => undefined;
    world.gate = new Promise<void>((resolve) => (open = resolve));
    let stop: () => void = () => undefined;
    world.disposeImpl = () => new Promise<void>((resolve) => (stop = resolve));
    const pod = fakePodSession(connected(ALICE));
    render(<PodMirrorHost session={pod.session}><Probe /></PodMirrorHost>);
    await act(async () => undefined);
    pod.set(connected("https://bob.example/profile/card#me"));
    await act(async () => open());
    // Alice's mirror finished starting after the switch: it is being stopped, and Bob's waits for that.
    await waitFor(() => expect(world.started[0]?.dispose).toHaveBeenCalledTimes(1));
    await act(async () => undefined);
    expect(world.started.map((s) => s.webId)).toEqual([ALICE]);
    expect(screen.getByTestId("probe").textContent).toBe("none:-");
    await act(async () => stop());
    await waitFor(() => expect(screen.getByTestId("probe").textContent).toBe("mirror:summary"));
    expect(world.started.map((s) => s.webId)).toEqual([ALICE, "https://bob.example/profile/card#me"]);
    expect(world.started[1].dispose).not.toHaveBeenCalled();
  });

  it("stops a mirror that finished starting after the pod had already gone", async () => {
    let open: () => void = () => undefined;
    world.gate = new Promise<void>((resolve) => (open = resolve));
    const pod = fakePodSession(connected(ALICE));
    render(<PodMirrorHost session={pod.session}><Probe /></PodMirrorHost>);
    await act(async () => undefined);
    pod.set({ kind: "disconnected" } as PodSessionState);
    open();
    await waitFor(() => expect(world.started).toHaveLength(1));
    await waitFor(() => expect(world.started[0].dispose).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId("probe").textContent).toBe("none:-");
  });

  it("shows copying as unavailable when the mirror cannot start, instead of nothing", async () => {
    world.startFails = true;
    const pod = fakePodSession(connected(ALICE));
    render(<PodMirrorHost session={pod.session}><Probe /></PodMirrorHost>);
    await waitFor(() => expect(screen.getByTestId("probe").textContent).toBe("unavailable:summary"));
    expect(screen.getByTestId("reason").textContent).toBe("start");
  });

  it("removes the unavailable view when the pod disconnects after a failed start", async () => {
    world.startFails = true;
    const pod = fakePodSession(connected(ALICE));
    render(<PodMirrorHost session={pod.session}><Probe /></PodMirrorHost>);
    await waitFor(() => expect(screen.getByTestId("probe").textContent).toBe("unavailable:summary"));

    pod.set({ kind: "disconnected" } as PodSessionState);
    expect(screen.getByTestId("probe").textContent).toBe("none:-");
    expect(screen.getByTestId("reason").textContent).toBe("");
  });

  it("says the local record could not be opened only when the journal is what failed", async () => {
    world.startFails = true;
    world.startError = Object.assign(new Error("unavailable"), { name: "JournalError" });
    const pod = fakePodSession(connected(ALICE));
    render(<PodMirrorHost session={pod.session}><Probe /></PodMirrorHost>);
    await waitFor(() => expect(screen.getByTestId("reason").textContent).toBe("journal"));
  });

  it("removing items that are gone from ArtCraft goes to the engine, and only when asked", async () => {
    const pod = fakePodSession(connected(ALICE));
    let remove: () => Promise<number> = async () => 0;
    function Remove() {
      const view = usePodMirrorView();
      remove = () => view!.removeGoneFromPod();
      return null;
    }
    render(<PodMirrorHost session={pod.session}><Remove /><Probe /></PodMirrorHost>);
    // Wait for the view the test calls into, not for the fake engine: the engine has started a
    // render before the view below it holds that engine.
    await waitFor(() => expect(screen.getByTestId("probe").textContent).toBe("mirror:summary"));
    expect(world.started).toHaveLength(1);
    expect(world.started[0].mirror.removeGoneFromPod).not.toHaveBeenCalled();
    let n = 0;
    await act(async () => { n = await remove(); });
    expect(n).toBe(3);
    expect(world.started[0].mirror.removeGoneFromPod).toHaveBeenCalledTimes(1);
  });

  it("forgetting the account clears its record and starts a fresh mirror", async () => {
    const pod = fakePodSession(connected(ALICE));
    let forget: () => Promise<void> = async () => undefined;
    function Forget() {
      const view = usePodMirrorView();
      forget = () => view!.forgetAccount();
      return null;
    }
    render(<PodMirrorHost session={pod.session}><Forget /><Probe /></PodMirrorHost>);
    await waitFor(() => expect(screen.getByTestId("probe").textContent).toBe("mirror:summary"));
    expect(world.started).toHaveLength(1);
    await act(async () => forget());
    expect(world.started[0].mirror.forgetAccount).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(world.started).toHaveLength(2));
    expect(world.started[0].dispose).toHaveBeenCalled();
  });
});
