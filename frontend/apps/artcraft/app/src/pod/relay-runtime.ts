import { defaultSniff } from "@jeswr/pod-media-store";
import { EIntermediateFile, MediaUploadApi, Visibility } from "@storyteller/api";
import type { PodLibrary } from "@storyteller/pod-gallery";
import { readPodOriginal } from "@storyteller/pod-gallery/relay";
import type { HostedPort, HostedRelay, RelayAccount, RelayJournal, RelayPorts } from "@storyteller/pod-relay";
import { createHostedRelay } from "@storyteller/pod-relay/core";
import { canonicalUrl, DEFAULT_MAX_BYTES, IMPORT_INTENT_MAX_AGE_MS, journalAccount, type MirrorJournal, openMirrorJournal, recordImportTwin } from "@storyteller/pod-mirror";
import { createHostedClient } from "./mirror-hosted";

export interface RelayDeps {
  /** The pod library of the connected account (its import loader reads the file). Rejects when no pod is open. */
  openLibrary: () => Promise<PodLibrary>;
  /** The accounts right now, or null while the pod or ArtCraft is signed out. Read at every step of an import. */
  account: () => RelayAccount | null;
  /** The uploads, as ArtCraft's own upload client makes them (a test passes a fake). */
  upload?: Pick<MediaUploadApi, "UploadImage" | "UploadNewVideo" | "UploadAudio">;
  /** The mirror's durable journal, or a test's. Omitted: the app's own IndexedDB journal is opened. */
  journal?: MirrorJournal;
  /** Looks one hosted item up. Omitted: the hosted client the mirror uses. */
  lookup?: HostedPort["lookup"];
}

export interface RunningRelay {
  relay: HostedRelay;
  /** Closes the journal this relay opened. */
  dispose(): void;
}

const NO_RELAY: HostedRelay = {
  import: async () => ({ ok: false, error: "journal-unavailable" }),
  imported: async () => false,
  subscribe: () => () => undefined,
};

/** A random UUID: one per intent, stored in it and reused by every retry. */
const newUuid = () => crypto.randomUUID();

/**
 * The relay over the app's real pieces: the pod library's loader for the file, ArtCraft's own upload
 * client for the upload, and the mirror's IndexedDB journal for the twin. Uploads are asked to be
 * private. Everything here is imported lazily by the host, so a window that never opens "My pod"
 * never loads it. If the journal cannot be opened the relay still exists but refuses every import
 * with `journal-unavailable`: an upload nothing can remember would be copied back by the mirror.
 */
export async function startRelay(deps: RelayDeps): Promise<RunningRelay> {
  let journal: MirrorJournal;
  try {
    journal = deps.journal ?? (await openMirrorJournal());
  } catch {
    return { relay: NO_RELAY, dispose: () => undefined };
  }
  const ownsJournal = deps.journal === undefined;
  const upload = deps.upload ?? new MediaUploadApi();

  const mirrorAccount = (account: RelayAccount) => journalAccount({ webId: account.webId, username: account.username }, account.host);
  /**
   * A saved copy the mirror made of a hosted item (not an import twin) is already in the hosted library:
   * importing it would upload a duplicate. Items whose hosted copy is known to be gone are not counted.
   */
  const mirrored = async (account: RelayAccount) => (await journal.list(mirrorAccount(account))).filter((row) => row.state === "saved" && !row.twin && !row.goneFromArtcraft && row.descriptionUrl);

  const relayJournal: RelayJournal = {
    async find(account, sha256) {
      const entry = await journal.getImport(mirrorAccount(account), sha256);
      if (entry?.state === "done") return { state: entry.state, descriptionUrl: entry.descriptionUrl, ...(entry.token ? { token: entry.token } : {}) };
      // An open (or stale) intent for the same bytes does not hide a copy the mirror already made: that
      // hosted item is the answer, as `importedDescriptions` already says.
      const copy = (await mirrored(account)).find((row) => row.sha256 === sha256);
      if (copy) return { state: "done", descriptionUrl: copy.descriptionUrl as string, token: copy.token };
      return entry && { state: entry.state, descriptionUrl: entry.descriptionUrl };
    },
    async begin(account, { sha256, descriptionUrl }) {
      const now = Date.now();
      const existing = await journal.getImport(mirrorAccount(account), sha256);
      // A finished import is never replaced by a new intent.
      if (existing?.state === "done") return { uuid: existing.uuid ?? newUuid(), created: false };
      // A retry within a day of the latest attempt keeps the intent's first start (an earlier attempt's
      // upload may still land, and must still be recognised), moves its latest attempt to now and reuses
      // its idempotency token, so the server can tell it is the same upload. A retry after that starts a
      // new window and token: the window stays bounded in time (review R3), and the earlier attempt's own
      // window (up to a day after it) has passed.
      const open = existing?.state === "uploading";
      const current = open && now - existing.updatedAt <= IMPORT_INTENT_MAX_AGE_MS;
      const uuid = current && existing.uuid !== undefined ? existing.uuid : newUuid();
      await journal.putImport({ ...mirrorAccount(account), sha256, descriptionUrl, state: "uploading", uuid, createdAt: current ? existing.createdAt : now, updatedAt: now });
      return { uuid, created: !open };
    },
    async complete(account, { sha256, descriptionUrl, token }) {
      await recordImportTwin(journal, mirrorAccount(account), { token, descriptionUrl, sha256 }, Date.now());
    },
    async forget(account, sha256, token) {
      const entry = await journal.getImport(mirrorAccount(account), sha256);
      // Only the entry the relay asked about: a gone twin by its token, or an intent still open with none.
      // A "done" answer from a mirrored copy must not remove an open intent for the same bytes (review R2).
      const ours = token !== undefined ? entry?.token === token : entry?.state === "uploading" && entry.token === undefined;
      if (ours) await journal.removeImport(mirrorAccount(account), sha256);
    },
    async importedDescriptions(account) {
      const entries = await journal.listImports(mirrorAccount(account));
      const done = entries.filter((entry) => entry.state === "done").map((entry) => canonicalUrl(entry.descriptionUrl));
      const copies = (await mirrored(account)).map((row) => canonicalUrl(row.descriptionUrl as string));
      return new Set([...done, ...copies]);
    },
  };

  const send = (call: (input: { blob: Blob; fileName: string; uuid: string; signal?: AbortSignal; maybe_title?: string; maybe_visibility: Visibility; is_intermediate_system_file: EIntermediateFile }) => Promise<{ success: boolean; data?: string }>): HostedPort["uploadImage"] =>
    async ({ blob, fileName, title, uuid, signal }) => {
      try {
        const response = await call({
          blob,
          fileName,
          uuid,
          ...(signal ? { signal } : {}),
          ...(title ? { maybe_title: title } : {}),
          // A file from the person's own pod is not published: it is asked to be private to their account.
          maybe_visibility: Visibility.Private,
          // It is a library item, not a working file of some editor.
          is_intermediate_system_file: EIntermediateFile.false,
        });
        return response.success && response.data ? { ok: true, token: response.data } : { ok: false };
      } catch {
        return { ok: false };
      }
    };

  const lookup: HostedPort["lookup"] =
    deps.lookup ??
    (async (token, signal) => {
      const account = deps.account();
      if (!account) return { state: "unknown" };
      const hosted = createHostedClient(account.username, () => deps.account()?.username ?? null, () => deps.account()?.host ?? account.host);
      const got = await hosted.getMediaFile(token, signal).catch(() => ({ ok: false as const, kind: "unavailable" as const }));
      if (got.ok) {
        const template = got.value.media_links.maybe_thumbnail_template;
        return { state: "found", url: got.value.media_links.cdn_url, ...(template ? { thumbnailTemplate: template } : {}) };
      }
      return got.kind === "not-found" ? { state: "gone" } : { state: "unknown" };
    });

  const ports: RelayPorts = {
    account: deps.account,
    maxBytes: DEFAULT_MAX_BYTES,
    sniff: (head) => defaultSniff(head, {}),
    bytes: {
      async read(content, { signal }) {
        let library: PodLibrary;
        try {
          library = await deps.openLibrary();
        } catch {
          return { ok: false, error: "sign-in" };
        }
        if (!library.importLoader) return { ok: false, error: "failed" };
        return readPodOriginal(library.importLoader, content, { ...(signal ? { signal } : {}), ...(library.sessionEnded ? { sessionEnded: () => library.sessionEnded?.() === true } : {}) });
      },
    },
    hosted: {
      uploadImage: send((input) => upload.UploadImage(input)),
      uploadVideo: send((input) => upload.UploadNewVideo(input)),
      uploadAudio: send(({ is_intermediate_system_file: _unused, ...input }) => upload.UploadAudio(input)),
      lookup,
    },
    journal: relayJournal,
    // One window at a time per file: a second window waits, then finds the first one's result.
    lock: (key, work) => (typeof navigator !== "undefined" && navigator.locks ? navigator.locks.request(key, work) : work()),
  };
  return { relay: createHostedRelay(ports), dispose: () => (ownsJournal ? journal.close() : undefined) };
}
