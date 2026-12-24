// AUTHORED-BY Claude Opus 5.5
import type { ProjectDocumentStore } from "@jeswr/pod-media-store/documents";
import {
  type BoardRestoreDeps,
  checkPodVersion,
  type KeepBothDeps,
  type KeepBothResult,
  keepBothVersions,
  type LocalBoardEdits,
  type ItemState,
  journalAccount,
  type LocalBoardParts,
  listPodBoards,
  lookupHostedTwins,
  openBoardJournal,
  openMirrorJournal,
  type PodBoardHandle,
  type PodBoardList,
  type PodVersionCheck,
  type RestoreResult,
  restorePodBoard,
  type TakePodVersionDeps,
  type TakePodVersionResult,
  takePodVersion,
} from "@storyteller/pod-mirror";
import type { PodSession } from "@storyteller/pod-session";
import { createHostedClient } from "./mirror-hosted";
import { createPodReader, EMPTY_STORE, type PodOpenFailure } from "./pod-reader";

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
  copy: KeepBothDeps["copy"];
  discard: KeepBothDeps["discard"];
  /** The person is in the middle of something the library does not hold yet. */
  busy(): boolean;
  placeholderSrc: string;
}

export type BoardRestoreOpenFailure = PodOpenFailure;

export interface BoardRestoreRuntime {
  list(signal?: AbortSignal): Promise<PodBoardList | { ok: false; reason: "sign-in" }>;
  restore(handle: PodBoardHandle, signal?: AbortSignal): Promise<RestoreResult | { ok: false; reason: "sign-in" }>;
  /** Puts the pod's version over the local board it is paired with (`takePodVersion`); reads only. */
  takePodVersion(
    target: { handle: PodBoardHandle } | { boardId: string },
    confirmed?: LocalBoardEdits,
    signal?: AbortSignal,
  ): Promise<TakePodVersionResult | { ok: false; reason: "sign-in" }>;
  /** Takes a newer pod version of a board that was not edited here; reads the pod only (`checkPodVersion`). */
  checkPodVersion(boardId: string, signal?: AbortSignal): Promise<PodVersionCheck | { ok: false; reason: "sign-in" }>;
  /** Keeps the version here as a board of its own beside the pod's (`keepBothVersions`); reads the pod only. */
  keepBoth(boardId: string, signal?: AbortSignal): Promise<KeepBothResult | { ok: false; reason: "sign-in" }>;
  close(): void;
}

/**
 * "Open from my pod" (design phase 3, restore): lists the boards on the pod and brings one back.
 * The pod is only read (`createPodReader`).
 */
export async function openBoardRestore(deps: BoardRestoreRuntimeDeps): Promise<BoardRestoreRuntime> {
  const journal = await openBoardJournal();
  const pod = createPodReader(deps.session, deps.webId);
  const { open, failure } = pod;

  const restoreDeps = (store: Pick<ProjectDocumentStore, "list" | "get">, storageRoot: string): BoardRestoreDeps & KeepBothDeps & { busy(): boolean } => ({
    account: { webId: deps.webId, ownerId: deps.ownerId },
    journal,
    store,
    storageRoot,
    boards: deps.boards,
    insert: deps.insert,
    local: deps.local,
    replace: deps.replace,
    copy: deps.copy,
    discard: deps.discard,
    busy: deps.busy,
    stateOf: deps.stateOf,
    placeholderSrc: deps.placeholderSrc,
    hosted: (assets, signal) => findLibraryTwins(deps, assets, signal),
  });

  return {
    async list(signal) {
      pod.begin();
      try {
        const { store, storageRoot } = await open(signal);
        const result = await listPodBoards(restoreDeps(store ?? EMPTY_STORE, storageRoot), signal);
        return !result.ok && pod.rejected() ? { ok: false, reason: "sign-in" } : result;
      } catch (error) {
        return { ok: false, reason: failure(error) };
      }
    },
    async restore(handle, signal) {
      pod.begin();
      try {
        const { store, storageRoot } = await open(signal);
        const result = await restorePodBoard(restoreDeps(store ?? EMPTY_STORE, storageRoot), handle, signal);
        return !result.ok && pod.rejected() ? { ok: false, reason: "sign-in" } : result;
      } catch (error) {
        return { ok: false, reason: failure(error) };
      }
    },
    async takePodVersion(target, confirmed, signal) {
      pod.begin();
      try {
        const { store, storageRoot } = await open(signal);
        const result = await takePodVersion(restoreDeps(store ?? EMPTY_STORE, storageRoot), target, confirmed, signal);
        return !result.ok && pod.rejected() ? { ok: false, reason: "sign-in" } : result;
      } catch (error) {
        return { ok: false, reason: failure(error) };
      }
    },
    async checkPodVersion(boardId, signal) {
      pod.begin();
      try {
        const { store, storageRoot } = await open(signal);
        const result = await checkPodVersion(restoreDeps(store ?? EMPTY_STORE, storageRoot), boardId, signal);
        return !result.ok && pod.rejected() ? { ok: false, reason: "sign-in" } : result;
      } catch (error) {
        return { ok: false, reason: failure(error) };
      }
    },
    async keepBoth(boardId, signal) {
      pod.begin();
      try {
        const { store, storageRoot } = await open(signal);
        const result = await keepBothVersions(restoreDeps(store ?? EMPTY_STORE, storageRoot), boardId, signal);
        return !result.ok && pod.rejected() ? { ok: false, reason: "sign-in" } : result;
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
