// AUTHORED-BY Claude Opus 5.6
import { expect, test } from "../support/fixtures.js";

test("an artist connects a pod from Settings, and the next picture is saved to it", async ({ artcraft, provider, account }) => {
  const before = provider.contents(account);
  await artcraft.connect();

  await artcraft.createImage("a lighthouse in fog");
  await artcraft.expectSaved(1);

  await artcraft.openLibrary();
  await expect(artcraft.savedMarks).toHaveCount(1);
  // The picture itself, not only a record of it.
  expect(provider.contents(account).filter((url) => !before.includes(url) && url.endsWith(".png"))).not.toHaveLength(0);
});
