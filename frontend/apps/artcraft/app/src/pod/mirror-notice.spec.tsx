// AUTHORED-BY Claude Opus 5.6
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, expect, it, vi } from "vitest";

const openMyPod = vi.hoisted(() => vi.fn());
vi.mock("@storyteller/ui-gallery-modal", () => ({ openMyPod }));

import { setPodSettingsOpener } from "@storyteller/pod-session";
import { Toaster, toast } from "@storyteller/ui-toaster";
import { showMirrorNotice } from "./mirror-notice";

// The toaster asks for reduced motion, which jsdom does not know.
beforeAll(() => vi.stubGlobal("matchMedia", () => ({ matches: true })));
afterEach(() => {
  toast.remove();
  cleanup();
  vi.clearAllMocks();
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
