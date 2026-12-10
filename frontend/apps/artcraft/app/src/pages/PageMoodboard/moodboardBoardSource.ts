// AUTHORED-BY Claude Opus 5.5
import type { BoardSource } from "@storyteller/pod-mirror";
import { getCanvasSnapshotForBoard, useBoardLibraryStore, useMoodboardStore } from "@storyteller/ui-moodboard";
import type { MoodboardSeam } from "../../pod/board-seams";

/** The board library as the pod board copier reads it: the moodboard's persisted store and canvases. */
export function moodboardSource(): BoardSource {
  return {
    list: () => Object.values(useBoardLibraryStore.getState().boards),
    get: (boardId) => useBoardLibraryStore.getState().boards[boardId],
    canvasFor: (boardId) => getCanvasSnapshotForBoard(boardId),
    subscribe(listener) {
      const offBoards = useBoardLibraryStore.subscribe((next, previous) => {
        const changed = new Set<string>();
        if (next.boards !== previous.boards) {
          for (const id of [...Object.keys(next.boards), ...Object.keys(previous.boards)]) {
            if (next.boards[id] !== previous.boards[id]) changed.add(id);
          }
        }
        if (next.activeBoardId !== previous.activeBoardId) {
          if (previous.activeBoardId) changed.add(previous.activeBoardId);
          if (next.activeBoardId) changed.add(next.activeBoardId);
        }
        if (changed.size) listener([...changed]);
      });
      // The live canvas is the active board's canvas (D4).
      const offCanvas = useMoodboardStore.subscribe((next, previous) => {
        if (next.nodes !== previous.nodes || next.rootOrder !== previous.rootOrder || next.viewport !== previous.viewport
          || next.canvasSize !== previous.canvasSize || next.gridSpacing !== previous.gridSpacing || next.snapEnabled !== previous.snapEnabled) {
          const id = useBoardLibraryStore.getState().activeBoardId;
          if (id) listener([id]);
        }
      });
      return () => {
        offBoards();
        offCanvas();
      };
    },
  };
}

export function moodboardSeam(): MoodboardSeam {
  return {
    source: moodboardSource(),
    assign: (boardId, ownerId) => useBoardLibraryStore.getState().assignBoardOwner(boardId, ownerId),
  };
}
