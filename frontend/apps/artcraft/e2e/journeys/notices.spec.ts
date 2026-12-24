// AUTHORED-BY Claude Opus 5.6
import { expect, test } from "../support/fixtures.js";

test("the first picture on the pod is news, with a way to see it; the next one and a restart are not", async ({ artcraft }) => {
  await artcraft.connect();
  await artcraft.createImage("a kite over the dunes");
  await artcraft.seeIt(artcraft.firstPictureNotice);
  await expect(artcraft.podItems).toHaveCount(1);
  await expect(artcraft.firstPictureNotice).toHaveCount(0);

  await artcraft.createImage("the same kite at dusk");
  await artcraft.expectSaved(2);
  await expect(artcraft.firstPictureNotice).toHaveCount(0);

  await artcraft.shell.launch();
  await artcraft.createImage("the kite, folded");
  await artcraft.expectSaved(3);
  await expect(artcraft.firstPictureNotice).toHaveCount(0);
});

test("the end of the library copy is said wherever the artist is, once, and not per picture", async ({ artcraft, hosted }) => {
  hosted.seedLibrary(5);
  await artcraft.connect();
  await artcraft.copyLibrary();
  await artcraft.closeEverything();
  await expect(artcraft.libraryCopiedNotice(5)).toHaveCount(1, { timeout: 60_000 });
  await expect(artcraft.firstPictureNotice).toHaveCount(0);
  await artcraft.seeIt(artcraft.libraryCopiedNotice(5));
  // One day under another: those further down come as the artist scrolls.
  await expect(artcraft.podItems.first()).toBeVisible();
});

test("an artist with an empty library finds the way to a copy of their own there", async ({ artcraft }) => {
  await artcraft.openPodSettingsFromEmptyLibrary();
  await artcraft.closeEverything();
  await artcraft.openPodSettingsFromLibrary();
});
