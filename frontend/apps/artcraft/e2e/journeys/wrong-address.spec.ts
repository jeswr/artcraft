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

  // The question comes in a window of its own, which had forgotten the address and had no Connect button.
  test("leads to a second address that is kept when its question is declined", async ({ artcraft, account }) => {
    await artcraft.askToConnect();
    const question = await artcraft.shell.dialog();
    expect(question.message).toContain(account.address);
    await question.answer(false);
    await artcraft.expectMayAskAgain();
    await artcraft.expectAddressKept(account.address);
    // ArtCraft waits a little after a refusal.
    artcraft.shell.waitFor(60_000);
    await artcraft.tryAgain();
  });

  // Those places only offered to sign in again, at the same wrong address. The boards kept the keyboard from Settings.
  test("can be corrected from the boards and from My pod", async ({ artcraft }) => {
    await artcraft.openMoodBoards();
    await artcraft.useAnotherAddressFromBoards();
    await artcraft.expectKeyboardInSettings();
    await artcraft.useAnotherAddressFromMyPod();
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
