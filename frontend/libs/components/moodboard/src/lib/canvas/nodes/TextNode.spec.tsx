// AUTHORED-BY Claude Opus 5.5
//
// TextNode rendered through react-konva in jsdom, with a stub 2D context whose
// characters are half the font size wide: what Konva is handed for a note
// whose layout is bounded (textLayout.ts) stays bounded through a resize.
import { act, render } from "@testing-library/react";
import type Konva from "konva";
import { createRef } from "react";
import { Layer, Stage } from "react-konva";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { useMoodboardStore } from "../MoodboardStore";
import type { TextNode as TextNodeData } from "../types";
import { TextNode } from "./TextNode";
import { TEXT_LAYOUT_MAX_LINES, TEXT_NODE_PADDING } from "./textLayout";

// Konva's node build needs the native canvas package; the browser core with
// the Text shape is all TextNode uses.
vi.mock("konva", async () => {
  const core = await import("konva/lib/Core");
  await import("konva/lib/shapes/Text");
  return { default: core.default ?? core.Konva };
});
vi.mock("react-konva", async () => {
  await import("konva/lib/shapes/Text");
  return import("react-konva/lib/ReactKonvaCore");
});

const HIDDEN_LINE =
  "Only part of this note is drawn here. Its full text is kept; double-click to read it.";

describe("TextNode on the canvas", () => {
  beforeEach(() => {
    useMoodboardStore.getState().reset();
  });

  it("keeps the line cap after a resize of a clamped note", () => {
    const note = textNode({
      text: "x".repeat(2000),
      fontSize: 5,
      width: 14.5,
      height: 100_000,
    });
    const view = mount(note);
    const shape = view.shape();
    const cap = TEXT_LAYOUT_MAX_LINES * note.fontSize + 2 * TEXT_NODE_PADDING;
    expect(shape.height()).toBe(cap);
    // What the transformer does at the end of a resize by 3: Konva's own
    // height scaled as drawn, then the store's height.
    shape.height(shape.height() * 3);
    view.update({ ...note, height: note.height * 3 });
    expect(shape.height()).toBe(cap);
    expect(shape.textArr.length).toBeLessThanOrEqual(TEXT_LAYOUT_MAX_LINES);
    // And a resize down that leaves it clamped.
    shape.height(shape.height() * 0.1);
    view.update({ ...note, height: note.height * 0.3 });
    expect(shape.height()).toBe(cap);
    expect(shape.textArr.length).toBe(TEXT_LAYOUT_MAX_LINES);
  });

  it("says part of a note is not drawn only when some of it was cut", () => {
    const lines = (count: number) =>
      Array.from({ length: count }, (_, i) => `line ${i}`).join("\n");
    // Exactly the line cap, in a box with room for more: all drawn.
    const exact = mount(
      textNode({ text: lines(100), fontSize: 24, width: 300, height: 5000 }),
    );
    expect(exact.shape().textArr.length).toBe(100);
    expect(exact.hiddenLine()).toBe(false);
    exact.unmount();
    // One line fewer at a fractional size (a scaled group stores one): all drawn.
    const scaled = mount(
      textNode({ text: lines(99), fontSize: 24.3, width: 300, height: 5000 }),
    );
    expect(scaled.shape().textArr.length).toBe(99);
    expect(scaled.hiddenLine()).toBe(false);
    scaled.unmount();
    // More lines than the cap: cut, and said.
    const cut = mount(
      textNode({ text: lines(150), fontSize: 24, width: 300, height: 5000 }),
    );
    expect(cut.shape().textArr.length).toBe(100);
    expect(cut.hiddenLine()).toBe(true);
  });
});

const textNode = (
  over: Pick<TextNodeData, "text" | "fontSize" | "width" | "height">,
): TextNodeData => ({
  id: "note",
  kind: "text",
  parentId: null,
  x: 0,
  y: 0,
  rotation: 0,
  zIndex: 0,
  color: "#fff",
  ...over,
});

const mount = (node: TextNodeData) => {
  useMoodboardStore.setState({ nodes: { [node.id]: node }, rootOrder: [node.id] });
  const stage = createRef<Konva.Stage>();
  const tree = (n: TextNodeData) => (
    <Stage ref={stage} width={400} height={400}>
      <Layer>
        <TextNode node={n} draggable={false} selected={false} onSelect={() => {}} />
      </Layer>
    </Stage>
  );
  const result = render(tree(node));
  return {
    shape: () => stage.current?.findOne(`#${node.id}`) as Konva.Text,
    hiddenLine: () =>
      stage.current?.find("Text").some((t) => (t as Konva.Text).text() === HIDDEN_LINE) ?? false,
    unmount: () => result.unmount(),
    update: (next: TextNodeData) => {
      act(() => {
        useMoodboardStore.setState({ nodes: { [next.id]: next } });
      });
      result.rerender(tree(next));
    },
  };
};

let fontPx = 10;

beforeAll(() => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
    (() => stubContext()) as unknown as HTMLCanvasElement["getContext"],
  );
});

afterAll(() => {
  vi.restoreAllMocks();
});

// Konva draws through many context calls; only the font and measureText
// matter here, everything else does nothing.
const stubContext = () => {
  const base: Record<string | symbol, unknown> = {
    measureText(text: string) {
      return { width: text.length * fontPx * 0.5 };
    },
    getImageData: () => ({ data: new Uint8ClampedArray(4) }),
    createLinearGradient: () => ({ addColorStop() {} }),
    createRadialGradient: () => ({ addColorStop() {} }),
    createPattern: () => ({}),
  };
  return new Proxy(base, {
    get(target, key) {
      if (key === "font") return `${fontPx}px sans-serif`;
      if (key in target) return target[key];
      return () => {};
    },
    set(target, key, value) {
      if (key === "font") {
        const px = Number.parseFloat(String(value).replace(/^.*?(\S+)px.*$/, "$1"));
        if (Number.isFinite(px)) fontPx = px;
        return true;
      }
      target[key] = value;
      return true;
    },
  });
};
