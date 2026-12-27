// AUTHORED-BY Claude Opus 5.6
import { podAssetKey, type PodAsset } from "@storyteller/pod-gallery";
import { isActionReminderOpen } from "@storyteller/ui-action-reminder-modal";
import { Button } from "@storyteller/ui-button";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { SAVE_FOLDER_HINT, countOf, DELETE_LABEL, SAVE_LABEL } from "./podMessages";
import type { PodActions } from "./usePodActions";

/**
 * The items ticked in "My pod" to save or delete together. Only what is on the list now counts: an item
 * that a search or a filter hides is not acted on, and comes back ticked with the item itself.
 */
export function useTicked(ordered: readonly PodAsset[]) {
  const [keys, setKeys] = useState<ReadonlySet<string>>(() => new Set());
  const last = useRef<string | null>(null);
  const ticked = useMemo(() => (keys.size === 0 ? [] : ordered.filter((one) => keys.has(podAssetKey(one.ref)))), [keys, ordered]);
  /** `through`: Shift was held, so everything from the item ticked last up to this one gets the same tick. */
  const toggle = useCallback(
    (asset: PodAsset, through = false) => {
      const key = podAssetKey(asset.ref);
      const from = through && last.current !== null ? ordered.findIndex((one) => podAssetKey(one.ref) === last.current) : -1;
      const to = ordered.findIndex((one) => podAssetKey(one.ref) === key);
      const range = from < 0 || to < 0 ? [asset] : ordered.slice(Math.min(from, to), Math.max(from, to) + 1);
      last.current = key;
      setKeys((current) => {
        const next = new Set(current);
        for (const one of range) {
          if (current.has(key)) next.delete(podAssetKey(one.ref));
          else next.add(podAssetKey(one.ref));
        }
        return next;
      });
    },
    [ordered],
  );
  const untick = useCallback((asset: PodAsset) => {
    setKeys((current) => {
      const key = podAssetKey(asset.ref);
      if (!current.has(key)) return current;
      const next = new Set(current);
      next.delete(key);
      return next;
    });
  }, []);
  const clear = useCallback(() => {
    last.current = null;
    setKeys((current) => (current.size === 0 ? current : new Set()));
  }, []);
  return { keys, ticked, toggle, untick, clear };
}

/** What can be done with the ticked items. Escape lets go of them first, and closes the gallery the next time. */
export function PodSelectionBar({ ticked, actions, onClear, escape }: { ticked: readonly PodAsset[]; actions: PodActions; onClear: () => void; escape: boolean }) {
  const busy = actions.job?.status === "working";
  const clear = useRef(onClear);
  clear.current = onClear;
  useEffect(() => {
    if (!escape) return;
    // Window, capture phase: before the gallery's own Escape.
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || isActionReminderOpen.value) return;
      event.stopImmediatePropagation();
      event.preventDefault();
      clear.current();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [escape]);
  // Not `disabled`: focus stays on the button that was pressed while it works.
  const off = busy ? { "aria-disabled": true as const } : {};
  return (
    <div role="group" aria-label="Selected items" className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t border-ui-panel-border bg-ui-panel px-4 py-3 [@media(max-height:420px)]:py-1">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 text-sm">
        <span className="font-semibold text-base-fg/80">{countOf(ticked.length, "item")} selected</span>
        <button type="button" onClick={onClear} className="text-base-fg/70 underline hover:text-base-fg">
          Deselect all
        </button>
        {actions.saveMany && ticked.length > 1 && <span className="text-xs text-base-fg/60">{SAVE_FOLDER_HINT}</span>}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {actions.saveMany && (
          <Button variant="secondary" {...off} className={busy ? "opacity-50" : ""} onClick={() => !busy && actions.saveMany?.(ticked)}>
            {SAVE_LABEL}
          </Button>
        )}
        {actions.deleteMany && (
          <Button variant="secondary" {...off} className={`text-status-error ${busy ? "opacity-50" : ""}`} onClick={() => !busy && actions.deleteMany?.(ticked)}>
            {DELETE_LABEL}
          </Button>
        )}
      </div>
    </div>
  );
}
