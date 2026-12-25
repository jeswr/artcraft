// AUTHORED-BY Claude Opus 5.6
import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { installBridge } from "./bridge.js";
import type { Front } from "./front.js";
import { type HostedArtCraft, sessionUser } from "./hosted.js";
import { API_HOST, APP_HOST } from "./hosts.mjs";
import { type NativeDialog, PodMode } from "./pod-mode.js";

interface HttpRequest {
  method: string;
  url: string;
  headers: [string, string][];
  data: number[] | null;
}
interface OpenDialog extends NativeDialog {
  /** Presses a button, after long enough to have read the question. */
  answer(agree: boolean): Promise<void>;
}

const success = (payload: unknown = {}) => ({ status: "success", payload });
const IMAGE_BY_ARTCRAFT = { action: "generate_image", service: "artcraft", model: null };

/**
 * ArtCraft's desktop shell, for a window that runs in Chromium: it answers the page's Tauri commands,
 * shows its native dialogs to the test, hands addresses to the artist's browser and brings the
 * sign-in link back. One shell is one computer.
 */
export class Shell {
  /** Commands the page sent that nothing here answers: a new one in the app, or a gap in this file. */
  readonly unanswered = new Set<string>();
  /** Addresses the page asked to open in the artist's own browser. */
  readonly opened: string[] = [];
  /** Native file and folder choices, with a way to simulate a disk error partway through. */
  readonly savedFiles: { name: string; bytes: Buffer }[] = [];
  readonly failWrites = new Set<string>();
  folderChoices = 0;
  singleFileChoices = 0;
  private folder: string | null = null;
  /** What the page asked to have generated. */
  readonly asked: Record<string, unknown>[] = [];

  private readonly podMode = new PodMode((dialog) => this.show(dialog), () => this.buildWindow(), () => Date.now() + this.skipped);
  private readonly requests = new Map<number, HttpRequest>();
  private readonly dialogs = new Waiting<OpenDialog>();
  private readonly addresses = new Waiting<string>();
  private nextId = 1;
  private windows = 0;
  private building = false;
  private script: { dispose(): Promise<void> } | null = null;
  /** Time the artist spent reading or waiting, which the test does not. */
  private skipped = 0;

  private constructor(
    readonly page: Page,
    private readonly front: Front,
    private readonly hosted: HostedArtCraft,
  ) {}

  static async install(page: Page, front: Front, hosted: HostedArtCraft): Promise<Shell> {
    const shell = new Shell(page, front, hosted);
    await page.exposeBinding("__e2eInvoke", async (_, command: string, args: string) => {
      try {
        return { ok: true, value: (await shell.command(command, JSON.parse(args) as Record<string, never>)) ?? null };
      } catch (error) {
        return { ok: false, value: error instanceof Error ? error.message : error };
      }
    });
    return shell;
  }

  /** Opens ArtCraft; if it was open, this is quitting and opening it again. */
  async launch(): Promise<void> {
    this.podMode.restarted();
    await this.buildWindow();
  }

  /** The next question ArtCraft asks in a native dialog. */
  dialog(): Promise<OpenDialog> {
    return this.dialogs.next("a native dialog");
  }

  /** The next address ArtCraft opens in the browser. */
  openedAddress(): Promise<string> {
    return this.addresses.next("an address opened in the browser");
  }

  /** The operating system hands ArtCraft a link with its own scheme. */
  async deliverLink(link: string): Promise<void> {
    await this.emit("deep-link://new-url", [link]);
  }

  /** An ordinary window stands, with nothing of a pod's sign-in left to clear. */
  get finishedWithPod(): boolean {
    return !this.podMode.restricted && !this.building;
  }

  /** Lets time pass for the shell's own waits between dialogs. */
  waitFor(ms: number): void {
    this.skipped += ms;
  }

  private async emit(event: string, payload: unknown): Promise<void> {
    await this.page.evaluate(([name, data]) => (window as unknown as { __e2eEmit(n: unknown, d: unknown): void }).__e2eEmit(name, data), [event, payload]);
  }

  /** Every event the app's own Rust code sends is wrapped like this. */
  private announce(event: string, data: unknown): Promise<void> {
    return this.emit(event, { status: "success", data });
  }

  private async buildWindow(): Promise<void> {
    this.building = true;
    await this.script?.dispose();
    this.script = await this.page.addInitScript(installBridge, this.podMode.facts(String(++this.windows)));
    this.front.policy = this.podMode.policy();
    await this.page.goto(`https://${APP_HOST}/`, { waitUntil: "domcontentloaded" });
    this.building = false;
  }

  private show(dialog: NativeDialog): Promise<{ accepted: boolean; shownFor: number }> {
    const opened = Date.now() + this.skipped;
    return new Promise((resolve) => {
      this.dialogs.push({
        ...dialog,
        answer: (agree) => {
          this.skipped += 2_000;
          resolve({ accepted: agree, shownFor: Date.now() + this.skipped - opened });
          return Promise.resolve();
        },
      });
    });
  }

  private async command(command: string, args: Record<string, never>): Promise<unknown> {
    if (command.startsWith("pod_mode_")) return this.podMode.command(command, args);
    switch (command) {
      case "plugin:opener|open_url":
        this.opened.push(args.url);
        this.addresses.push(args.url);
        return null;
      case "plugin:http|fetch": {
        const id = this.nextId++;
        this.requests.set(id, args.clientConfig);
        return id;
      }
      case "plugin:http|fetch_cancel":
        this.requests.delete(args.rid);
        return null;
      case "plugin:http|fetch_send":
        return this.send(args.rid);
      case "plugin:window|is_maximized":
      case "plugin:window|is_fullscreen":
        return false;
      case "storyteller_get_login_session_command":
        return sessionUser;
      case "storyteller_get_credits_command":
        return success({ free_credits: 0, monthly_credits: 0, banked_credits: 500, sum_total_credits: 500 });
      case "storyteller_get_subscription_command":
        return success({ active_subscription: null });
      case "get_app_info_command":
        return success({
          artcraft_version: "0.0.0",
          build_timestamp: "2026-12-01T00:00:00Z",
          git_commit_id: null,
          git_commit_short_id: null,
          git_commit_timestamp: null,
          os_platform: "linux",
          os_version: "0",
          storyteller_host: `https://${API_HOST}`,
          artcraft_root_directory: "/home/marie/Artcraft",
          download_directory: "/home/marie/Artcraft/downloads",
        });
      case "get_app_preferences_command":
        return { preferences: { preferred_download_directory: "downloads", auto_download: false, play_sounds: false } };
      case "get_task_queue_command":
        return success({ tasks: [] });
      case "grok_get_credential_info_command":
      case "midjourney_get_credential_info_command":
        return success({ maybe_email: null, can_clear_state: false });
      case "list_image_models_command":
      case "list_video_models_command":
      case "estimate_image_cost_command":
      case "estimate_video_cost_command":
        // The app has its own list of models and shows no price without one.
        throw "ArtCraft could not be reached";
      case "generate_image_command":
        return this.generate(args.request);
      case "pod_choose_save_folder_command": {
        this.folderChoices++;
        const choice = await this.show({ title: `Choose a folder for ${args.count} files`, message: "", accept: "Choose folder" });
        if (!choice.accepted) return null;
        this.folder = randomUUID();
        return this.folder;
      }
      case "pod_close_save_folder_command":
        if (this.folder === args.id) this.folder = null;
        return null;
      case "pod_save_file_command": {
        const { bytes, headers } = args as unknown as { bytes: string; headers: Record<string, string> };
        const folder = headers["x-pod-folder"];
        if (folder === undefined) this.singleFileChoices++;
        else if (this.folder !== folder) throw "not_allowed";
        const name = decodeURIComponent(headers["x-pod-name"] ?? "");
        if (this.failWrites.has(name)) throw "write_failed";
        this.savedFiles.push({ name, bytes: Buffer.from(bytes, "base64") });
        return "saved";
      }
      case "media_file_delete_command": {
        const token = (args.request as { media_file_token: string }).media_file_token;
        if (!this.hosted.remove(token)) throw { status: "server_error", error_message: "delete failed" };
        await this.announce("media_file_deleted_event", { media_file_token: token });
        return success({ success: true });
      }
      default:
        this.unanswered.add(command);
        throw `not answered by the test shell: ${command}`;
    }
  }

  /** A generation that finishes at once: the picture is in the library when the app hears of it. */
  private generate(request: Record<string, unknown>): unknown {
    this.asked.push(request);
    const finish = async () => {
      await this.announce("generation-enqueue-success-event", IMAGE_BY_ARTCRAFT);
      const made = this.hosted.addPicture();
      await this.announce("text_to_image_generation_complete_event", {
        generated_images: [{ media_token: made.token, cdn_url: made.url, maybe_thumbnail_template: null }],
        maybe_frontend_subscriber_id: request.frontend_subscriber_id ?? null,
        maybe_frontend_subscriber_payload: null,
      });
      await this.announce("generation-complete-event", IMAGE_BY_ARTCRAFT);
    };
    // After the command's own answer, as the shell's job poller would.
    setTimeout(() => void finish().catch(() => undefined), 0);
    return success();
  }

  /** The page's hosted requests, which the real shell makes for it. */
  private send(id: number): unknown {
    const request = this.requests.get(id);
    this.requests.delete(id);
    if (!request) throw "Request cancelled";
    const answer = this.hosted.handle({
      method: request.method,
      url: new URL(request.url),
      contentType: request.headers.find(([name]) => name.toLowerCase() === "content-type")?.[1] ?? "",
      body: Buffer.from(request.data ?? []),
    });
    return {
      status: answer.status,
      statusText: "",
      url: request.url,
      headers: [["content-type", answer.contentType]],
      rid: id,
      body: answer.body.toString("base64"),
    };
  }
}

/** Things that arrive in order, and a way to wait for the next one that says what it waited for. */
class Waiting<T> {
  private readonly arrived: T[] = [];
  private takers: ((value: T) => void)[] = [];

  push(value: T): void {
    const taker = this.takers.shift();
    if (taker) taker(value);
    else this.arrived.push(value);
  }

  next(what: string, timeout = 20_000): Promise<T> {
    const ready = this.arrived.shift();
    if (ready) return Promise.resolve(ready);
    return new Promise((resolve, reject) => {
      const taker = (value: T) => {
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => {
        this.takers = this.takers.filter((other) => other !== taker);
        reject(new Error(`Waited ${timeout / 1000} s for ${what}, and none came.`));
      }, timeout);
      this.takers.push(taker);
    });
  }
}
