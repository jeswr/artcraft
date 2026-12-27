import { CloseButton } from "@storyteller/ui-close-button";
import { Modal } from "@storyteller/ui-modal";
import { type ReactNode, useState } from "react";
import { NOT_CONNECTED_DETAIL, NOT_CONNECTED_TITLE, SETTINGS_LABEL, SIGN_IN_STEP_TITLE, SIGNED_OUT_DETAIL, SIGNED_OUT_TITLE, STORAGE_UNKNOWN_TITLE } from "./podMessages";

/**
 * The header of the "My pod" view (source switch, title, controls, close) around its body. The
 * gallery draws it itself while the panel's code is loading or has failed to load, so that the
 * switch never disappears from under the person and the hosted view does not show through.
 */
export function PodPanelFrame({ sourceSwitch, controls, onClose, children, batchResult }: { sourceSwitch: ReactNode; controls?: ReactNode; onClose: () => void; children: ReactNode; batchResult?: boolean }) {
  // In a short landscape window put the result and selection beside the pictures.
  const layout = batchResult
    ? "[@media(min-width:560px)_and_(max-height:420px)]:grid grid-cols-[minmax(0,1fr)_23.5rem] grid-rows-[auto_auto_minmax(0,1fr)]"
    : "";
  return (
    <div className={`relative flex h-full flex-col ${layout}`} data-pod-gallery>
      <div className="col-span-full border-b border-ui-panel-border bg-ui-panel p-4 py-3">
        <div className="flex flex-wrap items-center justify-between gap-y-2">
          <div className="flex flex-wrap items-center gap-3 gap-y-1">
            {sourceSwitch}
            {/* The switch already shows "My pod"; the heading is for screen readers then. */}
            <h2 className={sourceSwitch ? "sr-only" : "relative z-[51] text-lg font-semibold"}>My pod</h2>
          </div>
          <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
            {controls}
            <Modal.ExpandButton />
            <CloseButton onClick={onClose} className="relative z-[51]" />
          </div>
        </div>
      </div>
      {children}
    </div>
  );
}

/** A placeholder grid for while the pod's pictures are being listed. Decorative: hidden from readers. */
export function PodSkeleton({ columns }: { columns: number }) {
  return (
    <div className="grid gap-1.5 p-4" style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }} aria-hidden="true" data-testid="pod-skeleton">
      {Array.from({ length: columns * 3 }, (_, index) => (
        <div key={index} className="aspect-square motion-safe:animate-pulse bg-white/[0.06]" />
      ))}
    </div>
  );
}

/** A button in the middle of "My pod": what to do about what it says. */
export function PodStateButton({ children, onClick, disabled }: { children: ReactNode; onClick: () => void; disabled?: boolean }) {
  return (
    <button
      type="button"
      className="rounded-[3px] bg-ui-controls px-3 py-1.5 text-sm font-medium text-base-fg hover:bg-ui-controls/80 focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary disabled:opacity-60"
      onClick={onClick}
      disabled={disabled}
    >
      {children}
    </button>
  );
}

/** Copies a message for the people who run the pod, and says whether it worked. */
function CopySupportMessage({ message }: { message: string }) {
  const [copied, setCopied] = useState<"yes" | "failed" | null>(null);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(message);
      setCopied("yes");
    } catch {
      setCopied("failed");
    }
  };
  return (
    <>
      <PodStateButton onClick={() => void copy()}>Copy message for support</PodStateButton>
      <span role="status" className="w-full text-xs text-base-fg/70">
        {copied === "yes" ? "Copied. Send it to the people who run your pod." : copied === "failed" ? <>It could not be copied. This is the message: <span className="select-text">{message}</span></> : ""}
      </span>
    </>
  );
}

/**
 * The body of "My pod" while the account is connected but no pod request can carry its credentials
 * (no storage was found for the WebID). The sentence is the one Settings shows, passed in by the
 * app, with a message for the pod's support where they can cure it. No sign-in: it would not help.
 */
export function PodStorageUnknown({ sentence, supportMessage, onSettings }: { sentence: string; supportMessage?: string; onSettings: () => void }) {
  return (
    <div className="flex h-64 items-center justify-center px-6" data-testid="pod-storage-unknown">
      <div role="alert" className="flex max-w-md flex-col items-center gap-3 text-center text-sm">
        <div className="text-base-fg/70">{STORAGE_UNKNOWN_TITLE}</div>
        <div className="text-xs text-base-fg/60">{sentence}</div>
        <div className="flex flex-wrap items-center justify-center gap-2">
          <PodStateButton onClick={onSettings}>{SETTINGS_LABEL}</PodStateButton>
          {supportMessage && <CopySupportMessage message={supportMessage} />}
        </div>
      </div>
    </div>
  );
}

/**
 * The body of "My pod" while the pod cannot be read: says why where the person is looking (the
 * session ended, or the window is not connected), and offers the way back. The button only asks
 * the app; the browser opens after later clicks.
 */
export function PodSignedOut({
  onSignInAgain,
  asking = false,
  problem = null,
  canPress = true,
  onAnotherAddress,
  step = null,
  ended = false,
}: {
  onSignInAgain: () => void;
  /** The app is asking in its dialog: the button waits and says so. */
  asking?: boolean;
  /** What came of the last press, when it did not lead to a sign-in. */
  problem?: string | null;
  /** False when pressing again cannot help: no button. */
  canPress?: boolean;
  /** Leads to typing another address, where the one that was tried may be wrong. */
  onAnotherAddress?: (() => void) | null;
  /** A sign-in in progress: shown instead of "Sign in again", with its next click when it is the person's. */
  step?: { status: string; action?: { label: string; press(): void } | null } | null;
  /** True only when a connected session ended; otherwise the window is just not connected. */
  ended?: boolean;
}) {
  if (step) {
    return (
      <div className="flex h-64 items-center justify-center px-6" data-testid="pod-sign-in-step">
        <div className="flex max-w-sm flex-col items-center gap-3 text-center text-sm">
          <div className="text-base-fg/70">{SIGN_IN_STEP_TITLE}</div>
          {/* Announced when it changes: each step of the sign-in is said where the person is looking. */}
          <div role="status" aria-live="polite" className="text-xs text-base-fg/60" data-testid="pod-sign-in-step-status">
            {step.status}
          </div>
          {/* No autofocus: a stray Enter must not move the sign-in on. */}
          {step.action && <PodStateButton onClick={step.action.press}>{step.action.label}</PodStateButton>}
        </div>
      </div>
    );
  }
  return (
    <div className="flex h-64 items-center justify-center px-6" data-testid="pod-signed-out">
      <div className="flex max-w-sm flex-col items-center gap-3 text-center text-sm">
        <div role="alert" className="flex flex-col items-center gap-3">
          <div className="text-base-fg/70">{ended ? SIGNED_OUT_TITLE : NOT_CONNECTED_TITLE}</div>
          <div className="text-xs text-base-fg/60">{ended ? SIGNED_OUT_DETAIL : NOT_CONNECTED_DETAIL}</div>
        </div>
        {/* Announced when it changes: the answer to a press is shown here, where the person is looking.
            Outside the alert, so a change re-announces only this line, not the whole alert. */}
        <div role="status" aria-live="polite" className="text-xs text-status-warning" data-testid="pod-signed-out-status">
          {asking ? "Waiting for your answer in ArtCraft's dialog." : problem}
        </div>
        {/* No autofocus: a stray Enter must not start a sign-in. */}
        <div className="flex flex-wrap justify-center gap-2 empty:hidden">
          {(canPress || asking) && (
            <PodStateButton onClick={onSignInAgain} disabled={asking}>
              Sign in again
            </PodStateButton>
          )}
          {onAnotherAddress && !asking && <PodStateButton onClick={onAnotherAddress}>Use another address</PodStateButton>}
        </div>
      </div>
    </div>
  );
}
