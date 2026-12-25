import { type MirrorSummary } from "@storyteller/pod-mirror";
import { type PodMirrorView, PodMirrorViewProvider } from "@storyteller/pod-mirror-ui";
import { type ConfigCheck, type PodSession, PodSessionProvider, type PodSessionState } from "@storyteller/pod-session";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { ConnectPodLink, EmptyLibraryPodOffer, PodStatusButton } from "./PodStatus";

afterEach(cleanup);

const WEBID = "https://pod.example/alice/profile/card#me";
const CONNECTED: PodSessionState = { kind: "connected", webId: WEBID };
const COUNTS = { saved: 4, pending: 0, failed: 0, skipped: 0, removing: 0, updating: 0, updateFailed: 0, updateNotCopied: 0 };
const SUMMARY: MirrorSummary = {
  version: 1, running: true, paused: null, exposureTarget: null, counts: COUNTS, goneFromArtcraft: 0, mediaHostBlocked: false,
  import: { state: "idle", pausedBy: null, walked: 0, total: null, queued: 0, saved: 0, skipped: 0, failed: 0, pending: 0, startedAt: null, finishedAt: null },
};

type Options = { podWindow?: boolean; finishing?: boolean; canSignInAgain?: boolean; config?: ConfigCheck; summary?: MirrorSummary };

function show(initial: PodSessionState, { podWindow = true, finishing = false, canSignInAgain = false, config = "ok", summary }: Options = {}) {
  let state = initial;
  const listeners = new Set<() => void>();
  const session = {
    getState: () => state,
    subscribe: (l: () => void) => {
      listeners.add(l);
      return () => void listeners.delete(l);
    },
    inPodMode: () => podWindow,
    finishing: () => finishing,
    canSignInAgain: () => canSignInAgain,
    configCheck: () => config,
  } as unknown as PodSession;
  const view = summary ? ({ summary: () => summary, subscribe: () => () => undefined } as unknown as PodMirrorView) : null;
  const onOpen = vi.fn();
  render(
    <PodSessionProvider session={session} startNow={false}>
      <PodMirrorViewProvider view={view}>
        <PodStatusButton onOpen={onOpen} />
        <ConnectPodLink onOpen={onOpen} />
        <EmptyLibraryPodOffer onOpen={onOpen} />
      </PodMirrorViewProvider>
    </PodSessionProvider>,
  );
  return {
    onOpen,
    set(next: PodSessionState) {
      state = next;
      act(() => listeners.forEach((l) => l()));
    },
  };
}
const chip = () => screen.queryByTestId("pod-status");
const link = () => screen.queryByTestId("pod-connect-link");

it("renders nothing without a session provider", () => {
  const { container } = render(<><PodStatusButton onOpen={vi.fn()} /><ConnectPodLink onOpen={vi.fn()} /></>);
  expect(container.innerHTML).toBe("");
});

it.each<[string, MirrorSummary | undefined, string, string]>([
  ["connected, no copy running yet", undefined, "ok", "Solid pod: Connected to your pod"],
  ["all saved", SUMMARY, "ok", "Solid pod: 4 items saved to your pod. New work is copied too."],
  ["saving", { ...SUMMARY, counts: { ...COUNTS, pending: 2 } }, "busy", "Solid pod: Saving to your pod: 4 of 6 done"],
  ["offline", { ...SUMMARY, paused: "offline" }, "muted", "Solid pod: You are offline. Copying goes on when you are back."],
  ["the pod does not answer", { ...SUMMARY, counts: { ...COUNTS, pending: 1 }, podTrouble: "silent" }, "muted", "Solid pod: Your pod is not answering. ArtCraft keeps trying, and your work is still in ArtCraft."],
  ["something failed", { ...SUMMARY, counts: { ...COUNTS, failed: 2 } }, "problem", "Solid pod: 2 items couldn't be saved or removed."],
])("says how saving is going: %s", async (_name, summary, tone, name) => {
  const user = userEvent.setup();
  const { onOpen } = show(CONNECTED, { summary });
  const button = screen.getByRole("button", { name });
  expect(button.getAttribute("data-pod-tone")).toBe(tone);
  // Reopening ArtCraft with a pod connected does not open Settings by itself.
  expect(onOpen).not.toHaveBeenCalled();
  await user.click(button);
  expect(onOpen).toHaveBeenCalledTimes(1);
  expect(link()).toBeNull();
});

it.each<[string, PodSessionState, Options]>([
  ["no storage was found", { ...CONNECTED, storageUnknown: "no-storage-declared" }, { summary: SUMMARY }],
  ["a read waits for an address", { ...CONNECTED, approval: { origin: "https://files.example", readers: ["mirror"] } }, { summary: SUMMARY }],
  ["the sign-in ended", { kind: "error", error: "session-ended" }, {}],
  ["there was nothing to restore", { kind: "disconnected" }, { canSignInAgain: true }],
  ["a disconnect did not finish", { kind: "error", error: "wipe-failed" }, { podWindow: false, finishing: true }],
  ["a restore needs an address", { kind: "needs-approval", origin: "https://pod.example", phase: "restore", purpose: "storage" }, {}],
])("asks for attention, without opening Settings by itself, when %s", (_name, state, options) => {
  const { onOpen } = show(state, options);
  expect(chip()?.getAttribute("data-pod-tone")).toBe("problem");
  expect(link()).toBeNull();
  expect(onOpen).not.toHaveBeenCalled();
});

it("does not blame the pod for an address the person did not allow", () => {
  show({ ...CONNECTED, approval: { origin: "https://files.example", readers: ["mirror"], answer: "declined" } }, { summary: { ...SUMMARY, paused: "store-unavailable", podTrouble: "silent" } });
  expect(chip()?.getAttribute("aria-label")).toMatch(/you did not allow https:\/\/files\.example/);
});

it("shows nothing while a restore has not settled, and nothing about a pod in an ordinary window", () => {
  show({ kind: "disconnected" });
  expect(chip()).toBeNull();
  cleanup();
  show({ kind: "disconnected" }, { podWindow: false });
  expect(chip()).toBeNull();
});

it("brings the person back to Settings once when the reloaded window signs in", () => {
  const { onOpen, set } = show({ kind: "disconnected" });
  expect(onOpen).not.toHaveBeenCalled();
  set({ kind: "signing-in", issuer: "https://login.example" });
  expect(onOpen).toHaveBeenCalledTimes(1);
  set({ kind: "confirm-provider", provider: "https://login.example" });
  set({ kind: "signing-in", issuer: "https://login.example", provider: "https://login.example" });
  set(CONNECTED);
  expect(onOpen).toHaveBeenCalledTimes(1);
});

it("opens Settings when an address typed before the window was built again is asked about", () => {
  const { onOpen, set } = show({ kind: "disconnected" }, { podWindow: false });
  set({ kind: "connecting", issuer: "https://right.example" });
  expect(onOpen).toHaveBeenCalledTimes(1);
});

it("offers connecting from the library, full or empty, only where connecting can work", async () => {
  const user = userEvent.setup();
  const { onOpen } = show({ kind: "disconnected" }, { podWindow: false });
  await user.click(screen.getByRole("button", { name: "Keep your own copy…" }));
  await user.click(screen.getByRole("button", { name: "Set it up" }));
  expect(onOpen).toHaveBeenCalledTimes(2);
  for (const [state, options] of [
    [{ kind: "disconnected" }, { podWindow: false, config: "not-configured" }],
    [{ kind: "unsupported", reason: "web-locks-missing" }, { podWindow: false }],
    [{ kind: "disconnected" }, { podWindow: true }],
  ] as [PodSessionState, Options][]) {
    cleanup();
    show(state, options);
    expect(link()).toBeNull();
    expect(screen.queryByTestId("pod-empty-offer")).toBeNull();
  }
});
