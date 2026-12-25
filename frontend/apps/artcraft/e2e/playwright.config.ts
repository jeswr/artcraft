// AUTHORED-BY Claude Opus 5.6
import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "journeys",
  outputDir: ".output/results",
  timeout: process.env.CI ? 150_000 : 90_000,
  expect: { timeout: process.env.CI ? 40_000 : 20_000 },
  // Each worker has its own Solid servers and browser.
  workers: Number(process.env.E2E_WORKERS ?? 2),
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: 0,
  reporter: process.env.CI ? [["list"], ["github"], ["html", { outputFolder: ".output/report", open: "never" }]] : [["list"]],
});
