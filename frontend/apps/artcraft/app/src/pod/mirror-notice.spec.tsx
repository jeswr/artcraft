// AUTHORED-BY Claude Opus 5.6
import { act, cleanup, render, screen, waitForElementToBeRemoved } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, expect, it, vi } from "vitest";

const openMyPod = vi.hoisted(() => vi.fn());
vi.mock("@storyteller/ui-gallery-modal", () => ({ openMyPod }));

import { setPodSettingsOpener } from "@storyteller/pod-session";
import { Toaster, toast } from "@storyteller/ui-toaster";
import { type MoodboardSeam, registerMoodboardSeam } from "./board-seams";
import { resumeBoardOffers, showBoardUpdated, showMirrorNotice } from "./mirror-notice";
import { nextBoardOffer, withBoardOffer } from "./board-offers";
import { notifyPodNotice } from "./pod-notice";

// The toaster asks for reduced motion, which jsdom does not know.
beforeAll(() => vi.stubGlobal("matchMedia", () => ({ matches: true })));
afterEach(() => {
  toast.remove();
  cleanup();
  vi.clearAllMocks();
});

it("replaces a scene's conflict warning with its result, leaving other notices alone", () => {
  render(<Toaster />);
  let id: string;
  act(() => {
    notifyPodNotice({ level: "success", message: "Connected" });
    id = notifyPodNotice({ level: "error", message: "Two versions of Harbour" });
  });
  expect(screen.getByText("Two versions of Harbour")).toBeTruthy();
  act(() => {
    notifyPodNotice({ level: "success", message: "Both versions saved" }, id);
  });
  expect(screen.getByText("Both versions saved")).toBeTruthy();
  expect(screen.queryByText("Two versions of Harbour")).toBeNull();
  expect(screen.getByText("Connected")).toBeTruthy();
});

it("says the first picture is in the pod, announced, and See it opens My pod", async () => {
  const user = userEvent.setup();
  render(<Toaster />);
  showMirrorNotice({ kind: "first-saved", what: "image" });
  expect((await screen.findByRole("status")).textContent).toMatch(/Your picture is in your pod/);
  await user.click(screen.getByRole("button", { name: "See it" }));
  expect(openMyPod).toHaveBeenCalledTimes(1);
});

it("says how the library copy ended, and leads to what is missing", async () => {
  const user = userEvent.setup();
  const openSettings = vi.fn();
  const undo = setPodSettingsOpener(openSettings);
  render(<Toaster />);
  showMirrorNotice({ kind: "library-copied", saved: 211, left: 3 });
  expect((await screen.findByRole("status")).textContent).toMatch(/3 items are not in your pod/);
  await user.click(screen.getByRole("button", { name: "See why" }));
  expect(openSettings).toHaveBeenCalledTimes(1);
  undo();
});

it("counts what is in the pod when nothing is missing", async () => {
  render(<Toaster />);
  showMirrorNotice({ kind: "library-copied", saved: 214, left: 0 });
  expect((await screen.findByRole("status")).textContent).toMatch(/Your library is in your pod: 214 items/);
});

it("can be closed", async () => {
  const user = userEvent.setup();
  render(<Toaster />);
  showMirrorNotice({ kind: "first-saved", what: "image" });
  await user.click(await screen.findByRole("button", { name: "Close" }));
  await waitForElementToBeRemoved(() => screen.queryByRole("button", { name: "See it" }), { timeout: 3000 });
});

// The pod's version used to take the place of the board with no way back.
it.each([
  [true, /now a board of its own: “Woods \(from this computer\)”/],
  [false, /could not save the old version/],
])("offers to keep the board that the pod's version replaced, and says whether it was kept (%s)", async (kept, said) => {
  const user = userEvent.setup();
  const keep = vi.fn((_was: unknown, _as: unknown) => kept);
  registerMoodboardSeam({ keep } as unknown as MoodboardSeam);
  render(<Toaster />);
  const was = { board: { id: "b1", name: "Woods" }, canvas: null } as unknown as Parameters<NonNullable<MoodboardSeam["keep"]>>[0];
  showBoardUpdated("Forest", { ...was, copyName: "Woods (from this computer)" });
  expect((await screen.findByRole("status")).textContent).toMatch(/“Forest” was changed on another computer/);
  await user.click(screen.getByRole("button", { name: "Keep the old one too" }));
  expect(keep).toHaveBeenCalledWith(was, { id: expect.any(String), name: "Woods (from this computer)" });
  expect(await screen.findByText(said)).toBeTruthy();
  // Not kept: the old version is still in the notice, so it can be tried again. Kept: a second press adds no second board.
  const again = screen.queryByRole("button", { name: "Keep the old one too" });
  if (!kept) expect(again).toBeTruthy();
  if (again) await user.click(again);
  expect(keep).toHaveBeenCalledTimes(kept ? 1 : 2);
  if (!kept) expect(keep.mock.calls[1]).toEqual(keep.mock.calls[0]);
});

// A minute after the notice appeared the only copy of the old version went with it, even when saving had failed.
it("keeps the notice for as long as it takes when the old version could not be saved", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const keep = vi.fn(() => false);
    registerMoodboardSeam({ keep } as unknown as MoodboardSeam);
    render(<Toaster />);
    showBoardUpdated("Forest", { board: { id: "b1", name: "Woods" }, canvas: null, copyName: "Woods (from this computer)" } as unknown as Parameters<typeof showBoardUpdated>[1]);
    await user.click(await screen.findByRole("button", { name: "Keep the old one too" }));
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    keep.mockReturnValue(true);
    await user.click(screen.getByRole("button", { name: "Keep the old one too" }));
    expect(keep).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(screen.queryByRole("button", { name: "Keep the old one too" })).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("a double click on Discard after a reload cannot discard the next version of the same board", async () => {
  try {
    const user = userEvent.setup();
    const keep = vi.fn(() => true);
    registerMoodboardSeam({ keep } as unknown as MoodboardSeam);
    const before = {
      board: { id: "b1", name: "Woods", ownerId: "artist", itemOrder: [], items: {}, sections: [] },
      canvas: { nodes: {}, rootOrder: [] },
      copyName: "Woods (from this computer)",
    };
    const later = { ...before, canvas: { nodes: { tree: { id: "tree", kind: "line" } }, rootOrder: ["tree"] } };
    expect(withBoardOffer("Woods", before, () => true)).toBe(true);
    expect(withBoardOffer("Woods", later, () => true)).toBe(true);
    render(<Toaster />);
    const close = resumeBoardOffers("artist");
    await user.dblClick(await screen.findByRole("button", { name: "Discard old version" }));
    expect(nextBoardOffer("artist")?.replaced).toEqual(later);
    await user.click(await screen.findByRole("button", { name: "Review next version" }));
    expect(await screen.findByRole("button", { name: "Discard old version" })).toBeTruthy();
    close();
    const leave = resumeBoardOffers("artist");
    await user.click(await screen.findByRole("button", { name: "Keep the old one too" }));
    expect(keep).toHaveBeenCalledWith({ board: later.board, canvas: later.canvas }, expect.anything());
    expect(nextBoardOffer("artist")).toBeNull();
    leave();
  } finally {
    localStorage.clear();
  }
});

it("keeps an unanswered update across time, a window reload and an account change until an explicit answer", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const keep = vi.fn(() => true);
    registerMoodboardSeam({ keep } as unknown as MoodboardSeam);
    const before = {
      board: { id: "b1", name: "Woods", ownerId: "artist", itemOrder: [], items: {}, sections: [] },
      canvas: { nodes: {}, rootOrder: [] },
      copyName: "Woods (from this computer)",
    };
    expect(withBoardOffer("Forest", before, () => true)).toBe(true);
    const firstWindow = render(<Toaster />);
    showBoardUpdated("Forest", before);
    expect(await screen.findByRole("button", { name: "Keep the old one too" })).toBeTruthy();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(screen.getByRole("button", { name: "Keep the old one too" })).toBeTruthy();
    firstWindow.unmount();
    toast.remove();
    render(<Toaster />);
    const leave = resumeBoardOffers("someone else");
    expect(screen.queryByText(/Forest/)).toBeNull();
    leave();
    const stop = resumeBoardOffers("artist");
    await user.click(await screen.findByRole("button", { name: "Keep the old one too" }));
    expect(keep).toHaveBeenCalledWith({ board: before.board, canvas: before.canvas }, { id: expect.any(String), name: before.copyName });
    expect(nextBoardOffer("artist")).toBeNull();
    stop();
    expect(withBoardOffer("Night", before, () => true)).toBe(true);
    const close = resumeBoardOffers("artist");
    await user.click(await screen.findByRole("button", { name: "Discard old version" }));
    expect(nextBoardOffer("artist")).toBeNull();
    expect(keep).toHaveBeenCalledTimes(1);
    close();
  } finally {
    vi.useRealTimers();
    localStorage.clear();
  }
});
