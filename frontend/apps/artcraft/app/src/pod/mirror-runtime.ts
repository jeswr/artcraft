import type { PodAsset, PodDeleter } from "@storyteller/pod-gallery";
import { podAssetDescriptionUrl } from "@storyteller/pod-gallery/relay";
import { type BoardSource, boardsShowing, createPublicBytesFetcher, makeThumbnail, type MirrorNotice, openMirrorJournal, PodMirror } from "@storyteller/pod-mirror";
import type { PodSession } from "@storyteller/pod-session";
import { createHostedClient } from "./mirror-hosted";
import { createTauriMirrorEvents } from "./mirror-events";
import { browserNetworkPort, sessionPortFor } from "./mirror-ports";
import { createPodStores, type PodStores } from "./mirror-store";
import { editAssetDescription } from "./mirror-description-edit";

/** Wait between two pod lookups when the pod copies are checked, so a large library is asked gently. */
export const POD_CHECK_PACE_MS = 25;

/** How often the library is walked again while the app runs (new items also trigger a walk). */
export const RECONCILE_INTERVAL_MS = 10 * 60_000;

export interface MirrorDeps {
  session: PodSession;
  webId: string;
  /** The hosted username the mirror copies for. */
  username: string;
  /** The hosted username signed in right now; deletions are only checked while it matches. */
  currentUsername: () => string | null;
  /** The hosted API origin in use right now (it can be changed while the app runs). */
  currentHost?: () => string;
  /** The mood boards on this computer, looked through before the person deletes a pod item. */
  boards?: () => Promise<BoardSource>;
  /** Shows the person the few things worth a notice (see `MirrorNotice`). */
  onNotice?: (notice: MirrorNotice) => void;
}

export interface RunningMirror {
  mirror: PodMirror;
  /**
   * Deletes an item from the pod for "My pod". Only the mirror does this: it knows who else uses the copy,
   * and has to know the person deleted it, or it would copy the item again.
   */
  deleteItem: PodDeleter;
  /** For the board and scene copiers beside this mirror: they share its set-up of the pod. */
  documentsOpener: PodStores["documentsOpener"];
  /** Stops the mirror, waits for what is in flight, then closes the journal. */
  dispose(): Promise<void>;
}

/**
 * Builds and starts the mirror. Everything the mirror needs is imported here and nowhere on
 * the app's start-up path, so a window that never connects a pod never loads any of it. Throws
 * when the durable journal cannot be opened: a copy that cannot be remembered is not started.
 */
export async function startPodMirror({ session, webId, username, currentUsername, currentHost, boards, onNotice }: MirrorDeps): Promise<RunningMirror> {
  const journal = await openMirrorJournal();
  const stores = createPodStores({
    podFetch: () => session.getBackgroundFetch("mirror"),
    signedInAbove: (storage, signal) => session.accessAboveStorage(storage, { signal }),
    webId,
    journal,
    allowUnknownExposureFor: (url) => mirror.isExposureConfirmed(url),
  });
  const mirror: PodMirror = new PodMirror({
    account: { webId, username },
    journal,
    hosted: createHostedClient(username, currentUsername, currentHost),
    openStore: stores.openStore,
    fetchPublicBytes: createPublicBytesFetcher(),
    session: sessionPortFor(session, webId),
    network: browserNetworkPort(),
    events: createTauriMirrorEvents(),
    onNotice,
    editDescription: editAssetDescription,
    makeThumbnail,
    reconcileIntervalMs: RECONCILE_INTERVAL_MS,
    podCheckPaceMs: POD_CHECK_PACE_MS,
  });
  try {
    await mirror.start();
  } catch (error) {
    journal.close();
    throw error;
  }
  return {
    mirror,
    documentsOpener: stores.documentsOpener,
    deleteItem: Object.assign((asset: PodAsset) => mirror.deleteFromPod(podAssetDescriptionUrl(asset.ref), { onlyCopies: true }), {
      boardsShowing: async (asset: PodAsset) => (boards ? boardsShowing(await boards(), (token) => mirror.stateOf(token), podAssetDescriptionUrl(asset.ref)) : []),
    }),
    async dispose() {
      await mirror.stop().catch(() => undefined);
      journal.close();
    },
  };
}
