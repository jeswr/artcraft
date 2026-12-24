// AUTHORED-BY Claude Opus 5.6
import { test } from "../support/fixtures.js";

test.describe("the pod's server goes down", () => {
  test.beforeEach(async ({ artcraft, provider }) => {
    await artcraft.connect();
    await artcraft.createImage("a boat at anchor");
    await artcraft.expectSaved(1);
    await provider.stop();
    await artcraft.createImage("the same boat in a storm");
  });
  // The server is the whole file's; the next test needs it whatever happened in this one.
  test.afterEach(({ provider }) => provider.start());

  test("a picture made meanwhile is saved when it is back", async ({ artcraft, provider }) => {
    await artcraft.expectNotYetSaved(1);
    await provider.start();
    await artcraft.expectSaved(2);
  });

  test("ArtCraft says that it waits for the pod", async ({ artcraft }) => {
    test.fail(true, "B3: it says that it is saving");
    await artcraft.expectWaitingForPod();
  });
});

test.describe("the provider has forgotten the sign-in", () => {
  test.beforeEach(async ({ artcraft, provider }) => {
    await artcraft.connect();
    await provider.forgetSignIns();
    await artcraft.shell.launch();
    await artcraft.expectNotConnected();
    await artcraft.openPodSettings();
  });

  test("signing in again carries on", async ({ artcraft }) => {
    await artcraft.signInAgain();
    await artcraft.createImage("a boat at anchor");
    await artcraft.expectSaved(1);
  });

  test("ArtCraft says that the sign-in ended", async ({ artcraft }) => {
    test.fail(true, "B2: it says only that the pod is not connected");
    await artcraft.expectSessionEnded();
  });
});
