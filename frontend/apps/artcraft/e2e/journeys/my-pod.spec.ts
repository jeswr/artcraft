// AUTHORED-BY Claude Opus 5.6
import { expect, test } from "../support/fixtures.js";

test("My pod shows what is on the pod; a picture opens, and can be deleted from the pod alone", async ({ artcraft, hosted, provider, account }) => {
  hosted.seedLibrary(3);
  await artcraft.connect();
  await artcraft.copyLibrary();
  await artcraft.expectLibraryCopied();
  const before = provider.contents(account).filter((url) => url.endsWith(".png"));

  await artcraft.openMyPod();
  await expect(artcraft.podItems).toHaveCount(3);
  await artcraft.podItem("Earlier picture 2").click();
  const viewer = artcraft.viewer("Earlier picture 2");
  await expect(viewer).toBeVisible();
  // Drawn, not only framed.
  await expect.poll(() => viewer.getByRole("img", { name: "Earlier picture 2" }).evaluate((img) => (img instanceof HTMLImageElement ? img.naturalWidth : (img as HTMLCanvasElement).width))).toBeGreaterThan(0);

  await artcraft.deleteFromPod(viewer);
  await expect(artcraft.podItem("Earlier picture 2")).toHaveCount(0);
  await expect(artcraft.podItems).toHaveCount(2);
  await expect.poll(() => provider.contents(account).filter((url) => url.endsWith(".png")).length).toBeLessThan(before.length);
  expect(hosted.tokens()).toHaveLength(3);
});

test("a picture on the pod can be the reference of the next one", async ({ artcraft }) => {
  await artcraft.connect();
  await artcraft.createImage("a paper lantern");
  await artcraft.expectSaved(1);

  await artcraft.pickReference();
  await artcraft.showMyPod();
  await artcraft.usePodPicture("Image");
  await artcraft.createImage("the same lantern, lit");
  // ArtCraft was asked for a picture that starts from another.
  expect(artcraft.shell.asked.at(-1)?.image_media_tokens).toHaveLength(1);
});
