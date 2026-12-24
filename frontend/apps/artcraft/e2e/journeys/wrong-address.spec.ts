// AUTHORED-BY Claude Opus 5.6
import { expect, test } from "../support/fixtures.js";

test("something that is no address is answered in place, without a question", async ({ artcraft }) => {
  await artcraft.openPodSettings();
  await artcraft.askToConnect("my pod");
  await artcraft.expectAddressRefused();
  expect(artcraft.shell.opened).toEqual([]);
  // The same box takes the right one.
  await artcraft.connect();
});

test.describe("a site with no pods on it", () => {
  test.beforeEach(async ({ artcraft }) => {
    await artcraft.openPodSettings();
    await artcraft.askToConnect("blog.example");
    await artcraft.agree("https://blog.example");
    await artcraft.expectSignInFailed();
    expect(artcraft.shell.opened).toEqual([]);
  });

  test("leads to the right address, typed in the same place", async ({ artcraft }) => {
    await artcraft.connect();
  });

  // Disconnecting never finished after a sign-in that failed: the window said that it was
  // disconnecting for good, because it waited for a second delete that a browser never answers.
  test("can be given up, and leaves no sign-in behind", async ({ artcraft }) => {
    await artcraft.stopConnecting();
    await artcraft.expectDisconnected();
    const databases = await artcraft.page.evaluate(async () => (await indexedDB.databases()).map(({ name }) => name ?? ""));
    expect(databases.filter((name) => name.includes("pod-auth"))).toEqual([]);
    await artcraft.connect();
  });
});
