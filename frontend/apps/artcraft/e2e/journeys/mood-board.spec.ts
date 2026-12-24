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
