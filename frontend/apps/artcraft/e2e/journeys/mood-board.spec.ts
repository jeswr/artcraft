// AUTHORED-BY Claude Opus 5.6
import { expect, test } from "../support/fixtures.js";

test("a mood board is saved to the pod and opened on another computer", async ({ artcraft, hosted, provider, account, newComputer }) => {
  hosted.seedLibrary(3);
  await artcraft.connect();
  await artcraft.openMoodBoards();
  await artcraft.addToBoard(["Earlier picture 1", "Earlier picture 3"]);
  await artcraft.writeNote("Harbour at dusk");
  // The board was saved more than once; the version meant is the one with the note.
  await expect.poll(() => provider.mentions(account, "Harbour at dusk"), { timeout: 40_000 }).toBe(true);
  await artcraft.expectBoardSaved();
  await expect(artcraft.page.getByText("3 items")).toBeVisible();

  const second = await newComputer();
  await second.connect();
  await second.openMoodBoards();
  await expect(second.page.getByText("0 items")).toBeVisible();
  await second.openBoardFromPod();
  await expect(second.page.getByText("3 items")).toBeVisible();
  await expect(second.page.getByText("Harbour at dusk")).toBeVisible();
});

test("a board changed on another computer is brought up to date, and two different versions are both kept", async ({ artcraft: first, provider, account, newComputer }) => {
  test.setTimeout(240_000);
  await first.connect();
  await first.openMoodBoards();
  await first.writeNote("Harbour at dusk");
  await expect.poll(() => provider.mentions(account, "Harbour at dusk"), { timeout: 40_000 }).toBe(true);

  const second = await newComputer();
  await second.connect();
  await second.openMoodBoards();
  await second.openBoardFromPod();
  await expect(second.page.getByText("Harbour at dusk")).toBeVisible();
  await second.expectBoardSaved();

  // Changed on the first computer only: the second one shows it, without being asked.
  await first.writeNote("Lamps along the quay");
  await expect.poll(() => provider.mentions(account, "Lamps along the quay"), { timeout: 40_000 }).toBe(true);
  await second.comeBackToBoard();
  await expect(second.page.getByText("Lamps along the quay")).toBeVisible();
  await second.expectBoardUpdated();

  // Changed on both: nothing is replaced until the artist says so, and both can stay.
  await first.writeNote("A red boat");
  await expect.poll(() => provider.mentions(account, "A red boat"), { timeout: 40_000 }).toBe(true);
  await second.writeNote("A blue boat");
  await second.expectTwoVersions();
  await expect(second.page.getByText("A blue boat")).toBeVisible();
  await second.keepBothVersions();
  await expect(second.page.getByText("A red boat")).toBeVisible();
  await expect(second.page.getByText("A blue boat")).toBeHidden();
  await second.openVersionOfThisComputer();
  await expect(second.page.getByText("A blue boat")).toBeVisible();
  await expect.poll(() => provider.mentions(account, "A blue boat"), { timeout: 40_000 }).toBe(true);
});

test("a version from another computer that took the place of the one here can be kept beside it", async ({ artcraft: first, provider, account, newComputer }) => {
  test.setTimeout(240_000);
  await first.connect();
  await first.openMoodBoards();
  await first.writeNote("Sketch of the quay");
  await expect.poll(() => provider.mentions(account, "Sketch of the quay"), { timeout: 40_000 }).toBe(true);
  const second = await newComputer();
  await second.connect();
  await second.openMoodBoards();
  await second.openBoardFromPod();
  await second.expectBoardSaved();

  await first.writeNote("Harbour at dusk");
  await expect.poll(() => provider.mentions(account, "Harbour at dusk"), { timeout: 40_000 }).toBe(true);
  await second.comeBackToBoard();
  await expect(second.page.getByText("Harbour at dusk")).toBeVisible();
  await second.expectBoardUpdated();
  await first.writeNote("Lamps along the quay");
  await expect.poll(() => provider.mentions(account, "Lamps along the quay"), { timeout: 40_000 }).toBe(true);
  await second.comeBackToBoard();
  await expect(second.page.getByText("Lamps along the quay")).toBeVisible();
  await second.expectBoardUpdated();
  await second.page.setViewportSize({ width: 320, height: 700 });
  await second.shell.launch();
  await second.openMoodBoards();
  await second.page.getByRole("button", { name: "Discard old version" }).click();
  const review = second.page.getByRole("button", { name: "Review next version" });
  // The second press lands at the same point even if the notice changed under the pointer.
  await review.hover();
  const box = await review.boundingBox();
  if (!box) throw new Error("The next board offer is outside the window");
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await second.page.mouse.click(x, y);
  await expect(second.page.getByRole("button", { name: "Discard old version" })).toBeVisible();
  await second.page.mouse.click(x, y, { clickCount: 2 });
  await expect(second.page.getByRole("button", { name: "Keep the old one too" })).toBeVisible();
  await second.page.setViewportSize({ width: 1440, height: 900 });
  // The previous grid and canvas are still available after closing this window.
  await second.shell.launch();
  await second.openMoodBoards();
  await second.expectBoardUpdated();
  await second.keepOldVersionToo();
  await expect(second.page.getByText("Lamps along the quay")).toBeVisible();
  await second.openVersionOfThisComputer();
  await expect(second.page.getByText("Harbour at dusk")).toBeVisible();
  await expect(second.page.getByText("Lamps along the quay")).toBeHidden();
  await second.expectBoardSaved();
});

test("without a pod, opening a board from it leads to connecting one", async ({ artcraft }) => {
  await artcraft.openMoodBoards();
  await artcraft.connectFromBoards();
});
