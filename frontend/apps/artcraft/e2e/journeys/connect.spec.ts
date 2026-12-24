// AUTHORED-BY Claude Opus 5.6
import { expect, test } from "../support/fixtures.js";

test("an artist finds the way to a pod in My Library, beside the pictures", async ({ artcraft }) => {
  await artcraft.openPodSettingsFromLibrary();
  await artcraft.connect();
  await artcraft.closeEverything();
  await expect(artcraft.podInTopBar).toBeVisible();
});

test("a sign-in that was cancelled can be done again", async ({ artcraft }) => {
  await artcraft.openPodSettings();
  await artcraft.askToConnect();
  await artcraft.agree("https://pod.example");
  await artcraft.shell.openedAddress();
  await artcraft.cancelSignIn();

  await artcraft.signInAgain();
});

test("Cancel in ArtCraft's own question connects to nothing, and the artist can still connect", async ({ artcraft }) => {
  await artcraft.openPodSettings();
  await artcraft.askToConnect("blog.example");
  await (await artcraft.shell.dialog()).answer(false);
  expect(artcraft.shell.opened).toEqual([]);
  await expect(artcraft.podInTopBar).toHaveCount(0);

  // The shell makes a window that was just refused wait before it asks again.
  artcraft.shell.waitFor(60_000);
  await artcraft.connect();
});
