// AUTHORED-BY Claude Opus 5.6
import { expect, test } from "../support/fixtures.js";

test("nobody but the artist can read anything ArtCraft put on the pod", async ({ artcraft, hosted, provider, account }) => {
  hosted.seedLibrary(2);
  const before = provider.contents(account);
  await artcraft.connect();
  await artcraft.createImage("a paper lantern");
  await artcraft.expectSaved(1);
  await artcraft.openMoodBoards();
  await artcraft.addToBoard(["Earlier picture 1"]);
  await artcraft.writeNote("Harbour at dusk");
  await expect.poll(() => provider.mentions(account, "Harbour at dusk"), { timeout: 40_000 }).toBe(true);
  await artcraft.expectBoardSaved();

  const written = provider.contents(account).filter((url) => !before.includes(url) && !/\.meta$/.test(url));
  // A picture, its description, a board, the folders around them and the pod's own index of it all.
  expect(written.length).toBeGreaterThan(6);
  const answers = await Promise.all(written.map(async (url) => ({ url, status: (await provider.fetch(url)).status })));
  expect(answers.filter(({ status }) => status !== 401 && status !== 403)).toEqual([]);

  const writes = await Promise.all(written.map(async (url) => ({ url, status: (await provider.fetch(url, { method: "PUT", headers: { "content-type": "text/plain" }, body: "mine now" })).status })));
  expect(writes.filter(({ status }) => status !== 401 && status !== 403)).toEqual([]);
});
