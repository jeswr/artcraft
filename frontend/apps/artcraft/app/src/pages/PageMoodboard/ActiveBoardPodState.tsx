// AUTHORED-BY Claude Opus 5.5
import { useMemo } from "react";
import { type Board, useMoodboardStore } from "@storyteller/ui-moodboard";
import { BoardPodState } from "@storyteller/pod-mirror-ui";
import type { BoardOnScreen } from "../../pod/BoardsOnPodHost";

/**
 * The pod icon for the active board (design phase 3, D4): whether the board itself is on the
 * person's pod, and how many of its pictures and videos are, on the grid and the canvas. Without a
 * board on screen it still asks about deleted ones. Renders nothing without a connected pod.
 *
 * The live canvas store holds the active board's canvas: the same snapshot the board copier reads
 * through `getCanvasSnapshotForBoard` (see `moodboardBoardSource.ts`), so it counts what the
 * copier writes and follows nodes as they are added, removed or uploaded, before the canvas is
 * stashed.
 *
 * The rest (`BoardOnScreen`) is what is known of the pod's own version and the answers to a conflict.
 */
export const ActiveBoardPodState = ({ board, ...onScreen }: { board: Board | null } & BoardOnScreen) => {
  const items = useMemo(
    () => (board ? board.itemOrder.map((id) => board.items[id]).filter((item) => Boolean(item)) : []),
    [board?.itemOrder, board?.items],
  );
  const nodes = useMoodboardStore((state) => state.nodes);
  const canvas = useMemo(() => (board ? { nodes } : null), [board !== null, nodes]);
  return <BoardPodState items={items} canvas={canvas} boardId={board?.id} {...onScreen} />;
};
