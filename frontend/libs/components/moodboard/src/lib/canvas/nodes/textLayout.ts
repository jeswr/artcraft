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

/** The most characters of a note Konva lays out. */
export const TEXT_LAYOUT_MAX_CHARS = 2000;
/** The most lines Konva lays out for a note whose text could fill more. */
export const TEXT_LAYOUT_MAX_LINES = 100;
/** The padding TextNode gives Konva, which Konva takes off the height. */
export const TEXT_NODE_PADDING = 6;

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
): TextLayout => {
  let shown = text;
  const charsCut = text.length > TEXT_LAYOUT_MAX_CHARS;
  if (charsCut) {
    shown = text.slice(0, TEXT_LAYOUT_MAX_CHARS);
    // Do not end on half of a surrogate pair.
    const last = shown.charCodeAt(shown.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) shown = shown.slice(0, -1);
  }
  // Konva lays out at most one line per character plus one per paragraph,
  // so a text this short cannot need the line cap.
  const capHeight = TEXT_LAYOUT_MAX_LINES * fontSize + 2 * TEXT_NODE_PADDING;
  const heightClamped =
    shown.length + 1 > TEXT_LAYOUT_MAX_LINES && height > capHeight;
  return {
    text: shown,
    height: heightClamped ? capHeight : height,
    charsCut,
    heightClamped,
  };
};

/**
 * Whether the bound hid part of the note that Konva would otherwise have
 * drawn, given the lines Konva laid out. When the layout ended because no
 * further line fits the node's own height, the rest would not have been drawn
 * either, so nothing is said.
 */
export const layoutHidText = (
  layout: TextLayout,
  linesLaidOut: number,
  fontSize: number,
): boolean => {
  if (!layout.charsCut && !layout.heightClamped) return false;
  const lineHeight = fontSize;
  const room = layout.height - 2 * TEXT_NODE_PADDING;
  const full = linesLaidOut * lineHeight + lineHeight > room;
  if (layout.heightClamped && full) return true;
  return layout.charsCut && !full;
};
