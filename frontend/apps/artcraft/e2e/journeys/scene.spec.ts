// AUTHORED-BY Claude Opus 5.6
import { expect, test } from "../support/fixtures.js";

test("a 3D scene is saved to the pod and opened from it on another computer", async ({ artcraft, newComputer }) => {
  test.setTimeout(180_000);
  // Without a graphics card the stage takes most of the computer; the pod is set up before it opens.
  await artcraft.connect();
  await artcraft.expectReady();
  await artcraft.openStage();
  await artcraft.dragOntoStage("Cube");
  await artcraft.saveScene("Harbour set");

  // An untouched copy written here follows the next save without a trip to Settings.
  await artcraft.openStage();
  await expect(artcraft.onStage("Cube")).toBeVisible();
  await artcraft.dragOntoStage("Sphere");
  await artcraft.saveScene("Harbour set", "update");

  const second = await newComputer();
  await second.connect();
  await second.expectReady();
  // The stage is drawn by the processor here, so a small window leaves some of it for the pod.
  await second.page.setViewportSize({ width: 800, height: 520 });
  await second.openStage();
  await expect(second.onStage("Cube")).toHaveCount(0);
  await second.openSceneFromPod("Harbour set");
  await expect(second.onStage("Cube")).toBeVisible();
  await expect(second.onStage("Sphere")).toBeVisible();
});
