// AUTHORED-BY Claude Opus 5.6
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildPodModeCsp, HOSTED_CONNECT_SOURCES } from "../../../../libs/pod-mode/src/lib/csp.js";
import { parseOrigin } from "../../../../libs/pod-mode/src/lib/origins.js";
import { APP_IDENTIFIER, CLIENT_ID } from "./hosts.mjs";
import type { WindowFacts } from "./bridge.js";

/** A native dialog of the shell, as the artist sees it. */
export interface NativeDialog {
  title: string;
  message: string;
  /** The label of the button that agrees; the other says Cancel. */
  accept: string;
}
type Purpose = "profile" | "storage" | "sign-in" | "app-identity";

const MIN_DIALOG_DISPLAY_MS = 800;
const COOLDOWN_MS = 5_000;
const MAX_COOLDOWN_MS = 5 * 60_000;
const MAX_ENTER_PROMPTS = 6;
const MAX_ISSUER_DECLINES = 3;
const MAX_STORAGE_PROMPTS = 12;
const MAX_STORAGE_ORIGINS = 8;
const MAX_SIGN_IN_AGAIN_PROMPTS = 6;

interface PodModeRecord {
  enabled: boolean;
  issuer: string | null;
  storageOrigins: string[];
  credentialsMayExist: boolean;
  storagePrompts: number;
  refusedOrigins: string[];
  enterPrompts: number;
  /** Once for each refusal. */
  declinedIssuers: string[];
}
const ordinary = (): PodModeRecord => ({
  enabled: false,
  issuer: null,
  storageOrigins: [],
  credentialsMayExist: false,
  storagePrompts: 0,
  refusedOrigins: [],
  enterPrompts: 0,
  declinedIssuers: [],
});

const PROMPTS: Record<Purpose, { title: string; accept: string; about: string }> = {
  storage: { title: "Is this where your pod is?", accept: "Allow", about: "ArtCraft wants to connect to:" },
  profile: { title: "Is this where your profile is?", accept: "Allow", about: "ArtCraft needs to read your profile, the page that says where your pod is, from:" },
  "sign-in": { title: "Is this where you sign in?", accept: "Allow", about: "ArtCraft was told that you sign in to your pod at:" },
  "app-identity": { title: "Let your pod check that this is ArtCraft?", accept: "Allow", about: "ArtCraft needs to read its own page at:" },
};

const TAURI_CONFIG = JSON.parse(readFileSync(fileURLToPath(new URL("../../../../../crates/desktop/artcraft/tauri.conf.json", import.meta.url)), "utf8")) as {
  app: { security: { csp: Record<string, string | string[]> } };
};
const staticPolicy = Object.entries(TAURI_CONFIG.app.security.csp)
  .map(([name, sources]) => `${name} ${[sources].flat().join(" ")}`)
  .join("; ");

/**
 * The shell's side of pod mode: a stand-in for `crates/lib/pod_mode` (controller, transitions and
 * record), which its own Rust tests cover. Same questions, same limits, same words for failures; no
 * file is written, because a test's computer lasts as long as the object.
 */
export class PodMode {
  private record = ordinary();
  private fresh: string | null = null;
  private signInAt: string[] = [];
  private signInAgainPrompts = 0;
  private declines = 0;
  private waitUntil = 0;
  private busy = false;

  constructor(
    private readonly ask: (dialog: NativeDialog) => Promise<{ accepted: boolean; shownFor: number }>,
    private readonly rebuild: () => Promise<void>,
    private readonly now: () => number,
  ) {}

  /** ArtCraft was closed and opened again. */
  restarted(): void {
    this.fresh = null;
    this.signInAt = [];
    this.signInAgainPrompts = 0;
    this.declines = 0;
    this.waitUntil = 0;
    if (!this.record.enabled) this.record = { ...ordinary(), credentialsMayExist: this.record.credentialsMayExist };
  }

  get restricted(): boolean {
    return this.record.enabled || this.record.credentialsMayExist;
  }

  policy(): string {
    if (!this.restricted) return staticPolicy;
    const { issuer, storageOrigins } = this.record;
    return buildPodModeCsp({ ...(issuer ? { issuer } : {}), storage: storageOrigins }, HOSTED_CONNECT_SOURCES);
  }

  facts(generation: string): WindowFacts {
    const { enabled, issuer, storageOrigins } = this.record;
    const fresh = enabled && this.fresh && (issuer === this.fresh || storageOrigins.includes(this.fresh)) ? this.fresh : null;
    return {
      identifier: APP_IDENTIFIER,
      generation,
      podMode: {
        enabled,
        ...(enabled && issuer ? { issuer } : {}),
        storageOrigins: enabled ? [...storageOrigins] : [],
        headerPolicy: this.restricted,
        credentialsMayExist: this.restricted,
        ...(fresh ? { freshConnect: fresh } : {}),
      },
    };
  }

  /** Answers a `pod_mode_*` command; a refusal is thrown as the shell's one word for it. */
  async command(name: string, args: Record<string, unknown>): Promise<unknown> {
    if (this.busy) throw "busy";
    this.busy = true;
    try {
      return await this.run(name, args);
    } finally {
      this.busy = false;
    }
  }

  private async run(name: string, args: Record<string, unknown>): Promise<unknown> {
    const { record } = this;
    switch (name) {
      case "pod_mode_enter_command": {
        if (record.enabled) throw "in_pod_mode";
        if (record.credentialsMayExist) throw "credentials_pending";
        const issuer = parseOrigin(args.issuer);
        if (!issuer) throw "invalid_origin";
        if (record.declinedIssuers.filter((declined) => declined === issuer).length >= MAX_ISSUER_DECLINES) throw "refused_origin";
        if (record.enterPrompts >= MAX_ENTER_PROMPTS) throw "too_many_prompts";
        this.checkWait();
        record.enterPrompts++;
        const identity = new URL(CLIENT_ID).origin;
        return this.confirm(
          {
            title: "Connect to your pod?",
            message: `ArtCraft will connect to:\n\n${issuer}\n\nArtCraft also reads its own page at ${identity}.`,
            accept: "Connect",
          },
          () => {
            this.record = { ...record, enabled: true, issuer, credentialsMayExist: true, storageOrigins: [identity], refusedOrigins: [] };
            this.signInAt = [issuer];
            this.fresh = issuer;
          },
          () => record.declinedIssuers.push(issuer),
        );
      }
      case "pod_mode_add_storage_origin_command": {
        const prompt = PROMPTS[args.purpose as Purpose];
        if (!prompt) throw "invalid_purpose";
        if (!record.enabled) throw "not_in_pod_mode";
        const origin = parseOrigin(args.origin);
        if (!origin) throw "invalid_origin";
        if (record.issuer === origin || record.storageOrigins.includes(origin)) return "applied";
        if (record.storageOrigins.length >= MAX_STORAGE_ORIGINS) throw "too_many_origins";
        if (record.refusedOrigins.includes(origin)) throw "refused_origin";
        if (record.storagePrompts >= MAX_STORAGE_PROMPTS) throw "too_many_prompts";
        this.checkWait();
        record.storagePrompts++;
        return this.confirm(
          { title: prompt.title, message: `${prompt.about}\n\n${origin}`, accept: prompt.accept },
          () => {
            record.storageOrigins.push(origin);
            if (args.purpose === "sign-in") this.signInAt.push(origin);
            this.fresh = origin;
          },
          () => record.refusedOrigins.push(origin),
        );
      }
      case "pod_mode_sign_in_again_command": {
        if (!record.enabled || !record.issuer) throw "not_in_pod_mode";
        if (this.signInAgainPrompts >= MAX_SIGN_IN_AGAIN_PROMPTS) throw "too_many_prompts";
        this.checkWait();
        this.signInAgainPrompts++;
        const { issuer } = record;
        return this.confirm({ title: "Sign in to your pod again?", message: `ArtCraft will sign you in again at:\n\n${issuer}`, accept: "Sign in again" }, () => {
          this.signInAt = [issuer];
          this.fresh = issuer;
        });
      }
      case "pod_mode_leave_command":
        if (!record.enabled) throw "not_in_pod_mode";
        this.record = { ...record, enabled: false, issuer: null, storageOrigins: [], refusedOrigins: [] };
        return this.rebuilt();
      case "pod_mode_credentials_cleared_command":
        if (record.enabled) throw "in_pod_mode";
        if (!record.credentialsMayExist) return "applied";
        record.credentialsMayExist = false;
        return this.rebuilt();
      case "pod_mode_reload_command":
        if (!this.restricted) throw "not_in_pod_mode";
        return this.rebuilt();
      case "pod_mode_consume_fresh_command": {
        if (!record.enabled) throw "not_in_pod_mode";
        if (!this.fresh) throw "not_fresh";
        const origin = this.fresh;
        this.fresh = null;
        return { origin, signInAt: [...this.signInAt] };
      }
      default:
        throw `unknown command ${name}`;
    }
  }

  private async rebuilt(): Promise<string> {
    this.signInAt = [];
    this.fresh = null;
    await this.rebuild();
    return "applied";
  }

  private async confirm(dialog: NativeDialog, accepted: () => void, declined: () => void = () => undefined): Promise<string> {
    const answer = await this.ask(dialog);
    if (answer.accepted && answer.shownFor >= MIN_DIALOG_DISPLAY_MS) {
      accepted();
      await this.rebuild();
      return "applied";
    }
    this.fresh = null;
    if (answer.accepted) {
      this.waitUntil = this.now() + COOLDOWN_MS;
      return "too_fast";
    }
    declined();
    this.waitUntil = this.now() + Math.min(MAX_COOLDOWN_MS, COOLDOWN_MS * 2 ** this.declines++);
    return "declined";
  }

  private checkWait(): void {
    if (this.now() < this.waitUntil) throw "cooling_down";
  }
}
