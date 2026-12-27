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
  podNotPrivate: /new folder in your pod would be open to other people/i,
  keepOld: /keep the old one/i,
  oldKept: /now a board of its own/i,
  connectLink: /keep your own copy/i,
  podSection: /solid pod/i,
  havePod: /i have a pod/i,
  needPod: /i need a pod/i,
  signUp: /^sign up at/i,
  connectTo: /^connect to/i,
  connectAgain: /^connect to .* again$/i,
  forgetService: /^forget it/i,
  podAddress: /pod's address/i,
  connected: /^connected to/i,
  notConnected: /not connected|signed out of/i,
  waitingForBrowser: /sign in at .* browser/i,
  cancelled: /cancelled/i,
  pressConnect: /press connect/i,
  stoppedAsking: /stopped asking/i,
  notAnAddress: /pod address/i,
  signInFailed: /did not finish/i,
  signInAgain: /sign in again/i,
  anotherAddress: /^use another address$/i,
  disconnected: /^disconnected/i,
  stopConnecting: /stop connecting/i,
  waitingForPod: /not answer|can.t reach|could not reach|trying again|try again/i,
  sessionEnded: /signed out of your pod/i,
  copyLibrary: /copy my library/i,
  copyLibraryFromMyPod: /copy my library to my pod/i,
  startCopying: /start copying/i,
  finishedCopying: /finished copying/i,
  myPod: /^my pod/i,
  moreActions: /^more actions/i,
  deleteFromPod: /delete from pod/i,
  deleteQuestion: /^delete .*from your pod/i,
  podCopyGoesToo: /cop(y|ies) in your pod/i,
  sceneCopiesStay: /3D scene copies stay in your pod/i,
  saveToComputer: /save to computer/i,
  selectedItems: /selected/i,
  podNotAnswering: /pod is not answering/i,
  generate: /^generate/i,
  home: "Home",
  uploadAndUse: /^upload/i,
  openFromPod: /open from my pod/i,
  // Not the pod button of the top bar, whose name also ends so. The second is a board whose pictures are not on the pod.
  boardSaved: /^(saved to your pod|board saved)/i,
  boardUpdated: /changed on another computer/i,
  twoVersions: /two versions of this board/i,
  keepBoth: /^keep both/i,
  fromThisComputer: /from this computer/i,
  connectAPod: /connect a pod/i,
  sceneSaved: (name: string) => new RegExp(`${name}.*on your pod`, "i"),
  setItUp: /^set it up$/i,
  seeIt: /^see it$/i,
  firstSaved: /picture is in your pod/i,
  libraryCopied: (n: number) => new RegExp(`library is in your pod: ${n} items`, "i"),
  pausedForOthers: /other people may be able to see/i,
  checkAgain: /^check again$/i,
  seeWhich: /^see which$/i,
  topBarPod: /^solid pod:/i,
  ready: /new work is copied/i,
  savedAll: (n: number) => new RegExp(`\\b${n} items? saved|in your pod: ${n} items?\\b`, "i"),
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

  /** The offer in a library with nothing in it yet. */
  async openPodSettingsFromEmptyLibrary(): Promise<void> {
    await this.openLibrary();
    await this.library.getByRole("button", { name: WORDS.setItUp }).click();
    await expect(this.pod).toBeVisible();
  }

  /** Types an address and presses Connect. */
  async askToConnect(address = this.account.address): Promise<void> {
    await this.pod.getByRole("button", { name: WORDS.havePod }).click();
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

  /** ArtCraft has made its library on the pod and waits for work. */
  async expectReady(): Promise<void> {
    await this.closeEverything();
    await expect(this.podInTopBar).toHaveAccessibleName(WORDS.ready);
  }

  /** The whole way from an ordinary window to a connected pod. */
  async connect(): Promise<void> {
    await this.openPodSettings();
    await this.askToConnect();
    await this.agree(`https://${this.account.address}`);
    await this.signInInBrowser();
    await this.expectConnected();
  }

  /** Stops waiting for the browser. */
  async cancelSignIn(): Promise<void> {
    await this.pod.getByRole("button", { name: /cancel/i }).click();
    await expect(this.podStatus).toContainText(WORDS.cancelled);
  }
  /** Tries once more at an address that never got as far as a connection: it is still in the box. */
  async tryAgain(): Promise<void> {
    await this.connectButton.click();
    await this.agree(`https://${this.account.address}`);
    await this.signInInBrowser();
    await this.expectConnected();
  }
  async signInAgain(): Promise<void> {
    await this.pod.getByRole("button", { name: WORDS.signInAgain }).click();
    await this.agree(`https://${this.account.address}`);
    await this.signInInBrowser();
    await this.expectConnected();
  }

  /** Presses Disconnect and means it. */
  async disconnect(): Promise<void> {
    await this.openPodSettings();
    await this.pod.getByRole("button", { name: "Disconnect" }).click();
    await this.pod.getByRole("alertdialog").getByRole("button", { name: "Disconnect" }).click();
  }
  /** What Settings says once nothing of the pod is left on this computer. */
  async expectDisconnected(): Promise<void> {
    // The window is built again, twice, and comes back on Home, which says so.
    await expect.poll(() => this.shell.finishedWithPod).toBe(true);
    await expect(this.page.getByText(WORDS.disconnected).first()).toBeVisible();
    await this.openPodSettings();
    await expect(this.podStatus).toContainText(WORDS.disconnected);
    await expect(this.pod.getByRole("button", { name: WORDS.havePod })).toBeVisible();
  }
  /** After a disconnect: the service of last time, without typing it. */
  get connectAgainButton(): Locator {
    return this.pod.getByRole("button", { name: WORDS.connectAgain });
  }
  async connectAgain(): Promise<void> {
    await this.connectAgainButton.click();
    await this.agree(`https://${this.account.address}`);
    await this.signInInBrowser();
    await this.expectConnected();
  }
  async forgetService(): Promise<void> {
    await this.pod.getByRole("button", { name: WORDS.forgetService }).click();
    await expect(this.connectAgainButton).toHaveCount(0);
  }
  /** For an artist without a pod: opens the first service's own sign-up page. */
  async signUpSomewhere(): Promise<Locator> {
    await this.pod.getByRole("button", { name: WORDS.needPod }).click();
    await this.pod.getByRole("button", { name: WORDS.signUp }).first().click();
    return this.pod.getByRole("button", { name: WORDS.connectTo });
  }
  /** A person who never got connected goes back to ArtCraft without a pod. */
  async stopConnecting(): Promise<void> {
    await this.pod.getByRole("button", { name: WORDS.stopConnecting }).click();
    await this.pod.getByRole("alertdialog").getByRole("button", { name: WORDS.stopConnecting }).click();
  }

  async expectAddressRefused(): Promise<void> {
    await expect(this.pod.getByRole("alert")).toContainText(WORDS.notAnAddress);
    await expect(this.connectButton).toBeVisible();
  }
  async expectMayAskAgain(): Promise<void> {
    await expect(this.podStatus).toContainText(WORDS.pressConnect);
  }
  /** The address the artist typed, still in the box to go on from. */
  async expectAddressKept(address: string): Promise<void> {
    await expect(this.pod.getByLabel(WORDS.podAddress)).toHaveValue(address);
    await expect(this.connectButton).toBeVisible();
  }
  async expectAskedTooOften(): Promise<void> {
    await expect(this.pod.getByRole("alert")).toContainText(WORDS.stoppedAsking);
  }
  async expectSignInFailed(): Promise<void> {
    await expect(this.pod.getByRole("alert").or(this.podStatus).filter({ hasText: WORDS.signInFailed })).toBeVisible();
  }
  async expectNotConnected(): Promise<void> {
    await expect(this.podInTopBar).toHaveAccessibleName(WORDS.notConnected);
  }
  async expectSessionEnded(): Promise<void> {
    await expect(this.pod).toContainText(WORDS.sessionEnded);
  }
  /** Either place that speaks of the copy to the pod says that the pod is what it waits for. */
  async expectWaitingForPod(): Promise<void> {
    await expect(this.podInTopBar).toHaveAccessibleName(WORDS.waitingForPod);
  }

  /** Copying has stopped because others may see its folder, and Settings names it. */
  async expectPausedForOthers(folder: string): Promise<void> {
    await this.openPodSettings();
    await expect(this.pod).toContainText(WORDS.pausedForOthers);
    await expect(this.pod).toContainText(folder);
  }
  /** The pod would let others see a new folder: nothing is made in it, and the artist is told. */
  async expectPodNotPrivate(): Promise<void> {
    await this.openPodSettings();
    await expect(this.page.getByText(WORDS.podNotPrivate).first()).toBeVisible({ timeout: 40_000 });
  }

  async checkAgain(): Promise<void> {
    await this.pod.getByRole("button", { name: WORDS.checkAgain }).click();
  }
  /** Opens the list of what is not in the pod. */
  async whatWasNotCopied(): Promise<Locator> {
    await this.openPodSettings();
    await this.pod.getByRole("button", { name: WORDS.seeWhich }).click();
    return this.pod.getByRole("listitem");
  }

  async copyLibrary(): Promise<void> {
    await this.openPodSettings();
    await this.pod.getByRole("button", { name: WORDS.copyLibrary }).click();
    await this.pod.getByRole("alertdialog").getByRole("button", { name: WORDS.startCopying }).click();
  }
  /** From an empty My pod: its button leads straight to the question in Settings, answered there. */
  async copyLibraryFromMyPod(): Promise<void> {
    await this.openLibrarySource();
    await this.page.getByRole("button", { name: WORDS.copyLibraryFromMyPod }).click();
    const question = this.pod.getByRole("alertdialog");
    await expect(question).toBeFocused();
    await question.getByRole("button", { name: WORDS.startCopying }).click();
  }
  get copyProgress(): Locator {
    return this.pod.getByRole("progressbar");
  }
  async expectLibraryCopied(): Promise<void> {
    await expect(this.pod.getByRole("status").filter({ hasText: WORDS.finishedCopying })).toBeVisible({ timeout: 60_000 });
  }

  /** The notice, wherever the artist is, that the first picture made with a pod is there. */
  get firstPictureNotice(): Locator {
    return this.page.getByRole("status").filter({ hasText: WORDS.firstSaved });
  }
  libraryCopiedNotice(count: number): Locator {
    return this.page.getByRole("status").filter({ hasText: WORDS.libraryCopied(count) });
  }
  /** Uses the button of a notice, by keyboard, which leads to the pod's page of the library. */
  async seeIt(notice: Locator): Promise<void> {
    await notice.getByRole("button", { name: WORDS.seeIt }).press("Enter");
    await expect(this.page.getByRole("search", { name: WORDS.myPod })).toBeVisible();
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

  /** By the first icon of the top bar. */
  private async goHome(): Promise<void> {
    await this.closeEverything();
    await this.page.getByRole("navigation").getByRole("button", { name: WORDS.home, exact: true }).click();
  }
  private async openFromHome(tool: RegExp): Promise<void> {
    await this.goHome();
    await this.page.getByRole("main").getByRole("button", { name: tool }).click();
  }

  async openLibrary(): Promise<void> {
    await this.closeEverything();
    await this.page.getByRole("button", { name: "My Library" }).click();
    await expect(this.library).toBeVisible();
  }

  private get generateButton(): Locator {
    return this.page.getByRole("button", { name: WORDS.generate });
  }

  /** Writes a prompt on the Create Image page and generates. */
  async createImage(prompt: string): Promise<void> {
    await this.closeEverything();
    const box = this.page.getByRole("textbox", { name: /describe what you want/i });
    if (!(await box.isVisible())) await this.openFromHome(/^create image/i);
    await box.fill(prompt);
    await this.generateButton.click();
  }

  // What is on the pod

  /** My Library, turned to the pod's own page. */
  async openMyPod(): Promise<void> {
    await this.openLibrary();
    await this.showMyPod();
  }
  /** My Library at the pod's page, whatever that has to say. */
  private async openLibrarySource(): Promise<void> {
    await this.closeEverything();
    await this.page.getByRole("button", { name: "My Library" }).click();
    await this.page.getByRole("group", { name: "Library source" }).getByRole("button", { name: WORDS.myPod }).click();
  }
  /** In whatever gallery is open. */
  async showMyPod(): Promise<void> {
    await this.page.getByRole("group", { name: "Library source" }).getByRole("button", { name: WORDS.myPod }).click();
    await expect(this.page.getByRole("search", { name: WORDS.myPod })).toBeVisible();
  }
  /** Every item on the page has a menu of its own. */
  get podItems(): Locator {
    return this.page.getByRole("button", { name: WORDS.moreActions });
  }
  podItem(name: string): Locator {
    return this.page.getByRole("button", { name, exact: true });
  }
  /** The large view of one item. */
  viewer(name: string): Locator {
    return this.page.getByRole("dialog", { name, exact: true });
  }
  async deleteFromPod(viewer: Locator): Promise<void> {
    await viewer.getByRole("button", { name: WORDS.deleteFromPod }).click();
    await this.meanIt();
  }
  /** The question before anything leaves the pod. */
  get deleteQuestion(): Locator {
    return this.page.getByRole("dialog", { name: WORDS.deleteQuestion });
  }
  async meanIt(): Promise<void> {
    await expect(this.deleteQuestion).toContainText(WORDS.sceneCopiesStay);
    await this.deleteQuestion.getByRole("button", { name: /^delete/i }).click();
  }

  /** Ticks items of My pod to do something with all of them. */
  async tick(...names: string[]): Promise<void> {
    for (const name of names) await this.page.getByRole("checkbox", { name: `Select ${name}`, exact: true }).click();
  }
  get ticked(): Locator {
    return this.page.getByRole("group", { name: WORDS.selectedItems });
  }
  async saveTicked(acceptFolder = true): Promise<void> {
    await expect(this.ticked.getByText(/one folder.*same name/i)).toBeVisible();
    await this.ticked.getByRole("button", { name: WORDS.saveToComputer }).click();
    const folder = await this.shell.dialog();
    expect(folder.title).toMatch(/choose a folder/i);
    await folder.answer(acceptFolder);
  }
  async deleteTicked(): Promise<void> {
    await this.ticked.getByRole("button", { name: WORDS.deleteFromPod }).click();
  }
  /** What My pod says came of it. */
  said(words: RegExp): Locator {
    return this.page.getByRole("status").filter({ hasText: words });
  }
  async expectPodNotAnswering(): Promise<void> {
    await expect(this.said(WORDS.podNotAnswering)).toBeAttached();
  }

  /** Ticks pictures of ArtCraft's own library and deletes them, reading first what goes with them. */
  async deleteFromLibrary(names: string[]): Promise<void> {
    await this.openLibrary();
    for (const name of names) await this.library.getByRole("checkbox", { name: `Select ${name}`, exact: true }).click();
    await this.library.getByRole("button", { name: /^delete/i }).click();
    const question = this.page.getByRole("dialog", { name: /^delete \d+ items?/i });
    await expect(question).toContainText(WORDS.podCopyGoesToo);
    await expect(question).toContainText(/copies in your pod stay if they have changed or ArtCraft can’t verify them.*the rest are deleted too/i);
    await expect(question).toContainText(WORDS.sceneCopiesStay);
    await question.getByRole("button", { name: "Delete", exact: true }).click();
    await expect(question).toBeHidden();
  }

  /** Every picture of the library can be ticked. */
  get pictures(): Locator {
    return this.library.getByRole("checkbox", { name: /^select/i });
  }
  /** The mark on each picture of the library that is on the pod. */
  get savedMarks(): Locator {
    return this.library.getByRole("img", { name: WORDS.savedBadge });
  }
  /** Pictures in My Library whose mark says that the pod does not have them yet. */
  async expectNotYetSaved(count: number): Promise<void> {
    await this.openLibrary();
    await expect(this.library.getByRole("img", { name: WORDS.savingBadge })).toHaveCount(count);
  }
  async expectSaved(count: number): Promise<void> {
    // A dialog hides the top bar from anyone who reads the page by role and name.
    await this.closeEverything();
    await expect(this.podInTopBar).toHaveAccessibleName(WORDS.savedAll(count));
  }

  // References

  /** Opens the library to choose a picture the next generation starts from. */
  async pickReference(): Promise<void> {
    await this.closeEverything();
    await this.page.getByRole("button", { name: "Reference", exact: true }).hover();
    await this.page.getByRole("button", { name: /from library/i }).click();
    await expect(this.library).toBeVisible();
  }
  async usePodPicture(name: string): Promise<void> {
    await this.podItem(name).click();
    await this.page.getByRole("button", { name: WORDS.uploadAndUse }).click();
    await expect(this.library).toBeHidden();
  }

  // Mood boards

  async openMoodBoards(): Promise<void> {
    await this.openFromHome(/^moodboard/i);
    await expect(this.page.getByRole("button", { name: "Switch board" })).toBeVisible();
  }
  async addToBoard(names: string[]): Promise<void> {
    await this.page.getByRole("button", { name: "From library" }).first().click();
    for (const name of names) await this.library.getByRole("button", { name, exact: true }).click();
    await this.library.getByRole("button", { name: /^use selected/i }).click();
    await expect(this.library).toBeHidden();
  }
  async writeNote(text: string): Promise<void> {
    await this.page.getByRole("button", { name: "Add note" }).click();
    // It is a card that says "Note" until it is opened.
    await this.page.getByText("Note", { exact: true }).dblclick();
    const note = this.page.getByPlaceholder(/write a note/i);
    await note.fill(text);
    await note.press("Enter");
    await expect(this.page.getByText(text)).toBeVisible();
  }
  async expectBoardSaved(): Promise<void> {
    await expect(this.page.getByRole("button", { name: WORDS.boardSaved })).toBeVisible();
  }
  /** From the list of boards on the pod. */
  async openBoardFromPod(): Promise<void> {
    await this.page.getByRole("button", { name: WORDS.openFromPod }).first().click();
    const list = this.page.getByRole("dialog", { name: /from your pod/i });
    await list.getByRole("button", { name: /^open/i }).click();
    await expect(list).toBeHidden();
  }

  /** Away from the board and back to it. */
  async comeBackToBoard(): Promise<void> {
    await this.goHome();
    await this.openMoodBoards();
  }
  /** ArtCraft says by itself that the board now shows the newer version. */
  async expectBoardUpdated(): Promise<void> {
    await expect(this.page.getByText(WORDS.boardUpdated)).toBeVisible();
  }
  async keepOldVersionToo(): Promise<void> {
    await this.page.getByRole("button", { name: WORDS.keepOld }).click();
    await expect(this.page.getByText(WORDS.oldKept)).toBeVisible();
  }

  async expectTwoVersions(): Promise<void> {
    await expect(this.page.getByRole("button", { name: WORDS.twoVersions })).toBeVisible({ timeout: 40_000 });
  }
  async keepBothVersions(): Promise<void> {
    await this.page.getByRole("button", { name: WORDS.twoVersions }).click();
    await this.page.getByRole("button", { name: WORDS.keepBoth }).click();
    await expect(this.page.getByRole("status").filter({ hasText: WORDS.fromThisComputer })).toBeVisible();
    await this.page.keyboard.press("Escape");
  }
  /** The board that "Keep both" made of the version of this computer. */
  async openVersionOfThisComputer(): Promise<void> {
    await this.page.getByRole("button", { name: "Switch board" }).click();
    await this.page.getByRole("button", { name: WORDS.fromThisComputer }).first().click();
  }
  /** From a place that could not reach the pod to where its address is typed. */
  async useAnotherAddressFromBoards(): Promise<void> {
    await this.page.getByRole("button", { name: "Switch board" }).click();
    await this.page.getByRole("button", { name: WORDS.openFromPod }).first().click();
    const list = this.page.getByRole("dialog", { name: /from your pod/i });
    await list.getByRole("button", { name: WORDS.anotherAddress }).click();
    await expect(list).toBeHidden();
    await expect(this.pod).toBeVisible();
  }
  async useAnotherAddressFromMyPod(): Promise<void> {
    await this.openLibrarySource();
    await this.page.getByRole("button", { name: WORDS.anotherAddress }).click();
    await expect(this.pod).toBeVisible();
  }
  /** Settings has the keyboard: Tab goes from one of its controls to the next, and one Escape closes it. */
  async expectKeyboardInSettings(): Promise<void> {
    const settings = this.page.getByRole("dialog").filter({ has: this.pod });
    const focused = settings.locator(":focus");
    await expect(focused).toHaveCount(1);
    await this.page.keyboard.press("Tab");
    const first = await focused.evaluate((element) => element.outerHTML);
    await this.page.keyboard.press("Tab");
    expect(await focused.evaluate((element) => element.outerHTML)).not.toBe(first);
    await this.page.keyboard.press("Escape");
    await expect(this.pod).toBeHidden();
  }
  /** Without a pod the same entry leads to connecting one. */
  async connectFromBoards(): Promise<void> {
    await this.page.getByRole("button", { name: "Switch board" }).click();
    await this.page.getByRole("button", { name: WORDS.openFromPod }).first().click();
    await this.page.getByRole("dialog", { name: /from your pod/i }).getByRole("button", { name: WORDS.connectAPod }).click();
    await expect(this.pod).toBeVisible();
  }

  // The 3D stage

  async openStage(): Promise<void> {
    await this.openFromHome(/^3d stage/i);
    await expect(this.sceneMenu).toBeVisible();
  }
  private get sceneMenu(): Locator {
    return this.page.getByRole("button", { name: "File", exact: true });
  }
  /** The scene's own list of what stands on the stage. */
  onStage(name: string): Locator {
    return this.page.getByRole("button", { name: new RegExp(`^${name}`) });
  }
  /** Presets come onto the stage by dragging only (A6). */
  async dragOntoStage(name: string): Promise<void> {
    await this.page.getByRole("button", { name: "Add", exact: true }).click();
    const preset = this.page.getByRole("gridcell").filter({ has: this.page.getByRole("img", { name, exact: true }) }).first();
    await preset.scrollIntoViewIfNeeded();
    await preset.hover();
    await this.page.mouse.down();
    await this.page.mouse.move(900, 600, { steps: 15 });
    await this.page.mouse.up();
    await this.closeEverything();
    await expect(this.onStage(name)).toBeVisible();
  }
  async saveScene(name: string, mode: "new" | "update" = "new"): Promise<void> {
    const saved = this.page.getByText(WORDS.sceneSaved(name));
    if (mode === "update") await expect(saved).toBeHidden();
    await this.sceneMenu.click();
    await this.page.getByRole("menuitem", { name: /^save scene ctrl/i }).click();
    if (mode === "new") {
      const dialog = this.page.getByRole("dialog", { name: /save scene/i });
      await dialog.getByRole("textbox").fill(name);
      await dialog.getByRole("button", { name: "Save", exact: true }).click();
      await expect(dialog).toBeHidden();
    }
    // The scene takes its new name when ArtCraft has it.
    await expect(this.page.getByRole("navigation").getByRole("button", { name })).toBeVisible();
    // Drawn without a graphics card, the open stage slows every request; the artist goes on elsewhere.
    await this.goHome();
    await expect(saved).toBeVisible();
  }
  async openSceneFromPod(name: string): Promise<void> {
    await this.sceneMenu.click();
    await this.page.getByRole("menuitem", { name: WORDS.openFromPod }).click();
    const list = this.page.getByRole("dialog", { name: /from your pod/i });
    await list.getByRole("button", { name: new RegExp(`^open ${name}`, "i") }).click();
    await expect(list).toBeHidden();
  }
}
