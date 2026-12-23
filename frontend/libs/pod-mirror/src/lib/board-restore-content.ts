// AUTHORED-BY Claude Opus 5.5
import { BOARD_POD_FORMAT, COPY_ID_PATTERN, containsHostedMediaUrl, isUnderStorageRoot, matchesBoardDescription, type PodMediaRef } from './board-content.js';
import { readPodMediaRef } from './board-pod-ref.js';
import { savedAssetIri } from './boards.js';
import type { JournalRecord } from './journal.js';
import type { MirrorAccount } from './types.js';

/**
 * Design phase 3, step 3: "Boards on my pod". Turns a board's pod JSON back into a local board.
 * Pure and closed: the pod JSON is hostile input, so `parsePodBoardContent` accepts only the exact
 * shape `buildPodBoardContent` writes, within fixed caps, and rejects the whole board otherwise
 * (nothing is truncated or skipped: a partial restore would be written back and destroy what was
 * left out). It walks the fixed shape without recursing on the input, never follows or fetches a
 * value, and never puts a pod string in an error.
 */

export const RESTORE_LIMITS = {
  items: 2000,
  nodes: 2000,
  sections: 200,
  tags: 50,
  name: 200,
  sectionName: 200,
  tag: 100,
  caption: 2000,
  text: 20_000,
  linkTitle: 500,
  linkDescription: 2000,
  url: 2048,
  /**
   * How many parents a canvas node may have (groups inside groups and cards). The moodboard's
   * group and card actions refuse to nest deeper (`MAX_CANVAS_NESTING`, the same number), so the
   * writer cannot store a tree this refuses; the bound keeps the canvas's recursive drawing shallow.
   */
  depth: 64,
} as const;

/**
 * Any finite number. The one view found whose work grew with such a value is a canvas note's word
 * wrap (a narrow, very tall note), and the canvas now bounds it (`TextNode`'s `textLayout`: at
 * most 2,000 characters and 100 lines laid out per note, within one budget for the whole board).
 */
const FINITE = { min: -Number.MAX_VALUE, max: Number.MAX_VALUE };

/**
 * The range of each number ArtCraft writes, `[min, max]`, inclusive; `integer` where it writes only
 * whole numbers. A value outside its range, or not a finite number, refuses the whole board. Each
 * range covers what every shipped writer can have stored (webview round 10 delta review, finding 1),
 * and is narrower only where a view needs a bound, which the writer then enforces too:
 *
 * - `createdAt`: the grid's item sequence, capped at 2^42 by the library (`MAX_ORDER_VALUE`).
 * - `aspect`: the picture's height over width; the library clamps it to the same range
 *   (`mediaAspect`) so the masonry never computes an infinite height.
 * - canvas geometry (`position`, `size`, `rotation`, `fontSize`, `pan`): the canvas actions do not
 *   bound these (a resize past the opposite edge stores a negative size, scaling a group scales the
 *   text in it, ungrouping adds rotations). The canvas bounds the work these cost where they reach
 *   a loop: a text note's word wrap is limited to its first 2,000 characters and 100 lines, the
 *   board's notes share one layout budget, and the rest is not drawn (the note is kept whole; final
 *   review at a881cf5, finding 1; closing review at 7b9389a, finding 1).
 * - `zoom` is the zoom control's range, `canvasSize` the stage's measured pixels, and the dotted-grid
 *   step is what the app writes (32); the background is bounded whatever these hold.
 */
export const RESTORE_NUMBERS = {
  createdAt: { min: 0, max: 2 ** 42, integer: true },
  aspect: { min: 1e-6, max: 1e6 },
  rating: { min: 0, max: 5, integer: true },
  natural: { min: 0, max: 1e9 },
  position: FINITE,
  size: FINITE,
  rotation: FINITE,
  zIndex: { min: 0, max: 1_000_000, integer: true },
  fontSize: { min: 0, max: Number.MAX_VALUE },
  padding: { min: 0, max: 1000 },
  zoom: { min: 0.1, max: 8 },
  pan: FINITE,
  canvasSize: { min: 0, max: 100_000, integer: true },
  gridSpacing: { min: 4, max: 512, integer: true },
} as const satisfies Record<string, { min: number; max: number; integer?: boolean }>;

const ID = /^[A-Za-z0-9_-]{1,128}$/;
const COPY_ID = COPY_ID_PATTERN;
/**
 * Names an object key cannot safely be (review finding 5): `JSON.parse` makes `__proto__` an own key,
 * and assigning it to an ordinary object sets the prototype instead of adding an entry, so the entry
 * would be dropped and then written away. ArtCraft's ids are UUIDs and never these.
 */
const RESERVED_IDS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Text fields (review finding 11, and finding 1 of the delta review at 60244d0). A text box or a
 * paste can put any character in a name, tag or note, including tabs, other control characters and
 * bidirectional marks, and the hosted library can hand back what another client stored, so every
 * shipped writer can have stored them: the reader accepts any string within its length. A one-line
 * field (board, section and tag names, link titles) is made plain when it enters this computer's
 * library (`plainLine`): control characters become spaces and bidirectional embeddings, overrides
 * and isolates are removed, so it cannot reorder the app's own sentences. The moodboard's actions
 * store names and tags the same way. A note keeps what it holds; it is shown in its own block.
 */
const LINE_CONTROL = /[\u0000-\u001F\u007F-\u009F]/g;
const BIDI_CONTROL = /[\u202A-\u202E\u2066-\u2069]/g;

/** A one-line field as this computer's library keeps it (see above). */
export function plainLine(text: string): string {
  return text.replace(LINE_CONTROL, ' ').replace(BIDI_CONTROL, '');
}

/** What the app writes: the colour picker and palette write `#RRGGBB`, the canvas defaults `#FFFFFF`. */
const COLOUR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

const BASE_ITEM = ['id', 'kind', 'sectionId', 'createdAt', 'tags', 'aspect', 'rating'];
const ITEM_KEYS: Record<string, readonly string[]> = {
  image: [...BASE_ITEM, 'naturalW', 'naturalH', 'caption', 'pod'],
  video: [...BASE_ITEM, 'naturalW', 'naturalH', 'pod'],
  text: [...BASE_ITEM, 'text'],
  link: [...BASE_ITEM, 'url', 'title', 'description', 'image'],
  color: [...BASE_ITEM, 'color'],
};
const BASE_NODE = ['id', 'kind', 'parentId', 'x', 'y', 'width', 'height', 'rotation', 'zIndex'];
const NODE_KEYS: Record<string, readonly string[]> = {
  image: [...BASE_NODE, 'naturalW', 'naturalH', 'pod'],
  video: [...BASE_NODE, 'naturalW', 'naturalH', 'muted', 'loop', 'autoplay', 'pod'],
  text: [...BASE_NODE, 'text', 'fontSize', 'color'],
  group: [...BASE_NODE, 'childIds'],
  card: [...BASE_NODE, 'childIds', 'padding', 'backgroundColor'],
};
const CANVAS_KEYS = new Set(['nodes', 'rootOrder', 'viewport', 'canvasSize', 'gridSpacing', 'snapEnabled']);

export type ParseFailure = 'format' | 'invalid' | 'mismatch';

/** One item of a restored board, with the fields the moodboard's item of that kind has. */
export type RestoredItem = Record<string, unknown> & { id: string; kind: 'image' | 'video' | 'text' | 'link' | 'color' };
/** A restored canvas node. */
export type RestoredNode = Record<string, unknown> & { id: string; kind: 'image' | 'video' | 'text' | 'group' | 'card' };

interface ValidatedContent {
  copyId?: string;
  name: string;
  sections: { id: string; name: string; collapsed?: boolean }[];
  itemOrder: string[];
  /** Keyed by id; a Map, so no id can collide with an object's own machinery. */
  items: Map<string, Record<string, unknown>>;
  canvas: {
    nodes: Map<string, Record<string, unknown>>;
    rootOrder: string[];
    viewport?: { zoom: number; pan: { x: number; y: number } };
    canvasSize?: { width: number; height: number };
    gridSpacing?: number;
    snapEnabled?: boolean;
  } | null;
}

declare const validatedBrand: unique symbol;

/**
 * A pod board document that passed every check of `parsePodBoardContent`. Opaque: only this module
 * makes one, and only `toLocalBoard` reads it, so unchecked pod data cannot become a local board.
 */
export interface ValidatedPodBoard {
  readonly [validatedBrand]: true;
}

const validated = new WeakMap<ValidatedPodBoard, ValidatedContent>();

/** The copy id the JSON records, if any (already checked against its pattern). */
export function validatedCopyId(board: ValidatedPodBoard): string | undefined {
  return contentOf(board).copyId;
}

/** The board's name as validated (at most 200 characters). */
export function validatedName(board: ValidatedPodBoard): string {
  return contentOf(board).name;
}

/** The distinct pod assets the board's pictures and videos name, with the kind each is used as. */
export function validatedAssets(board: ValidatedPodBoard): { asset: string; kind: 'image' | 'video' }[] {
  const content = contentOf(board);
  const out = new Map<string, 'image' | 'video'>();
  const entries = [...content.items.values(), ...(content.canvas?.nodes.values() ?? [])];
  for (const entry of entries) {
    const pod = entry['pod'] as PodMediaRef | undefined;
    const kind = entry['kind'];
    if (pod && 'asset' in pod && (kind === 'image' || kind === 'video') && !out.has(`${kind}:${pod.asset}`)) out.set(`${kind}:${pod.asset}`, kind);
  }
  return [...out].map(([key, kind]) => ({ asset: key.slice(kind.length + 1), kind }));
}

function contentOf(board: ValidatedPodBoard): ValidatedContent {
  const content = validated.get(board);
  if (!content) throw new TypeError('not a validated pod board');
  return content;
}

class Invalid extends Error {
  constructor() {
    super('invalid');
  }
}

function fail(): never {
  throw new Invalid();
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function record(value: unknown): Record<string, unknown> {
  return isPlainRecord(value) ? value : fail();
}

/** Keys must be exactly `required`, plus any of `optional`. */
function keys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): void {
  const present = Object.keys(value);
  for (const key of required) if (!Object.prototype.hasOwnProperty.call(value, key)) fail();
  for (const key of present) if (!required.includes(key) && !optional.includes(key)) fail();
}

class Checker {
  readonly strings: string[] = [];

  /** Text: notes, captions, link descriptions, and the one-line names, tags and titles. */
  text(value: unknown, max: number): string {
    if (typeof value !== 'string' || value.length > max) fail();
    this.strings.push(value);
    return value;
  }

  /** A one-line field: names, tags, link titles. Accepted as text; `toLocalBoard` makes it plain. */
  line(value: unknown, max: number): string {
    return this.text(value, max);
  }

  id(value: unknown): string {
    if (typeof value !== 'string' || !ID.test(value) || RESERVED_IDS.has(value)) fail();
    return value;
  }

  number(value: unknown, field: keyof typeof RESTORE_NUMBERS): number {
    const bounds: { min: number; max: number; integer?: boolean } = RESTORE_NUMBERS[field];
    if (typeof value !== 'number' || !Number.isFinite(value) || value > bounds.max || value < bounds.min) fail();
    if (bounds.integer && !Number.isInteger(value)) fail();
    return value;
  }

  boolean(value: unknown): boolean {
    return typeof value === 'boolean' ? value : fail();
  }

  url(value: unknown): string {
    // ArtCraft stores a pasted address trimmed and otherwise as pasted: an address that wrapped
    // keeps its line breaks, which the URL parser ignores (and so did the paste check). An address
    // with a user name or password is refused, as before: the moodboard no longer makes a link of
    // one, and the copier says a board that holds one cannot be brought back.
    const text = this.line(value, RESTORE_LIMITS.url);
    if (text.trim() !== text) fail();
    let url: URL;
    try {
      url = new URL(text);
    } catch {
      return fail();
    }
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username !== '' || url.password !== '') fail();
    // The address as the parser reads it is checked for a hosted media address too (D5).
    this.strings.push(url.href);
    return text;
  }

  colour(value: unknown): string {
    return typeof value === 'string' && COLOUR.test(value) ? value : fail();
  }

  ids(value: unknown, max: number): string[] {
    if (!Array.isArray(value) || value.length > max) fail();
    const out = value.map((v) => this.id(v));
    if (new Set(out).size !== out.length) fail();
    return out;
  }

  pod(value: unknown, storageRoot: string): PodMediaRef {
    const ref = readPodMediaRef(value) ?? fail();
    if ('asset' in ref && !isUnderStorageRoot(ref.asset, storageRoot)) fail();
    if ('asset' in ref) this.strings.push(ref.asset);
    return ref;
  }
}

/**
 * Checks a board's pod JSON (`content`, as the store parsed it) and its description, all or
 * nothing. `format`: not an ArtCraft board of this format; `invalid`: anything unknown, over a cap,
 * inconsistent, or holding a hosted media address; `mismatch`: the JSON and the description disagree
 * on the name or members (another app changed one half; writing back would drop its members).
 */
export function parsePodBoardContent(
  content: unknown,
  description: { schemaVersion?: string; name?: string; hasPart?: string[] },
  storageRoot: string,
): { ok: true; board: ValidatedPodBoard } | { ok: false; reason: ParseFailure } {
  if (description.schemaVersion !== BOARD_POD_FORMAT || !isPlainRecord(content) || content['schemaVersion'] !== BOARD_POD_FORMAT) {
    return { ok: false, reason: 'format' };
  }
  let result: ValidatedContent;
  try {
    result = check(content, storageRoot);
  } catch (error) {
    if (error instanceof Invalid || error instanceof RangeError || error instanceof TypeError) return { ok: false, reason: 'invalid' };
    throw error;
  }
  if (!matchesBoardDescription(content, description)) return { ok: false, reason: 'mismatch' };
  const board = Object.freeze({}) as ValidatedPodBoard;
  validated.set(board, result);
  return { ok: true, board };
}

function check(content: Record<string, unknown>, storageRoot: string): ValidatedContent {
  const c = new Checker();
  keys(content, ['schemaVersion', 'board', 'canvas'], ['copyId']);
  let copyId: string | undefined;
  if (content['copyId'] !== undefined) {
    const value = content['copyId'];
    if (typeof value !== 'string' || !COPY_ID.test(value) || RESERVED_IDS.has(value)) fail();
    copyId = value;
  }
  const board = record(content['board']);
  keys(board, ['name', 'sections', 'itemOrder', 'items']);
  const name = c.line(board['name'], RESTORE_LIMITS.name);

  const rawSections = board['sections'];
  if (!Array.isArray(rawSections) || rawSections.length > RESTORE_LIMITS.sections) fail();
  const sections = rawSections.map((value) => {
    const s = record(value);
    keys(s, ['id', 'name'], ['collapsed']);
    return { id: c.id(s['id']), name: c.line(s['name'], RESTORE_LIMITS.sectionName), ...(s['collapsed'] !== undefined ? { collapsed: c.boolean(s['collapsed']) } : {}) };
  });
  const sectionIds = new Set(sections.map((s) => s.id));
  if (sectionIds.size !== sections.length) fail();

  const rawItems = record(board['items']);
  const itemIds = Object.keys(rawItems);
  if (itemIds.length > RESTORE_LIMITS.items) fail();
  const items = new Map<string, Record<string, unknown>>();
  for (const key of itemIds) {
    const item = record(rawItems[key]);
    const kind = item['kind'];
    const fields = typeof kind === 'string' && Object.prototype.hasOwnProperty.call(ITEM_KEYS, kind) ? ITEM_KEYS[kind] : undefined;
    if (!fields) fail();
    keys(item, fields);
    if (c.id(item['id']) !== key) fail();
    const sectionId = item['sectionId'];
    if (sectionId !== null && !(typeof sectionId === 'string' && sectionIds.has(sectionId))) fail();
    const tags = item['tags'];
    if (!Array.isArray(tags) || tags.length > RESTORE_LIMITS.tags) fail();
    const out: Record<string, unknown> = {
      id: key,
      kind,
      sectionId,
      createdAt: c.number(item['createdAt'], 'createdAt'),
      tags: tags.map((t) => c.line(t, RESTORE_LIMITS.tag)),
      aspect: c.number(item['aspect'], 'aspect'),
      rating: c.number(item['rating'], 'rating'),
    };
    switch (kind) {
      case 'image':
      case 'video':
        out['naturalW'] = c.number(item['naturalW'], 'natural');
        out['naturalH'] = c.number(item['naturalH'], 'natural');
        if (kind === 'image') out['caption'] = c.text(item['caption'], RESTORE_LIMITS.caption);
        out['pod'] = c.pod(item['pod'], storageRoot);
        break;
      case 'text':
        out['text'] = c.text(item['text'], RESTORE_LIMITS.text);
        break;
      case 'link':
        out['url'] = c.url(item['url']);
        out['title'] = c.line(item['title'], RESTORE_LIMITS.linkTitle);
        out['description'] = c.text(item['description'], RESTORE_LIMITS.linkDescription);
        out['image'] = item['image'] === null ? null : c.url(item['image']);
        break;
      case 'color':
        out['color'] = c.colour(item['color']);
        break;
    }
    items.set(key, out);
  }
  // Every entry of the input is checked and kept, none dropped.
  if (items.size !== itemIds.length) fail();
  const itemOrder = c.ids(board['itemOrder'], RESTORE_LIMITS.items);
  if (itemOrder.length !== itemIds.length || itemOrder.some((id) => !items.has(id))) fail();

  const canvas = content['canvas'] === null ? null : checkCanvas(record(content['canvas']), c, storageRoot);
  for (const text of c.strings) if (containsHostedMediaUrl(text)) fail();
  return { ...(copyId !== undefined ? { copyId } : {}), name, sections, itemOrder, items, canvas };
}

function checkCanvas(canvas: Record<string, unknown>, c: Checker, storageRoot: string): NonNullable<ValidatedContent['canvas']> {
  keys(canvas, ['nodes', 'rootOrder'], [...CANVAS_KEYS].filter((k) => k !== 'nodes' && k !== 'rootOrder'));
  const rawNodes = record(canvas['nodes']);
  const nodeIds = Object.keys(rawNodes);
  if (nodeIds.length > RESTORE_LIMITS.nodes) fail();
  const nodes = new Map<string, Record<string, unknown>>();
  const size = (v: unknown) => c.number(v, 'size');
  const position = (v: unknown) => c.number(v, 'position');
  for (const key of nodeIds) {
    const node = record(rawNodes[key]);
    const kind = node['kind'];
    const fields = typeof kind === 'string' && Object.prototype.hasOwnProperty.call(NODE_KEYS, kind) ? NODE_KEYS[kind] : undefined;
    if (!fields) fail();
    keys(node, fields);
    if (c.id(node['id']) !== key) fail();
    const parentId = node['parentId'];
    if (parentId !== null) c.id(parentId);
    const out: Record<string, unknown> = {
      id: key,
      kind,
      parentId,
      x: position(node['x']),
      y: position(node['y']),
      width: size(node['width']),
      height: size(node['height']),
      rotation: c.number(node['rotation'], 'rotation'),
      zIndex: c.number(node['zIndex'], 'zIndex'),
    };
    switch (kind) {
      case 'image':
      case 'video':
        out['naturalW'] = c.number(node['naturalW'], 'natural');
        out['naturalH'] = c.number(node['naturalH'], 'natural');
        if (kind === 'video') {
          out['muted'] = c.boolean(node['muted']);
          out['loop'] = c.boolean(node['loop']);
          out['autoplay'] = c.boolean(node['autoplay']);
        }
        out['pod'] = c.pod(node['pod'], storageRoot);
        break;
      case 'text':
        out['text'] = c.text(node['text'], RESTORE_LIMITS.text);
        out['fontSize'] = c.number(node['fontSize'], 'fontSize');
        out['color'] = c.colour(node['color']);
        break;
      case 'group':
      case 'card':
        out['childIds'] = c.ids(node['childIds'], RESTORE_LIMITS.nodes);
        if (kind === 'card') {
          out['padding'] = c.number(node['padding'], 'padding');
          out['backgroundColor'] = c.colour(node['backgroundColor']);
        }
        break;
    }
    nodes.set(key, out);
  }
  if (nodes.size !== nodeIds.length) fail();
  const rootOrder = c.ids(canvas['rootOrder'], RESTORE_LIMITS.nodes);
  const tree = new Map([...nodes].map(([id, node]) => [id, { parentId: node['parentId'] as string | null, childIds: node['childIds'] as string[] | undefined }]));
  if (!checkCanvasTree(tree, rootOrder, RESTORE_LIMITS.depth).ok) fail();
  const out: NonNullable<ValidatedContent['canvas']> = { nodes, rootOrder };
  if (canvas['viewport'] !== undefined) {
    const viewport = record(canvas['viewport']);
    keys(viewport, ['zoom', 'pan']);
    const pan = record(viewport['pan']);
    keys(pan, ['x', 'y']);
    out.viewport = { zoom: c.number(viewport['zoom'], 'zoom'), pan: { x: c.number(pan['x'], 'pan'), y: c.number(pan['y'], 'pan') } };
  }
  if (canvas['canvasSize'] !== undefined) {
    const s = record(canvas['canvasSize']);
    keys(s, ['width', 'height']);
    out.canvasSize = { width: c.number(s['width'], 'canvasSize'), height: c.number(s['height'], 'canvasSize') };
  }
  if (canvas['gridSpacing'] !== undefined) out.gridSpacing = c.number(canvas['gridSpacing'], 'gridSpacing');
  if (canvas['snapEnabled'] !== undefined) out.snapEnabled = c.boolean(canvas['snapEnabled']);
  return out;
}

/** One canvas node as the tree check sees it: `childIds` only on a group or card. */
export interface TreeNode {
  parentId: string | null;
  childIds?: readonly string[];
}

/**
 * The canvas is the tree ArtCraft writes (review findings 2 and 6): every `parentId` names a group or
 * card that lists the node in its `childIds`, every id in a `childIds` names a node whose `parentId`
 * is that container, so each node is in at most one container; no node has more than `maxDepth`
 * ancestors (so there is no cycle); and `rootOrder` holds exactly the nodes with no parent. Linear in
 * nodes plus `childIds` entries: each node's depth is found once and remembered. `steps` counts the
 * work done, for the tests.
 */
export function checkCanvasTree(nodes: ReadonlyMap<string, TreeNode>, rootOrder: readonly string[], maxDepth: number): { ok: boolean; steps: number } {
  let steps = 0;
  const refuse = () => ({ ok: false, steps });
  const claimed = new Set<string>();
  let roots = 0;
  for (const [id, node] of nodes) {
    steps++;
    if (node.parentId === null) roots++;
    else if (node.parentId === id || nodes.get(node.parentId)?.childIds === undefined) return refuse();
    for (const child of node.childIds ?? []) {
      steps++;
      if (nodes.get(child)?.parentId !== id || claimed.has(child)) return refuse();
      claimed.add(child);
    }
  }
  // Every node with a parent is listed by it (each listing was matched to its parentId above).
  if (claimed.size !== nodes.size - roots || rootOrder.length !== roots) return refuse();
  for (const id of rootOrder) {
    steps++;
    if (nodes.get(id)?.parentId !== null) return refuse();
  }
  const depth = new Map<string, number>();
  for (const start of nodes.keys()) {
    const path: string[] = [];
    let base = -1;
    for (let at: string | null = start; at !== null; ) {
      steps++;
      const known = depth.get(at);
      if (known !== undefined) {
        base = known;
        break;
      }
      path.push(at);
      if (path.length > maxDepth + 1) return refuse();
      at = nodes.get(at)?.parentId ?? null;
    }
    for (let i = path.length - 1; i >= 0; i--) {
      base++;
      if (base > maxDepth) return refuse();
      depth.set(path[i]!, base);
    }
  }
  return { ok: true, steps };
}

/** What came back, for the result the person reads. */
export interface RestoreReport {
  texts: number;
  links: number;
  colours: number;
  /** Distinct pictures and videos (grid and canvas, one picture once). */
  media: number;
  /** Of those, how many came back as ordinary items from the hosted library on this computer. */
  fromLibrary: number;
  /** On the pod but not in the ArtCraft library here: grey placeholders that keep their pod address. */
  placeholders: number;
  /** Never saved to the pod: only their places came back. */
  neverSaved: number;
}

/** A hosted twin of a pod asset: this computer's own pairing, and the hosted library's own URL. */
export interface HostedTwin {
  token: string;
  url: string;
}

export interface LocalBoardParts {
  board: {
    id: string;
    name: string;
    ownerId: string;
    itemOrder: string[];
    items: Record<string, RestoredItem>;
    sections: { id: string; name: string; collapsed?: boolean }[];
    /** The copy id of the pod copy the board is paired with; set by `restorePodBoard`. */
    podCopyId?: string;
  };
  /** The canvas, or null when the pod copy had none. */
  canvas: {
    nodes: Record<string, RestoredNode>;
    rootOrder: string[];
    viewport?: { zoom: number; pan: { x: number; y: number } };
    canvasSize?: { width: number; height: number };
    gridSpacing?: number;
    snapEnabled?: boolean;
  } | null;
  report: RestoreReport;
}

/**
 * Builds the local board and canvas from a validated pod board. Every picture and video keeps its
 * pod reference (`podRef`). One whose asset `hosted` pairs with a hosted item becomes an ordinary
 * item (`mediaId`, `src`); the rest are placeholders with `placeholderSrc`. Links come back
 * `inert` (shown as text, never opened or previewed); their `url` and `image` are kept so the pod
 * copy can be written back unchanged.
 */
export function toLocalBoard(
  valid: ValidatedPodBoard,
  options: { boardId: string; ownerId: string; placeholderSrc: string; hosted(asset: string, kind: 'image' | 'video'): HostedTwin | undefined },
): LocalBoardParts {
  const content = contentOf(valid);
  const report: RestoreReport = { texts: 0, links: 0, colours: 0, media: 0, fromLibrary: 0, placeholders: 0, neverSaved: 0 };
  const seen = new Set<string>();
  const media = (entry: Record<string, unknown>, kind: 'image' | 'video', prefix: string): Record<string, unknown> => {
    const { pod, ...rest } = entry;
    const ref = pod as PodMediaRef;
    const twin = 'asset' in ref ? options.hosted(ref.asset, kind) : undefined;
    const key = 'asset' in ref ? `a:${ref.asset}` : `${prefix}:${String(entry['id'])}`;
    if (!seen.has(key)) {
      seen.add(key);
      report.media++;
      if (twin) report.fromLibrary++;
      else if ('asset' in ref) report.placeholders++;
      else report.neverSaved++;
    }
    return { ...rest, src: twin ? twin.url : options.placeholderSrc, mediaId: twin ? twin.token : null, podRef: { ...ref } };
  };
  const items: Record<string, RestoredItem> = {};
  for (const id of content.itemOrder) {
    const source = content.items.get(id)!;
    const item: Record<string, unknown> = { ...source, tags: (source['tags'] as string[]).map(plainLine) };
    if (item['kind'] === 'link') item['title'] = plainLine(item['title'] as string);
    const kind = item['kind'] as RestoredItem['kind'];
    if (kind === 'image' || kind === 'video') {
      items[id] = media(item, kind, 'g') as RestoredItem;
      continue;
    }
    if (kind === 'text') report.texts++;
    else if (kind === 'link') report.links++;
    else report.colours++;
    items[id] = (kind === 'link' ? { ...item, inert: true } : item) as RestoredItem;
  }
  let canvas: LocalBoardParts['canvas'] = null;
  if (content.canvas) {
    const nodes: Record<string, RestoredNode> = {};
    for (const [id, node] of content.canvas.nodes) {
      const kind = node['kind'] as RestoredNode['kind'];
      if (kind === 'image' || kind === 'video') nodes[id] = media(node, kind, 'n') as RestoredNode;
      else nodes[id] = (Array.isArray(node['childIds']) ? { ...node, childIds: [...(node['childIds'] as string[])] } : { ...node }) as RestoredNode;
    }
    const { viewport, canvasSize, gridSpacing, snapEnabled } = content.canvas;
    canvas = {
      nodes,
      rootOrder: [...content.canvas.rootOrder],
      ...(viewport ? { viewport: { zoom: viewport.zoom, pan: { ...viewport.pan } } } : {}),
      ...(canvasSize ? { canvasSize: { ...canvasSize } } : {}),
      ...(gridSpacing !== undefined ? { gridSpacing } : {}),
      ...(snapEnabled !== undefined ? { snapEnabled } : {}),
    };
  }
  return {
    board: {
      id: options.boardId,
      name: plainLine(content.name),
      ownerId: options.ownerId,
      itemOrder: [...content.itemOrder],
      items,
      sections: content.sections.map((s) => ({ ...s, name: plainLine(s.name) })),
    },
    canvas,
    report,
  };
}

/**
 * For the pod's version of a board that is still on this computer (`takePodVersion`): what this
 * computer already has for the same item is kept, because the pod copy cannot give it back.
 *
 * - A picture or video the pod copy has no file for (it was never saved there) keeps this computer's
 *   own item or upload instead of becoming an empty place.
 * - One that is here as the library item saved as that very file keeps its library item, also when
 *   ArtCraft could not be asked about it just now.
 * - A link with the same address and preview as here stays a link: neither came from the pod.
 */
export function keepLocalMedia(
  parts: LocalBoardParts,
  local: { board: { items: Readonly<Record<string, object>> }; canvas: { nodes: Readonly<Record<string, object>> } | null },
  /** The pod asset a library item is saved as, from this computer's journal. */
  savedAs: (mediaId: string) => string | undefined = () => undefined,
): LocalBoardParts {
  const report = { ...parts.report };
  const paired = new Set<string>();
  const keep = <T extends RestoredItem | RestoredNode>(entries: Record<string, T>, here: Readonly<Record<string, object>> | undefined): Record<string, T> => {
    const out: Record<string, T> = {};
    for (const [id, entry] of Object.entries(entries)) {
      const own = (here && Object.hasOwn(here, id) ? here[id] : undefined) as Record<string, unknown> | undefined;
      const from = entry as Record<string, unknown>;
      out[id] = entry;
      if (!own || own['kind'] !== from['kind']) continue;
      const ref = from['podRef'] as PodMediaRef | undefined;
      if (ref && !('asset' in ref) && typeof own['src'] === 'string' && (own['mediaId'] || !own['podRef'])) {
        const { podRef: _slot, ...rest } = from;
        out[id] = { ...rest, src: own['src'], mediaId: own['mediaId'] ?? null } as unknown as T;
        report.neverSaved--;
      } else if (ref && 'asset' in ref && !from['mediaId'] && typeof own['mediaId'] === 'string' && typeof own['src'] === 'string' && savedAs(own['mediaId']) === ref.asset) {
        out[id] = { ...from, src: own['src'], mediaId: own['mediaId'] } as unknown as T;
        // Counted once per file, as `toLocalBoard` does.
        if (!paired.has(ref.asset)) report.placeholders--, report.fromLibrary++;
        paired.add(ref.asset);
      } else if (from['kind'] === 'link' && from['inert'] === true && own['inert'] !== true && own['url'] === from['url'] && own['image'] === from['image']) {
        const { inert: _inert, ...rest } = from;
        out[id] = rest as unknown as T;
        report.links--;
      }
    }
    return out;
  };
  return {
    board: { ...parts.board, items: keep(parts.board.items, local.board.items) },
    canvas: parts.canvas && { ...parts.canvas, nodes: keep(parts.canvas.nodes, local.canvas?.nodes) },
    report,
  };
}

/**
 * Restore design 2.5a: this computer's own pairings of pod assets with hosted items. Maps the `#it`
 * IRI of each `saved` record of `account` to its hosted token, the lowest token when several
 * records share one pod copy. Nothing from the pod is involved: the records are the mirror's own.
 */
export function pairedHostedTokens(records: readonly JournalRecord[], account: MirrorAccount): Map<string, string> {
  const out = new Map<string, string>();
  for (const record of records) {
    if (record.webId !== account.webId || record.username !== account.username || record.state !== 'saved' || !record.descriptionUrl) continue;
    const iri = savedAssetIri(record.descriptionUrl);
    if (iri === undefined) continue;
    const current = out.get(iri);
    if (current === undefined || record.token < current) out.set(iri, record.token);
  }
  return out;
}
