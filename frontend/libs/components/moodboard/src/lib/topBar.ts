// AUTHORED-BY Claude Opus 5.6
import { type CSSProperties, type RefObject, useLayoutEffect, useState } from "react";
import type { ViewMode } from "./boards/boardTypes";

// The top of the workspace holds three islands: the board switcher (left), the
// view's toolbar (middle) and the actions (right). The toolbar belongs to the
// view and the corners to the workspace, so the workspace measures the corners
// and tells the view, in CSS variables, where the toolbar may go. Without them
// (a view used on its own) the toolbar is centred over the full width.

const EDGE = 12;
const GAP = 12;
// How far the toolbar moves down when it does not fit between the corners.
const ROW = 52;
// Below this width the Grid/Canvas switch shows icons only.
const COMPACT = 1200;

// The widths a toolbar needs: `min` with its search field and board title at
// their narrowest, `full` with nothing squeezed.
const TOOLBAR: Record<ViewMode, { min: number; full: number }> = {
  grid: { min: 622, full: 752 },
  canvas: { min: 612, full: 612 },
};

export interface TopBarPlacement {
  left: number;
  right: number;
  top: number;
}

/**
 * Where the toolbar goes: centred on the workspace when it fits there, else
 * centred in the space between the corners, else on a row of its own below them.
 */
export function placeTopBar(
  mode: ViewMode,
  { width, left, right }: { width: number; left: number; right: number },
): TopBarPlacement {
  const { min, full } = TOOLBAR[mode];
  const l = left > 0 ? EDGE + left + GAP : EDGE;
  const r = right > 0 ? EDGE + right + GAP : EDGE;
  const side = Math.max(l, r);
  if (width - 2 * side >= full) return { left: side, right: side, top: 0 };
  if (width - l - r >= min) return { left: l, right: r, top: 0 };
  return { left: EDGE, right: EDGE, top: ROW };
}

export const TOP_BAR_STYLE: CSSProperties = {
  paddingTop: "calc(var(--mb-bar-top, 0px) + 12px)",
  paddingLeft: "var(--mb-bar-left, 12px)",
  paddingRight: "var(--mb-bar-right, 12px)",
};

/** Where a view's content starts, below its toolbar. */
export const TOP_BAR_CONTENT_OFFSET = "calc(var(--mb-bar-top, 0px) + 68px)";

/**
 * Follows the sizes of the workspace and its corners. `style` goes on the workspace's root;
 * `compact` asks the left corner for its narrow form (by the workspace's width alone, so it cannot
 * feed back into itself).
 */
export function useTopBar(
  mode: ViewMode,
  root: RefObject<HTMLElement | null>,
  left: RefObject<HTMLElement | null>,
  right: RefObject<HTMLElement | null>,
): { style: CSSProperties; compact: boolean } {
  const [sizes, setSizes] = useState<{ width: number; left: number; right: number } | null>(null);
  useLayoutEffect(() => {
    if (typeof ResizeObserver === "undefined") return undefined;
    const measure = () => {
      const next = {
        width: root.current?.clientWidth ?? 0,
        left: left.current?.offsetWidth ?? 0,
        right: right.current?.offsetWidth ?? 0,
      };
      setSizes((prev) =>
        prev && prev.width === next.width && prev.left === next.left && prev.right === next.right ? prev : next,
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    for (const ref of [root, left, right]) if (ref.current) observer.observe(ref.current);
    return () => observer.disconnect();
  }, [root, left, right]);
  if (!sizes || sizes.width === 0) return { style: {}, compact: false };
  const at = placeTopBar(mode, sizes);
  const style = {
    "--mb-bar-left": `${at.left}px`,
    "--mb-bar-right": `${at.right}px`,
    "--mb-bar-top": `${at.top}px`,
  } as CSSProperties;
  return { style, compact: sizes.width < COMPACT };
}
