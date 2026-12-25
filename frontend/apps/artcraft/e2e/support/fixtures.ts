// AUTHORED-BY Claude Opus 5.6
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type Browser, chromium, test as base } from "@playwright/test";
import { ArtCraft } from "./artcraft.js";
import { Front } from "./front.js";
import { HostedArtCraft } from "./hosted.js";
import { ACP_HOST, APP_HOST, CLIENT_ID, WAC_HOST } from "./hosts.mjs";
import { type PodAccount, PodServer } from "./pod-server.js";
import { Shell } from "./shell.js";
import { SystemBrowser } from "./system-browser.js";

export { expect } from "@playwright/test";

/** The client identifier is part of the build; with another one no provider here would sign anyone in. */
function builtForJourneys(): boolean {
  const assets = fileURLToPath(new URL("../../dist/assets", import.meta.url));
  return existsSync(assets) && readdirSync(assets).some((name) => name.endsWith(".js") && readFileSync(path.join(assets, name)).includes(CLIENT_ID));
}

interface Suite {
  front: Front;
  browser: Browser;
  /** The Solid server for `access`, started when a test first asks for it. */
  provider(access: "wac" | "acp"): Promise<PodServer>;
}
interface Story {
  /** Which of the two Solid access systems the artist's provider uses. */
  access: "wac" | "acp";
  /** The artist's ArtCraft account and its library. */
  hosted: HostedArtCraft;
  provider: PodServer;
  /** An account with a pod, exactly as the provider makes it. */
  account: PodAccount;
  /** Another computer with ArtCraft on it: a window and a browser of its own, the same accounts. */
  newComputer(): Promise<ArtCraft>;
  artcraft: ArtCraft;
}

export const test = base.extend<Story, { suite: Suite }>({
  suite: [
    async ({}, use) => {
      const directory = mkdtempSync(path.join(tmpdir(), "artcraft-journeys-"));
      if (!builtForJourneys()) throw new Error("dist/ is missing or was built for something else: run `npm run build:app` in e2e/ first.");
      const front = await Front.start(directory);
      const browser = await chromium.launch({
        executablePath: process.env.E2E_CHROMIUM || undefined,
        // A proxy of the computer's own would be asked for the names that only exist here.
        env: Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined && !/_proxy$/i.test(entry[0]))),
        args: [
          `--host-resolver-rules=MAP * 127.0.0.1:${front.port}`,
          "--no-proxy-server",
          // Every name here is on this computer, which Chromium would otherwise ask the person about.
          "--disable-features=LocalNetworkAccessChecks",
        ],
      });
      const providers = new Map<string, PodServer>();
      await use({
        front,
        browser,
        async provider(access) {
          let server = providers.get(access);
          if (!server) {
            server = access === "wac" ? new PodServer(front, WAC_HOST, "file.json", path.join(directory, "wac")) : new PodServer(front, ACP_HOST, "file-acp.json", path.join(directory, "acp"));
            providers.set(access, server);
            await server.start();
          }
          return server;
        },
      });
      await browser.close();
      await Promise.all([...providers.values()].map((server) => server.stop()));
      await front.stop();
      rmSync(directory, { recursive: true, force: true });
    },
    { scope: "worker", timeout: 90_000 },
  ],

  access: ["wac", { option: true }],

  hosted: async ({ suite }, use) => {
    const hosted = new HostedArtCraft();
    suite.front.hosted = hosted;
    await use(hosted);
    suite.front.hosted = null;
  },

  provider: async ({ suite, access }, use) => use(await suite.provider(access)),

  account: async ({ provider }, use) => use(await provider.createAccount()),

  newComputer: async ({ suite, hosted, account }, use, testInfo) => {
    const problems: string[] = [];
    const closers: (() => Promise<void>)[] = [];
    await use(async () => {
      const n = closers.length / 2 + 1;
      const window = await suite.browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1440, height: 900 } });
      const web = await suite.browser.newContext({ ignoreHTTPSErrors: true });
      window.setDefaultTimeout(20_000);
      web.setDefaultTimeout(20_000);
      await window.tracing.start({ screenshots: true, snapshots: true });
      const page = await window.newPage();
      page.on("pageerror", (error) => problems.push(error.stack ?? error.message));
      const log: string[] = [];
      page.on("console", (message) => log.push(`${message.type()}: ${message.text()}`));
      const shell = await Shell.install(page, suite.front, hosted);
      closers.push(
        async () => {
          const failed = testInfo.status !== testInfo.expectedStatus || problems.length > 0;
          if (failed) {
            log.push(`Commands nothing answered: ${[...shell.unanswered].join(", ") || "none"}`);
            const [text, picture] = [testInfo.outputPath(`console-${n}.txt`), testInfo.outputPath(`window-${n}.png`)];
            writeFileSync(text, log.join("\n"));
            await testInfo.attach(`console-${n}`, { path: text, contentType: "text/plain" });
            if (!page.isClosed()) {
              await page.screenshot({ path: picture });
              await testInfo.attach(`window-${n}`, { path: picture, contentType: "image/png" });
            }
          }
          const trace = testInfo.outputPath(`trace-${n}.zip`);
          await window.tracing.stop(failed ? { path: trace } : {});
          if (failed) await testInfo.attach("trace", { path: trace, contentType: "application/zip" });
          await window.close();
        },
        () => web.close(),
      );
      await shell.launch();
      return new ArtCraft(page, shell, new SystemBrowser(web), account);
    });
    for (const close of closers) await close();
    // An error nothing caught is a failure even when the artist would not have noticed it.
    if (problems.length > 0) throw new Error(`Uncaught in ${APP_HOST}:\n${problems.join("\n\n")}`);
  },

  artcraft: async ({ newComputer }, use) => use(await newComputer()),
});
