// AUTHORED-BY Claude Opus 5.6
import { type PodGallerySignedOut, usePodGalleryAccess, usePodGallerySignedOut } from "@storyteller/pod-gallery";
import type { PodNotConnected } from "@storyteller/pod-mirror-ui";
import { openPodSettings, type PodSession, type PodSessionState, usePodSessionOrNull } from "@storyteller/pod-session";
import { useCallback, useMemo, useSyncExternalStore } from "react";

const IN_PROGRESS: ReadonlySet<PodSessionState["kind"]> = new Set(["connecting", "signing-in", "connected"]);
const CONNECT = { connect: openPodSettings };

/**
 * How to come to a pod while there is none: connect one, wait for the one that is connecting, or
 * take the step its sign-in is at, as "My pod" shows it. Null with a pod, with a session that can be
 * signed in to again, and where ArtCraft cannot use pods.
 */
export function usePodToConnect(): PodNotConnected | null {
  const session = usePodSessionOrNull();
  const connected = usePodGalleryAccess() !== null;
  const signedOut = usePodGallerySignedOut();
  const step = useMemo(() => (signedOut ? stepOf(signedOut) : null), [signedOut]);
  const state = useSessionState(session);
  if (connected) return null;
  if (signedOut) return step;
  if (!session || state === null) return null;
  return state === "connecting" ? "connecting" : CONNECT;
}

/** The step of a sign-in that pressing "Sign in" would not start: it is under way, or cannot be asked for again. */
function stepOf({ step, asking, canPress, problem }: PodGallerySignedOut): PodNotConnected | null {
  if (step) {
    const { status, action } = step;
    return { status, action: action ? { label: action.label, press: action.press, leaves: action.press === openPodSettings } : null };
  }
  if (asking) return "connecting";
  if (canPress === false && problem) return { status: problem, action: { label: "Open Settings", press: openPodSettings, leaves: true } };
  return null;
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
