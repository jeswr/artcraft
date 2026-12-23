// AUTHORED-BY Claude Opus 5.6
import { podAssetKey, type PodAsset, type PodAssetKind } from "@storyteller/pod-gallery";
import { describeAway, describeFailures, describeProgress, UPLOAD_NOTE, usePodUploads, type UploadOutcome } from "@storyteller/pod-relay";
import { Button } from "@storyteller/ui-button";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { GalleryItem } from "../gallery-modal";
import { speakOutside } from "./podAnnounce";
import { toGalleryItem } from "./podHosted";
import { countOf } from "./podMessages";

/** What a picker (the gallery in select mode) asks of "My pod". */
export interface PodPicker {
  /** The kinds the picker takes; nothing else is listed. */
  readonly kinds: readonly PodAssetKind[];
  readonly maxSelections: number;
  /** What is already picked in the ArtCraft library: it stays picked, counts towards the limit and is handed over too. */
  readonly hosted: readonly GalleryItem[];
  clearHosted(): void;
  /** Hosted items the destination already has. */
  readonly disabledIds: readonly string[];
  /** The caller is still handling an earlier choice. */
  readonly busy: boolean;
  /** The picker's own callback: hosted items, exactly as if they were picked in the ArtCraft library. */
  onUse(items: GalleryItem[]): void;
  onImported?: () => void;
}

export const UPLOAD_AND_USE = "Upload and use";

/** The pod items picked, in the order they were picked, within the picker's own limit. */
export function usePodSelection(picker: PodPicker | undefined) {
  const [picked, setPicked] = useState<readonly PodAsset[]>([]);
  // While the choice is uploading it cannot change: what is handed over is what is shown as picked.
  const [locked, setLocked] = useState(false);
  const max = picker?.maxSelections ?? 0;
  const hostedCount = picker?.hosted.length ?? 0;
  const clearHosted = picker?.clearHosted;
  const toggle = useCallback(
    (asset: PodAsset) => {
      if (locked) return;
      const key = podAssetKey(asset.ref);
      const has = picked.some((one) => podAssetKey(one.ref) === key);
      if (has) return setPicked(picked.filter((one) => podAssetKey(one.ref) !== key));
      if (max === 1) {
        // One slot: a new choice replaces the old one, wherever that came from.
        if (hostedCount > 0) clearHosted?.();
        return setPicked([asset]);
      }
      if (picked.length + hostedCount < max) setPicked([...picked, asset]);
    },
    [picked, max, hostedCount, clearHosted, locked],
  );
  const keys = useMemo(() => new Set(picked.map((one) => podAssetKey(one.ref))), [picked]);
  const clear = useCallback(() => setPicked([]), []);
  return { picked, keys, toggle, clear, locked, setLocked, full: max > 1 && picked.length + hostedCount >= max };
}

/** Items the relay delivered that this picker can take, each once; `rejected` says why others were left out. */
function deliver(outcome: UploadOutcome, picker: PodPicker): { items: GalleryItem[]; rejected: string[] } {
  const items: GalleryItem[] = [];
  const rejected: string[] = [];
  const seen = new Set([...picker.hosted.map((item) => item.id)]);
  let already = 0;
  let wrongKind = 0;
  for (const { asset, item } of outcome.items) {
    if (!picker.kinds.includes(item.kind)) wrongKind++;
    else if (picker.disabledIds.includes(item.mediaToken) || seen.has(item.mediaToken)) already++;
    else {
      seen.add(item.mediaToken);
      items.push(toGalleryItem(asset, item));
    }
  }
  if (already > 0) rejected.push(`${countOf(already, "item")} already added.`);
  if (wrongKind > 0) rejected.push(`${countOf(wrongKind, "item")} of a type that can't be used here.`);
  return { items, rejected };
}

/**
 * The picker's confirm bar on "My pod". The button says that it uploads and the line beside it says where:
 * that press is the consent, so no question follows. When some items could not be used, the person sees
 * why and chooses to go on with the rest or to try again; nothing is handed over silently short.
 */
export function PodPickerFooter({ picker, picked, clear, setLocked, announce }: { picker: PodPicker; picked: readonly PodAsset[]; clear: () => void; setLocked: (locked: boolean) => void; announce: (text: string) => void }) {
  const uploads = usePodUploads((outcome) => {
    const text = describeAway(outcome);
    if (text) speakOutside(text);
    if (outcome.sent > 0) picker.onImported?.();
  });
  const [partial, setPartial] = useState<{ items: GalleryItem[]; problem: string } | null>(null);
  // A different choice makes the last result old news.
  useEffect(() => setPartial(null), [picked]);
  const { progress } = uploads;
  const line = progress ? describeProgress(progress) : null;
  useEffect(() => {
    if (line) announce(line);
  }, [line, announce]);

  const hand = (items: readonly GalleryItem[]) => {
    clear();
    picker.onUse([...picker.hosted, ...items]);
  };
  const start = async () => {
    if (picked.length === 0) return hand([]);
    setPartial(null);
    setLocked(true);
    const outcome = await uploads.run(picked).finally(() => setLocked(false));
    if (!outcome) return;
    if (outcome.sent > 0) picker.onImported?.();
    const { items, rejected } = deliver(outcome, picker);
    if (outcome.failures.length === 0 && rejected.length === 0) return hand(items);
    const problem = [describeFailures(outcome), ...rejected].filter(Boolean).join(" ");
    setPartial({ items, problem });
    announce(problem);
  };

  const count = picked.length + picker.hosted.length;
  const goOn = partial && partial.items.length + picker.hosted.length > 0 ? partial.items.length + picker.hosted.length : 0;
  return (
    <div className="flex items-center justify-between gap-4 border-t border-ui-panel-border bg-ui-panel p-4" data-testid="pod-picker-footer">
      <div className="min-w-0">
        <div className="flex items-center gap-3 text-sm">
          <span className="font-semibold text-base-fg/80">
            {count}/{picker.maxSelections} selected
          </span>
          {picked.length > 0 && !progress && (
            <button type="button" onClick={clear} className="text-base-fg/60 hover:text-base-fg">
              Deselect all
            </button>
          )}
        </div>
        <p className="mt-1 text-xs text-base-fg/70" data-testid="pod-picker-line">
          {line ? `${line}…` : partial ? partial.problem : UPLOAD_NOTE}
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {progress && (
          <Button variant="secondary" onClick={uploads.cancel}>
            Cancel
          </Button>
        )}
        {partial && goOn > 0 && (
          <Button variant="secondary" onClick={() => hand(partial.items)} disabled={picker.busy}>
            Use {goOn} without the rest
          </Button>
        )}
        <Button onClick={() => void start()} disabled={count === 0 || progress !== null || picker.busy} loading={progress !== null || picker.busy}>
          {partial ? "Try again" : picked.length === 0 && picker.hosted.length > 0 ? "Use selected" : UPLOAD_AND_USE}
        </Button>
      </div>
    </div>
  );
}
