// @vitest-environment jsdom
// AUTHORED-BY Claude Opus 5.6
import type { MirrorSummary } from "@storyteller/pod-mirror";
import { type PodMirrorView, PodMirrorViewProvider } from "@storyteller/pod-mirror-ui";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { PodCopyStatus } from "./PodCopyStatus";

afterEach(cleanup);

const FOLDER = "https://pod.example/alice/creative-assets/";
const COUNTS: MirrorSummary["counts"] = { saved: 4, pending: 0, failed: 0, skipped: 0, removing: 0, updating: 0, updateFailed: 0, updateNotCopied: 0 };
const SUMMARY: MirrorSummary = {
  version: 1, running: true, paused: null, exposureTarget: null, counts: COUNTS, goneFromArtcraft: 0, mediaHostBlocked: false,
  import: { state: "idle", pausedBy: null, walked: 0, total: null, queued: 0, saved: 0, skipped: 0, failed: 0, pending: 0, startedAt: null, finishedAt: null },
};

function show(first: Partial<MirrorSummary>, overrides: Partial<PodMirrorView> = {}) {
  let summary: MirrorSummary = { ...SUMMARY, ...first };
  const listeners = new Set<() => void>();
  const view = {
    stateOf: () => undefined,
    summary: () => summary,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    retryAllFailed: vi.fn(async () => 0),
    recheckExposure: vi.fn(),
    confirmPrivate: vi.fn(async () => true),
    ...overrides,
  } as unknown as PodMirrorView;
  render(
    <PodMirrorViewProvider view={view}>
      <PodCopyStatus />
    </PodMirrorViewProvider>,
  );
  return {
    view,
    set(next: Partial<MirrorSummary>) {
      summary = { ...SUMMARY, ...next };
      act(() => listeners.forEach((l) => l()));
    },
  };
}
const line = () => screen.getByTestId("pod-copy-line").textContent;

it.each(["exposed", "exposure-unknown", "storage-unsafe"] as const)("names the folder, copies its address and says what to do when saving is paused for who can see it (%s)", async (paused) => {
  const user = userEvent.setup();
  show({ paused, exposureTarget: FOLDER });
  expect(line()).toMatch(/^Copying is paused\./);
  expect(screen.getByTestId("pod-folder").textContent).toContain(FOLDER);
  expect(screen.getByTestId("pod-pause-advice").textContent).toMatch(/your pod's website/);
  await user.click(screen.getByRole("button", { name: "Copy address" }));
  expect(await navigator.clipboard.readText()).toBe(FOLDER);
  expect(screen.getByText("Address copied.").getAttribute("role")).toBe("status");
});

it("says so when the address could not be copied", async () => {
  const user = userEvent.setup();
  vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("denied"));
  show({ paused: "exposed", exposureTarget: FOLDER });
  await user.click(screen.getByRole("button", { name: "Copy address" }));
  expect(screen.getByText(/could not copy it/)).toBeTruthy();
});

it("keeps Check again under the person's hand while the pod is asked, and then puts focus on how things are", async () => {
  const user = userEvent.setup();
  const { view, set } = show({ paused: "exposed", exposureTarget: FOLDER });
  await user.click(screen.getByRole("button", { name: "Check again" }));
  set({ paused: "store-unavailable" });
  const checking = screen.getByRole("button", { name: "Checking…" });
  expect(document.activeElement).toBe(checking);
  await user.click(checking);
  expect(view.recheckExposure).toHaveBeenCalledTimes(1);
  // Still open to others: the same button is there for the next try.
  set({ paused: "exposed", exposureTarget: FOLDER });
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Check again" }));
  await user.keyboard("{Enter}");
  set({ paused: "store-unavailable" });
  set({});
  expect(screen.queryByRole("button", { name: /^Check/ })).toBeNull();
  expect(document.activeElement).not.toBe(document.body);
  expect(document.activeElement?.getAttribute("role")).toBe("status");
});

it("says the pod is not answering, not that it is saving, and asks it again on a press", async () => {
  const user = userEvent.setup();
  const { view, set } = show({ podTrouble: "silent", counts: { ...COUNTS, pending: 1 } });
  expect(line()).toMatch(/Your pod is not answering/);
  expect(line()).not.toMatch(/Saving|offline/);
  await user.click(screen.getByRole("button", { name: "Check again" }));
  expect(view.recheckExposure).toHaveBeenCalledTimes(1);
  set({ podTrouble: "waiting", counts: { ...COUNTS, pending: 1 } });
  expect(line()).toMatch(/Waiting for your pod/);
  set({ podTrouble: "failing", counts: { ...COUNTS, pending: 1 } });
  expect(line()).toMatch(/having problems/);
});

it("lists what is not in the pod, by name and reason, once asked", async () => {
  const user = userEvent.setup();
  const notCopied = vi.fn(async () => [
    { token: "m_1", name: "Long film", createdAt: null, state: { kind: "skipped", reason: "too-large" } as const },
    { token: "m_2", name: null, createdAt: "2026-12-24T10:00:00.000Z", state: { kind: "failed", reason: "conflict", attempts: 3 } as const },
  ]);
  show({ counts: { ...COUNTS, skipped: 2, projects: 1, failed: 1 } }, { notCopied });
  expect(screen.getByTestId("pod-mirror-status").textContent).toMatch(/1 item was not copied/);
  expect(notCopied).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "See which" }));
  const [film, untitled] = await screen.findAllByRole("listitem");
  expect(film.textContent).toMatch(/Long film.*larger than 100 MB/);
  expect(untitled.textContent).toMatch(/Made on .*2026.*different file already has this name/);
  expect(document.body.textContent).not.toContain("m_1");
  await user.click(screen.getByRole("button", { name: "Hide the list" }));
  expect(screen.queryByRole("listitem")).toBeNull();
});

it("offers no list when nothing is missing from the pod", () => {
  show({ counts: { ...COUNTS, skipped: 3, projects: 1, notMissed: 2 }, import: { ...SUMMARY.import, state: "done" } }, { notCopied: vi.fn() });
  expect(line()).toBe("Your library is in your pod: 4 items.");
  expect(screen.queryByRole("button", { name: "See which" })).toBeNull();
});

it("does not say it is saving while the library copy is paused", () => {
  const { set } = show({ counts: { ...COUNTS, pending: 3 }, import: { ...SUMMARY.import, state: "paused", pending: 3 } });
  expect(line()).toBe("Copying your library is paused.");
  // Something new is still being saved.
  set({ counts: { ...COUNTS, pending: 4 }, import: { ...SUMMARY.import, state: "paused", pending: 3 } });
  expect(line()).toMatch(/^Saving to your pod/);
});
