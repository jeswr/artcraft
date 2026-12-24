// AUTHORED-BY Claude Opus 5.6
import { expect, type Locator, type Page } from "@playwright/test";
import type { PodAccount } from "./pod-server.js";
import type { NativeDialog } from "./pod-mode.js";
import type { Shell } from "./shell.js";
import type { SystemBrowser } from "./system-browser.js";

/**
 * Every word of the app the journeys look for, in one place: short, stable parts, so that a better
 * sentence breaks no test. A control that cannot be found by its role and name is a fault of the app.
 */
const WORDS = {
  connectLink: /connect a solid pod/i,
  podSection: /solid pod/i,
  podAddress: /pod's address/i,
  connected: /^connected to/i,
  notConnected: /not connected/i,
  waitingForBrowser: /sign in at .* browser/i,
  cancelled: /cancelled/i,
  topBarPod: /^solid pod:/i,
  savedAll: (n: number) => new RegExp(`\\b${n} items? saved`, "i"),
  savedBadge: /^saved to pod/i,
  savingBadge: /saving to pod|not yet saved|try again to save/i,
};

/** ArtCraft on one computer, used the way the artist uses it. */
export class ArtCraft {
  readonly library: Locator;

  constructor(
    readonly page: Page,
    readonly shell: Shell,
    readonly browser: SystemBrowser,
    readonly account: PodAccount,
  ) {
    this.library = page.getByRole("dialog").filter({ has: page.getByRole("button", { name: "Refresh list" }) });
  }

  // The pod, in Settings and in the top bar

  get pod(): Locator {
    return this.page.getByRole("region", { name: WORDS.podSection });
  }
  /** What Settings says about the connection. */
  get podStatus(): Locator {
    return this.pod.getByRole("status").first();
  }
  get podInTopBar(): Locator {
    return this.page.getByRole("button", { name: WORDS.topBarPod });
  }
  private get connectButton(): Locator {
    return this.pod.getByRole("button", { name: "Connect", exact: true });
  }

  async openPodSettings(): Promise<void> {
    if (await this.pod.isVisible()) return;
    await this.closeEverything();
    await this.page.getByRole("button", { name: "Settings" }).click();
    await this.page.getByRole("button", { name: "Accounts" }).click();
    await expect(this.pod).toBeVisible();
  }

  /** The quiet way in: a link beside My Library's own controls. */
  async openPodSettingsFromLibrary(): Promise<void> {
    await this.openLibrary();
    await this.library.getByRole("button", { name: WORDS.connectLink }).click();
    await expect(this.pod).toBeVisible();
  }

  /** Types an address and presses Connect. */
  async askToConnect(address = this.account.address): Promise<void> {
    await this.pod.getByLabel(WORDS.podAddress).fill(address);
    await this.connectButton.click();
  }

  /** Reads ArtCraft's native question, which has to name the place, and agrees. */
  async agree(about: string): Promise<NativeDialog> {
    const dialog = await this.shell.dialog();
    expect(dialog.message).toContain(about);
    await dialog.answer(true);
    return dialog;
  }

  /** Goes to the browser ArtCraft opened, signs in there, and comes back. */
  async signInInBrowser(): Promise<void> {
    const address = await this.shell.openedAddress();
    await expect(this.podStatus).toContainText(WORDS.waitingForBrowser);
    await this.shell.deliverLink(await this.browser.signIn(address, this.account));
  }

  async expectConnected(): Promise<void> {
    await expect(this.podStatus).toContainText(WORDS.connected);
    await expect(this.podStatus).toContainText(this.account.address);
  }

  /** The whole way from an ordinary window to a connected pod. */
  async connect(): Promise<void> {
    await this.openPodSettings();
    await this.askToConnect();
    await this.agree(`https://${this.account.address}`);
    await this.signInInBrowser();
    await this.expectConnected();
  }

  // Making and finding work

  async closeEverything(): Promise<void> {
    const dialogs = this.page.getByRole("dialog");
    while ((await dialogs.count()) > 0) {
      const before = await dialogs.count();
      await this.page.keyboard.press("Escape");
      await expect.poll(() => dialogs.count()).toBeLessThan(before);
    }
  }

  async openLibrary(): Promise<void> {
    await this.closeEverything();
    await this.page.getByRole("button", { name: "My Library" }).click();
    await expect(this.library).toBeVisible();
  }

  /** It has an arrow for a face and no name (A1 in the README), so it is found beside one that has. */
  private get generateButton(): Locator {
    return this.page.getByRole("button", { name: /^clear prompt/i }).locator("xpath=following::button[1]");
  }

  /** Writes a prompt on the Create Image page and generates. */
  async createImage(prompt: string): Promise<void> {
    await this.closeEverything();
    const box = this.page.getByRole("textbox", { name: /describe what you want/i });
    if (!(await box.isVisible())) await this.page.getByRole("button", { name: /^create image/i }).click();
    await box.fill(prompt);
    await this.generateButton.click();
  }

  /** The mark on each picture of the library that is on the pod. */
  get savedMarks(): Locator {
    return this.library.getByRole("img", { name: WORDS.savedBadge });
  }
  async expectSaved(count: number): Promise<void> {
    await expect(this.podInTopBar).toHaveAccessibleName(WORDS.savedAll(count));
  }
}
