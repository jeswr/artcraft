import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { act } from "react";
import {
  type ConfigCheck,
  ERROR_TEXT,
  originBlockedText,
  POD_PROVIDERS,
  type PodSession,
  PodSessionProvider,
  openPodSettings,
  openPodSettingsToCopyLibrary,
  type PodSessionErrorKind,
  STORAGE_UNKNOWN_TEXT,
  type PodSessionState,
} from "@storyteller/pod-session";
import { afterEach, expect, it, vi } from "vitest";
import type { MirrorSummary } from "@storyteller/pod-mirror";
import { type PodMirrorView, PodMirrorViewProvider } from "@storyteller/pod-mirror-ui";
import { PodAccountBlock } from "./PodAccountBlock";

const openUrl = vi.hoisted(() => vi.fn(async (_url: string) => ({})));
vi.mock("@storyteller/tauri-api", () => ({ OpenUrl: openUrl }));

const ADDRESS = "Somewhere else: your pod's address";
const WEBID = "https://pod.example/alice/profile/card#me";

afterEach(() => {
  cleanup();
  openUrl.mockReset().mockImplementation(async () => ({}));
});

const havePod = (user: ReturnType<typeof userEvent.setup>) => user.click(screen.getByRole("button", { name: "I have a pod" }));

/** Presses Disconnect and says yes to its question. */
async function disconnect(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: "Disconnect" }));
  await user.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Disconnect" }));
}
const copyLine = () => screen.getByTestId("pod-copy-line").textContent ?? "";

type FakeOptions = { podWindow?: boolean; config?: ConfigCheck; finishing?: boolean; canSignInAgain?: boolean; neverSignedIn?: boolean; tried?: string; lastService?: string };

function fakeSession(initial: PodSessionState, options: FakeOptions = {}) {
  let state = initial;
  let service = options.lastService ?? null;
  const listeners = new Set<(s: PodSessionState) => void>();
  const session = {
    getState: () => state,
    subscribe: (l: (s: PodSessionState) => void) => {
      listeners.add(l);
      return () => void listeners.delete(l);
    },
    start: vi.fn(async () => state),
    connect: vi.fn(async () => undefined),
    finishing: () => options.finishing ?? false,
    cancel: vi.fn(),
    approveOrigin: vi.fn(async () => undefined),
    openBrowser: vi.fn(),
    retry: vi.fn(async () => undefined),
    canSignInAgain: () => options.canSignInAgain ?? false,
    signInAgain: vi.fn(async () => undefined),
    canTryAnotherAddress: () => options.neverSignedIn ?? false,
    triedAddress: () => options.tried ?? null,
    lastService: () => service,
    forgetLastService: vi.fn(() => {
      service = null;
      state = { ...state };
      listeners.forEach((l) => l(state));
    }),
    leave: vi.fn(async () => undefined),
    getFetch: () => null,
    getBackgroundFetch: () => null,
    allowBlockedOrigin: vi.fn(async () => undefined),
    inPodMode: () => options.podWindow ?? false,
    configCheck: () => options.config ?? "ok",
  } satisfies PodSession;
  return {
    session,
    set(next: PodSessionState) {
      state = next;
      act(() => listeners.forEach((l) => l(state)));
    },
  };
}

function renderBlock(initial: PodSessionState, options: FakeOptions = {}) {
  const fake = fakeSession(initial, options);
  render(
    <PodSessionProvider session={fake.session} startNow={false}>
      <PodAccountBlock />
    </PodSessionProvider>,
  );
  return fake;
}

it("renders nothing without a session provider", () => {
  const { container } = render(<PodAccountBlock />);
  expect(container.textContent).toBe("");
});

it("says what a pod is and asks one question before anything else", () => {
  renderBlock({ kind: "disconnected" });
  expect(screen.getByRole("status").textContent).toMatch(/online storage that belongs to you, not to ArtCraft/);
  expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual(["I need a pod", "I have a pod"]);
  expect(screen.queryByRole("textbox")).toBeNull();
});

it("connects from the keyboard with the typed address", async () => {
  const user = userEvent.setup();
  const { session } = renderBlock({ kind: "disconnected" });
  await havePod(user);
  expect((screen.getByRole("button", { name: "Connect" }) as HTMLButtonElement).disabled).toBe(true);
  screen.getByRole("textbox", { name: ADDRESS }).focus();
  await user.keyboard("login.example{Enter}");
  expect(session.connect).toHaveBeenCalledWith("login.example");
});

it("connects to a known provider in one press", async () => {
  const user = userEvent.setup();
  const { session } = renderBlock({ kind: "disconnected" });
  await havePod(user);
  const choices = within(screen.getByRole("group", { name: "Where is it?" })).getAllByRole("button");
  expect(choices.map((b) => b.textContent)).toEqual(POD_PROVIDERS.map((p) => p.name));
  await user.click(choices[0]);
  expect(session.connect).toHaveBeenCalledWith(POD_PROVIDERS[0].issuer);
});

it("takes a person without a pod to a service's own sign-up page, and back to connecting there", async () => {
  const user = userEvent.setup();
  const { session } = renderBlock({ kind: "disconnected" });
  const provider = POD_PROVIDERS[0];
  const back = () => screen.queryByRole("button", { name: `Connect to ${provider.name}` });
  await user.click(screen.getByRole("button", { name: "I need a pod" }));
  // Only services where a person can sign up.
  expect(screen.getAllByRole("button", { name: /^Sign up at/ })).toHaveLength(POD_PROVIDERS.filter((p) => p.signUpUrl).length);
  // It may close: a new person is not sent there. A person with a pod there can still choose it.
  expect(screen.queryByRole("button", { name: "Sign up at Inrupt PodSpaces" })).toBeNull();
  expect(POD_PROVIDERS.map((p) => p.name)).toContain("Inrupt PodSpaces");
  const signUp = screen.getByRole("button", { name: `Sign up at ${provider.name}` });

  openUrl.mockRejectedValueOnce(new Error("no browser"));
  await user.click(signUp);
  expect((await screen.findByRole("alert")).textContent).toMatch(/could not be opened/);
  expect(back()).toBeNull();

  await user.click(signUp);
  expect(openUrl).toHaveBeenLastCalledWith(provider.signUpUrl);
  expect(session.connect).not.toHaveBeenCalled();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByText(/come back and press Connect/)).toBeTruthy();
  await user.click(back()!);
  expect(session.connect).toHaveBeenCalledWith(provider.issuer);
});

it("offers the last service again after a disconnect, and forgets it on request", async () => {
  const user = userEvent.setup();
  const { session } = renderBlock({ kind: "disconnected", outcome: "disconnected" }, { lastService: "https://solidcommunity.net" });
  await user.click(screen.getByRole("button", { name: "Connect to solidcommunity.net again" }));
  expect(session.connect).toHaveBeenCalledWith("https://solidcommunity.net");
  expect(screen.getByTestId("pod-account").textContent).toMatch(/kept on this computer until you press Forget it/);
  await user.click(screen.getByRole("button", { name: "Forget it" }));
  expect(screen.queryByRole("button", { name: /again$/ })).toBeNull();
  // The button that had the focus is gone; the person is still in the pod's part of Settings.
  expect(document.activeElement).toBe(screen.getByRole("heading", { name: /pod/ }));
});

it("lets the person correct an address that did not work, at once", async () => {
  const user = userEvent.setup();
  const { session } = renderBlock({ kind: "error", error: "sign-in-failed" }, { podWindow: true, canSignInAgain: true, neverSignedIn: true, tried: "https://blog.example" });
  expect(screen.queryByRole("button", { name: "Disconnect" })).toBeNull();
  const field = screen.getByRole("textbox", { name: ADDRESS }) as HTMLInputElement;
  expect(field.value).toBe("blog.example");
  await user.clear(field);
  await user.type(field, "pod.example{Enter}");
  expect(session.connect).toHaveBeenCalledWith("pod.example");
  // The way back to a window without a pod.
  await user.click(screen.getByRole("button", { name: "Stop connecting" }));
  await user.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Stop connecting" }));
  expect(session.leave).toHaveBeenCalledTimes(1);
});

it.each([
  ["before connecting", { kind: "disconnected" }],
  ["once connected", { kind: "connected", webId: WEBID }],
] as const)("tells the truth about what connecting does, behind How this works, %s", (_when, state) => {
  renderBlock(state);
  const how = screen.getByTestId("pod-how");
  expect((how as HTMLDetailsElement).open).toBe(false);
  expect(within(how).getByText("How this works")).toBeTruthy();
  const text = how.textContent ?? "";
  expect(text).toMatch(/pictures, videos, sounds, 3D files, mood boards and saved 3D scenes are copied to your pod/);
  expect(text).toMatch(/ArtCraft's servers still get your work/);
  // Only a delete the running mirror sees removes the pod copy: it runs while the pod is connected.
  expect(text).toMatch(/delete something in ArtCraft while connected, its copy in your pod is deleted too/);
  // `removeCopy` keeps a copy another account pairs with, and the scene copier never deletes.
  expect(text).toMatch(/unless another account on this computer uses it/);
  expect(text).toMatch(/3D scenes are the exception: ArtCraft never deletes them/);
  expect(text).toMatch(/What you delete at other times stays in your pod until you remove it here/);
  expect(text).toMatch(/Files over 100 MB, 3D scenes over 2 MB and a few rare formats are not copied/);
  expect(text).toMatch(/Google Fonts/);
  expect(text).toMatch(/sends no usage statistics/);
  expect(text).toMatch(/reload ArtCraft. Save your work first/);
});

it("shows no copy status or forget button without a mirror, even when connected", () => {
  renderBlock({ kind: "connected", webId: WEBID });
  expect(screen.queryByTestId("pod-mirror-status")).toBeNull();
  expect(screen.queryByRole("button", { name: "Forget this account" })).toBeNull();
});

it("announces an invalid address in text and ties it to the field", () => {
  renderBlock({ kind: "error", error: "invalid-issuer" });
  const alert = screen.getByRole("alert");
  const field = screen.getByRole("textbox", { name: ADDRESS });
  expect(field.getAttribute("aria-invalid")).toBe("true");
  expect(field.getAttribute("aria-describedby")).toBe(alert.id);
  expect(alert.textContent).toBe(ERROR_TEXT["invalid-issuer"]);
});

it("says a declined address is not asked about again until a restart, instead of a failure to retry (webview R9-3)", () => {
  renderBlock({ kind: "error", error: "connect-declined-earlier" });
  const alert = screen.getByRole("alert");
  expect(alert.textContent).toBe(ERROR_TEXT["connect-declined-earlier"]);
  expect(alert.textContent).toMatch(/You pressed Cancel/);
  expect(alert.textContent).not.toMatch(/could not change the window mode|Try again/);
});

it("explains why the feature is off and offers no form in an ordinary window", () => {
  renderBlock({ kind: "unsupported", reason: "web-locks-missing" });
  expect(screen.getByRole("status").textContent).toMatch(/cannot connect a pod safely/);
  // The reason is for whoever helps, not for the person.
  expect(screen.getByRole("status").textContent).not.toMatch(/Web Locks/);
  expect(screen.getByText(/Web Locks/).closest("details")?.open).toBe(false);
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.queryByRole("button")).toBeNull();
});

it("offers disconnecting even when the browser is unsupported, if the window is already in pod mode", async () => {
  const user = userEvent.setup();
  const { session } = renderBlock({ kind: "unsupported", reason: "web-locks-missing" }, { podWindow: true });
  await disconnect(user);
  expect(session.leave).toHaveBeenCalledTimes(1);
});

it.each([
  ["a placeholder client", "not-configured", /not set up in this build/],
  ["an invalid config", "invalid", /set up incorrectly/],
] as const)("disables Connect for %s", (_name, config, text) => {
  renderBlock({ kind: "disconnected" }, { config });
  for (const button of screen.getAllByRole("button")) expect((button as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByText(text)).toBeTruthy();
});

it("shows the issuer being confirmed in the app's dialog and offers no buttons", () => {
  renderBlock({ kind: "connecting", issuer: "https://login.example" });
  expect(screen.getByRole("status").textContent).toContain("https://login.example");
  expect(screen.queryByRole("button")).toBeNull();
});

it("lets the person cancel the wait for the browser", async () => {
  const user = userEvent.setup();
  const { session } = renderBlock({ kind: "signing-in", issuer: "https://login.example" }, { podWindow: true });
  await user.click(screen.getByRole("button", { name: "Cancel sign-in" }));
  expect(session.cancel).toHaveBeenCalledTimes(1);
  expect(session.leave).not.toHaveBeenCalled();
});

it("says the sign-in was cancelled as soon as the session leaves the wait, and offers signing in again", () => {
  const fake = renderBlock({ kind: "signing-in", issuer: "https://login.example", provider: "https://login.example" }, { podWindow: true, canSignInAgain: true });
  expect(screen.getByRole("status").textContent).toMatch(/in your browser/);
  fake.set({ kind: "disconnected", outcome: "cancelled" });
  const status = screen.getByRole("status").textContent ?? "";
  expect(status).toMatch(/Sign-in cancelled/);
  expect(status).not.toMatch(/browser/);
  expect(screen.queryByRole("button", { name: "Cancel sign-in" })).toBeNull();
  expect(screen.getByRole("button", { name: "Sign in again" })).toBeTruthy();
  // Nothing in it reads as a fault of the person's.
  expect(screen.queryByRole("alert")).toBeNull();
});

it("speaks of the browser page only when the cancelled attempt had opened one (delta review 7)", () => {
  const fake = renderBlock({ kind: "confirm-provider", provider: "https://login.example" }, { podWindow: true });
  fake.set({ kind: "disconnected", outcome: "cancelled" });
  const before = screen.getByRole("status").textContent ?? "";
  expect(before).toMatch(/Sign-in cancelled\./);
  expect(before).not.toMatch(/browser|sign-in page/);
  fake.set({ kind: "disconnected", outcome: "cancelled", browserOpened: true });
  expect(screen.getByRole("status").textContent).toMatch(/close the sign-in page/);
});

it("shows who is connected, and disconnects only after a question that takes focus", async () => {
  const user = userEvent.setup();
  const fake = renderBlock({ kind: "connected", webId: WEBID }, { podWindow: true });
  expect(screen.getByRole("status").textContent).toContain("Connected to pod.example");
  expect(screen.getByTestId("pod-webid").textContent).toBe(WEBID);
  await user.click(screen.getByRole("button", { name: "Disconnect" }));
  expect(fake.session.leave).not.toHaveBeenCalled();
  const question = screen.getByRole("alertdialog");
  expect(document.activeElement).toBe(question);
  expect(question.textContent).toMatch(/reloads, so save your work first/);
  await user.click(within(question).getByRole("button", { name: "Cancel" }));
  expect(fake.session.leave).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Disconnect" }));
  await disconnect(user);
  expect(fake.session.leave).toHaveBeenCalledTimes(1);
});

it.each([
  ["a restore failure", { kind: "error", error: "restore-failed" }],
  ["a wipe failure", { kind: "error", error: "wipe-failed" }],
  ["a refused window", { kind: "error", error: "policy-not-applied" }],
  ["nothing connected", { kind: "disconnected" }],
] as const)("offers Disconnect in a pod window after %s", async (_name, state) => {
  const user = userEvent.setup();
  const fake = renderBlock(state as PodSessionState, { podWindow: true });
  expect(screen.queryByRole("textbox")).toBeNull();
  if (state.kind === "error") {
    expect(screen.getByRole("alert").textContent).toBe(ERROR_TEXT[state.error as PodSessionErrorKind]);
  }
  await disconnect(user);
  expect(fake.session.leave).toHaveBeenCalledTimes(1);
});

it("says a disconnect is in progress and offers nothing to press", () => {
  renderBlock({ kind: "leaving", step: "clearing" }, { podWindow: true });
  expect(screen.getByRole("status").textContent).toMatch(/removing your sign-in/);
  expect(screen.queryByRole("button")).toBeNull();
});

it("shows the confirmation after the window came back, in text, without hunting", () => {
  renderBlock({ kind: "disconnected", outcome: "disconnected" });
  expect(screen.getByRole("status").textContent).toMatch(/^Disconnected\. Everything in your pod is still there.*sign-in was removed/);
});

it("says plainly when the provider could not be told, and still offers connecting", async () => {
  const user = userEvent.setup();
  renderBlock({ kind: "signed-out-locally" });
  expect(screen.getByRole("status").textContent).toMatch(/could not be told/);
  await havePod(user);
  expect(screen.getByRole("button", { name: "Connect" })).toBeTruthy();
});

it("names the button to press after a Cancel in the app's own question", () => {
  renderBlock({ kind: "disconnected", outcome: "declined" });
  expect(screen.getByRole("status").textContent).toMatch(/^Not connected\. Press Connect/);
  cleanup();
  renderBlock({ kind: "disconnected", outcome: "declined" }, { podWindow: true, canSignInAgain: true });
  expect(screen.getByRole("status").textContent).toMatch(/Press Sign in again/);
  expect(screen.getByRole("button", { name: "Sign in again" })).toBeTruthy();
});

// The restarted window is an ordinary one: it said "Press Connect" and had no Connect button.
it("keeps the address of a question that was declined, with the Connect button the sentence names", async () => {
  const user = userEvent.setup();
  const { session } = renderBlock({ kind: "disconnected", outcome: "declined" }, { tried: "https://right.example" });
  expect(screen.getByRole("status").textContent).toMatch(/Press Connect/);
  expect((screen.getByLabelText(ADDRESS) as HTMLInputElement).value).toBe("right.example");
  await user.click(screen.getByRole("button", { name: "Connect" }));
  expect(session.connect).toHaveBeenCalledWith("right.example");
});

it("goes on from the service a new person chose when its question was declined", async () => {
  const user = userEvent.setup();
  const options: FakeOptions = {};
  const fake = renderBlock({ kind: "disconnected" }, options);
  await user.click(screen.getByRole("button", { name: "I need a pod" }));
  await user.click(screen.getAllByRole("button", { name: /^Sign up at/ })[0]);
  await user.click(await screen.findByRole("button", { name: /^Connect to/ }));
  const [service] = vi.mocked(fake.session.connect).mock.calls[0] as unknown as [string];
  options.tried = service;
  fake.set({ kind: "connecting", issuer: service });
  fake.set({ kind: "disconnected", outcome: "declined" });
  expect(service.endsWith((screen.getByLabelText(ADDRESS) as HTMLInputElement).value)).toBe(true);
  expect(screen.getByRole("button", { name: "Connect" })).toBeTruthy();
});

it("starts the session once when mounted", () => {
  const { session } = renderBlock({ kind: "disconnected" });
  expect(session.start).toHaveBeenCalledTimes(1);
});

it("offers only finishing the disconnect in a finishing window", async () => {
  const user = userEvent.setup();
  const { session } = renderBlock({ kind: "error", error: "wipe-failed" }, { finishing: true });
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.queryByRole("button", { name: "Connect" })).toBeNull();
  expect(screen.queryByTestId("pod-how")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Finish disconnecting" }));
  expect(session.leave).toHaveBeenCalledTimes(1);
});

function renderWithMirror(summary: MirrorSummary, overrides: Partial<PodMirrorView> = {}, state: PodSessionState = { kind: "connected", webId: WEBID }) {
  const view: PodMirrorView = {
    stateOf: () => undefined,
    summary: () => summary,
    subscribe: () => () => undefined,
    retry: async () => undefined,
    retryAllFailed: vi.fn(async () => 1),
    recheckExposure: vi.fn(),
    confirmPrivate: vi.fn(async () => true),
    forgetAccount: vi.fn(async () => undefined),
    removeGoneFromPod: vi.fn(async () => 2),
    import: {
      estimate: vi.fn(async () => ({ total: 120 })),
      start: vi.fn(async () => true),
      pause: vi.fn(async () => undefined),
      resume: vi.fn(async () => true),
      cancel: vi.fn(async () => undefined),
    },
    ...overrides,
  };
  const fake = fakeSession(state);
  render(
    <PodSessionProvider session={fake.session} startNow={false}>
      <PodMirrorViewProvider view={view}>
        <PodAccountBlock />
      </PodMirrorViewProvider>
    </PodSessionProvider>,
  );
  return view;
}

/** As `renderWithMirror`, with a summary that can change while Settings stays open. */
function renderWithSummary(first: MirrorSummary) {
  let summary = first;
  const listeners = new Set<() => void>();
  renderWithMirror(first, {
    summary: () => summary,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  });
  return {
    rerender(next: MirrorSummary) {
      summary = next;
      act(() => listeners.forEach((l) => l()));
    },
  };
}

const SUMMARY: MirrorSummary = { version: 1, running: true, paused: null, exposureTarget: null, counts: { saved: 4, pending: 2, failed: 1, skipped: 3, removing: 0, updating: 0, updateFailed: 0, updateNotCopied: 0 }, goneFromArtcraft: 0, mediaHostBlocked: false, import: { state: "idle", pausedBy: null, walked: 0, total: null, queued: 0, saved: 0, skipped: 0, failed: 0, pending: 0, startedAt: null, finishedAt: null } };
const NONE: MirrorSummary["counts"] = { saved: 0, pending: 0, failed: 0, skipped: 0, removing: 0, updating: 0, updateFailed: 0, updateNotCopied: 0 };
const POD_LIBRARY = "https://pod.example/alice/creative-assets/";

it.each<[string, Partial<MirrorSummary["counts"]>, Partial<MirrorSummary["import"]>, string]>([
  ["nothing yet", { saved: 0 }, {}, "New work is copied to your pod."],
  ["new work saved", { saved: 4 }, {}, "4 items saved to your pod. New work is copied too."],
  ["the whole library saved", { saved: 128 }, { state: "done" }, "Your library is in your pod: 128 items."],
  // Never the whole library when something was left out or could not be copied.
  ["all but one that is not copied", { saved: 128, skipped: 1 }, { state: "done" }, "128 items saved to your pod. New work is copied too."],
  ["some still waiting", { saved: 3, pending: 125 }, {}, "Saving to your pod: 3 of 128 done"],
  ["the library being copied", { saved: 20, pending: 8 }, { state: "running", walked: 30, total: 120, pending: 8 }, "Copying your library: 22 of 120 done"],
  ["one failed", { saved: 4, failed: 1 }, {}, "1 item couldn't be saved or removed."],
  ["changes on their way", { saved: 4, updating: 1, removing: 1 }, {}, "Updating 2 items in your pod…"],
])("says in one line how saving is going: %s", (_name, counts, run, expected) => {
  renderWithMirror({ ...SUMMARY, counts: { ...NONE, ...counts }, import: { ...SUMMARY.import, ...run } });
  expect(copyLine()).toBe(expected);
});

it("says what was left out, quietly", () => {
  renderWithMirror(SUMMARY);
  expect(screen.getByTestId("pod-mirror-status").textContent).toMatch(/3 items were not copied/);
});

it("does not count project files among the items that were left out", () => {
  renderWithMirror({ ...SUMMARY, counts: { ...NONE, saved: 4, skipped: 2, projects: 2 }, import: { ...SUMMARY.import, state: "done" } });
  expect(copyLine()).toBe("Your library is in your pod: 4 items.");
  expect(screen.getByTestId("pod-mirror-status").textContent).not.toMatch(/not copied/);
});

it("says that 3D scenes are not saved when their copier could not start", () => {
  renderWithMirror(SUMMARY, { scenes: "failed" });
  expect(screen.getByTestId("pod-scene-status").textContent).toMatch(/not being saved to your pod/);
});

it("announces what needs attention, not a count that ticks", () => {
  const live = () => within(screen.getByTestId("pod-mirror-status")).getAllByRole("status")[0];
  renderWithMirror(SUMMARY);
  expect(live().textContent).toMatch(/1 item couldn't be saved or removed/);
  cleanup();
  renderWithMirror({ ...SUMMARY, counts: { ...NONE, saved: 4, pending: 2 } });
  expect(live().textContent).toBe("");
});

it("retries every failed item from one button", async () => {
  const user = userEvent.setup();
  const view = renderWithMirror(SUMMARY);
  await user.click(screen.getByRole("button", { name: "Retry" }));
  expect(view.retryAllFailed).toHaveBeenCalledTimes(1);
});

it("offers no retry-all when nothing failed", () => {
  renderWithMirror({ ...SUMMARY, counts: { ...SUMMARY.counts, failed: 0 } });
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
});

it("announces a change that is being saved, or that could not be, and offers the retry for the latter only", async () => {
  const user = userEvent.setup();
  const first = renderWithMirror({ ...SUMMARY, counts: { ...SUMMARY.counts, failed: 0, updating: 1 } });
  const live = () => within(screen.getByTestId("pod-mirror-status")).getAllByRole("status")[0];
  expect(copyLine()).toBe("Saving to your pod: 4 of 6 done");
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  cleanup();
  const second = renderWithMirror({ ...SUMMARY, counts: { ...SUMMARY.counts, failed: 0, updateFailed: 2 } });
  expect(live().textContent).toMatch(/2 changes couldn't be saved/);
  await user.click(screen.getByRole("button", { name: "Retry" }));
  expect(second.retryAllFailed).toHaveBeenCalledTimes(1);
  cleanup();
  renderWithMirror({ ...SUMMARY, counts: { ...SUMMARY.counts, failed: 0, updateNotCopied: 1 } });
  expect(screen.getByTestId("pod-mirror-status").textContent).toMatch(/1 change was not copied/);
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
});

it("says why copying is paused when the pod library is readable by others, and checks again on request", async () => {
  const user = userEvent.setup();
  const view = renderWithMirror({ ...SUMMARY, paused: "exposed", exposureTarget: POD_LIBRARY });
  expect(screen.getByTestId("pod-copy-line").textContent).toMatch(/Other people may be able to see the folder/);
  expect(screen.queryByRole("button", { name: "Only I can see it" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Check again" }));
  expect(view.recheckExposure).toHaveBeenCalledTimes(1);
});

it("names what could not be verified and lets the person confirm the container is private", async () => {
  const user = userEvent.setup();
  const view = renderWithMirror({ ...SUMMARY, paused: "exposure-unknown", exposureTarget: POD_LIBRARY });
  expect(screen.getByTestId("pod-folder").textContent).toContain(POD_LIBRARY);
  await user.click(screen.getByRole("button", { name: "Only I can see it" }));
  expect(view.confirmPrivate).toHaveBeenCalledTimes(1);
  expect(view.recheckExposure).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Check again" })).toBeTruthy();
});

it("says copying is unavailable when the local record cannot be opened", () => {
  renderWithMirror(SUMMARY, { unavailable: true });
  expect(screen.getByTestId("pod-mirror-status").textContent).toMatch(/could not be opened/);
  expect(screen.queryByRole("button", { name: "Forget this account" })).toBeNull();
});
it("says the copying code could not be loaded, not that the record could not be opened, when loading failed", () => {
  renderWithMirror(SUMMARY, { unavailable: true, unavailableReason: "load" });
  const text = screen.getByTestId("pod-mirror-status").textContent;
  expect(text).toMatch(/could not be loaded/);
  expect(text).not.toMatch(/record/);
  // A chunk that fails to load is not shown as a fault of this version (review F4).
  expect(text).not.toMatch(/version/);
});
it("does not promise that reopening helps when copying failed while starting (review F4)", () => {
  renderWithMirror(SUMMARY, { unavailable: true, unavailableReason: "start" });
  const text = screen.getByTestId("pod-mirror-status").textContent;
  expect(text).toMatch(/could not start/);
  expect(text).not.toMatch(/try again/i);
  expect(text).toMatch(/ArtCraft library/);
});


it("keeps Forget this account under Advanced, and forgets only after a confirmation", async () => {
  const user = userEvent.setup();
  const { forgetAccount: forget } = renderWithMirror(SUMMARY);
  const advanced = screen.getByText("Advanced").closest("details");
  expect(advanced?.open).toBe(false);
  await user.click(screen.getByText("Advanced"));
  const ask = () => within(advanced as HTMLElement).getByRole("button", { name: "Forget this account" });
  await user.click(ask());
  expect(forget).not.toHaveBeenCalled();
  const question = () => screen.getByRole("alertdialog", { name: "Confirm forgetting this account" });
  expect(question().textContent).toMatch(/Nothing in your pod is deleted/);
  expect(question().textContent).toMatch(/will no longer remove its pod copy/);
  await user.click(within(question()).getByRole("button", { name: "Cancel" }));
  expect(forget).not.toHaveBeenCalled();
  await user.click(ask());
  await user.click(within(question()).getByRole("button", { name: "Forget" }));
  expect(forget).toHaveBeenCalledTimes(1);
});

const RUNNING = { ...SUMMARY.import, state: "running" as const, walked: 30, total: 120, queued: 30, saved: 20, pending: 8, failed: 1, skipped: 1 };

it("says what copying the existing library will do before it starts, and starts only on a second click", async () => {
  const user = userEvent.setup();
  const view = renderWithMirror(SUMMARY);
  await user.click(screen.getByRole("button", { name: "Copy my library" }));
  const disclosure = await screen.findByTestId("pod-import-disclosure");
  expect(disclosure.textContent).toMatch(/the 120 items in your ArtCraft library/);
  expect(disclosure.textContent).toMatch(/take a while/);
  expect(disclosure.textContent).toMatch(/your pod's storage/);
  expect(disclosure.textContent).toMatch(/pause or stop/);
  expect(disclosure.textContent).toMatch(/Everything stays in ArtCraft/);
  expect(view.import?.start).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Start copying" }));
  expect(view.import?.start).toHaveBeenCalledWith(120);
});

// "Copy my library to my pod" in the empty library led to a second button saying the same.
it("begins at the question when the person has just asked for it in the library, and only that once", async () => {
  const user = userEvent.setup();
  openPodSettingsToCopyLibrary();
  const view = renderWithMirror(SUMMARY);
  expect((await screen.findByTestId("pod-import-disclosure")).textContent).toMatch(/the 120 items/);
  expect(document.activeElement).toBe(screen.getByRole("alertdialog"));
  expect(view.import?.start).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Not now" }));
  expect(screen.getByRole("button", { name: "Copy my library" })).toBeTruthy();
  cleanup();
  openPodSettings();
  renderWithMirror(SUMMARY);
  expect(screen.queryByTestId("pod-import-disclosure")).toBeNull();
});

it("does not begin at the question in a Settings opened later for something else", () => {
  const now = vi.spyOn(Date, "now");
  openPodSettingsToCopyLibrary();
  now.mockReturnValue(Date.now() + 60_000);
  renderWithMirror(SUMMARY);
  expect(screen.queryByTestId("pod-import-disclosure")).toBeNull();
  now.mockRestore();
});

it("names the whole library when the number is not known, and Not now starts nothing", async () => {
  const user = userEvent.setup();
  const view = renderWithMirror(SUMMARY, { import: { ...renderlessControls(), estimate: async () => ({ total: null }) } });
  await user.click(screen.getByRole("button", { name: "Copy my library" }));
  expect((await screen.findByTestId("pod-import-disclosure")).textContent).toMatch(/everything in your ArtCraft library/);
  await user.click(screen.getByRole("button", { name: "Not now" }));
  expect(view.import?.start).not.toHaveBeenCalled();
  expect(screen.queryByTestId("pod-import-disclosure")).toBeNull();
});

it("shows a determinate bar with an accessible name while copying, and pauses or stops from separate buttons", async () => {
  const user = userEvent.setup();
  const view = renderWithMirror({ ...SUMMARY, counts: { ...NONE, saved: 20, pending: 8 }, import: RUNNING });
  // Opening Settings during a copy does not move focus.
  expect(document.activeElement).toBe(document.body);
  const bar = screen.getByRole("progressbar", { name: "Saving to your pod" });
  expect(bar.getAttribute("max")).toBe("120");
  // Looked at 30, of which 8 still wait: 22 are settled.
  expect(bar.getAttribute("value")).toBe("22");
  await user.click(screen.getByRole("button", { name: "Pause" }));
  expect(view.import?.pause).toHaveBeenCalledTimes(1);
  await user.click(screen.getByRole("button", { name: "Stop copying" }));
  expect(view.import?.cancel).toHaveBeenCalledTimes(1);
});

it("keeps the counts out of the live region and shows no bar value when the total is unknown", () => {
  renderWithMirror({ ...SUMMARY, import: { ...RUNNING, total: null } });
  expect(screen.getByRole("progressbar", { name: "Saving to your pod" }).hasAttribute("value")).toBe(false);
  expect(screen.getByTestId("pod-import-state").textContent).not.toMatch(/\d/);
});

it("explains a pause for lack of pod space and offers resume", async () => {
  const user = userEvent.setup();
  const view = renderWithMirror({ ...SUMMARY, import: { ...RUNNING, state: "paused", pausedBy: "quota" } });
  expect(copyLine()).toMatch(/pod is full/);
  await user.click(screen.getByRole("button", { name: "Resume" }));
  expect(view.import?.resume).toHaveBeenCalledTimes(1);
});

it("offers the copy as the main action until it is done, then only under Advanced", () => {
  renderWithMirror({ ...SUMMARY, import: { ...RUNNING, state: "cancelled" } });
  expect(screen.getByTestId("pod-import-state").textContent).toMatch(/already copied stay in your pod/);
  expect(within(screen.getByTestId("pod-import")).getByRole("button", { name: "Copy my library" })).toBeTruthy();
  cleanup();
  renderWithMirror({ ...SUMMARY, import: { ...RUNNING, state: "done" } });
  expect(within(screen.getByTestId("pod-import")).queryByRole("button")).toBeNull();
  expect(screen.getByTestId("pod-import-state").textContent).toBe("");
  // Closed, so not among what can be reached until Advanced is opened.
  expect(screen.getByRole("button", { name: "Copy my library again", hidden: true }).closest("details")?.open).toBe(false);
});

it.each<[string, Partial<MirrorSummary["import"]>, RegExp]>([
  ["everything was copied", { queued: 7, saved: 7 }, /^Finished copying your library\.$/],
  ["some could not be", { queued: 7, saved: 6, failed: 1 }, /^Finished, but 1 item is still only in ArtCraft\.$/],
  // The live copy's own items may still wait, so this does not say everything is saved (webview R9-2, I7; delta review 9).
  ["nothing was left to queue", { queued: 0 }, /^Finished\. Every item was already copied or on its way\.$/],
])("says how a copy the person watched ended: %s", (_name, run, expected) => {
  const { rerender } = renderWithSummary({ ...SUMMARY, import: RUNNING });
  rerender({ ...SUMMARY, import: { ...SUMMARY.import, state: "done", walked: 7, total: 7, ...run } });
  expect(screen.getByTestId("pod-import-state").textContent).toMatch(expected);
});


function renderlessControls() {
  return { estimate: vi.fn(), start: vi.fn(async () => true), pause: vi.fn(), resume: vi.fn(), cancel: vi.fn() };
}

it("says items gone from ArtCraft are still in the pod, and removes them only after a confirmed choice", async () => {
  const user = userEvent.setup();
  const view = renderWithMirror({ ...SUMMARY, goneFromArtcraft: 2 });
  expect(screen.getByTestId("pod-gone").textContent).toMatch(/2 items are no longer in ArtCraft but still in your pod/);
  const trigger = screen.getByRole("button", { name: "Remove from my pod" });
  await user.click(trigger);
  expect(view.removeGoneFromPod).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(screen.getByRole("alertdialog"));
  await user.click(screen.getByRole("button", { name: "Keep them" }));
  expect(view.removeGoneFromPod).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Remove from my pod" }));
  await user.click(screen.getByRole("button", { name: "Remove from my pod" }));
  await user.click(screen.getByRole("button", { name: "Remove 2 copies" }));
  expect(view.removeGoneFromPod).toHaveBeenCalledTimes(1);
});

it("does not claim to delete files ArtCraft may not have made", async () => {
  const user = userEvent.setup();
  renderWithMirror({ ...SUMMARY, goneFromArtcraft: 3, goneButKept: 1 });
  await user.click(screen.getByRole("button", { name: "Remove from my pod" }));
  expect(screen.getByRole("alertdialog").textContent).toMatch(/deletes 2 copies from your pod.*One file may have been on your pod before ArtCraft, so it stays there/);
  expect(screen.getByRole("button", { name: "Remove 2 copies" })).toBeTruthy();
  cleanup();
  const view = renderWithMirror({ ...SUMMARY, goneFromArtcraft: 2, goneButKept: 2 });
  expect(screen.getByTestId("pod-gone").textContent).toMatch(/2 files may have been on your pod before ArtCraft, so they stay there/);
  expect(screen.queryByRole("button", { name: "Remove from my pod" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Got it" }));
  expect(view.removeGoneFromPod).toHaveBeenCalledTimes(1);
});

it("shows nothing about gone items when there are none", () => {
  renderWithMirror(SUMMARY);
  expect(screen.queryByTestId("pod-gone")).toBeNull();
});

it("says so when ArtCraft's media host cannot be reached", () => {
  renderWithMirror({ ...SUMMARY, mediaHostBlocked: true });
  expect(copyLine()).toMatch(/media files cannot be reached.*keeps trying/);
});

it("explains a pod where a new folder would be open to others or cannot be checked, offers only Check again, and never offers to confirm it", async () => {
  const user = userEvent.setup();
  const view = renderWithMirror({ ...SUMMARY, paused: "storage-unsafe", exposureTarget: "https://pod.example/alice/" });
  expect(screen.getByTestId("pod-copy-line").textContent).toMatch(/A new folder in your pod would be open to other people, or ArtCraft could not check/);
  expect(screen.queryByRole("button", { name: "Only I can see it" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Check again" }));
  expect(view.recheckExposure).toHaveBeenCalledTimes(1);
});

it("says the pod could not be read as the person, not that it is public, when its requests were refused, and offers Check again", async () => {
  const user = userEvent.setup();
  const view = renderWithMirror({ ...SUMMARY, paused: "storage-refused", exposureTarget: "https://pod.example/" });
  const text = screen.getByTestId("pod-copy-line").textContent ?? "";
  expect(text).toMatch(/did not accept your sign-in/);
  expect(text).not.toMatch(/Other people/);
  expect(screen.queryByRole("button", { name: "Only I can see it" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Check again" }));
  expect(view.recheckExposure).toHaveBeenCalledTimes(1);
});

it.each<[string, PodMirrorView | null | undefined]>([
  ["with a mirror", undefined],
  ["with no mirror running", null],
])("says once that nothing is saved and why when no storage was found for the WebID, and offers no Check again, %s", (_name, view) => {
  const state: PodSessionState = { kind: "connected", webId: WEBID, storageUnknown: "no-storage-declared" };
  if (view === undefined) renderWithMirror({ ...SUMMARY, paused: "store-unavailable", exposureTarget: "https://pod.example/" }, {}, state);
  else {
    render(
      <PodSessionProvider session={fakeSession(state).session} startNow={false}>
        <PodMirrorViewProvider view={null}>
          <PodAccountBlock />
        </PodMirrorViewProvider>
      </PodSessionProvider>,
    );
  }
  expect(screen.getByTestId("pod-storage-unknown").textContent).toBe(STORAGE_UNKNOWN_TEXT["no-storage-declared"]);
  expect(screen.getByTestId("pod-storage-unknown").textContent).toMatch(/nothing is being copied.*Ask the people who run your pod.*reopen ArtCraft/);
  // The mirror's own words ("waiting for your pod") would mislead, and checking again cannot help.
  expect(screen.queryByTestId("pod-mirror-status")).toBeNull();
  expect(screen.queryByRole("button", { name: "Check again" })).toBeNull();
});

it("says a pod address a background read needed is waiting, and asks the app only when Allow is clicked", async () => {
  const user = userEvent.setup();
  const { session } = renderBlock({ kind: "connected", webId: WEBID, approval: { origin: "https://files.example", readers: ["gallery"] } });
  const text = screen.getByTestId("pod-origin-approval").textContent ?? "";
  expect(text).toContain("https://files.example");
  expect(text).toMatch(/ArtCraft has not contacted it/);
  // It sits in the live status region, so the person hears it appear.
  expect(within(screen.getAllByRole("status")[0]).getByTestId("pod-origin-approval")).toBeTruthy();
  expect(session.allowBlockedOrigin).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Allow https://files.example" }));
  expect(session.allowBlockedOrigin).toHaveBeenCalledTimes(1);
});

it("keeps Allow marked disabled while the dialog is open, removes it after a final answer, and says what came of it", () => {
  const fake = renderBlock({ kind: "connected", webId: WEBID, approval: { origin: "https://files.example", readers: ["gallery"], answer: "asking" } });
  expect(screen.getByRole("button", { name: "Allow https://files.example" }).getAttribute("aria-disabled")).toBe("true");
  fake.set({ kind: "connected", webId: WEBID, approval: { origin: "https://files.example", readers: ["gallery"], answer: "declined" } });
  expect(screen.queryByRole("button", { name: /^Allow/ })).toBeNull();
  expect(screen.getByTestId("pod-origin-approval").textContent).toMatch(/did not allow/);
  fake.set({ kind: "connected", webId: WEBID, approval: { origin: "https://files.example", readers: ["gallery"], answer: "too-fast" } });
  expect(screen.getByRole("button", { name: "Allow https://files.example" }).hasAttribute("aria-disabled")).toBe(false);
  expect(screen.getByTestId("pod-origin-approval").textContent).toMatch(/Press Allow again/);
});

const APPROVAL = { origin: "https://files.example", readers: ["gallery"] as const };

/** A pod window whose Allow press sets `asking` at once, as the real session does before the dialog opens. */
function renderAsking() {
  const fake = renderBlock({ kind: "connected", webId: WEBID, approval: APPROVAL }, { podWindow: true });
  fake.session.allowBlockedOrigin.mockImplementation(async () => {
    fake.set({ kind: "connected", webId: WEBID, approval: { ...APPROVAL, answer: "asking" } });
  });
  return fake;
}

it("keeps focus on Allow while the dialog is being opened", async () => {
  const user = userEvent.setup();
  renderAsking();
  const allow = screen.getByRole("button", { name: "Allow https://files.example" });
  allow.focus();
  await user.keyboard("{Enter}");
  expect(screen.getByRole("button", { name: "Allow https://files.example" })).toBe(allow);
  expect(allow.getAttribute("aria-disabled")).toBe("true");
  expect(document.activeElement).toBe(allow);
});

it("does nothing on a second Enter while the dialog is being opened", async () => {
  const user = userEvent.setup();
  const fake = renderAsking();
  screen.getByRole("button", { name: "Allow https://files.example" }).focus();
  await user.keyboard("{Enter}");
  await user.keyboard("{Enter}");
  expect(fake.session.allowBlockedOrigin).toHaveBeenCalledTimes(1);
  expect(fake.session.leave).not.toHaveBeenCalled();
});

it.each(["declined", "limit"] as const)("moves focus from Allow to the answer in the status region, not to Disconnect, when it is %s", async (answer) => {
  const user = userEvent.setup();
  const fake = renderAsking();
  screen.getByRole("button", { name: "Allow https://files.example" }).focus();
  await user.keyboard("{Enter}");
  fake.set({ kind: "connected", webId: WEBID, approval: { ...APPROVAL, answer } });
  expect(screen.queryByRole("button", { name: /^Allow/ })).toBeNull();
  const text = screen.getByTestId("pod-origin-approval");
  expect(document.activeElement).toBe(text);
  expect(within(screen.getAllByRole("status")[0]).getByTestId("pod-origin-approval")).toBe(text);
  expect(document.activeElement).not.toBe(screen.getByRole("button", { name: "Disconnect" }));
});

it.each([
  ["the page body", () => (document.activeElement as HTMLElement | null)?.blur()],
  ["Disconnect", () => screen.getByRole("button", { name: "Disconnect" }).focus()],
] as const)("leaves focus on %s when a final answer arrives from a background read", (_where, place) => {
  const fake = renderBlock({ kind: "connected", webId: WEBID, approval: APPROVAL }, { podWindow: true });
  place();
  const before = document.activeElement;
  fake.set({ kind: "connected", webId: WEBID, approval: { ...APPROVAL, answer: "limit" } });
  expect(screen.queryByRole("button", { name: /^Allow/ })).toBeNull();
  expect(document.activeElement).toBe(before);
});

it("says the copy waits for the address, in the gallery's words, only when the mirror's own read was refused", () => {
  const approval = { origin: "https://files.example", readers: ["mirror"] as const };
  renderWithMirror({ ...SUMMARY, paused: "store-unavailable" }, {}, { kind: "connected", webId: WEBID, approval });
  const paused = screen.getByTestId("pod-copy-line").textContent ?? "";
  expect(paused).toBe(originBlockedText(approval, "mirror"));
  expect(paused).not.toMatch(/waiting for your pod/i);
  cleanup();
  renderWithMirror({ ...SUMMARY, paused: "store-unavailable" }, {}, { kind: "connected", webId: WEBID, approval: { origin: "https://files.example", readers: ["gallery"] } });
  expect(screen.getByTestId("pod-copy-line").textContent).toMatch(/waiting for your pod/i);
});

it("moves focus into the import confirmation, back to its button on Not now, and to the status line once copying starts", async () => {
  const user = userEvent.setup();
  const summary = renderWithSummary(SUMMARY);
  await user.click(screen.getByRole("button", { name: "Copy my library" }));
  expect(document.activeElement).toBe(screen.getByRole("alertdialog"));
  await user.click(screen.getByRole("button", { name: "Not now" }));
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Copy my library" }));
  await user.click(screen.getByRole("button", { name: "Copy my library" }));
  await user.click(screen.getByRole("button", { name: "Start copying" }));
  (document.activeElement as HTMLElement).blur();
  summary.rerender({ ...SUMMARY, import: RUNNING });
  expect(document.activeElement).toBe(screen.getByTestId("pod-import-state"));
});

it("accepts a WebID as well as a provider address, and passes what was typed", async () => {
  const user = userEvent.setup();
  const { session } = renderBlock({ kind: "disconnected" });
  await havePod(user);
  await user.type(screen.getByRole("textbox", { name: ADDRESS }), `${WEBID}{Enter}`);
  expect(session.connect).toHaveBeenCalledWith(WEBID);
});

it("shows the profile and the provider it names apart, and opens the browser only on a click that names the provider", async () => {
  const user = userEvent.setup();
  const { session } = renderBlock(
    { kind: "confirm-provider", provider: "https://login-example.net", webId: WEBID },
    { podWindow: true },
  );
  expect(document.body.textContent).toMatch(/Your profile is at pod.example\. You sign in at https:\/\/login-example.net\./);
  expect(screen.getByTestId("pod-provider").textContent).toBe("https://login-example.net");
  expect(document.body.textContent).toMatch(/Only continue if you recognise it/);
  expect(session.openBrowser).not.toHaveBeenCalled();
  const button = screen.getByRole("button", { name: "Sign in at https://login-example.net" });
  expect(document.activeElement).not.toBe(button);
  await user.click(button);
  expect(session.openBrowser).toHaveBeenCalledTimes(1);
  await user.click(screen.getByRole("button", { name: "Cancel sign-in" }));
  expect(session.cancel).toHaveBeenCalledTimes(1);
});

it("names the provider alone when a provider address was typed", () => {
  renderBlock({ kind: "confirm-provider", provider: "https://login.example" }, { podWindow: true });
  expect(document.body.textContent).toMatch(/You sign in at https:\/\/login.example\./);
  expect(document.body.textContent).not.toMatch(/Your profile is at/);
});

it("never says it is signing in at an address before the browser is open", () => {
  renderBlock({ kind: "signing-in", issuer: "https://pod.example" }, { podWindow: true });
  expect(screen.getByRole("status").textContent).toBe("Getting ready to sign in…");
  cleanup();
  renderBlock({ kind: "signing-in", issuer: "https://pod.example", provider: "https://login-example.net" }, { podWindow: true });
  expect(screen.getByRole("status").textContent).toBe("Sign in at https://login-example.net in your browser, then come back here.");
});

it("explains a provider the profile named, says where the person will be asked to sign in, and only asks on a click", async () => {
  const user = userEvent.setup();
  const { session } = renderBlock(
    { kind: "needs-approval", origin: "https://login-example.net", phase: "sign-in", purpose: "sign-in", webId: WEBID },
    { podWindow: true },
  );
  const text = document.body.textContent ?? "";
  expect(text).toMatch(/Your profile at pod.example says you sign in at https:\/\/login-example.net\./);
  expect(text).toMatch(/ArtCraft has not contacted it/);
  expect(text).toMatch(/Only allow it if you recognise it/);
  expect(session.approveOrigin).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Allow https://login-example.net" }));
  expect(session.approveOrigin).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("button", { name: "Disconnect" })).toBeTruthy();
});

it("says the identity document host is ArtCraft's own, so the person is not told to refuse it", () => {
  renderBlock({ kind: "needs-approval", origin: "https://artcraft.example", phase: "sign-in", purpose: "app-identity" }, { podWindow: true });
  const text = document.body.textContent ?? "";
  expect(text).toMatch(/ArtCraft's own address/);
  expect(text).toMatch(/Allowing it is normal/);
  expect(text).not.toMatch(/Only allow/);
  expect(screen.getByRole("button", { name: "Allow https://artcraft.example" })).toBeTruthy();
});

it("says a profile is read from an address, with a caution to allow only the profile's own address", () => {
  renderBlock({ kind: "needs-approval", origin: "https://id.example", phase: "sign-in", purpose: "profile" }, { podWindow: true });
  expect(document.body.textContent).toMatch(/Your profile is at https:\/\/id.example/);
  expect(document.body.textContent).toMatch(/Only allow it if you recognise it/);
});

it("says a reconnect needs an address and that ArtCraft reloads, and asks only on a press", () => {
  renderBlock({ kind: "needs-approval", origin: "https://pod.example", phase: "restore", purpose: "storage" }, { podWindow: true });
  expect(document.body.textContent).toMatch(/Your pod is at https:\/\/pod.example\. ArtCraft has not contacted it.*will reload/);
  expect(screen.getByRole("button", { name: "Allow https://pod.example" })).toBeTruthy();
});

it.each([
  ["too-fast", /came too quickly to count\. Press Allow again/],
  ["busy", /waits a little before it asks again\. Press Allow/],
] as const)("tells the person what to do after a %s answer, and Allow is still there", async (wait, expected) => {
  const user = userEvent.setup();
  const { session } = renderBlock(
    { kind: "needs-approval", origin: "https://login-example.net", phase: "sign-in", purpose: "sign-in", webId: WEBID, wait },
    { podWindow: true },
  );
  expect(document.body.textContent).toMatch(expected);
  await user.click(screen.getByRole("button", { name: "Allow https://login-example.net" }));
  expect(session.approveOrigin).toHaveBeenCalledTimes(1);
});

it.each(["origin-declined", "restore-failed"] as const)("offers Try again next to Leave for %s in a pod window", async (error) => {
  const user = userEvent.setup();
  const { session } = renderBlock({ kind: "error", error }, { podWindow: true });
  expect(screen.getByRole("alert").textContent).toBe(ERROR_TEXT[error]);
  await user.click(screen.getByRole("button", { name: "Try again" }));
  expect(session.retry).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("button", { name: "Disconnect" })).toBeTruthy();
});

it.each(["origin-limit", "invalid-response", "sign-in-failed", "approval-too-fast"] as const)("offers only Leave for %s in a pod window", (error) => {
  renderBlock({ kind: "error", error }, { podWindow: true });
  expect(screen.getByRole("alert").textContent).toBe(ERROR_TEXT[error]);
  expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
});

it.each([
  ["the gate ended the session", { kind: "error", error: "session-ended" }],
  ["there was nothing to restore", { kind: "disconnected" }],
] as const)("offers Sign in again in a pod window when %s, and only the click asks for it", async (_case, state) => {
  const user = userEvent.setup();
  const { session } = renderBlock(state, { podWindow: true, canSignInAgain: true });
  const button = screen.getByRole("button", { name: "Sign in again" });
  expect(document.activeElement).not.toBe(button);
  expect(session.signInAgain).not.toHaveBeenCalled();
  await user.click(button);
  expect(session.signInAgain).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("button", { name: "Disconnect" })).toBeTruthy();
});

it("offers no Sign in again where the session cannot", () => {
  renderBlock({ kind: "error", error: "origin-limit" }, { podWindow: true, canSignInAgain: false });
  expect(screen.queryByRole("button", { name: "Sign in again" })).toBeNull();
});

it("shows the missing-library notice when the pod check found the library missing, and Copy again calls copyAgain()", async () => {
  const user = userEvent.setup();
  const copyAgain = vi.fn(async () => 7);
  renderWithMirror({ ...SUMMARY, libraryMissing: { missing: 9, checked: 12 } }, { copyAgain });
  const notice = screen.getByTestId("pod-library-missing");
  expect(notice.textContent).toMatch(/9 of the 12 items/);
  expect(copyAgain).not.toHaveBeenCalled();
  await user.click(within(notice).getByRole("button", { name: "Copy again" }));
  expect(copyAgain).toHaveBeenCalledTimes(1);
});

it("shows no missing-library notice when the mirror does not report one", () => {
  renderWithMirror(SUMMARY, { copyAgain: vi.fn(async () => 0) });
  expect(screen.queryByTestId("pod-library-missing")).toBeNull();
});

it("offers nothing to press while the app's dialog about an address is open", () => {
  renderBlock({ kind: "needs-approval", origin: "https://login-example.net", phase: "sign-in", purpose: "sign-in", wait: "asking" }, { podWindow: true });
  expect(screen.getByRole("status").textContent).toMatch(/Answer ArtCraft's dialog/);
  expect(screen.queryByRole("button")).toBeNull();
});

it("keeps the typed address when the app could not ask yet", async () => {
  const fake = renderBlock({ kind: "disconnected" });
  await havePod(userEvent.setup());
  fireEvent.change(screen.getByLabelText(ADDRESS), { target: { value: "pod.example" } });
  act(() => fake.set({ kind: "connecting", issuer: "https://pod.example" }));
  expect(screen.queryByLabelText(ADDRESS)).toBeNull();
  act(() => fake.set({ kind: "error", error: "approval-wait" }));
  expect((screen.getByLabelText(ADDRESS) as HTMLInputElement).value).toBe("pod.example");
  expect(screen.getByRole("alert").textContent).toMatch(/Press Connect in a few seconds/);
});
