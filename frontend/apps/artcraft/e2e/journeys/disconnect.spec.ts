// AUTHORED-BY Claude Opus 5.6
import { expect, test } from "../support/fixtures.js";

test("disconnecting leaves the pictures in both places and no sign-in behind; connecting again saves nothing twice", async ({ artcraft, provider, account, hosted }) => {
  await artcraft.connect();
  await artcraft.createImage("a paper lantern");
  await artcraft.expectSaved(1);
  const saved = provider.contents(account).filter((url) => url.endsWith(".png"));

  await artcraft.disconnect();
  await artcraft.expectDisconnected();

  // The pod has what it had, and so has ArtCraft.
  expect(provider.contents(account).filter((url) => url.endsWith(".png"))).toEqual(saved);
  expect(hosted.tokens()).toHaveLength(1);
  await artcraft.openLibrary();
  await expect(artcraft.pictures).toHaveCount(1);
  await expect(artcraft.savedMarks).toHaveCount(0);

  const databases = await artcraft.page.evaluate(async () => (await indexedDB.databases()).map(({ name }) => name ?? ""));
  expect(databases.filter((name) => name.includes("pod-auth"))).toEqual([]);

  await artcraft.connect();
  await artcraft.expectSaved(1);
  await artcraft.createImage("a second lantern");
  await artcraft.expectSaved(2);
  expect(provider.contents(account).filter((url) => url.endsWith(".png"))).toHaveLength(2 * saved.length);
});
