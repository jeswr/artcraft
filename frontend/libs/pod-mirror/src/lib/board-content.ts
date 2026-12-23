// AUTHORED-BY Claude Opus 5.5
import { canonicalJson, readPodMediaRef } from './board-pod-ref.js';
import { type BoardItemNotCopied, type BoardItemRef, type BoardPodPlan, planBoardPodCopy } from './boards.js';
import type { ItemState } from './types.js';

/**
 * Design phase 3, step 2: the pod-side copy of a mood board (phase3-boards-design.md section 3).
 * Pure: it reads a local board (grid items and canvas nodes), the asset mirror's per-token states
 * and the pod's storage root, and produces the JSON the project document store writes, the member
 * IRIs and a hash for idempotent writes. Nothing here touches the pod, the hosted side or RDF.
 *
 * What never reaches the pod through a board: a hosted media token (`mediaId`), a media `src` (a
 * hosted CDN URL, a blob URL or a placeholder), or any user-entered string that holds a hosted media
 * URL (D5: then the whole board is refused, and the person's local content is left as it is).
 */

/** An ArtCraft format name for the pod-side board JSON (a literal, not an IRI). */
export const BOARD_POD_FORMAT = 'artcraft-mood-board/1';

/** The parts of a local board the copier reads. The moodboard's `Board` satisfies it. */
export interface BoardSnapshot {
  id: string;
  name: string;
  /** The ArtCraft account that owns the board (D1); absent or null for a board made without one. */
  ownerId?: string | null;
  itemOrder: readonly string[];
  items: Readonly<Record<string, BoardItemLike>>;
  sections: readonly { id: string; name: string; collapsed?: boolean }[];
  /**
   * The copy id of this board's pod copy, recorded on the board when it was first copied or brought
   * back (`BoardSource.recordCopyId`). Never written to the pod or the hosted side. It lets the copier
   * pair with the existing pod copy when this computer's board journal is lost, instead of making a
   * second document (webview round 10, R10-4).
   */
  podCopyId?: string | null;
}

/** The pattern of a copy id (the store's `localId`) as ArtCraft mints it: a UUID, or the tests' ids. */
export const COPY_ID_PATTERN = /^[A-Za-z0-9-]{8,128}$/;

/** A board item as the moodboard stores it; only known fields of known kinds are copied. */
export type BoardItemLike = BoardItemRef & Record<string, unknown>;

/** A canvas node as the moodboard stores it. */
export type CanvasNodeLike = { id: string; kind: string; mediaId?: string | null } & Record<string, unknown>;

/** The freeform canvas of a board (`MoodboardCanvasDocument`). */
export interface CanvasSnapshot {
  nodes: Readonly<Record<string, CanvasNodeLike>>;
  rootOrder: readonly string[];
  viewport?: unknown;
  canvasSize?: unknown;
  gridSpacing?: unknown;
  snapEnabled?: unknown;
}

/** Where a picture or video on the board stands on the pod. Never a hosted token or URL. */
export type PodMediaRef =
  | { asset: string }
  | { status: 'pending' | 'failed' | 'not-queued' }
  | { status: 'not-copied'; reason: BoardItemNotCopied };

export type BoardContentResult =
  | {
      ok: true;
      /** The JSON object text the store writes. */
      json: string;
      name: string;
      /** Pod IRIs of the saved items (grid first, then canvas), each once, each under the storage root. */
      hasPart: string[];
      /** SHA-256 (hex) over the JSON, the name and the members: equal hashes need no write. */
      hash: string;
      /**
       * The hash as builds before `viewport` became view-only state computed it (it counted the
       * viewport). A record that holds it is brought to `hash` with no pod request (`isLastSaved`).
       */
      legacyHash: string;
    }
  | { ok: false; reason: 'hosted-url' };

const MEDIA_BUCKET = 'vocodes-public';
const SITE_DOMAINS = ['storyteller.ai', 'fakeyou.com', 'getartcraft.com', 'artcraft.ai'];
export const HOSTED_MEDIA_HOSTS: readonly string[] = [
  ...SITE_DOMAINS.flatMap((domain) => ['cdn', 'media', 'api', 'upload', 'storage'].map((service) => `${service}.${domain}`)),
  'studio.storyteller.ai', 'cdn-2.fakeyou.com', 'frontend-cdn.fakeyou.com', `${MEDIA_BUCKET}.storage.googleapis.com`,
];
export const HOSTED_MEDIA_PREFIXES: readonly string[] = [`storage.googleapis.com/${MEDIA_BUCKET}`];
const WEBSITE_PREFIXES = new Set(['', 'www.', 'app.', 'desktop.']);

// Consume the authority, but only look ahead at its path. A second address embedded in
// the first one's path or query must still be examined in its own right.
const URL_CANDIDATES = /((?:(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:)?\/{2,}[^/\s<>"'`()[\]{},?#]+|(?<![a-z0-9./-])(?:[a-z0-9-]+\.)+[a-z0-9-]+\.*(?=[:/?#]))(?=([^\s<>"'`()[\]{},?#]*))/gi;

function hostedCandidate(candidate: string): boolean {
  try {
    let address = candidate;
    if (address.startsWith('//')) address = `https:${address}`;
    else if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(address)) address = `https://${address}`;
    const url = new URL(address);
    const host = url.hostname.toLowerCase().replace(/\.+$/, '');
    if (HOSTED_MEDIA_HOSTS.includes(host)) return true;
    const site = SITE_DOMAINS.find((domain) => host === domain || host.endsWith(`.${domain}`));
    if (site) {
      if (host !== 'studio.fakeyou.com' && !WEBSITE_PREFIXES.has(host.slice(0, -site.length))) return true;
      // Website pages pass; the media path, API-shaped paths (`/v1/`, `/v2/`, ...) and the media bucket do not.
      const path = url.pathname.replace(/\/{2,}/g, '/');
      return /^\/(?:media|v\d+)\//i.test(path) || path.toLowerCase().split('/').includes(MEDIA_BUCKET);
    }
    return (host.endsWith('.googleapis.com') || host === 'storage.cloud.google.com')
      && url.pathname.split('/').includes(MEDIA_BUCKET);
  } catch {
    return false;
  }
}

/** Recognise addresses in prose, including pasted JSON and nested percent encoding. */
export function containsHostedMediaUrl(text: string): boolean {
  // A URL parser drops tabs and line breaks anywhere in an address, so an address that wrapped is
  // examined joined up as well (a match only refuses the board).
  const joined = text.replace(/[\t\n\r]/g, '');
  return (joined !== text && hostedIn(joined)) || hostedIn(text);
}

function hostedIn(text: string): boolean {
  let variant = text;
  for (let round = 0; round <= 3; round++) {
    variant = variant.normalize('NFKC').replace(/[。．｡]/g, '.').replace(/\\\//g, '/').replace(/\\/g, '/');
    variant = variant.replace(/\b(https?|wss?|ftp):\/(?!\/)/gi, '$1://');
    for (const [, authority, path] of variant.matchAll(URL_CANDIDATES)) {
      if (hostedCandidate(authority + path)) return true;
    }
    if (round === 3 || !variant.includes('%')) break;
    // Decode independently of stray percent signs elsewhere in the prose.
    const decoded = variant.replace(/(?:%[0-9a-f]{2})+/gi, (bytes) => {
      try {
        return decodeURIComponent(bytes);
      } catch {
        return bytes.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
      }
    });
    if (decoded === variant) break;
    variant = decoded;
  }
  return false;
}

/** True when `iri` lies under `storageRoot` (same origin, path inside the root's path). */
export function isUnderStorageRoot(iri: string, storageRoot: string): boolean {
  try {
    const target = new URL(iri);
    const root = new URL(storageRoot);
    const rootPath = root.pathname.endsWith('/') ? root.pathname : `${root.pathname}/`;
    return target.origin === root.origin && target.pathname.startsWith(rootPath) && !target.pathname.split('/').includes('..');
  } catch {
    return false;
  }
}

const BASE_ITEM_FIELDS = ['id', 'kind', 'sectionId', 'createdAt', 'tags', 'aspect', 'rating'] as const;
const ITEM_FIELDS: Record<string, readonly string[]> = {
  image: [...BASE_ITEM_FIELDS, 'naturalW', 'naturalH', 'caption'],
  video: [...BASE_ITEM_FIELDS, 'naturalW', 'naturalH'],
  text: [...BASE_ITEM_FIELDS, 'text'],
  link: [...BASE_ITEM_FIELDS, 'url', 'title', 'description', 'image'],
  color: [...BASE_ITEM_FIELDS, 'color'],
};
const BASE_NODE_FIELDS = ['id', 'kind', 'parentId', 'x', 'y', 'width', 'height', 'rotation', 'zIndex'] as const;
const NODE_FIELDS: Record<string, readonly string[]> = {
  image: [...BASE_NODE_FIELDS, 'naturalW', 'naturalH'],
  video: [...BASE_NODE_FIELDS, 'naturalW', 'naturalH', 'muted', 'loop', 'autoplay'],
  text: [...BASE_NODE_FIELDS, 'text', 'fontSize', 'color'],
  group: [...BASE_NODE_FIELDS, 'childIds'],
  card: [...BASE_NODE_FIELDS, 'childIds', 'padding', 'backgroundColor'],
};
const MEDIA = new Set(['image', 'video']);

function pick(source: Record<string, unknown>, fields: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of fields) if (source[field] !== undefined) out[field] = source[field];
  return out;
}

/** A board's entries from both sources, as the copier reads them (D4). */
export interface BoardEntries {
  /** Grid items, in board order. */
  grid: readonly BoardItemRef[];
  /** Canvas nodes (every node, including ones inside groups and cards). */
  nodes: readonly BoardItemRef[];
}

/** The grid items of a board, in board order; ids with no item, and items without a kind, are left out. */
export function boardGridEntries<T extends BoardItemRef>(board: { itemOrder: readonly string[]; items: Readonly<Record<string, T>> }): T[] {
  return board.itemOrder.map((id) => board.items[id]).filter((item): item is T => Boolean(item) && typeof item.kind === 'string');
}

/** The nodes of a board's canvas; nodes without a kind are left out. No canvas means no nodes. */
export function canvasEntries<T extends BoardItemRef>(canvas: { nodes: Readonly<Record<string, T>> } | null | undefined): T[] {
  return canvas ? Object.values(canvas.nodes).filter((node) => Boolean(node) && typeof node.kind === 'string') : [];
}

/** Where every picture and video of a board stands, by entry, and the board's counts over both sources. */
export interface BoardMediaPartition {
  /** The pod reference written for each grid image or video, by grid item id. */
  grid: Map<string, PodMediaRef>;
  /** The pod reference written for each canvas image or video node, by node id. */
  nodes: Map<string, PodMediaRef>;
  /**
   * Counts over the board's distinct pictures and videos, grid first, then canvas: entries with the
   * same hosted token are one picture (a picture on the grid and on the canvas counts once), and
   * an entry with no token is its own. `members` is the pod copy's member list (`hasPart`). The id
   * lists hold the first entry id of each picture (a grid item or a canvas node id).
   */
  plan: BoardPodPlan;
}

/** The pod reference of one entry: `planBoardPodCopy`'s rule, plus the storage-root check (review 12). */
function mediaRefOf(entry: BoardItemRef, stateOf: (token: string) => ItemState | undefined, storageRoot: string | undefined): PodMediaRef {
  const one = planBoardPodCopy([entry], stateOf);
  const iri = one.members[0];
  if (iri !== undefined) {
    return storageRoot === undefined || isUnderStorageRoot(iri, storageRoot) ? { asset: iri } : { status: 'not-copied', reason: 'unusable-record' };
  }
  const carried = one.carried[0];
  if (carried) return { ...carried.ref };
  if (one.pending.length) return { status: 'pending' };
  if (one.failed.length) return { status: 'failed' };
  if (one.notQueued.length) return { status: 'not-queued' };
  const reason = one.notCopied[0]?.reason;
  return { status: 'not-copied', reason: reason && reason !== 'not-media' ? reason : 'unusable-record' };
}

/**
 * Sorts the pictures and videos of a board's grid and canvas by what its pod copy says about them.
 * The copier writes these references (`buildPodBoardContent`), and the board's pod line counts
 * them, so the two cannot disagree. `storageRoot` is the pod the copy goes to; without it (the
 * copier has not opened the pod yet) no saved address is set aside for lying outside it.
 */
export function partitionBoardMedia(
  entries: BoardEntries,
  stateOf: (token: string) => ItemState | undefined,
  storageRoot?: string,
): BoardMediaPartition {
  const plan: BoardPodPlan = { members: [], pending: [], failed: [], notQueued: [], notCopied: [], carried: [], fromPod: [], mediaTotal: 0, mediaSaved: 0 };
  const seen = new Set<string>();
  const members = new Set<string>();
  const sort = (source: readonly BoardItemRef[], prefix: string): Map<string, PodMediaRef> => {
    const refs = new Map<string, PodMediaRef>();
    for (const entry of source) {
      if (!MEDIA.has(entry.kind)) continue;
      const ref = mediaRefOf(entry, stateOf, storageRoot);
      refs.set(entry.id, ref);
      const token = typeof entry.mediaId === 'string' && entry.mediaId !== '' ? entry.mediaId : undefined;
      // A restored placeholder has no token: its pod asset names the picture instead.
      const podAsset = token === undefined ? readPodMediaRef(entry.podRef) : undefined;
      const key = token !== undefined ? `t:${token}` : podAsset && 'asset' in podAsset ? `a:${podAsset.asset}` : `${prefix}:${entry.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      plan.mediaTotal++;
      const one = planBoardPodCopy([entry], stateOf);
      if (one.carried.length && !('asset' in ref)) {
        plan.carried.push({ id: entry.id, ref });
        continue;
      }
      if ('asset' in ref) {
        if (one.fromPod.length) plan.fromPod.push(entry.id);
        plan.mediaSaved++;
        if (!members.has(ref.asset)) {
          members.add(ref.asset);
          plan.members.push(ref.asset);
        }
      } else if (ref.status === 'pending') plan.pending.push(entry.id);
      else if (ref.status === 'failed') plan.failed.push(entry.id);
      else if (ref.status === 'not-queued') plan.notQueued.push(entry.id);
      else if (ref.status === 'not-copied') plan.notCopied.push({ id: entry.id, reason: ref.reason });
    }
    return refs;
  };
  const grid = sort(entries.grid, 'g');
  const nodes = sort(entries.nodes, 'n');
  return { grid, nodes, plan };
}

function strings(value: unknown, out: string[]): void {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const v of value) strings(v, out);
  else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) {
    out.push(k);
    strings(v, out);
  }
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function boardMembers(entries: unknown[]): string[] {
  const members = new Set<string>();
  for (const entry of entries) {
    if (isRecord(entry) && isRecord(entry.pod) && typeof entry.pod.asset === 'string') members.add(entry.pod.asset);
  }
  return [...members];
}

/** The board JSON also records the expected name and member IRIs for its pod description. */
export function matchesBoardDescription(content: Record<string, unknown>, description: { name?: string; hasPart?: string[] }): boolean {
  const { board, canvas } = content;
  const nodes = canvas === null ? {} : isRecord(canvas) && canvas.nodes;
  if (!isRecord(board) || board.name !== description.name || !isRecord(board.items) || !isRecord(nodes)) return false;
  const members = boardMembers([...Object.values(board.items), ...Object.values(nodes)]);
  const described = new Set(description.hasPart);
  return members.length === described.size && members.every((iri) => described.has(iri));
}

/**
 * Builds the pod-side board document. Grid items and canvas nodes are sorted by
 * `partitionBoardMedia` (D4: both sources), the rule the board's pod line counts by. A member is kept only when it lies under `storageRoot`
 * (review finding 12); a saved item whose recorded address is elsewhere is written as
 * `unusable-record`. Every string of the candidate document is checked with
 * `containsHostedMediaUrl` (D5): one match refuses the whole board.
 */
export async function buildPodBoardContent(
  board: BoardSnapshot,
  canvas: CanvasSnapshot | null,
  stateOf: (token: string) => ItemState | undefined,
  storageRoot: string,
  copyId?: string,
): Promise<BoardContentResult> {
  const gridEntries = boardGridEntries(board);
  const nodeEntries = canvasEntries(canvas);
  const { grid: gridRefs, nodes: nodeRefs } = partitionBoardMedia({ grid: gridEntries, nodes: nodeEntries }, stateOf, storageRoot);

  const items: Record<string, unknown> = {};
  const itemOrder: string[] = [];
  for (const item of gridEntries) {
    const fields = ITEM_FIELDS[item.kind];
    if (!fields) continue;
    const out = pick(item, fields);
    if (MEDIA.has(item.kind)) {
      out['pod'] = gridRefs.get(item.id);
    }
    items[item.id] = out;
    itemOrder.push(item.id);
  }

  const nodes: Record<string, unknown> = {};
  let podCanvas: Record<string, unknown> | null = null;
  if (canvas) {
    for (const node of nodeEntries) {
      const fields = NODE_FIELDS[node.kind];
      if (!fields) continue;
      const out = pick(node, fields);
      if (MEDIA.has(node.kind)) {
        out['pod'] = nodeRefs.get(node.id);
      }
      nodes[node.id] = out;
    }
    podCanvas = {
      nodes,
      rootOrder: canvas.rootOrder.filter((id) => id in nodes),
      ...(canvas.viewport !== undefined ? { viewport: canvas.viewport } : {}),
      ...(canvas.canvasSize !== undefined ? { canvasSize: canvas.canvasSize } : {}),
      ...(canvas.gridSpacing !== undefined ? { gridSpacing: canvas.gridSpacing } : {}),
      ...(canvas.snapEnabled !== undefined ? { snapEnabled: canvas.snapEnabled } : {}),
    };
  }

  const document = {
    schemaVersion: BOARD_POD_FORMAT,
    // The store's `localId` of this copy: it names the document and grants nothing. A computer
    // that brings the board back pairs with the same document through it (restore design 2.2).
    ...(copyId !== undefined ? { copyId } : {}),
    board: {
      name: board.name,
      sections: board.sections.map((s) => pick(s as Record<string, unknown>, ['id', 'name', 'collapsed'])),
      itemOrder,
      items,
    },
    canvas: podCanvas,
  };
  const all: string[] = [];
  strings(document, all);
  if (all.some(containsHostedMediaUrl)) return { ok: false, reason: 'hosted-url' };
  const hasPart = boardMembers([...itemOrder.map((id) => items[id]), ...Object.values(nodes)]);
  const json = JSON.stringify(document);
  // The hash leaves out view-only state (`VIEW_ONLY_CANVAS_KEYS`): a change of it alone is no reason to write.
  const hashWithout = (keys: readonly string[]) => sha256Hex(JSON.stringify([JSON.stringify(withoutViewOnly(document, keys)), board.name, [...hasPart].sort()]));
  const [hash, legacyHash] = await Promise.all([hashWithout(VIEW_ONLY_CANVAS_KEYS), hashWithout(LEGACY_VIEW_ONLY_CANVAS_KEYS)]);
  return { ok: true, json, name: board.name, hasPart, hash, legacyHash };
}

/** True when a projection is the content whose hash the journal recorded, by this build or one before it. */
export function isLastSaved(content: { hash: string; legacyHash: string }, writtenHash: string | undefined): boolean {
  return writtenHash !== undefined && (writtenHash === content.hash || writtenHash === content.legacyHash);
}

/**
 * Canvas state that belongs to the window, not the board (webview round 10, R10-3): `canvasSize` is
 * the stage's measured size. It is written with the board (the reader accepts it) but never applied
 * when a board is opened (the stage measures itself), and it changes when the window is resized or
 * the board is opened in Grid view, where the stage is not measured. Neither the copier's hash nor
 * the restore's "exactly the pod copy" comparison counts it, so opening or resizing never rewrites
 * the pod copy; the next real edit writes the size of the moment.
 *
 * `viewport` (pan and zoom) is where this window looks at the board: moving it is no edit either, and
 * must not turn a board used on two computers into a conflict. Unlike the size it is applied when a
 * board is opened, so a copy brings back the view it was last written with.
 */
export const VIEW_ONLY_CANVAS_KEYS: readonly string[] = ['canvasSize', 'viewport'];

/** The view-only keys of the builds before `viewport` joined them (`legacyHash`). */
const LEGACY_VIEW_ONLY_CANVAS_KEYS: readonly string[] = ['canvasSize'];

function withoutViewOnly(content: Record<string, unknown>, keys: readonly string[] = VIEW_ONLY_CANVAS_KEYS): Record<string, unknown> {
  const canvas = content['canvas'];
  if (!isRecord(canvas)) return content;
  const kept: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(canvas)) if (!keys.includes(key)) kept[key] = value;
  return { ...content, canvas: kept };
}

/**
 * True when a projection (`buildPodBoardContent`) is exactly what a pod copy holds: the same JSON
 * (key order and view-only state aside), name and members. Then the copier has nothing to write. The pod content is only
 * compared, never followed; content too deep to compare is not the same.
 */
export function sameAsPodCopy(
  projected: { json: string; name: string; hasPart: readonly string[] },
  pod: { content: Record<string, unknown>; description: { name?: string; hasPart?: string[] } },
): boolean {
  let same: boolean;
  try {
    same = canonicalJson(withoutViewOnly(JSON.parse(projected.json))) === canonicalJson(withoutViewOnly(pod.content));
  } catch {
    return false;
  }
  const described = new Set(pod.description.hasPart ?? []);
  return same && projected.name === pod.description.name
    && projected.hasPart.length === described.size && projected.hasPart.every((iri) => described.has(iri));
}

/** SHA-256 (hex) of a JSON text, to tell the board's own last write from a change made elsewhere. */
export function jsonHash(json: string): Promise<string> {
  return sha256Hex(json);
}
