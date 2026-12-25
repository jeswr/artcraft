// AUTHORED-BY Claude Opus 5.5
import type { BoardSource, LocalBoardParts } from "@storyteller/pod-mirror";
import {
  type Board,
  type BoardItem,
  type MoodboardCanvasDocument,
  addBoardCopy,
  copyBoard,
  dropBoardCopy,
  EMPTY_CANVAS_DOCUMENT,
  getCanvasSnapshotForBoard,
  importBoard,
  recordBoardPodCopyId,
  replaceBoard,
  switchActiveBoard,
  toBoardPodRef,
  useBoardLibraryStore,
  useMoodboardStore,
} from "@storyteller/ui-moodboard";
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
            if (next.boards[id] !== previous.boards[id] && !onlyBookkeepingChanged(next.boards[id], previous.boards[id])) changed.add(id);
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
        // The stage's measured size and where the canvas is panned and zoomed to are view-only state
        // (VIEW_ONLY_CANVAS_KEYS): changing them is no edit.
        if (next.nodes !== previous.nodes || next.rootOrder !== previous.rootOrder
          || next.gridSpacing !== previous.gridSpacing || next.snapEnabled !== previous.snapEnabled) {
          const id = useBoardLibraryStore.getState().activeBoardId;
          if (id) listener([id]);
        }
      });
      return () => {
        offBoards();
        offCanvas();
      };
    },
    recordCopyId: (boardId, copyId) => recordBoardPodCopyId(boardId, copyId),
  };
}

/**
 * True when a board changed only in what is recorded about it: its copy id (by the copier) or the hosted
 * sync's flag (set for a pan or zoom too). Not an edit, nothing to copy.
 */
function onlyBookkeepingChanged(next: Board | undefined, previous: Board | undefined): boolean {
  if (!next || !previous) return false;
  const keys = new Set([...Object.keys(next), ...Object.keys(previous)]);
  keys.delete("podCopyId");
  keys.delete("needsSync");
  for (const key of keys) if ((next as unknown as Record<string, unknown>)[key] !== (previous as unknown as Record<string, unknown>)[key]) return false;
  return true;
}

export function moodboardSeam(): MoodboardSeam {
  return {
    source: moodboardSource(),
    assign: (boardId, ownerId) => useBoardLibraryStore.getState().assignBoardOwner(boardId, ownerId),
    restore: (parts) => importBoard(toMoodboard(parts)),
    replace: (parts) => replaceBoard(toMoodboard(parts)),
    copy: (boardId, as) => copyBoard(boardId, as),
    keep: (was, as) => addBoardCopy(was as unknown as Parameters<typeof addBoardCopy>[0], as),
    discard: (boardId) => dropBoardCopy(boardId),
    open: (boardId) => switchActiveBoard(boardId),
  };
}

/**
 * A board brought back from the pod, as the moodboard stores it. The parts come from the pod
 * copier's validated restore (every field checked there); the pod reference is re-wrapped as the
 * moodboard's opaque `BoardPodRef`.
 */
export function toMoodboard(parts: LocalBoardParts): { board: Board; canvas: MoodboardCanvasDocument | null } {
  const withRef = <T extends Record<string, unknown>>(entry: T): T => {
    if (!("podRef" in entry)) return entry;
    const podRef = toBoardPodRef(entry.podRef);
    const { podRef: _dropped, ...rest } = entry;
    return (podRef ? { ...rest, podRef } : rest) as unknown as T;
  };
  const items: Record<string, BoardItem> = {};
  for (const [id, item] of Object.entries(parts.board.items)) items[id] = withRef(item) as unknown as BoardItem;
  const board: Board = {
    id: parts.board.id,
    name: parts.board.name,
    createdAt: 0,
    updatedAt: 0,
    ownerId: parts.board.ownerId,
    itemOrder: [...parts.board.itemOrder],
    items,
    sections: parts.board.sections.map((s) => ({ ...s })),
    ...(parts.board.podCopyId ? { podCopyId: parts.board.podCopyId } : {}),
  };
  if (!parts.canvas) return { board, canvas: null };
  const nodes: MoodboardCanvasDocument["nodes"] = {};
  for (const [id, node] of Object.entries(parts.canvas.nodes)) nodes[id] = withRef(node) as unknown as MoodboardCanvasDocument["nodes"][string];
  const { viewport, canvasSize, gridSpacing, snapEnabled } = parts.canvas;
  return {
    board,
    canvas: {
      ...EMPTY_CANVAS_DOCUMENT,
      nodes,
      rootOrder: [...parts.canvas.rootOrder],
      ...(viewport ? { viewport } : {}),
      ...(canvasSize ? { canvasSize } : {}),
      ...(gridSpacing !== undefined ? { gridSpacing } : {}),
      ...(snapEnabled !== undefined ? { snapEnabled } : {}),
    },
  };
}
