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

test("a computer with no record of copying a file leaves it in the pod", async ({ artcraft, hosted, provider, account, newComputer }) => {
  hosted.seedLibrary(1);
  await artcraft.connect();
  await artcraft.copyLibrary();
  await artcraft.expectLibraryCopied();

  const other = await newComputer();
  await other.connect();
  await other.openMyPod();
  await other.podItem("Earlier picture 1").click();
  const viewer = other.viewer("Earlier picture 1");
  const pictures = () => provider.contents(account).filter((url) => url.endsWith(".png")).length;
  const before = pictures();
  expect(before).toBeGreaterThan(0);
  await other.deleteFromPod(viewer);
  await expect(viewer).toContainText(/no record of copying/i);
  expect(pictures()).toBe(before);
  expect(hosted.tokens()).toHaveLength(1);
});

test("deleting in ArtCraft says that the copies in the pod go too, and they go", async ({ artcraft, hosted, provider, account }) => {
  hosted.seedLibrary(4);
  await artcraft.connect();
  await artcraft.copyLibrary();
  await artcraft.expectLibraryCopied();

  const names = ["Earlier picture 1", "Earlier picture 3", "Earlier picture 4"];
  await artcraft.openLibrary();
  for (const name of names) await artcraft.library.getByRole("checkbox", { name: `Select ${name}`, exact: true }).click();
  await expect(artcraft.libraryCopiedNotice(4)).toHaveCount(1);
  await artcraft.library.getByRole("button", { name: /^delete/i }).click();
  const question = artcraft.page.getByRole("dialog", { name: /^delete 3 items/i });
  const cancel = question.getByRole("button", { name: "Cancel", exact: true });
  await expect(question).toContainText(/the rest are deleted too/i);
  // A locator click would wait out a notice that intercepted the click.
  for (const [width, height] of [[600, 375], [568, 320]]) {
    await artcraft.page.setViewportSize({ width, height });
    await expect(cancel).toBeInViewport({ ratio: 0.99 });
    expect(await cancel.evaluate((button) => {
      const rect = button.getBoundingClientRect();
      return button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
    })).toBe(true);
  }
  const box = await cancel.boundingBox();
  if (!box) throw new Error("Cancel is missing");
  await artcraft.page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect(question).toBeHidden();
  await expect(artcraft.library.getByRole("checkbox", { name: "Select Earlier picture 1" })).toBeVisible();
  expect(hosted.tokens()).toHaveLength(4);

  await artcraft.page.setViewportSize({ width: 1440, height: 900 });
  await artcraft.deleteFromLibrary(names);
  expect(hosted.tokens()).toHaveLength(1);
  await artcraft.openMyPod();
  await expect(artcraft.podItem("Earlier picture 2")).toBeVisible();
  await expect.poll(() => provider.contents(account).filter((url) => /picture-?.?[134]/i.test(decodeURIComponent(url)))).toHaveLength(0);
});

test("several things of the pod are saved to the computer, then deleted, in one go", async ({ artcraft, hosted }) => {
  hosted.seedLibrary(4);
  await artcraft.connect();
  await artcraft.copyLibrary();
  await artcraft.expectLibraryCopied();
  await artcraft.openMyPod();
  await expect(artcraft.podItems).toHaveCount(4);

  await artcraft.tick("Earlier picture 1", "Earlier picture 3");
  await artcraft.saveTicked();
  await expect(artcraft.said(/saved 2 items/i)).toBeAttached();
  expect(artcraft.shell.folderChoices).toBe(1);
  expect(artcraft.shell.singleFileChoices).toBe(0);
  expect(artcraft.shell.savedFiles.map((file) => file.name).sort()).toEqual(["Earlier picture 1.png", "Earlier picture 3.png"]);
  expect(artcraft.shell.savedFiles.every((file) => file.bytes.subarray(1, 4).toString() === "PNG")).toBe(true);

  await artcraft.tick("Earlier picture 1", "Earlier picture 3");
  // Escape lets go of them and leaves My pod open.
  await artcraft.page.keyboard.press("Escape");
  await expect(artcraft.ticked).toBeHidden();
  await expect(artcraft.podItems).toHaveCount(4);
  await artcraft.tick("Earlier picture 1", "Earlier picture 3");
  await artcraft.deleteTicked();
  await artcraft.meanIt();
  await expect(artcraft.said(/deleted 2 items/i)).toBeAttached();
  await expect(artcraft.podItems).toHaveCount(2);
  expect(hosted.tokens()).toHaveLength(4);
});

test("cancelling a folder saves nothing, and a failed file stays selected while the others finish", async ({ artcraft, hosted }) => {
  hosted.seedLibrary(4);
  await artcraft.connect();
  await artcraft.copyLibrary();
  await artcraft.expectLibraryCopied();
  await artcraft.closeEverything();
  const invitation = artcraft.libraryCopiedNotice(4);
  await expect(invitation).toHaveCount(1);
  await artcraft.openMyPod();
  await artcraft.tick("Earlier picture 1", "Earlier picture 2", "Earlier picture 3");
  // Opening My pod from the gallery also retires "See it", before it can cover the save controls.
  expect(await invitation.count()).toBe(0);
  await artcraft.page.setViewportSize({ width: 320, height: 700 });
  await expect(artcraft.library).toBeInViewport({ ratio: 0.99 });
  await expect(artcraft.ticked.getByRole("button", { name: /save to computer/i })).toBeInViewport({ ratio: 0.99 });
  await expect(artcraft.ticked.getByRole("button", { name: /delete from pod/i })).toBeInViewport({ ratio: 0.99 });
  await artcraft.saveTicked(false);
  await expect(artcraft.ticked.getByText("3 items selected")).toBeVisible();
  expect(artcraft.shell.savedFiles).toHaveLength(0);

  await artcraft.page.setViewportSize({ width: 1440, height: 900 });
  artcraft.shell.failWrites.add("Earlier picture 2.png");
  await artcraft.saveTicked();
  await expect(artcraft.said(/saved 2 of 3 items.*1 could not be saved.*still selected/i)).toBeAttached();
  await expect(artcraft.ticked.getByText("1 item selected")).toBeVisible();
  await expect(artcraft.page.getByRole("checkbox", { name: "Select Earlier picture 2" })).toBeChecked();
  expect(artcraft.shell.folderChoices).toBe(2);
  expect(artcraft.shell.singleFileChoices).toBe(0);
  expect(artcraft.shell.savedFiles.map((file) => file.name).sort()).toEqual(["Earlier picture 1.png", "Earlier picture 3.png"]);

  // The remaining picture can be outside the rows mounted in a narrow window.
  await artcraft.page.setViewportSize({ width: 320, height: 700 });
  artcraft.shell.failWrites.clear();
  await artcraft.ticked.getByRole("button", { name: /save to computer/i }).focus();
  await artcraft.page.keyboard.press("Enter");
  await expect(artcraft.ticked).toBeHidden();
  await expect(artcraft.podItem("Earlier picture 2")).toBeFocused();
  await expect(artcraft.podItem("Earlier picture 2")).toBeInViewport();
  expect(artcraft.shell.singleFileChoices).toBe(1);
  expect(artcraft.shell.savedFiles).toHaveLength(3);

  // With two still ticked, the folder hint, the result and the controls all need room.
  await artcraft.page.setViewportSize({ width: 1440, height: 900 });
  await artcraft.tick("Earlier picture 2", "Earlier picture 3", "Earlier picture 4");
  // The previous keyboard retry scrolled the virtual list partway down.
  await artcraft.podItem("Earlier picture 4").press("Home");
  await artcraft.page.setViewportSize({ width: 568, height: 320 });
  artcraft.shell.failWrites.add("Earlier picture 4.png");
  artcraft.shell.failWrites.add("Earlier picture 2.png");
  await artcraft.saveTicked();
  await expect(artcraft.said(/saved 1 of 3 items.*2 could not be saved/i)).toBeAttached();
  await expect(artcraft.ticked.getByText("2 items selected")).toBeInViewport({ ratio: 0.99 });
  await expect(artcraft.ticked.getByRole("button", { name: /save to computer/i })).toBeInViewport({ ratio: 0.99 });
  await expect(artcraft.ticked.getByRole("button", { name: /delete from pod/i })).toBeInViewport({ ratio: 0.99 });
  await expect(artcraft.library.getByTestId("pod-job")).toBeInViewport({ ratio: 0.99 });
  await expect(artcraft.library.getByRole("button", { name: /^Earlier picture/ }).first()).toBeInViewport({ ratio: 0.99 });
  await expect(artcraft.page.getByRole("checkbox", { name: "Select Earlier picture 4" })).toBeChecked();

  // At the wider landscape size the gallery normally offers five columns.
  await artcraft.page.setViewportSize({ width: 667, height: 375 });
  const check = artcraft.page.getByRole("checkbox", { name: "Select Earlier picture 4" });
  await expect(check).toBeInViewport({ ratio: 0.99 });
  await check.click();
  await expect(check).not.toBeChecked();
  await expect(artcraft.ticked.getByText("1 item selected")).toBeVisible();
  await expect(artcraft.page.getByRole("menu")).toBeHidden();
});

test("My pod opened while the pod is down says so, and fills by itself when it is back", async ({ artcraft, provider }) => {
  await artcraft.connect();
  await artcraft.createImage("a boat at anchor");
  await artcraft.expectSaved(1);
  await provider.stop();
  try {
    await artcraft.openMyPod();
    await artcraft.expectPodNotAnswering();
  } finally {
    await provider.start();
  }
  await expect(artcraft.podItems).toHaveCount(1, { timeout: 60_000 });
});
