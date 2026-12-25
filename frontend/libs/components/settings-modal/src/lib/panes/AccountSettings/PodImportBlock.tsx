import type { ImportStatus } from "@storyteller/pod-mirror";
import type { PodImportControls } from "@storyteller/pod-mirror-ui";
import { takeCopyLibraryRequest } from "@storyteller/pod-session";
import { Button } from "@storyteller/ui-button";
import { useEffect, useRef, useState } from "react";
import { ConfirmAction } from "./ConfirmAction";

/**
 * Offers to copy what is already in ArtCraft to the pod. Nothing begins without the person
 * confirming it.
 */
export const CopyLibraryAction = ({ controls, again = false }: { controls: PodImportControls; again?: boolean }) => {
  const [total, setTotal] = useState<number | null>(null);
  return (
    <ConfirmAction
      label={again ? "Copy my library again" : "Copy my library"}
      confirm="Start copying"
      cancel="Not now"
      title="Confirm copying your existing library"
      primary={!again}
      takeOpenRequest={again ? undefined : takeCopyLibraryRequest}
      onOpen={() =>
        void controls.estimate().then(
          (found) => setTotal(found.total),
          () => setTotal(null),
        )
      }
      run={() => controls.start(total)}
    >
      <span data-testid="pod-import-disclosure">
        Copies {total === null ? "everything" : total === 1 ? "the 1 item" : `the ${total} items`} in your ArtCraft library to your pod, and your saved 3D scenes. It can take a while and
        uses your pod's storage. Everything stays in ArtCraft, and you can pause or stop at any time.
      </span>
    </ConfirmAction>
  );
};

/** The copy of the existing library: the offer, then pause and stop. `PodCopyStatus` shows its progress. */
export const PodImportBlock = ({ controls, status }: { controls: PodImportControls; status: ImportStatus }) => {
  const [busy, setBusy] = useState(false);
  const active = status.state === "running" || status.state === "paused";
  const offered = !active && status.state !== "done";
  // A copy that finished before Settings was opened is not news.
  const [watched, setWatched] = useState(active);
  const line = useRef<HTMLDivElement>(null);
  const wasActive = useRef(active);

  useEffect(() => {
    // An inapplicable request must not reopen the question after a stop.
    if (!offered) takeCopyLibraryRequest();
    if (active) setWatched(true);
    // It started here and the question that had focus is gone: keep the person's place.
    if (active && !wasActive.current && document.activeElement === document.body) line.current?.focus();
    wasActive.current = active;
  }, [active, offered]);

  const press = (action: () => Promise<unknown>) => async () => {
    setBusy(true);
    try {
      await action();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-2" data-testid="pod-import">
      {/* Announces what changed in kind (started, finished), never each item. The status line above says a pause and
          shows how a copy that worked ended, so those are not said twice. */}
      <div ref={line} tabIndex={-1} role="status" aria-live="polite" className={`text-sm text-base-fg/80 outline-none ${status.state === "done" && status.failed === 0 ? "sr-only" : ""}`} data-testid="pod-import-state">
        {status.state === "done" && !watched ? "" : stateText(status)}
      </div>
      {active && (
        <div className="flex gap-2">
          {status.state === "running" ? (
            <Button variant="secondary" disabled={busy} onClick={press(() => controls.pause())}>
              Pause
            </Button>
          ) : (
            <Button variant="secondary" disabled={busy} onClick={press(() => controls.resume())}>
              Resume
            </Button>
          )}
          <Button variant="secondary" disabled={busy} onClick={press(() => controls.cancel())}>
            Stop copying
          </Button>
        </div>
      )}
      {offered && <CopyLibraryAction controls={controls} />}
    </div>
  );
};

function stateText(status: ImportStatus): string {
  switch (status.state) {
    case "running":
      return "You can keep using ArtCraft while your library is copied.";
    case "paused":
      return "";
    case "cancelled":
      return "Copying stopped. Items already copied stay in your pod.";
    case "done":
      if (status.failed > 0) return `Finished, but ${status.failed} ${status.failed === 1 ? "item is" : "items are"} still only in ArtCraft.`;
      // A run that queued nothing met only items the live copy already has, some perhaps still waiting.
      return status.queued === 0 ? "Finished. Every item was already copied or on its way." : "Finished copying your library.";
    default:
      return "Copy what you already made too?";
  }
}
