import { type OriginApproval, originBlockedText } from "@storyteller/pod-session";
import {
  describeCopy,
  describeNotCopied,
  MIRROR_UNAVAILABLE_TEXT,
  PodLibraryMissingBlock,
  ScenePodStatus,
  usePodMirrorSummary,
  usePodMirrorView,
} from "@storyteller/pod-mirror-ui";
import { Button } from "@storyteller/ui-button";
import { ConfirmAction } from "./ConfirmAction";
import { PodGoneBlock } from "./PodGoneBlock";
import { CopyLibraryAction, PodImportBlock } from "./PodImportBlock";

/** Pauses that "Check again" can lift. */
const CHECKABLE: ReadonlySet<string | null> = new Set(["exposed", "exposure-unknown", "storage-unsafe", "storage-refused"]);

/** How saving to the pod is going, and what the person can do about it. Nothing until the mirror exists. */
export const PodCopyStatus = ({ approval }: { approval?: OriginApproval }) => {
  const view = usePodMirrorView();
  const summary = usePodMirrorSummary();
  if (!view || !summary) return null;
  if (view.unavailable) {
    return (
      <p role="status" className="text-sm text-amber-300" data-testid="pod-mirror-status">
        {MIRROR_UNAVAILABLE_TEXT[view.unavailableReason ?? "journal"]}
      </p>
    );
  }
  const { paused, exposureTarget: target } = summary;
  const copy = describeCopy(summary);
  // Waiting for an address the person has not allowed is not waiting for the pod.
  const blocked = paused === "store-unavailable" && approval?.readers.includes("mirror") ? originBlockedText(approval, "mirror") : null;
  const text = blocked ?? copy.text;
  const attention = blocked !== null || copy.tone === "problem" || copy.tone === "muted";
  const notCopied = describeNotCopied(summary);
  return (
    <div className="flex flex-col gap-3" data-testid="pod-mirror-status">
      <div className="flex flex-col gap-1.5">
        {/* Announced when it needs attention; a count that ticks is not. */}
        <div role="status" aria-live="polite" className="text-sm text-amber-300">
          {attention && <span data-testid="pod-copy-line">{text}</span>}
          {paused === "exposure-unknown" && target && (
            <span className="block" data-testid="pod-mirror-unverified">
              Your pod does not say who can read <span className="break-all">{target}</span>. If you know only you can, confirm it.
              ArtCraft will not change any access rules.
            </span>
          )}
        </div>
        {!attention && (
          <p className="text-sm" data-testid="pod-copy-line">
            {text}
          </p>
        )}
        {copy.progress && (
          <progress
            className="h-1.5 w-full appearance-none overflow-hidden rounded-full bg-white/15 accent-white [&::-moz-progress-bar]:bg-white [&::-webkit-progress-bar]:bg-white/15 [&::-webkit-progress-value]:bg-white"
            aria-label="Saving to your pod"
            {...(copy.progress.total === null ? {} : { value: copy.progress.done, max: Math.max(1, copy.progress.total) })}
          />
        )}
        {notCopied && <p className="text-xs text-base-fg/60">{notCopied}</p>}
      </div>
      <div className="flex flex-wrap gap-2 empty:hidden">
        {summary.counts.failed + summary.counts.updateFailed > 0 && (
          <Button variant="secondary" onClick={() => void view.retryAllFailed()}>
            Retry
          </Button>
        )}
        {CHECKABLE.has(paused) && (
          <Button variant="secondary" onClick={() => view.recheckExposure()}>
            Check again
          </Button>
        )}
        {paused === "exposure-unknown" && target && (
          <Button variant="secondary" onClick={() => void view.confirmPrivate()}>
            Only I can read it
          </Button>
        )}
      </div>
      {view.scenes && <ScenePodStatus scenes={view.scenes} />}
      {/* Only when the pod check found much of the library missing; nothing is queued until Copy again. */}
      <PodLibraryMissingBlock />
      {summary.goneFromArtcraft > 0 && <PodGoneBlock count={summary.goneFromArtcraft} kept={summary.goneButKept ?? 0} remove={() => view.removeGoneFromPod()} />}
      {view.import && <PodImportBlock controls={view.import} status={summary.import} />}
      <details className="text-xs text-base-fg/70">
        <summary className="w-fit cursor-pointer">Advanced</summary>
        <div className="mt-2 flex flex-col gap-3">
          {view.import && summary.import.state === "done" && <CopyLibraryAction controls={view.import} again />}
          <ConfirmAction
            label="Forget this account"
            confirm="Forget"
            title="Confirm forgetting this account"
            danger
            run={() => view.forgetAccount()}
          >
            ArtCraft forgets, on this computer, which items it copied. Nothing in your pod is deleted, but deleting an item in
            ArtCraft will no longer remove its pod copy.
          </ConfirmAction>
        </div>
      </details>
    </div>
  );
};
