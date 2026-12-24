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

  // Without typing the address again.
  await artcraft.openPodSettings();
  await artcraft.connectAgain();
  await artcraft.expectSaved(1);
  await artcraft.createImage("a second lantern");
  await artcraft.expectSaved(2);
  expect(provider.contents(account).filter((url) => url.endsWith(".png"))).toHaveLength(2 * saved.length);
});

test("the service of last time is offered until it is forgotten", async ({ artcraft }) => {
  await artcraft.connect();
  await artcraft.disconnect();
  await artcraft.expectDisconnected();
  await artcraft.forgetService();
  await artcraft.shell.launch();
  await artcraft.openPodSettings();
  await expect(artcraft.connectAgainButton).toHaveCount(0);
  const kept = await artcraft.page.evaluate(() => Object.values(localStorage).join(" "));
  expect(kept).not.toContain(`https://${artcraft.account.address}"`);
});
