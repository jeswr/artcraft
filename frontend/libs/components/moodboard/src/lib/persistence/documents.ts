import type { Board, BoardItem, BoardSection } from "../boards/boardTypes";
import type { MoodboardNode } from "../canvas/types";
import type { CanvasSize, Viewport } from "../canvas/layout/geometry";

// The JSON document persisted per board (one mood_board project row on the
// backend). Bundles the durable grid model with the canvas state so a load
// restores the canvas exactly as it was left â€” nodes, pan, and zoom.

export interface MoodboardCanvasDocument {
  nodes: Record<string, MoodboardNode>;
  rootOrder: string[];
  viewport: Viewport;
  // Stage size at save time. Persisted for context but not re-applied on
  // load (the stage re-measures its container on mount).
  canvasSize: CanvasSize;
  gridSpacing: number;
  snapEnabled: boolean;
}

export interface MoodboardDocument {
  version: 1;
  board: {
    name: string;
    itemOrder: string[];
    items: Record<string, BoardItem>;
    sections: BoardSection[];
  };
  canvas: MoodboardCanvasDocument;
}

export const EMPTY_CANVAS_DOCUMENT: MoodboardCanvasDocument = {
  nodes: {},
  rootOrder: [],
  viewport: { zoom: 1, pan: { x: 0, y: 0 } },
  canvasSize: { width: 800, height: 600 },
  gridSpacing: 32,
  snapEnabled: true,
};

// Blob object URLs die with the page, so they can't be persisted:
//  - items/nodes with a mediaId keep their place with src cleared to "" â€”
//    the sync layer re-resolves the token to a CDN URL on load;
//  - tokenless blob items/nodes are dropped entirely (nothing could ever
//    display them again). Dropped canvas nodes are also pruned from
//    rootOrder and from group/card childIds.
//
// A pod reference (`podRef`, "Boards on my pod") never enters this document:
// it is a pod address, and this document goes to the hosted server.
export function serializeMoodboardDocument({
  board,
  canvas,
}: {
  board: Board;
  canvas: MoodboardCanvasDocument;
}): MoodboardDocument {
  const content = persistableBoardContent(board);
  const persisted = persistableCanvas(canvas);
  return {
    version: 1,
    board: {
      name: board.name,
      itemOrder: content.itemOrder,
      items: mapValues(content.items, withoutPodRef),
      sections: board.sections,
    },
    canvas: { ...persisted, nodes: mapValues(persisted.nodes, withoutPodRef) },
  };
}

// A placeholder for a picture or video brought back from the pod without a
// copy in the ArtCraft library here. Not a blob and not UNRESOLVED_MEDIA_SRC,
// so both persistence paths keep the item (and its pod reference).
export const EXTERNAL_MEDIA_SRC =
  "data:image/svg+xml," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96">' +
      '<rect width="96" height="96" fill="#3a3a40"/>' +
      '<rect x="24" y="30" width="48" height="36" rx="4" fill="none" stroke="#6a6a72" stroke-width="3"/>' +
      "</svg>",
  );

// The hosted copy of a board holds no pod references (see above). When it is
// applied over the local board, each item and node with the same id and kind
// keeps the pod reference it had here, so the pod copy is not written back
// without it.
export function carryPodRefs(
  document: MoodboardDocument,
  local: { items: Record<string, BoardItem> } | undefined,
  localCanvas: MoodboardCanvasDocument | null | undefined,
): MoodboardDocument {
  const carry = <T extends { kind: string }>(incoming: T, previous: { kind: string } | undefined): T => {
    const ref = previous && previous.kind === incoming.kind ? (previous as { podRef?: unknown }).podRef : undefined;
    return ref === undefined || (incoming as { podRef?: unknown }).podRef !== undefined ? incoming : { ...incoming, podRef: ref };
  };
  if (!local && !localCanvas) return document;
  return {
    ...document,
    board: { ...document.board, items: mapEntries(document.board.items, (id, item) => carry(item, local?.items[id])) },
    canvas: { ...document.canvas, nodes: mapEntries(document.canvas.nodes, (id, node) => carry(node, localCanvas?.nodes[id])) },
  };
}

function withoutPodRef<T extends object>(entry: T): T {
  if (!("podRef" in entry)) return entry;
  const { podRef: _podRef, ...rest } = entry as T & { podRef?: unknown };
  return rest as T;
}

function dropPodRefs<T>(record: Record<string, T>): Record<string, T> {
  if (!record || typeof record !== "object") return record;
  return mapValues(record, (value) =>
    value && typeof value === "object" ? withoutPodRef(value) : value,
  );
}

function mapValues<T>(record: Record<string, T>, map: (value: T) => T): Record<string, T> {
  return mapEntries(record, (_, value) => map(value));
}

function mapEntries<T>(record: Record<string, T>, map: (id: string, value: T) => T): Record<string, T> {
  const out: Record<string, T> = {};
  for (const [id, value] of Object.entries(record)) out[id] = map(id, value);
  return out;
}

export function deserializeMoodboardDocument(
  documentJson: string,
): MoodboardDocument | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(documentJson);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const document = parsed as MoodboardDocument;
  if (!document.board || typeof document.board !== "object") return null;
  // The hosted document never holds a pod reference (the serialiser strips
  // them), so one arriving here was not written by this app: drop it, never
  // trust it. Pod references come only from the pod copier's restore, and
  // `carryPodRefs` keeps this computer's own.
  const canvas = { ...EMPTY_CANVAS_DOCUMENT, ...(document.canvas ?? {}) };
  return {
    version: 1,
    board: {
      name: document.board.name ?? "Untitled board",
      itemOrder: document.board.itemOrder ?? [],
      items: dropPodRefs(document.board.items ?? {}),
      sections: document.board.sections ?? [],
    },
    canvas: { ...canvas, nodes: dropPodRefs(canvas.nodes ?? {}) },
  };
}

// Rendered in place of media whose token couldn't be resolved (deleted from
// the library, or the resolve call failed). Keeps the item visible instead
// of an invisible/broken tile. Serialization treats it like an empty src, so
// the token is re-resolved on every load â€” self-healing if the media comes
// back.
export const UNRESOLVED_MEDIA_SRC =
  "data:image/svg+xml," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96">' +
      '<rect width="96" height="96" fill="#2a2a2e"/>' +
      '<path d="M30 62l12-16 9 11 6-7 9 12H30z" fill="#55555c"/>' +
      '<circle cx="38" cy="34" r="6" fill="#55555c"/>' +
      "</svg>",
  );

// True when a media src needs (re-)resolution from its token: never
// persisted ("" after a blob strip) or previously unresolved (placeholder).
const needsMediaResolution = (src: string): boolean =>
  src === "" || src === UNRESOLVED_MEDIA_SRC;

// Media tokens whose display URL needs re-resolution after a load (src was a
// blob URL at save time and got cleared).
export function collectUnresolvedMediaTokens(
  document: MoodboardDocument,
): string[] {
  const tokens = new Set<string>();
  for (const item of Object.values(document.board.items)) {
    if (
      (item.kind === "image" || item.kind === "video") &&
      needsMediaResolution(item.src) &&
      item.mediaId
    ) {
      tokens.add(item.mediaId);
    }
  }
  for (const node of Object.values(document.canvas.nodes)) {
    if (
      (node.kind === "image" || node.kind === "video") &&
      needsMediaResolution(node.src) &&
      node.mediaId
    ) {
      tokens.add(node.mediaId);
    }
  }
  return Array.from(tokens);
}

// Patch resolved URLs back into a loaded document (on a copy). Tokens the
// backend didn't return get the placeholder src so the item stays visible.
export function applyResolvedMediaUrls(
  document: MoodboardDocument,
  urlByToken: Record<string, string>,
): MoodboardDocument {
  const items = { ...document.board.items };
  for (const [id, item] of Object.entries(items)) {
    if (
      (item.kind === "image" || item.kind === "video") &&
      needsMediaResolution(item.src) &&
      item.mediaId
    ) {
      items[id] = {
        ...item,
        src: urlByToken[item.mediaId] ?? UNRESOLVED_MEDIA_SRC,
      };
    }
  }
  const nodes = { ...document.canvas.nodes };
  for (const [id, node] of Object.entries(nodes)) {
    if (
      (node.kind === "image" || node.kind === "video") &&
      needsMediaResolution(node.src) &&
      node.mediaId
    ) {
      nodes[id] = {
        ...node,
        src: urlByToken[node.mediaId] ?? UNRESOLVED_MEDIA_SRC,
      };
    }
  }
  return {
    ...document,
    board: { ...document.board, items },
    canvas: { ...document.canvas, nodes },
  };
}

// ---------- helpers ----------

// Blob object URLs and the unresolved placeholder both die with the
// document â€” persist them as "" (token-only) so loads re-resolve.
const isEphemeralSrc = (src: string): boolean =>
  src.startsWith("blob:") || src === UNRESOLVED_MEDIA_SRC;


function persistableBoardContent(board: Board): {
  itemOrder: string[];
  items: Record<string, BoardItem>;
} {
  const items: Record<string, BoardItem> = {};
  for (const [id, item] of Object.entries(board.items)) {
    if (item.kind !== "image" && item.kind !== "video") {
      items[id] = item;
      continue;
    }
    if (!isEphemeralSrc(item.src)) {
      items[id] = item;
      continue;
    }
    if (item.mediaId) {
      items[id] = { ...item, src: "" };
    }
    // blob src without a token: dropped.
  }
  return {
    itemOrder: board.itemOrder.filter((id) => items[id]),
    items,
  };
}

export function persistableCanvas(
  canvas: MoodboardCanvasDocument,
): MoodboardCanvasDocument {
  const nodes: Record<string, MoodboardNode> = {};
  const dropped = new Set<string>();

  for (const [id, node] of Object.entries(canvas.nodes)) {
    if (node.kind !== "image" && node.kind !== "video") {
      nodes[id] = node;
      continue;
    }
    if (!isEphemeralSrc(node.src)) {
      nodes[id] = node;
      continue;
    }
    if (node.mediaId) {
      nodes[id] = { ...node, src: "" };
    } else {
      dropped.add(id);
    }
  }

  // Prune dropped node ids from group/card membership.
  if (dropped.size > 0) {
    for (const [id, node] of Object.entries(nodes)) {
      if (node.kind === "group" || node.kind === "card") {
        const childIds = node.childIds.filter((child) => !dropped.has(child));
        if (childIds.length !== node.childIds.length) {
          nodes[id] = { ...node, childIds };
        }
      }
    }
  }

  return {
    nodes,
    rootOrder: canvas.rootOrder.filter((id) => nodes[id]),
    viewport: canvas.viewport,
    canvasSize: canvas.canvasSize,
    gridSpacing: canvas.gridSpacing,
    snapEnabled: canvas.snapEnabled,
  };
}
