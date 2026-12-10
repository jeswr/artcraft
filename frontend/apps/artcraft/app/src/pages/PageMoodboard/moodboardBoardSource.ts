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
        if (next.boards !== previous.boards) listener();
      });
      // The live canvas is the active board's canvas (D4).
      const offCanvas = useMoodboardStore.subscribe((next, previous) => {
        if (next.nodes !== previous.nodes || next.rootOrder !== previous.rootOrder) listener();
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
