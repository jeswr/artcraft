// AUTHORED-BY Claude Opus 5.5
//
// Konva's word wrap with a counting stub context: the work it does for a text
// node must stay within a fixed bound whatever the node holds (final review at
// a881cf5, finding 1). Work is counted, not timed.
import { Text as KonvaTextShape } from "konva/lib/shapes/Text";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  layoutHidText,
  textLayout,
  TEXT_LAYOUT_MAX_CHARS,
  TEXT_LAYOUT_MAX_LINES,
  TEXT_NODE_PADDING,
} from "./textLayout";

// Generous: one binary search per line, each measuring at most every laid-out
// character, plus one measure per paragraph.
const MEASURED_CHARS_BUDGET =
  (TEXT_LAYOUT_MAX_LINES + 2) *
  (Math.ceil(Math.log2(TEXT_LAYOUT_MAX_CHARS)) + 4) *
  TEXT_LAYOUT_MAX_CHARS;

describe("text node layout bound", () => {
  it("lays out a hostile note within a fixed amount of work", () => {
    for (const hostile of [
      { text: "x".repeat(20_000), fontSize: 5, width: 14.5, height: 100_000 },
      { text: "x".repeat(20_000), fontSize: 24, width: 30, height: 1e300 },
      { text: "x\n".repeat(10_000), fontSize: 0, width: 5, height: 1e300 },
      { text: "x".repeat(20_000), fontSize: 1e-12, width: 12, height: 1e300 },
    ]) {
      const work = layoutWork(hostile);
      expect(work.measuredChars).toBeLessThanOrEqual(MEASURED_CHARS_BUDGET);
    }
  });

  it("does more work for a longer note only up to the bound", () => {
    const short = layoutWork({
      text: "x".repeat(TEXT_LAYOUT_MAX_CHARS),
      fontSize: 24,
      width: 30,
      height: 1e300,
    });
    const long = layoutWork({
      text: "x".repeat(20_000),
      fontSize: 24,
      width: 30,
      height: 1e300,
    });
    expect(long.measuredChars).toBeLessThanOrEqual(short.measuredChars);
  });

  it("hands an ordinary note to Konva unchanged", () => {
    const text = "Moodboard idea: warm light,\nsoft fabric, late afternoon.";
    const layout = textLayout(text, 200, 24);
    expect(layout.text).toBe(text);
    expect(layout.height).toBe(200);
    expect(layoutHidText(layout, 3, 24)).toBe(false);
    // A tall box with a short note keeps its height too.
    expect(textLayout(text, 1e300, 24).height).toBe(1e300);
  });

  it("says text was hidden only when the bound hid some", () => {
    // Cut characters in a box that still had room: hidden.
    const cut = textLayout("x".repeat(TEXT_LAYOUT_MAX_CHARS + 1), 300, 2);
    expect(cut.charsCut).toBe(true);
    expect(layoutHidText(cut, 10, 2)).toBe(true);
    // Cut characters in a box that was already full: the rest would not
    // have been drawn either.
    const full = textLayout("x".repeat(TEXT_LAYOUT_MAX_CHARS + 1), 60, 24);
    const lines = Math.floor((60 - 2 * TEXT_NODE_PADDING) / 24);
    expect(layoutHidText(full, lines, 24)).toBe(false);
    // A clamped height that filled up: hidden.
    const tall = textLayout("x".repeat(500), 1e6, 10);
    expect(tall.heightClamped).toBe(true);
    expect(layoutHidText(tall, TEXT_LAYOUT_MAX_LINES, 10)).toBe(true);
    // A clamped height with room left: nothing hidden.
    expect(layoutHidText(tall, 5, 10)).toBe(false);
  });

  it("never changes the note it is given", () => {
    const text = "y".repeat(30_000);
    const copy = text.slice();
    textLayout(text, 1e300, 5);
    expect(text).toBe(copy);
  });
});

// The stub: every character is half the font size wide, the width the
// review's probe used.
let measuredChars = 0;
let measureCalls = 0;
let fontPx = 10;

beforeAll(() => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
    (() => stubContext()) as unknown as HTMLCanvasElement["getContext"],
  );
});

afterAll(() => {
  vi.restoreAllMocks();
});

const layoutWork = (input: {
  text: string;
  fontSize: number;
  width: number;
  height: number;
}) => {
  const layout = textLayout(input.text, input.height, input.fontSize);
  measuredChars = 0;
  measureCalls = 0;
  new KonvaTextShape({
    text: layout.text,
    width: input.width,
    height: layout.height,
    fontSize: input.fontSize,
    padding: TEXT_NODE_PADDING,
  });
  return { measuredChars, measureCalls };
};

const stubContext = () => {
  const ctx = {
    save() {},
    restore() {},
    get font() {
      return `${fontPx}px sans-serif`;
    },
    set font(value: string) {
      const px = Number.parseFloat(value.replace(/^.*?(\S+)px.*$/, "$1"));
      if (Number.isFinite(px)) fontPx = px;
    },
    measureText(text: string) {
      measureCalls += 1;
      measuredChars += text.length;
      return { width: text.length * fontPx * 0.5 };
    },
  };
  return ctx;
};
