// AUTHORED-BY Claude Opus 5.6
import { expect, test } from "../support/fixtures.js";

test("a folder that others can see stops the copying, is named, and Check again goes on once it is closed", async ({ artcraft, provider, account }) => {
  await artcraft.connect();
  await artcraft.createImage("a letter in a drawer");
  await artcraft.expectSaved(1);
  const close = provider.openToEveryone(account, "creative-assets");
  await artcraft.shell.launch();
  await artcraft.createImage("the drawer, open");
  await artcraft.expectPausedForOthers(`${account.root}creative-assets/`);

  close();
  await artcraft.checkAgain();
  await artcraft.expectSaved(2);
});

test("what cannot be copied is listed by name, with the reason", async ({ artcraft, hosted }) => {
  hosted.seedLibrary(2);
  hosted.addUnknownFile("Old notes");
  await artcraft.connect();
  await artcraft.copyLibrary();
  await artcraft.expectSaved(2);
  const items = await artcraft.whatWasNotCopied();
  await expect(items).toHaveCount(1);
  await expect(items).toContainText("Old notes");
  await expect(items).toContainText(/file type/i);
});
