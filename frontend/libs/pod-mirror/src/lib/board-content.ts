// AUTHORED-BY Claude Opus 5.5
import { type BoardItemNotCopied, type BoardItemRef, planBoardPodCopy } from './boards.js';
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
}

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
    }
  | { ok: false; reason: 'hosted-url' };

const MEDIA_BUCKET = 'vocodes-public';
const SERVICE_DOMAINS = ['storyteller.ai', 'fakeyou.com'];
const SITE_DOMAINS = [...SERVICE_DOMAINS, 'getartcraft.com', 'artcraft.ai'];
export const HOSTED_MEDIA_HOSTS: readonly string[] = [
  ...SITE_DOMAINS.flatMap((domain) => ['cdn', 'media', 'api', 'upload', 'storage'].map((service) => `${service}.${domain}`)),
  'cdn-2.fakeyou.com', 'frontend-cdn.fakeyou.com', `${MEDIA_BUCKET}.storage.googleapis.com`,
];
export const HOSTED_MEDIA_PREFIXES: readonly string[] = [`storage.googleapis.com/${MEDIA_BUCKET}`];
const WEBSITE_PREFIXES = new Set(['', 'www.', 'app.', 'desktop.', 'studio.']);
const MEDIA_SERVICE = /(?:^|\.)(?:cdn[a-z0-9-]*|[a-z0-9-]*-cdn|storage)\./;

// Consume the authority, but only look ahead at its path. A second address embedded in
// the first one's path or query must still be examined in its own right.
const URL_CANDIDATES = /((?:(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:)?\/{2,}[^/\s<>"'`()[\]{},?#]+|(?<![a-z0-9./-])(?:[a-z0-9-]+\.)+[a-z0-9-]+\.?(?=[:/?#]))(?=([^\s<>"'`()[\]{},?#]*))/gi;

function hostedCandidate(candidate: string): boolean {
  try {
    let address = candidate;
    if (address.startsWith('//')) address = `https:${address}`;
    else if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(address)) address = `https://${address}`;
    const url = new URL(address);
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    if (HOSTED_MEDIA_HOSTS.includes(host)) return true;
    const site = SITE_DOMAINS.find((domain) => host === domain || host.endsWith(`.${domain}`));
    if (site) {
      if (SERVICE_DOMAINS.includes(site) && !WEBSITE_PREFIXES.has(host.slice(0, -site.length))) return true;
      // The app shares /media/<token>. An m_ segment elsewhere can be an ordinary website slug.
      return MEDIA_SERVICE.test(host) || /^\/media\//i.test(url.pathname.replace(/\/{2,}/g, '/'));
    }
    return (host.endsWith('.googleapis.com') || host === 'storage.cloud.google.com')
      && url.pathname.split('/').includes(MEDIA_BUCKET);
  } catch {
    return false;
  }
}

/** Recognise addresses in prose, including pasted JSON and nested percent encoding. */
export function containsHostedMediaUrl(text: string): boolean {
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

/** The pod reference of every media entry, by entry id, from one plan. */
function refsOf(plan: ReturnType<typeof planBoardPodCopy>, entries: readonly BoardItemRef[], stateOf: (token: string) => ItemState | undefined, storageRoot: string): Map<string, PodMediaRef> {
  const refs = new Map<string, PodMediaRef>();
  for (const id of plan.pending) refs.set(id, { status: 'pending' });
  for (const id of plan.failed) refs.set(id, { status: 'failed' });
  for (const id of plan.notQueued) refs.set(id, { status: 'not-queued' });
  for (const { id, reason } of plan.notCopied) if (reason !== 'not-media') refs.set(id, { status: 'not-copied', reason });
  // Saved entries: the plan gives members, not ids, so plan each saved entry on its own.
  for (const entry of entries) {
    if (!MEDIA.has(entry.kind) || refs.has(entry.id)) continue;
    const one = planBoardPodCopy([entry], stateOf);
    const iri = one.members[0];
    if (iri !== undefined && isUnderStorageRoot(iri, storageRoot)) refs.set(entry.id, { asset: iri });
    else refs.set(entry.id, { status: 'not-copied', reason: 'unusable-record' });
  }
  return refs;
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
 * Builds the pod-side board document. Grid items and canvas nodes are sorted by the same rule as
 * `planBoardPodCopy` (D4: both sources). A member is kept only when it lies under `storageRoot`
 * (review finding 12); a saved item whose recorded address is elsewhere is written as
 * `unusable-record`. Every string of the candidate document is checked with
 * `containsHostedMediaUrl` (D5): one match refuses the whole board.
 */
export async function buildPodBoardContent(
  board: BoardSnapshot,
  canvas: CanvasSnapshot | null,
  stateOf: (token: string) => ItemState | undefined,
  storageRoot: string,
): Promise<BoardContentResult> {
  const gridEntries = board.itemOrder.map((id) => board.items[id]).filter((item): item is BoardItemLike => Boolean(item) && typeof item.kind === 'string');
  const nodeEntries = canvas ? Object.values(canvas.nodes).filter((node) => Boolean(node) && typeof node.kind === 'string') : [];
  const gridPlan = planBoardPodCopy(gridEntries, stateOf);
  const nodePlan = planBoardPodCopy(nodeEntries, stateOf);
  const gridRefs = refsOf(gridPlan, gridEntries, stateOf, storageRoot);
  const nodeRefs = refsOf(nodePlan, nodeEntries, stateOf, storageRoot);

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
  const hash = await sha256Hex(JSON.stringify([json, board.name, [...hasPart].sort()]));
  return { ok: true, json, name: board.name, hasPart, hash };
}

/** SHA-256 (hex) of a JSON text, to tell the board's own last write from a change made elsewhere. */
export function jsonHash(json: string): Promise<string> {
  return sha256Hex(json);
}
