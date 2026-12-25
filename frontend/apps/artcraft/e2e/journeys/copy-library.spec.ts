// AUTHORED-BY Claude Opus 5.6
import { expect, test } from "../support/fixtures.js";

test("the pictures made before there was a pod are copied, with progress, once the artist asks", async ({ artcraft, hosted, provider, account }) => {
  hosted.seedLibrary(12);
  const pictures = () => provider.contents(account).filter((url) => url.endsWith(".png")).length;
  await artcraft.connect();
  expect(pictures()).toBe(0);

  await artcraft.copyLibrary();
  await expect(artcraft.copyProgress).toBeVisible();
  await artcraft.expectLibraryCopied();
  await artcraft.expectSaved(12);
  expect(pictures()).toBeGreaterThanOrEqual(12);

  await artcraft.openLibrary();
  await expect(artcraft.savedMarks.first()).toBeVisible();
  // Copying removes nothing.
  expect(hosted.tokens()).toHaveLength(12);
});

// It used to take the same button twice: once in My pod and again in Settings.
test("from an empty My pod, one press and one yes copy what was already made", async ({ artcraft, hosted }) => {
  hosted.seedLibrary(3);
  await artcraft.connect();
  await artcraft.copyLibraryFromMyPod();
  await artcraft.expectLibraryCopied();
  await artcraft.expectSaved(3);
});
