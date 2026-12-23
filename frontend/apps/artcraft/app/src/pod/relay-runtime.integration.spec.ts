// @vitest-environment node
import type { ExposureCheck } from "@jeswr/pod-media-store";
import { createMemoryJournal } from "@jeswr/pod-media-store";
import { createTypeIndex } from "@jeswr/pod-type-index";
import type { StorageClient } from "@jeswr/storage-client";
import { createMemoryStorage } from "@jeswr/storage-client/memory";
import { Visibility } from "@storyteller/api";
import type { PodAsset, PodLibrary } from "@storyteller/pod-gallery";
import { podAssetDescriptionUrl } from "@storyteller/pod-gallery/relay";
import {
  asPodStorePort,
  createMemoryMirrorJournal,
  type HostedMediaFile,
  JournalError,
  journalAccount,
  type MirrorJournal,
  openCreativeAssetStore,
  PodMirror,
} from "@storyteller/pod-mirror";
import type { HostedItem, RelayAccount, RelayResult } from "@storyteller/pod-relay";
import { beforeEach, describe, expect, it, vi } from "vitest";

// `@storyteller/api` assumes a browser `window` when it is imported; this spec needs a real Blob and
// blob URLs (as the gallery's integration spec does), so it runs in node with only that name added.
vi.hoisted(() => {
  (globalThis as { window?: unknown }).window ??= globalThis;
});
import { openPodLibrary } from "./gallery-runtime";
import { startRelay } from "./relay-runtime";

const ROOT = "https://pod.example/alice/";
const WEB_ID = `${ROOT}profile/card#me`;
const ACCOUNT: RelayAccount = { webId: WEB_ID, username: "alice_hosted", host: "https://api.example" };
const signal = new AbortController().signal;

/** A PNG header with a real IHDR, so the loader's decompression-bomb guard can read its size. */
function png(seed: number, width = 16, height = 16): Uint8Array {
  const bytes = new Uint8Array(40);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(bytes.buffer).setUint32(16, width);
  new DataView(bytes.buffer).setUint32(20, height);
  bytes.set([8, 2, 0, 0, 0], 24);
  for (let i = 29; i < 40; i++) bytes[i] = (seed * 31 + i) & 0xff;
  return bytes;
}

let storage: StorageClient;
let typeIndex: ReturnType<typeof createTypeIndex>;

async function seed() {
  storage = createMemoryStorage({ protocol: "solid", root: ROOT });
  await storage.write(`${ROOT}profile/card`, `<${WEB_ID}> a <http://xmlns.com/foaf/0.1/Person>.`, { contentType: "text/turtle", ifMatch: "*" });
  typeIndex = createTypeIndex({ storage, features: storage.features, profile: WEB_ID });
  const exposure: ExposureCheck = async () => "private";
  const writer = await openCreativeAssetStore({ storage, features: storage.features, typeIndex, exposure, journal: createMemoryJournal() });
  if (!writer.ok) throw new Error("seed store did not open");
  const put = async (n: number, name: string) => {
    const result = await writer.value.put({
      bytes: new Blob([png(n) as BlobPart]),
      contentType: "image/png",
      extension: ".png",
      createdAt: new Date("2026-06-10T10:00:00Z"),
      description: { kind: "image", name, dateCreated: new Date("2026-06-10T10:00:00Z") },
    });
    if (!result.ok) throw new Error(`seed put failed: ${result.error.kind}`);
    return result.value;
  };
  await put(1, "Fox");
  // A file whose bytes are markup, whatever its name and declared type say.
  const markup = await put(2, "Not a picture");
  await storage.write(markup.binaryUrl, new Blob(["<html><script>alert(1)</script></html>"]), { contentType: "image/png", ifMatch: "*" });
  const session = { key: WEB_ID };
  const library = await openPodLibrary({ storage, features: storage.features, typeIndex, signal, getSessionKey: () => session.key });
  const page = await library.source.list({});
  if (!page.ok) throw new Error("list failed");
  return { library, items: page.value.items, writer: writer.value };
}

async function everythingOnThePod(): Promise<string> {
  let text = "";
  const walk = async (container: string): Promise<void> => {
    for await (const entry of storage.listAll(container)) {
      text += `${entry.url}\n`;
      if (entry.url.endsWith("/")) await walk(entry.url);
    }
  };
  await walk(storage.root);
  return text;
}

const hostedFile = (token: string, createdAt: string): HostedMediaFile => ({
  token,
  media_type: "image",
  media_class: "image",
  maybe_prompt_token: null,
  maybe_original_filename: null,
  maybe_duration_millis: null,
  maybe_title: null,
  maybe_origin_model_type: null,
  origin: { maybe_model: null },
  media_links: { cdn_url: `https://cdn.example/${token}.png` },
  created_at: createdAt,
});

/** What the hosted side holds, as the upload client and the mirror's hosted client both see it. */
function hostedWorld() {
  const files = new Map<string, HostedMediaFile>();
  const uploads: { blob: Blob; fileName: string; uuid?: string; signal?: AbortSignal; maybe_title?: string; maybe_visibility?: Visibility; is_intermediate_system_file?: unknown }[] = [];
  let n = 0;
  const upload = {
    UploadImage: vi.fn(async (input: (typeof uploads)[number]): Promise<{ success: boolean; data?: string }> => {
      uploads.push(input);
      const token = `m_up${++n}`;
      files.set(token, hostedFile(token, new Date(Date.now() + n * 1000).toISOString()));
      return { success: true, data: token };
    }),
    UploadNewVideo: vi.fn(async () => ({ success: false })),
  };
  return { files, uploads, upload };
}

let world: Awaited<ReturnType<typeof seed>>;
beforeEach(async () => {
  world = await seed();
});

function relayFor(hosted: ReturnType<typeof hostedWorld>, journal: MirrorJournal, account: { current: RelayAccount | null } = { current: ACCOUNT }) {
  return startRelay({
    openLibrary: async (): Promise<PodLibrary> => world.library,
    account: () => account.current,
    upload: hosted.upload as never,
    journal,
    lookup: async (token) => {
      const file = hosted.files.get(token);
      return file ? { state: "found", url: file.media_links.cdn_url } : { state: "gone" };
    },
  });
}

const byName = (name: string): PodAsset => world.items.find((item) => item.name === name)!;
const yes = { confirm: () => true };

describe("importing from the real pod library, with the real journal adapter", () => {
  it("reads the item's own bytes through the library, uploads them privately, and records the twin where the mirror reads it", async () => {
    const hosted = hostedWorld();
    const journal = createMemoryMirrorJournal();
    const { relay } = await relayFor(hosted, journal);
    const seen: unknown[] = [];
    const result = await relay.import(byName("Fox"), { confirm: (preview) => (seen.push(preview), true) });
    expect(result).toEqual({ ok: true, value: { mediaToken: "m_up1", url: "https://cdn.example/m_up1.png", kind: 'image' } });
    expect(seen).toEqual([{ kind: "image", size: png(1).byteLength, contentType: "image/png", name: "Fox" }]);
    const sent = hosted.uploads[0]!;
    expect(new Uint8Array(await sent.blob.arrayBuffer())).toEqual(png(1));
    expect(sent.maybe_visibility).toBe(Visibility.Private);
    expect(sent.maybe_title).toBe("Fox");
    // The mirror's journal now pairs the hosted token with the pod description.
    const record = await journal.get(journalAccount({ webId: WEB_ID, username: "alice_hosted" }, ACCOUNT.host), "m_up1");
    expect(record).toMatchObject({ state: "saved", twin: true });
    expect(await relay.imported(byName("Fox"))).toBe(true);
    expect(await relay.imported(byName("Not a picture"))).toBe(false);
  });

  it("does not upload the same bytes twice, and refuses a file that is not passive media without sending anything", async () => {
    const hosted = hostedWorld();
    const { relay } = await relayFor(hosted, createMemoryMirrorJournal());
    await relay.import(byName("Fox"), yes);
    const again = await relay.import(byName("Fox"), { confirm: () => false });
    expect(again).toMatchObject({ ok: true });
    expect(hosted.upload.UploadImage).toHaveBeenCalledTimes(1);
    const refused = await relay.import(byName("Not a picture"), yes);
    expect(refused).toEqual({ ok: false, error: "unsupported-type" });
    expect(hosted.upload.UploadImage).toHaveBeenCalledTimes(1);
  });

  it("does not change anything on the pod", async () => {
    const before = await everythingOnThePod();
    const hosted = hostedWorld();
    const { relay } = await relayFor(hosted, createMemoryMirrorJournal());
    await relay.import(byName("Fox"), yes);
    expect(await everythingOnThePod()).toBe(before);
  });

  it("refuses everything, and uploads nothing, when the local journal cannot be opened", async () => {
    const hosted = hostedWorld();
    const broken = new Proxy(createMemoryMirrorJournal(), {
      get(target, prop, receiver) {
        if (prop === "putImport") return async () => Promise.reject(new JournalError("unavailable"));
        return Reflect.get(target, prop, receiver);
      },
    });
    const { relay } = await relayFor(hosted, broken);
    expect(await relay.import(byName("Fox"), yes)).toEqual({ ok: false, error: "journal-unavailable" });
    expect(hosted.upload.UploadImage).not.toHaveBeenCalled();
  });

  it("stops when the library's session has ended mid-import", async () => {
    const hosted = hostedWorld();
    const account: { current: RelayAccount | null } = { current: ACCOUNT };
    const { relay } = await relayFor(hosted, createMemoryMirrorJournal(), account);
    const result: RelayResult<HostedItem> = await relay.import(byName("Fox"), {
      confirm: () => {
        account.current = null;
        return true;
      },
    });
    expect(result).toEqual({ ok: false, error: "not-signed-in" });
    expect(hosted.upload.UploadImage).not.toHaveBeenCalled();
  });
});

describe("the mirror never copies an imported item back to the pod", () => {
  async function mirrorOver(hosted: ReturnType<typeof hostedWorld>, journal: MirrorJournal) {
    const events = new Set<(event: { type: "changed" }) => void>();
    const mirror = new PodMirror({
      account: { webId: WEB_ID, username: "alice_hosted" },
      journal,
      hosted: {
        currentUsername: () => "alice_hosted",
        currentHost: () => ACCOUNT.host,
        getMediaFile: async (token) => (hosted.files.has(token) ? { ok: true, value: hosted.files.get(token)! } : { ok: false, kind: "not-found" }),
        getPrompt: async () => ({ ok: false, kind: "not-found" }),
        getMediaFiles: async (tokens) => ({ ok: true, value: tokens.map((t) => hosted.files.get(t)).filter((f): f is HostedMediaFile => !!f) }),
        listUserMediaFiles: async () => ({ ok: true, value: { items: [...hosted.files.values()].sort((a, b) => b.created_at.localeCompare(a.created_at)), totalPages: 1 } }),
      },
      // The hosted CDN would serve the very bytes that were uploaded.
      fetchPublicBytes: async (url) => {
        const token = /\/(m_[a-z0-9]+)\.png$/.exec(url)?.[1];
        const sent = token ? hosted.uploads[Number(token.replace("m_up", "")) - 1] : undefined;
        if (!sent) throw new Error("no bytes");
        return sent.blob;
      },
      session: { isConnected: () => true, subscribe: () => () => undefined },
      events: { subscribe: (handler) => (events.add(handler as never), () => events.delete(handler as never)) },
      random: () => 0.5,
      openStore: async (abort, options) => {
        const store = await openCreativeAssetStore({ storage, features: storage.features, typeIndex, exposure: async () => "private", journal: journal.deletesFor(WEB_ID, ROOT), allowUnknownExposureFor: options.allowUnknownExposureFor, signal: abort });
        return store.ok ? { ok: true, store: asPodStorePort(store.value, ROOT) } : { ok: false, reason: "failed" };
      },
    });
    return { mirror, emit: () => events.forEach((handler) => handler({ type: "changed" })) };
  }

  it("not after an import, whether the mirror walks the hosted library or is told about the new item", async () => {
    const hosted = hostedWorld();
    const journal = createMemoryMirrorJournal();
    const { relay } = await relayFor(hosted, journal);
    // The hosted library had one item before the person connected the pod: the mirror's baseline.
    hosted.files.set("m_old", hostedFile("m_old", "2026-05-01T00:00:00.000Z"));
    const { mirror } = await mirrorOver(hosted, journal);
    await mirror.start();
    await mirror.idle();
    const before = await everythingOnThePod();
    expect((await relay.import(byName("Fox"), yes)).ok).toBe(true);
    await mirror.enqueue("m_up1");
    await mirror.reconcile();
    await mirror.idle();
    expect(await everythingOnThePod()).toBe(before);
    expect(mirror.stateOf("m_up1")).toMatchObject({ kind: "saved" });
    await mirror.stop();
  });

  it("not when the app died after the upload and before the twin's token was recorded", async () => {
    const hosted = hostedWorld();
    const real = createMemoryMirrorJournal();
    // The journal write that records the upload's outcome never happens; the intent written before it did.
    const crashing = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === "putImport") return async (twin: { state: string }) => (twin.state === "done" ? Promise.reject(new JournalError("unavailable")) : target.putImport(twin as never));
        if (prop === "create") return async () => Promise.reject(new JournalError("unavailable"));
        return Reflect.get(target, prop, receiver);
      },
    });
    const { relay } = await relayFor(hosted, crashing);
    hosted.files.set("m_old", hostedFile("m_old", "2026-05-01T00:00:00.000Z"));
    // The pod was connected before the upload: the mirror's baseline is the library as it was.
    const connected = (await mirrorOver(hosted, real)).mirror;
    await connected.start();
    await connected.idle();
    await connected.stop();
    expect((await relay.import(byName("Fox"), yes)).ok).toBe(true);
    expect(await real.getImport(journalAccount({ webId: WEB_ID, username: "alice_hosted" }, ACCOUNT.host), (await real.listImports(journalAccount({ webId: WEB_ID, username: "alice_hosted" }, ACCOUNT.host)))[0]!.sha256)).toMatchObject({ state: "uploading" });
    // The app restarts: a mirror starts over the same journal and finds the uploaded item in the listing.
    const { mirror } = await mirrorOver(hosted, real);
    const before = await everythingOnThePod();
    await mirror.start();
    await mirror.reconcile();
    await mirror.idle();
    expect(await everythingOnThePod()).toBe(before);
    expect(mirror.stateOf("m_up1")).toMatchObject({ kind: "saved" });
    await mirror.stop();
  });
});

describe("an item the mirror already copied from the hosted library", () => {
  const account = journalAccount({ webId: WEB_ID, username: "alice_hosted" }, ACCOUNT.host);
  async function mirroredCopy(journal: MirrorJournal, hosted: ReturnType<typeof hostedWorld>, gone = false) {
    hosted.files.set("m_orig", hostedFile("m_orig", "2026-05-01T00:00:00.000Z"));
    const now = Date.now();
    await journal.create({
      ...account,
      token: "m_orig",
      state: "saved",
      attempts: 0,
      descriptionUrl: podAssetDescriptionUrl(byName("Fox").ref),
      sha256: await sha(png(1)),
      thumbnail: "none",
      ...(gone ? { goneFromArtcraft: true as const } : {}),
      createdAt: now,
      updatedAt: now,
    });
  }
  const sha = async (bytes: Uint8Array) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource))].map((b) => b.toString(16).padStart(2, "0")).join("");

  it("shows as in the library before anything is read, and importing it returns the hosted item without asking or uploading", async () => {
    const hosted = hostedWorld();
    const journal = createMemoryMirrorJournal();
    await mirroredCopy(journal, hosted);
    const { relay } = await relayFor(hosted, journal);
    expect(await relay.imported(byName("Fox"))).toBe(true);
    const confirm = vi.fn(() => true);
    expect(await relay.import(byName("Fox"), { confirm })).toEqual({ ok: true, value: { mediaToken: "m_orig", url: "https://cdn.example/m_orig.png", kind: 'image' } });
    expect(confirm).not.toHaveBeenCalled();
    expect(hosted.upload.UploadImage).not.toHaveBeenCalled();
  });

  it("is offered again, and imported as a twin, once the hosted copy is gone", async () => {
    const hosted = hostedWorld();
    const journal = createMemoryMirrorJournal();
    await mirroredCopy(journal, hosted);
    hosted.files.delete("m_orig"); // the hosted side no longer has it, but the mirror has not noticed yet
    const { relay } = await relayFor(hosted, journal);
    expect((await relay.import(byName("Fox"), yes)).ok).toBe(true);
    expect(hosted.upload.UploadImage).toHaveBeenCalledTimes(1);
  });

  it("returns the mirrored copy, uploading nothing, even with a stale intent for the same bytes (review N9)", async () => {
    const hosted = hostedWorld();
    const journal = createMemoryMirrorJournal();
    await mirroredCopy(journal, hosted);
    const old = Date.now() - 3 * 24 * 60 * 60_000;
    await journal.putImport({ ...account, sha256: await sha(png(1)), descriptionUrl: podAssetDescriptionUrl(byName("Fox").ref), state: "uploading", uuid: "u-old", createdAt: old, updatedAt: old });
    const { relay } = await relayFor(hosted, journal);
    expect(await relay.imported(byName("Fox"))).toBe(true);
    const confirm = vi.fn(() => true);
    expect(await relay.import(byName("Fox"), { confirm })).toEqual({ ok: true, value: { mediaToken: "m_orig", url: "https://cdn.example/m_orig.png", kind: 'image' } });
    expect(confirm).not.toHaveBeenCalled();
    expect(hosted.upload.UploadImage).not.toHaveBeenCalled();
  });

  it("keeps an open intent for the same bytes when the mirrored copy's hosted item is gone (review R2)", async () => {
    const hosted = hostedWorld();
    const journal = createMemoryMirrorJournal();
    await mirroredCopy(journal, hosted);
    hosted.files.delete("m_orig");
    // An earlier attempt whose answer was lost: its upload may have landed, and only this intent lets the mirror adopt it.
    const recent = Date.now() - 60_000;
    await journal.putImport({ ...account, sha256: await sha(png(1)), descriptionUrl: podAssetDescriptionUrl(byName("Fox").ref), state: "uploading", uuid: "u-lost", createdAt: recent, updatedAt: recent });
    const { relay } = await relayFor(hosted, journal);
    expect(await relay.import(byName("Fox"), { confirm: () => false })).toEqual({ ok: false, error: "declined" });
    expect((await journal.listImports(account)).map((entry) => entry.uuid)).toEqual(["u-lost"]);
  });

  it("does not count a copy the mirror has flagged as gone from ArtCraft", async () => {
    const hosted = hostedWorld();
    const journal = createMemoryMirrorJournal();
    await mirroredCopy(journal, hosted, true);
    const { relay } = await relayFor(hosted, journal);
    expect(await relay.imported(byName("Fox"))).toBe(false);
  });
});

describe("the journal adapter", () => {
  const account = journalAccount({ webId: WEB_ID, username: "alice_hosted" }, ACCOUNT.host);

  it("gives every retry of an intent the same idempotency token, and the upload carries it", async () => {
    const hosted = hostedWorld();
    const journal = createMemoryMirrorJournal();
    // The outcome is never recorded (the app died), so the next attempt starts from the intent alone.
    const crashing = new Proxy(journal, {
      get(target, prop, receiver) {
        if (prop === "putImport") return async (twin: { state: string }) => (twin.state === "done" ? Promise.reject(new JournalError("unavailable")) : target.putImport(twin as never));
        return Reflect.get(target, prop, receiver);
      },
    });
    const { relay } = await relayFor(hosted, crashing);
    await relay.import(byName("Fox"), yes);
    await relay.import(byName("Fox"), yes);
    expect(hosted.uploads).toHaveLength(2);
    expect(hosted.uploads[0]?.uuid).toBeTruthy();
    expect(hosted.uploads[1]?.uuid).toBe(hosted.uploads[0]?.uuid);
  });

  it("starts a new idempotency token once an intent has expired", async () => {
    const hosted = hostedWorld();
    const journal = createMemoryMirrorJournal();
    const { relay } = await relayFor(hosted, journal);
    hosted.upload.UploadImage.mockImplementationOnce(async (input) => (hosted.uploads.push(input), { success: false }));
    await relay.import(byName("Fox"), yes);
    const [entry] = await journal.listImports(account);
    const firstStart = Date.now() - 50 * 60 * 60_000;
    await journal.putImport({ ...entry!, createdAt: firstStart, updatedAt: Date.now() - 25 * 60 * 60_000 });
    await relay.import(byName("Fox"), yes);
    expect(hosted.uploads[1]?.uuid).not.toBe(hosted.uploads[0]?.uuid);
  });

  it("starts a new window when an intent's latest attempt is more than a day old (review R3)", async () => {
    const hosted = hostedWorld();
    const journal = createMemoryMirrorJournal();
    const { relay } = await relayFor(hosted, journal);
    hosted.upload.UploadImage.mockImplementation(async (input) => (hosted.uploads.push(input), { success: false }));
    await relay.import(byName("Fox"), yes);
    const [entry] = await journal.listImports(account);
    const weeksAgo = Date.now() - 21 * 24 * 60 * 60_000;
    await journal.putImport({ ...entry!, createdAt: weeksAgo, updatedAt: Date.now() - 25 * 60 * 60_000 });
    const before = Date.now();
    await relay.import(byName("Fox"), yes);
    const [after] = await journal.listImports(account);
    expect(after?.createdAt).toBeGreaterThanOrEqual(before);
  });

  it("keeps the intent's first start on a retry, and measures the token's reuse from the latest attempt (review N5)", async () => {
    const hosted = hostedWorld();
    const journal = createMemoryMirrorJournal();
    const { relay } = await relayFor(hosted, journal);
    hosted.upload.UploadImage.mockImplementation(async (input) => (hosted.uploads.push(input), { success: false }));
    await relay.import(byName("Fox"), yes);
    const [entry] = await journal.listImports(account);
    // First tried 30 hours ago, last retried 23 hours ago: the retry is within a day of the latest attempt.
    const firstStart = Date.now() - 30 * 60 * 60_000;
    await journal.putImport({ ...entry!, createdAt: firstStart, updatedAt: Date.now() - 23 * 60 * 60_000 });
    const before = Date.now();
    await relay.import(byName("Fox"), yes);
    expect(hosted.uploads[1]?.uuid).toBe(hosted.uploads[0]?.uuid);
    const [after] = await journal.listImports(account);
    expect(after?.createdAt).toBe(firstStart);
    expect(after?.updatedAt).toBeGreaterThanOrEqual(before);
  });

  it("keeps an intent an earlier attempt left open when a retry is stopped right after reusing it (review N2)", async () => {
    const hosted = hostedWorld();
    const journal = createMemoryMirrorJournal();
    const who: { current: RelayAccount | null } = { current: ACCOUNT };
    // The first attempt's answer is lost: its intent stays open.
    hosted.upload.UploadImage.mockImplementationOnce(async (input) => (hosted.uploads.push(input), { success: false }));
    const { relay } = await relayFor(hosted, journal, who);
    expect(await relay.import(byName("Fox"), yes)).toEqual({ ok: false, error: "upload-failed" });
    // The retry signs out of ArtCraft just as it re-writes the intent.
    const signingOut = new Proxy(journal, {
      get(target, prop, receiver) {
        if (prop === "putImport") return async (twin: never) => (await target.putImport(twin), (who.current = null));
        return Reflect.get(target, prop, receiver);
      },
    });
    const retry = await relayFor(hosted, signingOut, who);
    expect(await retry.relay.import(byName("Fox"), yes)).toEqual({ ok: false, error: "not-signed-in" });
    expect((await journal.listImports(account)).map((entry) => entry.state)).toEqual(["uploading"]);
    expect(hosted.uploads).toHaveLength(1);
  });

  it("drops the intent a run created when it is stopped before sending", async () => {
    const hosted = hostedWorld();
    const journal = createMemoryMirrorJournal();
    const who: { current: RelayAccount | null } = { current: ACCOUNT };
    const signingOut = new Proxy(journal, {
      get(target, prop, receiver) {
        if (prop === "putImport") return async (twin: never) => (await target.putImport(twin), (who.current = null));
        return Reflect.get(target, prop, receiver);
      },
    });
    const { relay } = await relayFor(hosted, signingOut, who);
    expect(await relay.import(byName("Fox"), yes)).toEqual({ ok: false, error: "not-signed-in" });
    expect(await journal.listImports(account)).toEqual([]);
  });

  it("passes the upload a signal that the caller's cancel ends", async () => {
    const hosted = hostedWorld();
    const { relay } = await relayFor(hosted, createMemoryMirrorJournal());
    let ended = false;
    hosted.upload.UploadImage.mockImplementationOnce(async (input) => {
      hosted.uploads.push(input);
      await new Promise<void>((resolve) => input.signal?.addEventListener("abort", () => ((ended = true), resolve())));
      return { success: false };
    });
    const controller = new AbortController();
    const pending = relay.import(byName("Fox"), { ...yes, signal: controller.signal });
    await vi.waitFor(() => expect(hosted.uploads).toHaveLength(1));
    controller.abort();
    expect(await pending).toEqual({ ok: false, error: "upload-may-finish" });
    expect(ended).toBe(true);
  });
});
