import { type OriginApproval, originBlockedText } from "@storyteller/pod-session";
import {
  describeCopy,
  describeNotCopied,
  pauseAdvice,
  MIRROR_UNAVAILABLE_TEXT,
  PodLibraryMissingBlock,
  PodNotCopiedList,
  ScenePodStatus,
  usePodMirrorSummary,
  usePodMirrorView,
} from "@storyteller/pod-mirror-ui";
import { Button } from "@storyteller/ui-button";
import { useEffect, useRef, useState } from "react";
import { ConfirmAction } from "./ConfirmAction";
import { PodGoneBlock } from "./PodGoneBlock";
import { CopyLibraryAction, PodImportBlock } from "./PodImportBlock";

/** Pauses that "Check again" can lift. */
const CHECKABLE: ReadonlySet<string | null> = new Set(["exposed", "exposure-unknown", "storage-unsafe", "storage-refused"]);

/** How saving to the pod is going, and what the person can do about it. Nothing until the mirror exists. */
export const PodCopyStatus = ({ approval }: { approval?: OriginApproval }) => {
  const view = usePodMirrorView();
  const summary = usePodMirrorSummary();
  const [asked, setAsked] = useState(false);
  const line = useRef<HTMLDivElement>(null);
  const trouble = summary?.podTrouble;
  const canAsk = CHECKABLE.has(summary?.paused ?? null) || trouble === "silent" || trouble === "failing";
  // From the press until the pod has answered or failed to: the button stays where it was, and so does focus.
  const asking = asked && !canAsk && (summary?.paused === "store-unavailable" || trouble === "waiting");
  const wasAsking = useRef(false);
  useEffect(() => {
    if (wasAsking.current && !asking) {
      setAsked(false);
      // It answered and the button went with the problem: the line above says how things are now.
      if (!canAsk && document.activeElement === document.body) line.current?.focus();
    }
    wasAsking.current = asking;
  }, [asking, canAsk]);
  if (!view || !summary) return null;
  if (view.unavailable) {
    return (
      <p role="status" className="text-sm text-status-warning" data-testid="pod-mirror-status">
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
  const advice = pauseAdvice(paused);
  const { counts } = summary;
  const listed = counts.failed + counts.updateFailed + counts.updateNotCopied + counts.skipped - (counts.projects ?? 0) - (counts.notMissed ?? 0);
  return (
    <div className="flex flex-col gap-3" data-testid="pod-mirror-status">
      <div className="flex flex-col gap-1.5">
        {/* Announced when it needs attention; a count that ticks is not. */}
        <div ref={line} tabIndex={-1} role="status" aria-live="polite" className="text-sm text-status-warning outline-none">
          {attention && <span data-testid="pod-copy-line">{text}</span>}
        </div>
        {advice && target && <PodFolder address={target} />}
        {advice && (
          <p className="text-sm text-base-fg/80" data-testid="pod-pause-advice">
            {advice}
          </p>
        )}
        {!attention && (
          <p className="text-sm" data-testid="pod-copy-line">
            {text}
          </p>
        )}
        {copy.progress && !advice && (
          <progress
            className="h-1.5 w-full appearance-none overflow-hidden rounded-full bg-base-fg/15 [&::-moz-progress-bar]:bg-status-progress [&::-webkit-progress-bar]:bg-base-fg/15 [&::-webkit-progress-value]:bg-status-progress"
            aria-label="Saving to your pod"
            {...(copy.progress.total === null ? {} : { value: copy.progress.done, max: Math.max(1, copy.progress.total) })}
          />
        )}
        {notCopied && <p className="text-xs text-base-fg/70">{notCopied}</p>}
        <PodNotCopiedList count={listed} />
      </div>
      <div className="flex flex-wrap gap-2 empty:hidden">
        {summary.counts.failed + summary.counts.updateFailed > 0 && (
          <Button variant="secondary" onClick={() => void view.retryAllFailed()}>
            Retry
          </Button>
        )}
        {(canAsk || asking) && (
          <Button
            variant="secondary"
            aria-disabled={asking}
            onClick={() => {
              if (asking) return;
              setAsked(true);
              view.recheckExposure();
            }}
          >
            {asking ? "Checking…" : "Check again"}
          </Button>
        )}
        {paused === "exposure-unknown" && target && (
          <Button variant="secondary" onClick={() => void view.confirmPrivate()}>
            Only I can see it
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

/** The folder a pause is about, as an address to take to the pod's website. */
const PodFolder = ({ address }: { address: string }) => {
  const [copied, setCopied] = useState<"yes" | "no" | null>(null);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(address);
      setCopied("yes");
    } catch {
      setCopied("no");
    }
  };
  return (
    <div className="flex flex-col gap-1.5 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 break-all" data-testid="pod-folder">
          Folder: <span className="select-text">{address}</span>
        </span>
        <Button variant="secondary" onClick={() => void copy()}>
          Copy address
        </Button>
      </div>
      <span role="status" className="text-xs text-base-fg/70 empty:hidden">
        {copied === "yes" ? "Address copied." : copied === "no" ? "ArtCraft could not copy it. Select the address and copy it yourself." : ""}
      </span>
    </div>
  );
};
