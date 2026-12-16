// AUTHORED-BY Claude Opus 5.5
import type { ReactNode } from "react";
import type { Board, ViewMode } from "./boards/boardTypes";

/**
 * The host's status for the active board, shown in Grid and Canvas view alike. A board is its
 * grid items and its canvas document together (the canvas image and video nodes carry their own
 * media and are not board items), so a host status must cover both: the host reads the live
 * canvas from `useMoodboardStore` or `getCanvasSnapshotForBoard` (D4).
 */
export const boardStatusFor = (
  _viewMode: ViewMode,
  board: Board | null | undefined,
  slot: ((board: Board) => ReactNode) | undefined,
): ReactNode => (board && slot ? slot(board) : null);
