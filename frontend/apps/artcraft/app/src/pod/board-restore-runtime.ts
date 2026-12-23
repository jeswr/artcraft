// AUTHORED-BY Claude Opus 5.5
import { createMemoryJournal } from "@jeswr/pod-media-store";
import { openProjectDocumentStore, type ProjectDocumentStore } from "@jeswr/pod-media-store/documents";
import { createTypeIndex } from "@jeswr/pod-type-index";
import { createPodClient } from "@jeswr/storage-client";
import {
  type BoardRestoreDeps,
  type LocalBoardEdits,
  type ItemState,
  journalAccount,
  type LocalBoardParts,
  listPodBoards,
  lookupHostedTwins,
  openBoardJournal,
  openCreativeAssetStore,
  openMirrorJournal,
  type PodBoardHandle,
  type PodBoardList,
  type PodReadFailure,
  type RestoreResult,
  restorePodBoard,
  type TakePodVersionDeps,
  type TakePodVersionResult,
  takePodVersion,
} from "@storyteller/pod-mirror";
import type { PodSession } from "@storyteller/pod-session";
import { createHostedClient } from "./mirror-hosted";
import { profileDocumentOf } from "./mirror-store";

export interface BoardRestoreRuntimeDeps {
  session: PodSession;
  webId: string;
  /** The signed-in ArtCraft account's user id; null without one (the list works, restore is refused). */
  ownerId: string | null;
  /** The hosted username, for this computer's pairings of pod items with hosted ones (design 2.5a). */
  username: string | null;
  /** The asset mirror's item states, when it runs here; the copier projects with the same. */
  stateOf: (token: string) => ItemState | undefined;
  /** The local board library (moodboard seam). */
  boards: BoardRestoreDeps["boards"];
  insert(parts: LocalBoardParts): boolean;
  /** A local board and its canvas as they are now, and the swap of its content (moodboard seam). */
  local: TakePodVersionDeps["local"];
  replace(parts: LocalBoardParts): boolean;
  placeholderSrc: string;
}

export type BoardRestoreOpenFailure = PodReadFailure | "sign-in";

export interface BoardRestoreRuntime {
  list(signal?: AbortSignal): Promise<PodBoardList | { ok: false; reason: "sign-in" }>;
  restore(handle: PodBoardHandle, signal?: AbortSignal): Promise<RestoreResult | { ok: false; reason: "sign-in" }>;
  /** Puts the pod's version over the local board it is paired with (`takePodVersion`); reads only. */
  takePodVersion(
    target: { handle: PodBoardHandle } | { boardId: string },
    confirmed?: LocalBoardEdits,
    signal?: AbortSignal,
  ): Promise<TakePodVersionResult | { ok: false; reason: "sign-in" }>;
  close(): void;
}

type Opened = { store: Pick<ProjectDocumentStore, "list" | "get">; storageRoot: string } | { store: null; storageRoot: string };

const EMPTY_STORE: Pick<ProjectDocumentStore, "list" | "get"> = {
  list: async () => ({ ok: true, value: [] }),
  get: async () => ({ ok: false, error: { kind: "not-found", reason: "no-library" } }),
};

/**
 * "Open from my pod" (design phase 3, restore): lists the boards on the pod and brings one back.
 * Every pod request goes through the session's background fetch for the gallery, read per request:
 * it never opens the browser or the app's dialog, an address the window may not contact is refused
 * and recorded for the gallery, and an ended session stops reads. The store is opened read only:
 * its exposure probe answers "unknown" and nothing allows an unknown container, so a pod without a
 * library gets none created (the list is empty) and no write could pass the store's own gate.
 */
export async function openBoardRestore(deps: BoardRestoreRuntimeDeps): Promise<BoardRestoreRuntime> {
  const journal = await openBoardJournal();
  let rejected = false;
  const podFetch: typeof fetch = async (input, init) => {
    const current = deps.session.getBackgroundFetch("gallery");
    if (!current) {
      rejected = true;
      throw new TypeError("Session ended");
    }
    const response = await current(input, init);
    if (response.status === 401) rejected = true;
    return response;
  };

  let opened: Promise<Opened> | null = null;
  const open = (signal?: AbortSignal): Promise<Opened> => {
    opened ??= (async () => {
      const { storage, features } = await createPodClient({ fetch: podFetch, storage: profileDocumentOf(deps.webId), ...(signal ? { signal } : {}) });
      const typeIndex = createTypeIndex({ storage, features, profile: deps.webId, fetch: podFetch });
      const unknown = async () => "unknown" as const;
      const media = await openCreativeAssetStore({ storage, features, typeIndex, exposure: unknown, journal: createMemoryJournal(), ...(signal ? { signal } : {}) });
      if (!media.ok) throw media.error;
      const library = await media.value.ensureLibrary(signal ? { signal } : {});
      if (!library.ok) throw library.error;
      if (!library.value.url) return { store: null, storageRoot: storage.root };
      const documents = openProjectDocumentStore({ storage, typeIndex, exposure: unknown, libraryUrl: library.value.url });
      if (!documents.ok) throw documents.error;
      return { store: documents.value, storageRoot: storage.root };
    })().catch((error: unknown) => {
      opened = null; // a failed open is not remembered
      throw error;
    });
    return opened;
  };

  const failure = (error: unknown): BoardRestoreOpenFailure => {
    if (rejected) return "sign-in";
    const kind = (error as { kind?: unknown } | null)?.kind;
    if (kind === "forbidden") return "forbidden";
    if (kind === "offline" || error instanceof TypeError) return "offline";
    return "failed";
  };

  const restoreDeps = (store: Pick<ProjectDocumentStore, "list" | "get">, storageRoot: string): BoardRestoreDeps & TakePodVersionDeps => ({
    account: { webId: deps.webId, ownerId: deps.ownerId },
    journal,
    store,
    storageRoot,
    boards: deps.boards,
    insert: deps.insert,
    local: deps.local,
    replace: deps.replace,
    stateOf: deps.stateOf,
    placeholderSrc: deps.placeholderSrc,
    hosted: (assets, signal) => findLibraryTwins(deps, assets, signal),
  });

  return {
    async list(signal) {
      rejected = false;
      try {
        const { store, storageRoot } = await open(signal);
        const result = await listPodBoards(restoreDeps(store ?? EMPTY_STORE, storageRoot), signal);
        return !result.ok && rejected ? { ok: false, reason: "sign-in" } : result;
      } catch (error) {
        return { ok: false, reason: failure(error) };
      }
    },
    async restore(handle, signal) {
      rejected = false;
      try {
        const { store, storageRoot } = await open(signal);
        const result = await restorePodBoard(restoreDeps(store ?? EMPTY_STORE, storageRoot), handle, signal);
        return !result.ok && rejected ? { ok: false, reason: "sign-in" } : result;
      } catch (error) {
        return { ok: false, reason: failure(error) };
      }
    },
    async takePodVersion(target, confirmed, signal) {
      rejected = false;
      try {
        const { store, storageRoot } = await open(signal);
        const result = await takePodVersion(restoreDeps(store ?? EMPTY_STORE, storageRoot), target, confirmed, signal);
        return !result.ok && rejected ? { ok: false, reason: "sign-in" } : result;
      } catch (error) {
        return { ok: false, reason: failure(error) };
      }
    },
    close() {
      journal.close();
    },
  };
}

/**
 * The ArtCraft library items that hold the same pictures as `assets`, by this computer's own pairings
 * (design 2.5a). No pod request; the hosted library is asked only about items paired here, so nothing
 * is sent about a picture that is only on the pod.
 */
export async function findLibraryTwins(
  { webId, username }: { webId: string; username: string | null },
  assets: { asset: string; kind: "image" | "video" }[],
  signal?: AbortSignal,
): ReturnType<BoardRestoreDeps["hosted"]> {
  if (!username || assets.length === 0) return new Map();
  const client = createHostedClient(username);
  // The asset mirror keys its journal by the hosted user on one API origin (`journalAccount`), so
  // the pairings are read, and matched, under the same key (webview round 10, R10-2: with the bare
  // username no record matched and no lookup was made).
  const account = journalAccount({ webId, username }, client.currentHost());
  const mirrorJournal = await openMirrorJournal();
  try {
    const records = await mirrorJournal.list(account);
    return await lookupHostedTwins({ records, account, client }, assets, signal);
  } finally {
    mirrorJournal.close();
  }
}
