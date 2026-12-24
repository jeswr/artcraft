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

test("a site with no pods on it leads back to the right address", async ({ artcraft }) => {
  test.fail(true, "B1: Disconnect never finishes after a sign-in that failed");
  await artcraft.openPodSettings();
  await artcraft.askToConnect("blog.example");
  await artcraft.agree("https://blog.example");
  await artcraft.expectSignInFailed();
  expect(artcraft.shell.opened).toEqual([]);

  await artcraft.disconnect();
  await artcraft.expectDisconnected();
  await artcraft.connect();
});
