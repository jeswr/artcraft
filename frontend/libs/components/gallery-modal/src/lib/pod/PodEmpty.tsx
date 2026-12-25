// AUTHORED-BY Claude Opus 5.6
import { describeCopy, MIRROR_UNAVAILABLE_TEXT, usePodMirrorSummary, usePodMirrorView } from "@storyteller/pod-mirror-ui";
import { Button } from "@storyteller/ui-button";
import { useEffect, useState } from "react";
import { COPY_LIBRARY_LABEL, COPYING_LIBRARY_DETAIL, EMPTY_DETAIL } from "./podMessages";

/**
 * Under "Nothing in your pod yet": what will appear here, or why nothing can right now, and the way to copy
 * what is already in ArtCraft. The copy itself is started in Settings, which says what it involves first.
 */
export function PodEmptyDetail({ onCopyLibrary }: { onCopyLibrary: () => void }) {
  const view = usePodMirrorView();
  const summary = usePodMirrorSummary();
  const copying = summary?.import.state;
  const controls = view?.import;
  const offer = copying === "idle" || copying === "cancelled";
  // Offered only once it is known that there may be something to copy.
  const [something, setSomething] = useState(false);
  useEffect(() => {
    if (!controls || !offer) return;
    let left = false;
    void controls.estimate().then(
      ({ total }) => !left && setSomething(total !== 0),
      () => !left && setSomething(true),
    );
    return () => {
      left = true;
    };
    // The controls are made anew with every view; the answer is needed once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [offer, Boolean(controls)]);
  const detail = view?.unavailable
    ? MIRROR_UNAVAILABLE_TEXT[view.unavailableReason ?? "journal"]
    : summary?.paused
      ? describeCopy(summary).text
      : copying === "running"
        ? COPYING_LIBRARY_DETAIL
        : EMPTY_DETAIL;
  return (
    <>
      <div className="text-xs text-base-fg/60">{detail}</div>
      {offer && something && (
        <Button variant="secondary" className="mt-2" onClick={onCopyLibrary}>
          {COPY_LIBRARY_LABEL}
        </Button>
      )}
    </>
  );
}
