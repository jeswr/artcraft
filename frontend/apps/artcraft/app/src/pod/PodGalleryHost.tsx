import { PodGalleryProvider, PodLibraryOpenError, createPodLibraryController, type PodGalleryAccess, type PodGallerySignedOut, type PodGallerySignInStep } from "@storyteller/pod-gallery";
import { ERROR_TEXT, openPodSettings, originBlockedText, STORAGE_UNKNOWN_TEXT, storageSupportMessage, usePodSessionState, type PodSession, type PodSessionState } from "@storyteller/pod-session";
import { type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { createTauriPodDiskSaver } from "./tauri-save";

/**
 * Saving a pod item to the computer goes through the app's own save dialog, so it is offered only in
 * the app's webview (where the Tauri bridge exists), never in a plain browser.
 */
const DISK_SAVER = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window ? createTauriPodDiskSaver() : null;

const DECLINED_TEXT = "You declined in ArtCraft's dialog. Choose Sign in again to be asked again.";

/**
 * Offers the pod library to the gallery while a pod is connected. When the session has ended in a
 * pod window that can sign in again, the gallery keeps "My pod" and offers that instead; while a pod
 * window is part-way through signing in (after "Sign in again" reloaded it), "My pod" shows the step
 * and any click it needs, so the person can finish there instead of in Settings. Otherwise
 * it provides nothing, and nothing is loaded: the code that opens the pod is one dynamic import,
 * made only when the person opens "My pod". Both media loaders are purged when the pod is disconnected,
 * when the signed-in WebID changes and when this host unmounts.
 */
export function PodGalleryHost({ session, children }: { session: PodSession; children: ReactNode }) {
  const state = usePodSessionState(session);
  const webId = state.kind === "connected" ? state.webId : null;

  const currentKey = useCallback(() => {
    const current = session.getState();
    return current.kind === "connected" ? current.webId : "";
  }, [session]);
  const controller = useMemo(
    () =>
      createPodLibraryController({
        // The key is the signed-in WebID: a different one is a different account.
        getSessionKey: () => {
          const current = session.getState();
          return current.kind === "connected" ? current.webId : null;
        },
        build: async (key, signal) => {
          if (!session.getBackgroundFetch("gallery")) throw new PodLibraryOpenError("not-connected");
          let buildPodLibrary: typeof import("./pod-runtimes").buildPodLibrary;
          try {
            ({ buildPodLibrary } = await import("./pod-runtimes"));
          } catch {
            // The code failed to load (a missing chunk, a fault in it): say so, not that the pod failed.
            throw new PodLibraryOpenError("code-unavailable");
          }
          // The fetch is read per request, so an ended session stops reads instead of reusing it.
          return buildPodLibrary({ getFetch: () => session.getBackgroundFetch("gallery"), getSessionKey: currentKey, webId: key, signal });
        },
      }),
    [session, currentKey],
  );

  useEffect(() => {
    controller.sync();
  }, [controller, webId]);
  useEffect(() => () => controller.dispose(), [controller]);

  // No storage found: the same sentence Settings shows, so "My pod" explains it instead of failing a read.
  const storageUnknown = state.kind === "connected" && state.storageUnknown ? STORAGE_UNKNOWN_TEXT[state.storageUnknown] : undefined;
  const supportMessage = state.kind === "connected" && state.storageUnknown ? (storageSupportMessage(state.storageUnknown) ?? undefined) : undefined;
  const access = useMemo<PodGalleryAccess | null>(
    () => (webId ? { sessionKey: webId, open: () => controller.open(), ...(storageUnknown ? { storageUnknown } : {}), ...(supportMessage ? { supportMessage } : {}) } : null),
    [controller, webId, storageUnknown, supportMessage],
  );

  // A read of "My pod" was refused for an address this window may not contact yet: the gallery says so
  // (Settings offers to allow it). Kept out of `access`, so it appearing does not reload the library.
  const approval = state.kind === "connected" ? state.approval : undefined;
  const blocked = approval?.readers.includes("gallery") ? originBlockedText(approval, "gallery") : null;

  // Set by a press of "Sign in again" here: from then on "My pod" stays while the app asks and after
  // its answer, which the gallery shows, instead of switching to the ArtCraft library.
  const [pressed, setPressed] = useState(false);
  useEffect(() => {
    if (webId !== null) setPressed(false);
  }, [webId]);
  // Re-read on every state change: whether the window can sign in again follows the session's state.
  const canSignInAgain = webId === null && session.canSignInAgain();
  const canTryAnother = webId === null && session.canTryAnotherAddress();
  const followUp = pressed && webId === null ? afterPress(state) : null;
  const step = useMemo(() => (webId === null ? signInStep(state, session) : null), [state, session, webId]);
  const offered = canSignInAgain || followUp !== null || step !== null;
  const asking = followUp?.asking ?? false;
  // Without a press in this page (a reloaded pod window whose sign-in step failed), still say what
  // failed, so "Sign in again" is not offered under the generic "session ended" text alone.
  const problem = followUp?.problem ?? (webId === null ? unpressedProblem(state) : null);
  // Only an ended session is called one; a window that is just not connected is not (R11-2).
  const ended = state.kind === "error" && state.error === "session-ended";
  const signedOut = useMemo<PodGallerySignedOut | null>(
    () =>
      offered
        ? {
            signInAgain: () => {
              setPressed(true);
              void session.signInAgain();
            },
            asking,
            problem,
            canPress: canSignInAgain,
            anotherAddress: canTryAnother ? openPodSettings : null,
            step,
            ended,
          }
        : null,
    [session, offered, asking, problem, canSignInAgain, canTryAnother, step, ended],
  );

  return (
    <PodGalleryProvider access={access} signedOut={signedOut} blocked={blocked} diskSaver={DISK_SAVER}>
      {children}
    </PodGalleryProvider>
  );
}

/**
 * What the gallery says after a press of "Sign in again": asking while the app's dialog is open, and
 * the answer when it did not lead to a sign-in. Null for a state that is not an answer to the press.
 */
function afterPress(state: PodSessionState): { asking: boolean; problem: string | null } | null {
  if (state.kind === "connecting") return { asking: true, problem: null };
  if (state.kind === "disconnected") return { asking: false, problem: state.outcome === "declined" ? DECLINED_TEXT : null };
  if (state.kind === "error") return { asking: false, problem: ERROR_TEXT[state.error] };
  return null;
}

/**
 * What the gallery says about an error this page did not cause with a press. An ended session needs
 * no line of its own: the signed-out text already says so.
 */
function unpressedProblem(state: PodSessionState): string | null {
  return state.kind === "error" && state.error !== "session-ended" ? ERROR_TEXT[state.error] : null;
}

/**
 * A sign-in in progress in a pod window, as "My pod" shows it: what is happening, and the next step
 * when it is the person's click (the same click Settings offers). Allowing a new address is left to
 * Settings, which explains it in full. Null in any other state.
 */
function signInStep(state: PodSessionState, session: PodSession): PodGallerySignInStep | null {
  switch (state.kind) {
    case "needs-approval":
    case "confirm-provider":
    case "signing-in":
      break;
    default:
      return null;
  }
  if (!session.inPodMode()) return null;
  switch (state.kind) {
    case "needs-approval":
      // Whether to allow an address needs the full explanation, which only Settings gives.
      return {
        status: `Connecting needs your permission to contact ${state.origin}. You can allow it in Settings.`,
        action: { label: "Open Settings", press: openPodSettings },
      };
    case "confirm-provider":
      return {
        status: `Your account signs in at ${state.provider}. Continue only if you recognise it.`,
        action: { label: `Sign in at ${state.provider}`, press: () => session.openBrowser() },
      };
    case "signing-in":
      return {
        status: state.provider
          ? `Finish signing in at ${state.provider} in your browser. Your pod shows here once you are back.`
          : "Getting ready to sign in. Your browser will open.",
        action: null,
      };
  }
}
