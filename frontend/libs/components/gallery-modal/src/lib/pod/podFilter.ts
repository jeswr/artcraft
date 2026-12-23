// AUTHORED-BY Claude Opus 5.6
import type { PodAsset, PodAssetKind } from "@storyteller/pod-gallery";
import { countOf } from "./podMessages";

export type KindFilter = "all" | PodAssetKind;

export const KIND_LABELS: Record<KindFilter, string> = { all: "All", image: "Images", video: "Videos", model3d: "3D", audio: "Audio" };

const plain = (text: string) => text.normalize("NFKC").toLowerCase();

/** The items of these kinds whose name or prompt holds every word typed. */
export function filterAssets(items: readonly PodAsset[], kinds: readonly PodAssetKind[] | null, kind: KindFilter, text: string): readonly PodAsset[] {
  const words = plain(text).split(/\s+/).filter(Boolean);
  if (kinds === null && kind === "all" && words.length === 0) return items;
  return items.filter((item) => {
    if (kinds !== null && !kinds.includes(item.kind)) return false;
    if (kind !== "all" && item.kind !== kind) return false;
    if (words.length === 0) return true;
    const own = plain(`${item.name ?? ""}\n${item.prompt ?? ""}`);
    return words.every((word) => own.includes(word));
  });
}

/** How far a filtered list can be trusted: while pages are still to come, it says how much was looked at. */
export function describeFiltered({ matches, checked, hasMore, loading }: { matches: number; checked: number; hasMore: boolean; loading: boolean }): string {
  const found = `${countOf(matches, "match").replace("matchs", "matches")}`;
  if (!hasMore) return found;
  return loading ? `${found} so far; searching (${countOf(checked, "item")} checked)` : `${found} in the ${countOf(checked, "item")} loaded so far`;
}
