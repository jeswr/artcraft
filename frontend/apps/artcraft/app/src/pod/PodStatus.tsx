import {
  describeCopy,
  MIRROR_UNAVAILABLE_TEXT,
  type Tone,
  usePodMirrorSummary,
  usePodMirrorView,
} from "@storyteller/pod-mirror-ui";
import {
  ERROR_TEXT,
  originBlockedText,
  type PodSession,
  type PodSessionState,
  STORAGE_UNKNOWN_TEXT,
  usePodSessionOrNull,
  usePodSessionState,
} from "@storyteller/pod-session";
import { Button } from "@storyteller/ui-button";
import { Tooltip } from "@storyteller/ui-tooltip";
import { CloudAlertIcon, CloudCheckIcon, CloudOffIcon, CloudUploadIcon } from "lucide-react";
import { useEffect, useRef } from "react";

type Status = { tone: Tone; text: string };

const LOOK = {
  ok: { icon: CloudCheckIcon, color: "text-base-fg/80" },
  busy: { icon: CloudUploadIcon, color: "text-base-fg/80" },
  muted: { icon: CloudOffIcon, color: "text-base-fg/60" },
  problem: { icon: CloudAlertIcon, color: "text-status-warning" },
} as const;

/** What the session alone says, or null when there is nothing to show. "connected" is left to the mirror. */
function sessionStatus(session: PodSession, state: PodSessionState): Status | "connected" | null {
  if (!session.inPodMode()) {
    return session.finishing() && state.kind !== "leaving" ? { tone: "problem", text: "Disconnecting did not finish." } : null;
  }
  switch (state.kind) {
    case "connected":
      if (state.storageUnknown) return { tone: "problem", text: STORAGE_UNKNOWN_TEXT[state.storageUnknown] };
      if (state.approval && state.approval.answer !== "declined" && state.approval.answer !== "limit") {
        return { tone: "problem", text: `Your pod needs ${state.approval.origin}. Open Settings to allow it.` };
      }
      return "connected";
    case "connecting":
    case "signing-in":
      return { tone: "busy", text: "Connecting to your pod…" };
    case "leaving":
      return { tone: "busy", text: "Disconnecting…" };
    case "needs-approval":
    case "confirm-provider":
      return { tone: "problem", text: "Your pod needs your answer." };
    case "error":
      return { tone: "problem", text: ERROR_TEXT[state.error] };
    case "disconnected":
      // Before the restore has settled this is still the first state: say nothing yet.
      return state.outcome || session.canSignInAgain() ? { tone: "problem", text: "Your pod is not connected." } : null;
    default:
      return { tone: "problem", text: "Your pod is not connected." };
  }
}

/** The pod's state in the top bar: shown while a pod is connected, or when it needs the person. */
export const PodStatusButton = ({ onOpen }: { onOpen: () => void }) => {
  const session = usePodSessionOrNull();
  return session && <StatusButton session={session} onOpen={onOpen} />;
};

const StatusButton = ({ session, onOpen }: { session: PodSession; onOpen: () => void }) => {
  const state = usePodSessionState(session);
  const view = usePodMirrorView();
  const summary = usePodMirrorSummary();
  useOpenForSignIn(session, state, onOpen);

  let status = sessionStatus(session, state);
  if (status === "connected") {
    if (view?.unavailable) status = { tone: "problem", text: MIRROR_UNAVAILABLE_TEXT[view.unavailableReason ?? "journal"] };
    // The answer to an address is the person's: that is not a pod that does not answer.
    else if (summary?.paused === "store-unavailable" && state.kind === "connected" && state.approval?.readers.includes("mirror")) status = { tone: "problem", text: originBlockedText(state.approval, "mirror") };
    else status = summary ? describeCopy(summary) : { tone: "ok", text: "Connected to your pod" };
  }
  if (!status) return null;
  const { icon, color } = LOOK[status.tone];
  return (
    <Tooltip content={<span className="block w-max max-w-60 whitespace-normal">{status.text}</span>} position="bottom" delay={300}>
      <Button
        aria-label={`Solid pod: ${status.text}`}
        data-testid="pod-status"
        data-pod-tone={status.tone}
        variant="secondary"
        icon={icon}
        iconClassName="h-4 w-4 shrink-0"
        className={`h-8 w-8 border-base-fg/15 bg-transparent p-0 hover:border-base-fg/30 hover:bg-base-fg/10 ${color}`}
        onClick={onOpen}
      />
    </Tooltip>
  );
};

/**
 * Connecting reloads the window, so the person would land on a blank home page: a sign-in brings
 * them back to where they started it. Once per window; reconnecting on launch opens nothing.
 */
function useOpenForSignIn(session: PodSession, state: PodSessionState, onOpen: () => void) {
  const done = useRef(false);
  // In an ordinary window: ArtCraft asks about an address typed before the window was built again.
  const signingIn = session.inPodMode()
    ? state.kind === "signing-in" || state.kind === "confirm-provider" || (state.kind === "needs-approval" && state.phase === "sign-in")
    : state.kind === "connecting";
  useEffect(() => {
    if (!signingIn || done.current) return;
    done.current = true;
    onOpen();
  }, [signingIn, onOpen]);
}

/** The quiet way in, beside My Library's own controls, while no pod is connected. */
export const ConnectPodLink = ({ onOpen }: { onOpen: () => void }) => {
  const session = usePodSessionOrNull();
  return session && <ConnectLink session={session} onOpen={onOpen} />;
};

const ConnectLink = ({ session, onOpen }: { session: PodSession; onOpen: () => void }) => {
  if (!useCanConnect(session)) return null;
  return (
    <button
      type="button"
      data-testid="pod-connect-link"
      onClick={onOpen}
      title="Save a copy of what you make to storage that belongs to you"
      className="relative z-[51] rounded-[3px] px-2 py-1 text-sm text-base-fg/60 transition-colors hover:text-base-fg"
    >
      Keep your own copy…
    </button>
  );
};

/** The same way in, in a library with nothing in it yet. */
export const EmptyLibraryPodOffer = ({ onOpen }: { onOpen: () => void }) => {
  const session = usePodSessionOrNull();
  return session && <EmptyOffer session={session} onOpen={onOpen} />;
};

const EmptyOffer = ({ session, onOpen }: { session: PodSession; onOpen: () => void }) => {
  if (!useCanConnect(session)) return null;
  return (
    <p className="text-base-fg/70">
      Want your own copy of what you make?{" "}
      <button type="button" data-testid="pod-empty-offer" onClick={onOpen} className="text-status-link underline underline-offset-2">
        Set it up
      </button>
    </p>
  );
};

/** Where connecting can work: an ordinary window of a build that knows its identity. */
function useCanConnect(session: PodSession): boolean {
  const { kind } = usePodSessionState(session);
  const canConnect = kind === "disconnected" || kind === "signed-out-locally" || kind === "error";
  return canConnect && !session.inPodMode() && !session.finishing() && session.configCheck() === "ok";
}
