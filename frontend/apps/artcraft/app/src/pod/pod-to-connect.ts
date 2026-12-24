// AUTHORED-BY Claude Opus 5.6
import { usePodGalleryAccess, usePodGallerySignedOut } from "@storyteller/pod-gallery";
import { openPodSettings, type PodSession, type PodSessionState, usePodSessionOrNull } from "@storyteller/pod-session";
import { useCallback, useSyncExternalStore } from "react";

const IN_PROGRESS: ReadonlySet<PodSessionState["kind"]> = new Set(["connecting", "signing-in", "connected"]);
const CONNECT = { connect: openPodSettings };

/**
 * How to come to a pod while there is none: connect one, or wait for the one that is connecting. Null
 * with a pod, with a session that can be signed in to again, and where ArtCraft cannot use pods.
 */
export function usePodToConnect(): { connect(): void } | "connecting" | null {
  const session = usePodSessionOrNull();
  const connected = usePodGalleryAccess() !== null || usePodGallerySignedOut() !== null;
  const state = useSessionState(session);
  if (connected || !session || state === null) return null;
  return state === "connecting" ? "connecting" : CONNECT;
}

/** "connecting" while a sign-in or the connection at the start is under way, "none" with no pod, null where pods cannot be used. */
function useSessionState(session: PodSession | null): "connecting" | "none" | null {
  return useSyncExternalStore(
    useCallback((listener: () => void) => session?.subscribe(listener) ?? (() => undefined), [session]),
    () => {
      if (!session || session.configCheck() !== "ok") return null;
      if (!session.inPodMode()) return session.finishing() ? null : "none";
      const { kind } = session.getState();
      // Only what goes on by itself is waited for; everything else leads to Settings, which says why.
      if (IN_PROGRESS.has(kind)) return "connecting";
      // Before the start has settled, "disconnected" only means that it is still looking for a sign-in.
      return kind === "disconnected" && !session.canSignInAgain() && !session.canTryAnotherAddress() ? "connecting" : "none";
    },
  );
}
