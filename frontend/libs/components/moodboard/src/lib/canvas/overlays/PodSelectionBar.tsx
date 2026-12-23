// AUTHORED-BY Claude Opus 5.6
import { useMemo } from "react";
import { ImageDownIcon } from "lucide-react";
import { addableTargets, useExternalMediaHost } from "../../externalMedia";
import { useMoodboardStore } from "../MoodboardStore";
import type { MoodboardNode } from "../types";

// Below the canvas while the selection (groups and cards included) holds
// pictures or videos that are only on the person's pod.
export const PodSelectionBar = () => {
  const host = useExternalMediaHost();
  const selectedIds = useMoodboardStore((s) => s.selectedIds);
  const nodes = useMoodboardStore((s) => s.nodes);
  const addable = useMemo(() => (host?.add ? addableTargets(host, withChildren(nodes, selectedIds)) : []), [host, nodes, selectedIds]);
  if (!host?.add || addable.length === 0) return null;
  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-6 z-30 flex justify-center">
      <button
        type="button"
        onClick={() => host.add?.run(addable)}
        className="pointer-events-auto flex items-center gap-2 rounded-full border border-ui-panel-border bg-ui-panel/95 px-4 py-2 text-sm font-medium text-base-fg shadow-xl transition-colors hover:bg-ui-controls focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
      >
        <ImageDownIcon className="h-4 w-4" />
        {host.add.label}
        {addable.length > 1 && ` (${addable.length})`}
      </button>
    </div>
  );
};

function withChildren(nodes: Record<string, MoodboardNode>, roots: Iterable<string>): MoodboardNode[] {
  const seen = new Set<string>();
  const queue = [...roots];
  const out: MoodboardNode[] = [];
  for (const id of queue) {
    const node = seen.has(id) ? undefined : nodes[id];
    seen.add(id);
    if (!node) continue;
    out.push(node);
    if ("childIds" in node) queue.push(...node.childIds); // read by this same loop
  }
  return out;
}
