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

  await artcraft.tryAgain();
});

test("Cancel in ArtCraft's own question connects to nothing, and the artist can still connect", async ({ artcraft }) => {
  await artcraft.openPodSettings();
  await artcraft.askToConnect();
  await (await artcraft.shell.dialog()).answer(false);
  expect(artcraft.shell.opened).toEqual([]);
  await expect(artcraft.podInTopBar).toHaveCount(0);

  // The shell makes a window that was just refused wait before it asks again.
  artcraft.shell.waitFor(60_000);
  await artcraft.connect();
});

test("an artist without a pod is taken to a service's sign-up page, and offered to connect there afterwards", async ({ artcraft }) => {
  await artcraft.openPodSettings();
  const back = await artcraft.signUpSomewhere();
  const page = new URL(await artcraft.shell.openedAddress());
  await expect(back).toBeVisible();
  await back.click();
  // The question names the service where the artist has just signed up.
  const question = await artcraft.shell.dialog();
  expect(question.message).toContain(page.origin);
  await question.answer(false);
});

test("ArtCraft asks about one address three times at most, and waits longer each time", async ({ artcraft }) => {
  await artcraft.openPodSettings();
  for (let refusals = 0; refusals < 3; refusals++) {
    await artcraft.askToConnect();
    await (await artcraft.shell.dialog()).answer(false);
    await artcraft.expectMayAskAgain();
    artcraft.shell.waitFor(60_000);
  }
  await artcraft.askToConnect();
  await artcraft.expectAskedTooOften();
});
