// AUTHORED-BY Claude Opus 5.5
import { buildPodBoardContent, parsePodBoardContent, RESTORE_LIMITS, RESTORE_NUMBERS } from "@storyteller/pod-mirror";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The canvas engine needs a real canvas; the stores do not.
vi.mock("konva", () => ({ default: { Util: {}, Node: class {}, Stage: class {} } }));
vi.mock("react-konva", () => ({}));

import {
  MAX_CANVAS_NESTING,
  MAX_MEDIA_ASPECT,
  MAX_NAME_LENGTH,
  MAX_NATURAL_SIZE,
  MAX_TAG_LENGTH,
  useBoardLibraryStore,
  useMoodboardStore,
} from "@storyteller/ui-moodboard";
import { moodboardSource } from "./moodboardBoardSource";

const ROOT = "https://pod.example/alice/";

/**
 * Delta review at 60244d0, finding 1: a board ArtCraft stores must come back. Boards are made the
 * awkward ways the review found, through the stores' own actions, projected as the copier projects
 * them and read with the restore's reader.
 */
describe("a board made through the moodboard's actions reads back from its pod copy", () => {
  beforeEach(() => {
    useBoardLibraryStore.setState({ boards: {}, boardOrder: [], activeBoardId: null });
    useMoodboardStore.setState({ nodes: {}, rootOrder: [], selectedIds: new Set() });
  });

  it("names, tags and links pasted with controls, thin and tall pictures", async () => {
    const store = useBoardLibraryStore.getState();
    const id = store.createBoard("\u202Aboard\u202C\tname \u2068\u05D0\u2069");
    store.renameBoard(id, "pasted\u202A name\u202C\twith a tab");
    const section = store.createSection(id, "\u202B\u05E9\u05DC\u05D5\u05DD\u202C");
    store.renameSection(id, section, "lane\u2066 one\u2069\nnext");
    store.addImageItem(id, { src: "", mediaId: null, naturalW: 1920, naturalH: 10 });
    store.addImageItem(id, { src: "", mediaId: null, naturalW: 10, naturalH: 1920 });
    store.addImageItem(id, { src: "", mediaId: null, naturalW: 1, naturalH: 5e9 });
    const link = store.addLinkItem(id, { url: "https://example.org/a\nb", title: "example.org", description: "", image: null });
    const note = store.addTextItem(id, "a note \u0007 with \u202E controls");
    store.updateItem(id, note, { tags: ["\u2068warm\u2069", "a\u0085b", "x".repeat(500)] });
    store.updateItem(id, link, { tags: ["\u202Ecool"] });

    const board = useBoardLibraryStore.getState().boards[id]!;
    const read = await readBack(id);
    expect(read.ok).toBe(true);
    // The library keeps names and tags plain, within the reader's caps.
    expect(board.name).not.toMatch(/[\u0000-\u001F\u202A-\u202E\u2066-\u2069]/);
    expect(board.sections[0]!.name).not.toMatch(/[\u0000-\u001F\u202A-\u202E\u2066-\u2069]/);
    expect(board.items[note]!.tags.every((tag) => tag.length <= RESTORE_LIMITS.tag)).toBe(true);
  });

  it("canvas nodes resized past their opposite edge, text in groups scaled down and up, and far-out positions", async () => {
    const id = useBoardLibraryStore.getState().createBoard("Canvas");
    const canvas = useMoodboardStore.getState();
    const text = canvas.addText({ x: 0, y: 0 });
    const picture = canvas.addImage("", { x: 100, y: 100 }, 1920, 10, null);
    // What useTransformer stores for a flip, a group scaled down twice, and one scaled far up.
    canvas.updateNode(picture, { width: -120, height: -80.5, rotation: -180 });
    canvas.updateNode(text, { fontSize: 24 * 0.05 * 0.05 } as never);
    const big = canvas.addText({ x: 3e9, y: -2e9 });
    canvas.updateNode(big, { fontSize: 24 * 400, width: 1e7 } as never);
    canvas.setPan({ x: -4e9, y: 2e9 });
    expect((await readBack(id)).ok).toBe(true);
  });

  it("groups nested as deep as the canvas allows, and no deeper", async () => {
    const id = useBoardLibraryStore.getState().createBoard("Nested");
    const canvas = useMoodboardStore.getState();
    let top = canvas.addText({ x: 0, y: 0 });
    let refused = 0;
    for (let i = 0; i < MAX_CANVAS_NESTING + 5; i++) {
      const next = useMoodboardStore.getState().addText({ x: i, y: i });
      useMoodboardStore.getState().setSelection([top, next]);
      const group = useMoodboardStore.getState().group();
      if (group) top = group;
      else refused++;
    }
    expect(refused).toBeGreaterThan(0);
    expect((await readBack(id)).ok).toBe(true);
  });

  it("the library's bounds are the reader's", () => {
    expect(MAX_CANVAS_NESTING).toBe(RESTORE_LIMITS.depth);
    expect(MAX_MEDIA_ASPECT).toBe(RESTORE_NUMBERS.aspect.max);
    expect(1 / MAX_MEDIA_ASPECT).toBe(RESTORE_NUMBERS.aspect.min);
    expect(MAX_NATURAL_SIZE).toBe(RESTORE_NUMBERS.natural.max);
    expect(MAX_NAME_LENGTH).toBe(RESTORE_LIMITS.name);
    expect(MAX_NAME_LENGTH).toBe(RESTORE_LIMITS.sectionName);
    expect(MAX_TAG_LENGTH).toBe(RESTORE_LIMITS.tag);
  });
});

/** Projects the board as the copier does (the live canvas for the active board) and reads it back. */
async function readBack(boardId: string) {
  const source = moodboardSource();
  const board = source.get(boardId);
  if (!board) throw new Error("no board");
  const built = await buildPodBoardContent(board, source.canvasFor(boardId), () => undefined, ROOT, "copy-1234-abcd");
  if (!built.ok) throw new Error(built.reason);
  return parsePodBoardContent(JSON.parse(built.json), { schemaVersion: "artcraft-mood-board/1", name: built.name, hasPart: built.hasPart }, ROOT);
}
