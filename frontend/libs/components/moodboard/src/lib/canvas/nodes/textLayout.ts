// AUTHORED-BY Claude Opus 5.5
//
// Bounds what a canvas text node hands to Konva's word wrap. Konva wraps a
// line that does not fit by a binary search per output line, re-splitting the
// rest of the paragraph at each step, and stops only at the node's height: a
// note of many characters in a narrow, very tall box (a board brought back
// from a pod can hold one) takes minutes to lay out (final review at a881cf5,
// finding 1). The work is about lines x log(characters) x characters, so
// capping both keeps it bounded for any stored node. The stored note is never
// changed: only what is drawn is.
//
// The caps are per note, and a board can hold up to 2,000 of them, all laid out
// in one pass when the canvas is shown (closing review at 7b9389a, finding 1).
// So the whole board also has a budget: `overBudgetTextIds` allots each note
// its layout cost from one total, and a note past the total is drawn from its
// first characters on one line (`textLayout(..., true)`).

import type { MoodboardNode } from "../types";

/** The most characters of a note Konva lays out. */
export const TEXT_LAYOUT_MAX_CHARS = 2000;
/** The most lines Konva lays out for a note whose text could fill more. */
export const TEXT_LAYOUT_MAX_LINES = 100;
/** The padding TextNode gives Konva, which Konva takes off the height. */
export const TEXT_NODE_PADDING = 6;
/**
 * The layout cost a board may spend on its text notes, in characters x lines
 * (`textLayoutCost`). Konva's wrap measures about that many characters, times
 * up to two, so with a counting stub this is a few million measured
 * characters: about two seconds in jsdom for the worst board the pod reader
 * accepts, against minutes without it. A board of 400 notes of 280
 * characters in 300 x 300 boxes costs about 1.6 million, and one of 300
 * default notes about 0.3 million, so ordinary boards never reach it.
 */
export const TEXT_LAYOUT_BOARD_BUDGET = 2_000_000;
/**
 * Notes that cost at most this are allotted first, so a few long notes cannot
 * take the budget from the ordinary ones.
 */
export const TEXT_LAYOUT_ORDINARY_COST = 20_000;
/** The characters a note past the board's budget is drawn from, on one line. */
export const TEXT_LAYOUT_OVER_BUDGET_CHARS = 40;

export interface TextLayout {
  /** The text handed to Konva: the note, or its first characters. */
  text: string;
  /** The height handed to Konva: the node's, or the height of the line cap. */
  height: number;
  charsCut: boolean;
  heightClamped: boolean;
}

/**
 * What TextNode hands to Konva for a note. A note within the character cap,
 * or in a box no taller than the line cap, gets its own text and height, so
 * it is drawn exactly as before.
 */
export const textLayout = (
  text: string,
  height: number,
  fontSize: number,
  overBudget = false,
): TextLayout => {
  const maxChars = overBudget
    ? TEXT_LAYOUT_OVER_BUDGET_CHARS
    : TEXT_LAYOUT_MAX_CHARS;
  const maxLines = overBudget ? 1 : TEXT_LAYOUT_MAX_LINES;
  let shown = text;
  const charsCut = text.length > maxChars;
  if (charsCut) {
    shown = text.slice(0, maxChars);
    // Do not end on half of a surrogate pair.
    const last = shown.charCodeAt(shown.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) shown = shown.slice(0, -1);
  }
  // Konva lays out at most one line per character plus one per paragraph,
  // so a text this short cannot need the line cap.
  const capHeight = maxLines * fontSize + 2 * TEXT_NODE_PADDING;
  const heightClamped = shown.length + 1 > maxLines && height > capHeight;
  return {
    text: shown,
    height: heightClamped ? capHeight : height,
    charsCut,
    heightClamped,
  };
};

/**
 * About the characters Konva measures to lay out a note: each wrapped line
 * searches the rest of its paragraph, so the note's characters times the
 * lines its height lets Konva lay out (one per character at most), plus one.
 */
export const textLayoutCost = (layout: TextLayout, fontSize: number): number => {
  const room = layout.height - 2 * TEXT_NODE_PADDING;
  // Konva adds a line, then stops once the next one would not fit.
  const heightLines =
    fontSize > 0 && Number.isFinite(fontSize) && Number.isFinite(room)
      ? Math.floor(Math.max(0, room) / fontSize) + 1
      : Number.POSITIVE_INFINITY;
  const lines = Math.min(heightLines, layout.text.length + 1);
  return layout.text.length * (lines + 1);
};

const allotments = new WeakMap<object, ReadonlySet<string>>();

/**
 * The text notes of a board that are past its layout budget. Decided from the
 * board's nodes alone, in their stored order (not the order they are drawn or
 * mounted), so every note gets the same answer on every render: ordinary
 * notes first, then the rest, each while the budget lasts. Linear in the
 * nodes, and worked out once for each node set.
 */
export const overBudgetTextIds = (
  nodes: Record<string, MoodboardNode>,
): ReadonlySet<string> => {
  const known = allotments.get(nodes);
  if (known) return known;
  const costs: { id: string; cost: number }[] = [];
  for (const node of Object.values(nodes)) {
    if (node.kind !== "text") continue;
    // A card's children are not drawn on the canvas.
    if (node.parentId && nodes[node.parentId]?.kind === "card") continue;
    const layout = textLayout(node.text || "Note", node.height, node.fontSize);
    costs.push({ id: node.id, cost: textLayoutCost(layout, node.fontSize) });
  }
  const over = new Set<string>();
  let spent = 0;
  const allot = (ordinary: boolean) => {
    for (const { id, cost } of costs) {
      if (cost <= TEXT_LAYOUT_ORDINARY_COST !== ordinary) continue;
      if (spent + cost <= TEXT_LAYOUT_BOARD_BUDGET) spent += cost;
      else over.add(id);
    }
  };
  allot(true);
  allot(false);
  allotments.set(nodes, over);
  return over;
};

/**
 * Whether the bound hid part of the note that Konva would otherwise have
 * drawn, given the lines Konva laid out. When the layout ended because no
 * further line fits the node's own height, the rest would not have been drawn
 * either, so nothing is said. `laidOutChars`, the characters other than white
 * space in Konva's lines, tells a clamped layout that drew every line of the
 * text from one that cut it (closing review at 7b9389a, finding 3).
 */
export const layoutHidText = (
  layout: TextLayout,
  linesLaidOut: number,
  fontSize: number,
  laidOutChars?: number,
): boolean => {
  if (!layout.charsCut && !layout.heightClamped) return false;
  const lineHeight = fontSize;
  const room = layout.height - 2 * TEXT_NODE_PADDING;
  const full = linesLaidOut * lineHeight + lineHeight > room;
  if (layout.heightClamped && full) {
    return (
      layout.charsCut ||
      laidOutChars === undefined ||
      laidOutChars < visibleChars(layout.text)
    );
  }
  return layout.charsCut && !full;
};

/**
 * The characters of a text other than white space: Konva drops white space
 * where it wraps a line, and keeps every other character it lays out.
 */
export const visibleChars = (text: string): number => {
  let count = 0;
  for (const part of text.split(/\s+/)) count += part.length;
  return count;
};
