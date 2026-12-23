// AUTHORED-BY Claude Opus 5.5
import type { ReactNode } from "react";
import type { Board, ViewMode } from "./boards/boardTypes";

/**
 * The host's status for the active board (null when no board is active), shown in Grid and Canvas view alike. A board is its
 * grid items and its canvas document together (the canvas image and video nodes carry their own
 * media and are not board items), so a host status must cover both: the host reads the live
 * canvas from `useMoodboardStore` or `getCanvasSnapshotForBoard` (D4).
 */
export const boardStatusFor = (
  _viewMode: ViewMode,
  board: Board | null | undefined,
  slot: ((board: Board | null) => ReactNode) | undefined,
): ReactNode => (slot ? slot(board ?? null) : null);

/**
 * Whether the hosted save control (its status and Save) is offered for the active board: only
 * with hosted sync on, and never for a board brought back from the pod, which is not saved to
 * the hosted library (see Board.origin).
 */
export const offersHostedSave = (syncEnabled: boolean, board: Board | null | undefined): boolean =>
  syncEnabled && board?.origin !== "pod";
