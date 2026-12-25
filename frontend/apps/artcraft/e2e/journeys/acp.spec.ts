// AUTHORED-BY Claude Opus 5.6
import { expect, test } from "../support/fixtures.js";

// The other access system of Solid: the same server, set up as providers such as Inrupt are.
test.use({ access: "acp" });

test("a pod with ACP is connected, saves new work, takes the library, and keeps strangers out", async ({ artcraft, hosted, provider, account }) => {
  hosted.seedLibrary(5);
  const before = provider.contents(account);
  await artcraft.connect();
  await artcraft.createImage("a paper lantern");
  await artcraft.expectSaved(1);
  await artcraft.copyLibrary();
  await artcraft.expectLibraryCopied();
  await artcraft.expectSaved(6);

  const written = provider.contents(account).filter((url) => !before.includes(url) && !/\.meta$/.test(url));
  expect(written.filter((url) => url.endsWith(".png")).length).toBeGreaterThanOrEqual(6);
  const answers = await Promise.all(written.map(async (url) => ({ url, status: (await provider.fetch(url)).status })));
  expect(answers.filter(({ status }) => status !== 401 && status !== 403)).toEqual([]);
});

// The pod's own rules look private here, and used to be all that ArtCraft asked about.
test("a pod that everyone with an account at the provider can read gets nothing, until that is closed", async ({ artcraft, provider, account }) => {
  const before = provider.contents(account);
  const close = provider.openAboveToSignedIn();
  try {
    await artcraft.connect();
    await artcraft.createImage("a letter in a drawer");
    await artcraft.expectPodNotPrivate();
    expect(provider.contents(account)).toEqual(before);
  } finally {
    close();
  }
  await artcraft.checkAgain();
  await artcraft.expectSaved(1);
});
