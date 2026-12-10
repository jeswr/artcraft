// AUTHORED-BY Claude Opus 5.5
import type { ReactNode } from "react";
import type { Board, ViewMode } from "./boards/boardTypes";

/**
 * The host's status for the active board, shown only in Grid view. The canvas is a
 * separate document whose image and video nodes are not board items, so a status
 * built from `board.items` would count the wrong things there.
 */
export const boardStatusFor = (
  viewMode: ViewMode,
  board: Board | null | undefined,
  slot: ((board: Board) => ReactNode) | undefined,
): ReactNode => (viewMode === "grid" && board && slot ? slot(board) : null);
