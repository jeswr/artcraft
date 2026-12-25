// AUTHORED-BY Claude Opus 5.6
import { usePodGalleryAccess, usePodGalleryBlocked, usePodGallerySignedOut } from "@storyteller/pod-gallery";
import { SCENES_ON_POD_TEXT, ScenesOnPod, type ScenesOnPodView } from "@storyteller/pod-mirror-ui";
import { useMemo } from "react";
import { podSession } from "./pod-session";
import { usePodToConnect } from "./pod-to-connect";
import type { SceneLibrary } from "./scene-open-runtime";

/** Replaces the stage with a checked scene, as a new unsaved one; false when it was not. */
export type OpenOnStage = ScenesOnPodView["apply"];

export const SCENES_ON_POD_LABEL = SCENES_ON_POD_TEXT.menu;

/** Whether "Open from my pod…" is offered in the 3D Stage: wherever ArtCraft can use pods; without one it leads to connecting one. */
export function useScenesOnPodOffered(): boolean {
  const access = usePodGalleryAccess();
  const signedOut = usePodGallerySignedOut();
  const toConnect = usePodToConnect();
  return access !== null || signedOut !== null || toConnect !== null;
}

/** The dialog behind the 3D Stage's "Open from my pod…". The code that reads the pod loads when it opens. */
export function ScenesOnPodHost({ apply, onClose }: { apply: OpenOnStage; onClose(): void }) {
  const access = usePodGalleryAccess();
  const signedOut = usePodGallerySignedOut();
  const blocked = usePodGalleryBlocked();
  const notConnected = usePodToConnect();
  const webId = access?.sessionKey ?? null;

  // One reader for as long as the dialog shows this account; a failed load is tried again.
  const library = useMemo(() => {
    let opened: Promise<SceneLibrary> | null = null;
    return (): Promise<SceneLibrary> | null => {
      if (!webId) return null;
      opened ??= import("./pod-runtimes").then(
        ({ openSceneLibrary }) => openSceneLibrary({ session: podSession, webId }),
        (error: unknown) => {
          opened = null;
          throw error;
        },
      );
      return opened;
    };
  }, [webId]);

  const view = useMemo<ScenesOnPodView>(
    () => ({
      // A rejection is the code that did not load; the dialog says so.
      load: async (signal) => (await library())?.list(signal) ?? { ok: false, reason: "sign-in" },
      open: async (handle, signal) => (await library())?.open(handle, signal) ?? { ok: false, reason: "sign-in" },
      apply,
      signedOut: signedOut && !notConnected ? { signInAgain: () => signedOut.signInAgain(), problem: signedOut.problem ?? null, anotherAddress: signedOut.anotherAddress } : null,
      blocked,
      storageUnknown: access?.storageUnknown ?? null,
      notConnected,
    }),
    [library, apply, signedOut, blocked, access?.storageUnknown, notConnected],
  );

  if (!access && !signedOut && !notConnected) return null;
  // Keyed by account: a switch of WebID starts the dialog afresh.
  return <ScenesOnPod key={webId ?? ""} view={view} onClose={onClose} />;
}
