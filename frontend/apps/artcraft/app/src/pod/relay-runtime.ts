import { defaultSniff } from "@jeswr/pod-media-store";
import { EIntermediateFile, MediaUploadApi, Visibility } from "@storyteller/api";
import type { PodLibrary } from "@storyteller/pod-gallery";
import { readPodOriginal } from "@storyteller/pod-gallery/media";
import { createHostedRelay, type HostedPort, type HostedRelay, type RelayAccount, type RelayJournal, type RelayPorts } from "@storyteller/pod-relay";
import { canonicalUrl, DEFAULT_MAX_BYTES, journalAccount, type MirrorJournal, openMirrorJournal, recordImportTwin } from "@storyteller/pod-mirror";
import { createHostedClient } from "./mirror-hosted";

export interface RelayDeps {
  /** The pod library of the connected account (its import loader reads the file). Rejects when no pod is open. */
  openLibrary: () => Promise<PodLibrary>;
  /** The accounts right now, or null while the pod or ArtCraft is signed out. Read at every step of an import. */
  account: () => RelayAccount | null;
  /** The uploads, as ArtCraft's own upload client makes them (a test passes a fake). */
  upload?: Pick<MediaUploadApi, "UploadImage" | "UploadNewVideo">;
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

/** A random UUID for the upload's idempotency token (one per attempt). */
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
  const relayJournal: RelayJournal = {
    async find(account, sha256) {
      const entry = await journal.getImport(mirrorAccount(account), sha256);
      return entry && { state: entry.state, descriptionUrl: entry.descriptionUrl, ...(entry.token ? { token: entry.token } : {}) };
    },
    async begin(account, { sha256, descriptionUrl }) {
      const now = Date.now();
      await journal.putImport({ ...mirrorAccount(account), sha256, descriptionUrl, state: "uploading", createdAt: now, updatedAt: now });
    },
    async complete(account, { sha256, descriptionUrl, token }) {
      await recordImportTwin(journal, mirrorAccount(account), { token, descriptionUrl, sha256 }, Date.now());
    },
    async forget(account, sha256) {
      await journal.removeImport(mirrorAccount(account), sha256);
    },
    async importedDescriptions(account) {
      const entries = await journal.listImports(mirrorAccount(account));
      return new Set(entries.filter((entry) => entry.state === "done").map((entry) => canonicalUrl(entry.descriptionUrl)));
    },
  };

  const send = (call: (input: { blob: Blob; fileName: string; uuid: string; maybe_title?: string; maybe_visibility: Visibility; is_intermediate_system_file: EIntermediateFile }) => Promise<{ success: boolean; data?: string }>): HostedPort["uploadImage"] =>
    async ({ blob, fileName, title }) => {
      try {
        const response = await call({
          blob,
          fileName,
          uuid: newUuid(),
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
      if (got.ok) return { state: "found", url: got.value.media_links.cdn_url };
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
      lookup,
    },
    journal: relayJournal,
  };
  return { relay: createHostedRelay(ports), dispose: () => (ownsJournal ? journal.close() : undefined) };
}
