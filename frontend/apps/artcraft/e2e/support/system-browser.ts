// AUTHORED-BY Claude Opus 5.6
import type { BrowserContext, Page } from "@playwright/test";
import { REDIRECT_URI } from "./hosts.mjs";
import type { PodAccount } from "./pod-server.js";

/**
 * The artist's own web browser, where the provider's pages open. It shares nothing with ArtCraft's
 * window. The pages belong to the Solid server and are used as they are.
 */
export class SystemBrowser {
  constructor(private readonly context: BrowserContext) {}

  /** Opens an address and signs in there. Answers the link the provider sends the artist back with. */
  async signIn(address: string, account: PodAccount): Promise<string> {
    const page = await this.context.newPage();
    const link = this.linkBack(page);
    await page.goto(address);
    const email = page.getByLabel("Email");
    const authorize = page.getByRole("button", { name: "Authorize" });
    await email.or(authorize).first().waitFor();
    // Someone who signed in here before is asked only for consent.
    if (await email.isVisible()) {
      await email.fill(account.email);
      await page.getByLabel("Password").fill(account.password);
      await page.getByRole("button", { name: "Log in" }).click();
    }
    await authorize.click();
    const callback = await link;
    await page.close();
    return callback;
  }

  private linkBack(page: Page): Promise<string> {
    return new Promise((resolve) => {
      // Chromium does not know the scheme, so the request fails after it was made, as it should.
      page.on("request", (request) => {
        if (request.url().startsWith(REDIRECT_URI)) resolve(request.url());
      });
    });
  }
}
