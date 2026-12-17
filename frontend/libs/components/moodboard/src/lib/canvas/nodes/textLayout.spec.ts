// AUTHORED-BY Claude Opus 5.5
//
// Konva's word wrap with a counting stub context: the work it does for a text
// node must stay within a fixed bound whatever the node holds (final review at
// a881cf5, finding 1). Work is counted, not timed.
import { Text as KonvaTextShape } from "konva/lib/shapes/Text";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  layoutHidText,
  overBudgetTextIds,
  textLayout,
  TEXT_LAYOUT_MAX_CHARS,
  TEXT_LAYOUT_MAX_LINES,
  TEXT_LAYOUT_OVER_BUDGET_CHARS,
  TEXT_NODE_PADDING,
  visibleChars,
} from "./textLayout";
import type { MoodboardNode, TextNode } from "../types";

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

  it("does not say text was hidden when a clamped layout drew all of it", () => {
    const text = Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n");
    const layout = textLayout(text, 5000, 24);
    expect(layout.heightClamped).toBe(true);
    const all = visibleChars(text);
    expect(layoutHidText(layout, 100, 24, all)).toBe(false);
    // One character fewer laid out: something was cut.
    expect(layoutHidText(layout, 100, 24, all - 1)).toBe(true);
  });

  it("never changes the note it is given", () => {
    const text = "y".repeat(30_000);
    const copy = text.slice();
    textLayout(text, 1e300, 5);
    expect(text).toBe(copy);
  });
});

// What a whole board may measure: the review's worst boards took 7.8 and 6.3
// million measured characters for 20 and 40 of their notes (minutes for all).
const BOARD_MEASURED_CHARS = 6_000_000;

describe("text layout budget for a whole board", () => {
  it("lays out a board of many hostile notes within a fixed amount of work", () => {
    // The closing review's two boards (each about 1.9 MiB, both accepted by
    // the pod reader), and one of many notes just under the ordinary cost.
    for (const [count, chars] of [
      [950, 2000],
      [2000, 840],
      [2000, 190],
    ]) {
      const nodes = board(count, () => ({
        text: "x".repeat(chars),
        fontSize: 5,
        width: 14.5,
        height: 1e300,
      }));
      measureLimit = BOARD_MEASURED_CHARS;
      const work = boardWork(nodes);
      expect(work.measuredChars).toBeLessThanOrEqual(BOARD_MEASURED_CHARS);
      // Some notes are drawn in full, and every note is drawn.
      expect(work.overBudget).toBeGreaterThan(0);
      expect(work.overBudget).toBeLessThan(count);
    }
    // Real layout work: about two seconds a board in jsdom.
  }, 60_000);

  it("draws a note past the budget from its first characters on one line", () => {
    const nodes = board(950, () => ({
      text: "x".repeat(2000),
      fontSize: 5,
      width: 14.5,
      height: 1e300,
    }));
    const over = overBudgetTextIds(nodes);
    const id = [...over][0];
    const node = nodes[id] as TextNode;
    const layout = textLayout(node.text, node.height, node.fontSize, true);
    expect(layout.text.length).toBeLessThanOrEqual(
      TEXT_LAYOUT_OVER_BUDGET_CHARS,
    );
    expect(layout.height).toBe(node.fontSize + 2 * TEXT_NODE_PADDING);
    expect(layoutHidText(layout, 1, node.fontSize)).toBe(true);
    // The stored note is whole.
    expect(node.text.length).toBe(2000);
  });

  it("leaves realistic boards exactly as before", () => {
    const sentence = "Warm light, soft fabric, late afternoon by the window. ";
    // 300 notes in the default box, and 400 notes of 280 characters in
    // 300 x 300 boxes.
    for (const nodes of [
      board(300, (i) => ({
        text: sentence.slice(0, 20 + (i % 35)),
        fontSize: 24,
        width: 200,
        height: 60,
      })),
      board(400, () => ({
        text: sentence.repeat(6).slice(0, 280),
        fontSize: 24,
        width: 300,
        height: 300,
      })),
    ]) {
      expect(overBudgetTextIds(nodes).size).toBe(0);
    }
  });

  it("keeps ordinary notes whole on a board that is over its budget", () => {
    const nodes = board(1000, (i) =>
      i % 2 === 0
        ? { text: "x".repeat(2000), fontSize: 5, width: 14.5, height: 1e300 }
        : { text: "An ordinary note.", fontSize: 24, width: 200, height: 60 },
    );
    const over = overBudgetTextIds(nodes);
    expect(over.size).toBeGreaterThan(0);
    for (const node of Object.values(nodes)) {
      if (node.kind === "text" && node.text === "An ordinary note.") {
        expect(over.has(node.id)).toBe(false);
      }
    }
  });

  it("gives each note the same answer whatever order the notes are drawn in", () => {
    const make = () =>
      board(950, () => ({
        text: "x".repeat(2000),
        fontSize: 5,
        width: 14.5,
        height: 1e300,
      }));
    const nodes = make();
    const first = overBudgetTextIds(nodes);
    // Asked again (another node mounting) or for an equal board: the same notes.
    expect(overBudgetTextIds(nodes)).toBe(first);
    expect([...overBudgetTextIds(make())]).toEqual([...first]);
  });
});

const board = (
  count: number,
  shape: (i: number) => {
    text: string;
    fontSize: number;
    width: number;
    height: number;
  },
): Record<string, MoodboardNode> => {
  const nodes: Record<string, MoodboardNode> = {};
  for (let i = 0; i < count; i++) {
    const id = `t${i}`;
    nodes[id] = {
      id,
      kind: "text",
      parentId: null,
      x: 0,
      y: 0,
      rotation: 0,
      zIndex: i,
      color: "#fff",
      ...shape(i),
    };
  }
  return nodes;
};

// Lays out every text note as TextNode would, with its share of the budget.
const boardWork = (nodes: Record<string, MoodboardNode>) => {
  const over = overBudgetTextIds(nodes);
  measuredChars = 0;
  try {
    for (const node of Object.values(nodes)) {
      if (node.kind !== "text") continue;
      const layout = textLayout(
        node.text,
        node.height,
        node.fontSize,
        over.has(node.id),
      );
      new KonvaTextShape({
        text: layout.text,
        width: node.width,
        height: layout.height,
        fontSize: node.fontSize,
        padding: TEXT_NODE_PADDING,
      });
    }
  } finally {
    measureLimit = Number.POSITIVE_INFINITY;
  }
  return { measuredChars, overBudget: over.size };
};

// The stub: every character is half the font size wide, the width the
// review's probe used.
let measuredChars = 0;
let measureCalls = 0;
let fontPx = 10;
// Stops a run that is already over its bound, instead of taking minutes.
let measureLimit = Number.POSITIVE_INFINITY;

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
      if (measuredChars > measureLimit) {
        throw new Error(`measured over ${measureLimit} characters`);
      }
      return { width: text.length * fontPx * 0.5 };
    },
  };
  return ctx;
};
