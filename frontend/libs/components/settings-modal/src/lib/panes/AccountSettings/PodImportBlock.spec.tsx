// @vitest-environment jsdom
import type { ImportStatus } from "@storyteller/pod-mirror";
import { openPodSettingsToCopyLibrary } from "@storyteller/pod-session";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { PodImportBlock } from "./PodImportBlock";

afterEach(cleanup);

const idle: ImportStatus = {
  state: "idle", pausedBy: null, walked: 0, total: null, queued: 0, saved: 0,
  skipped: 0, failed: 0, pending: 0, startedAt: null, finishedAt: null,
};

it("keeps the library's request through StrictMode and asks once before copying", async () => {
  const user = userEvent.setup();
  const controls = {
    estimate: vi.fn(async () => ({ total: 7 })),
    start: vi.fn(async () => true),
    pause: vi.fn(), resume: vi.fn(), cancel: vi.fn(),
  };
  const settings = () => render(
    <StrictMode>
      <PodImportBlock controls={controls} status={idle} />
    </StrictMode>,
  );

  openPodSettingsToCopyLibrary();
  const first = settings();
  expect(document.activeElement).toBe(screen.getByRole("alertdialog"));
  expect(await screen.findByText(/the 7 items/)).toBeTruthy();
  expect(controls.estimate).toHaveBeenCalledTimes(1);
  expect(controls.start).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Start copying" }));
  expect(controls.start.mock.calls).toEqual([[7]]);
  first.unmount();

  settings();
  expect(screen.queryByRole("alertdialog")).toBeNull();
});
