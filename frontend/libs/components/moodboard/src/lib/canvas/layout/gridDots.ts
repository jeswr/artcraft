// AUTHORED-BY Claude Opus 5.5
import type { Rect } from "../types";

// Minimum on-screen gap between dots before we drop to a coarser grid.
// At zoom 1× with spacing 32, dots are 32px apart; as you zoom out, the
// LOD step doubles `spacing` so density never drops below this bound.
export const MIN_SCREEN_SPACING = 16;

// The most dots one frame draws. At the LOD bound a 4K stage needs about
// 32,000; a stored spacing, zoom or viewport outside what the app writes
// (a board brought back from another app's pod copy, damaged storage) can
// only coarsen the grid or blank it, never stall the frame.
export const MAX_GRID_DOTS = 100_000;

// Calls `visit` for each dot of the grid inside `viewport` and returns how
// many there were. Bounded whatever the inputs: a non-finite or non-positive
// spacing, zoom or size draws nothing, the grid coarsens in powers of 2 until
// it has at most MAX_GRID_DOTS dots, and the loops count whole steps (a step
// too small to move a float coordinate cannot make them spin).
export function forEachGridDot(
  viewport: Rect,
  spacing: number,
  zoom: number,
  visit: (x: number, y: number) => void,
): number {
  const { x, y, width, height } = viewport;
  if (![x, y, width, height, spacing, zoom].every(Number.isFinite)) return 0;
  if (spacing <= 0 || zoom <= 0 || width < 0 || height < 0) return 0;
  const baseOnScreen = spacing * zoom;
  const lodStep =
    baseOnScreen >= MIN_SCREEN_SPACING
      ? 0
      : Math.ceil(Math.log2(MIN_SCREEN_SPACING / baseOnScreen));
  let step = spacing * Math.pow(2, lodStep);
  for (let coarsen = 0; coarsen <= 64; coarsen++, step *= 2) {
    if (!Number.isFinite(step) || step <= 0) return 0;
    const startX = Math.floor(x / step) * step;
    const startY = Math.floor(y / step) * step;
    const columns = Math.floor((x + width - startX) / step) + 1;
    const rows = Math.floor((y + height - startY) / step) + 1;
    if (!Number.isFinite(columns) || !Number.isFinite(rows)) return 0;
    if (columns * rows > MAX_GRID_DOTS) continue;
    for (let i = 0; i < columns; i++) {
      for (let j = 0; j < rows; j++) visit(startX + i * step, startY + j * step);
    }
    return columns * rows;
  }
  return 0;
}

