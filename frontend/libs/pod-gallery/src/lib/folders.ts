import type { MediaItem, Result } from '@jeswr/pod-media-store';
import type { AssetDescription } from '@jeswr/solid-creative-assets';
import { mintPodFolderRef, podFolderRecord, type PodFolder, type PodFolderKind, type PodFolderRef } from './folder.js';
import type { PodAsset, PodListPage, PodSourceErrorKind, PodSourceResult } from './types.js';

/** One member of a container listing, as `@jeswr/storage-client` reports it (only what is read here). */
export interface FolderListingEntry {
  readonly url: string;
  readonly kind: 'container' | 'resource';
  readonly displayName?: string | null;
  readonly contentType: string | null;
  readonly size: number | null;
  readonly modified: Date | null;
}

/**
 * The reading half of a `@jeswr/storage-client` client: container listings only. There is no
 * write method here, and nothing else of the client is used.
 */
export interface ReadOnlyFolderListing {
  readonly protocol: 'solid' | 'lws';
  isWithinStorage(url: string): boolean;
  list(container: string, options?: { cursor?: { url: string }; signal?: AbortSignal }): Promise<{ readonly items: readonly FolderListingEntry[]; readonly next: { url: string } | null }>;
  listAll(container: string, options?: { signal?: AbortSignal }): AsyncIterable<FolderListingEntry>;
}

/** What the folder view needs of the store: the library it resolved and `get`, which checks every item itself. */
export interface FolderStore {
  readonly library: string | null;
  get(descriptionUrl: string, signal?: AbortSignal): Promise<Result<MediaItem<AssetDescription>>>;
}

export interface PodFolderBrowser {
  folders(parent: PodFolderRef | null, signal?: AbortSignal): Promise<PodSourceResult<readonly PodFolder[]>>;
  listFolder(folder: PodFolderRef, options: { cursor?: string | null; limit: number; signal?: AbortSignal }): Promise<PodSourceResult<PodListPage>>;
}

/** The store's own layout (`<library>/<yyyy>/<mm>/`): the only folders it reads items from. */
const YEAR = /^\d{4}$/;
const MONTH = /^(0[1-9]|1[0-2])$/;
/** RDF types a description may be stored as; a listed member of another type is never read. */
const DESCRIPTION_TYPES = new Set(['text/turtle', 'application/ld+json', 'application/n-triples', 'application/n-quads', 'application/trig', 'text/n3', 'application/rdf+xml']);
/** A member with no declared type is read only while it is small enough to be a description (the store's default limit). */
const MAX_UNTYPED_BYTES = 1024 * 1024;
/** Description reads in flight for one page, as the store's own listing does. */
const CONCURRENCY = 4;
/**
 * Listing pages walked by one `listFolder` call. A month that needs more ends the call with a
 * cursor at the next listing page, so a long walk is bounded and a `next` link that loops (LWS,
 * where the storage client rejects only a page that names itself) cannot spin forever.
 */
export const MAX_LISTING_PAGES_PER_CALL = 50;
/** The page sizes the store accepts in its own `list`; anything else is refused without a request. */
const MAX_LIMIT = 200;
/**
 * Cursors kept at once. Only the latest cursor of each folder is kept (a newer one replaces it;
 * a failed page keeps its cursor for the retry), and the oldest folder's goes beyond this.
 */
export const MAX_FOLDER_CURSORS = 32;

interface Position {
  readonly folder: PodFolderRef;
  readonly page: string | null;
  readonly offset: number;
  /** Fully consumed listing pages. The page at a partial offset can still be resumed. */
  readonly visited: ReadonlySet<string>;
}

/**
 * Folders of the pod library, built on what the vendored SDK exports: the store resolves the
 * library and checks each item (`get`), and the storage client lists containers. The store has
 * no listing per folder (it lists the whole library, newest month first), so a month is paged
 * here the way the store pages it: members newest first, descriptions only, `get` for each.
 *
 * Addresses come from listings only, never from a container and a name. A folder is opened only
 * when this browser listed it from the library the store resolved (or from a folder it listed
 * itself), and on Solid only when its address is exactly `<parent>/<yyyy>/` or
 * `<parent>/<mm>/`. Anything else is refused without a request.
 */
export function createPodFolderBrowser(store: FolderStore, listing: ReadOnlyFolderListing, toAsset: (item: MediaItem<AssetDescription>) => PodAsset): PodFolderBrowser {
  const mine = new WeakSet<PodFolderRef>();
  const cursors = new Map<string, Position>();
  const latest = new Map<PodFolderRef, string>();
  let cursorCount = 0;

  /** A fresh cursor key for `position`, replacing the folder's previous one. */
  const handOut = (position: Position): string => {
    const previous = latest.get(position.folder);
    if (previous !== undefined) cursors.delete(previous);
    const key = `folder-${++cursorCount}`;
    cursors.set(key, position);
    latest.delete(position.folder);
    latest.set(position.folder, key);
    while (cursors.size > MAX_FOLDER_CURSORS) {
      const [oldest] = cursors.keys();
      if (oldest === undefined) break;
      const dropped = cursors.get(oldest)!;
      cursors.delete(oldest);
      if (latest.get(dropped.folder) === oldest) latest.delete(dropped.folder);
    }
    return key;
  };

  /** The folder's address, when this browser made it for the library the store has now. */
  const open = (ref: PodFolderRef, kind: PodFolderKind): string | undefined => {
    const record = podFolderRecord(ref);
    if (!record || !mine.has(ref) || record.kind !== kind || record.library !== store.library) return undefined;
    return isInside(record.library, record.url) ? record.url : undefined;
  };

  const isInside = (library: string, url: string): boolean =>
    listing.protocol === 'solid' ? isBelow(library, url) : listing.isWithinStorage(url) && !/[?#]/.test(url);

  async function folders(parent: PodFolderRef | null, signal?: AbortSignal): Promise<PodSourceResult<readonly PodFolder[]>> {
    const library = store.library;
    if (library === null) return parent === null ? { ok: true, value: [] } : { ok: false, error: 'not-found' };
    const parentUrl = parent === null ? library : open(parent, 'year');
    if (parentUrl === undefined) return { ok: false, error: 'not-found' };
    const kind: PodFolderKind = parent === null ? 'year' : 'month';
    const pattern = kind === 'year' ? YEAR : MONTH;
    try {
      const found: { label: string; url: string }[] = [];
      for await (const entry of listing.listAll(parentUrl, signal ? { signal } : {})) {
        if (entry.kind !== 'container') continue;
        const label = labelOf(entry, listing.protocol);
        if (!pattern.test(label)) continue;
        if (listing.protocol === 'solid' ? !isChild(parentUrl, entry.url, `${label}/`) : !isInside(library, entry.url)) continue;
        found.push({ label, url: entry.url });
      }
      // Newest first, as the store lists; two containers with one label (LWS) by address.
      found.sort((a, b) => b.label.localeCompare(a.label) || a.url.localeCompare(b.url));
      return {
        ok: true,
        value: found.map(({ label, url }) => {
          const ref = mintPodFolderRef({ url, kind, library, parent });
          mine.add(ref);
          return { ref, kind, name: kind === 'year' ? label : monthName(label) };
        }),
      };
    } catch (error) {
      return { ok: false, error: kindOf(error) };
    }
  }

  async function listFolder(folder: PodFolderRef, { cursor, limit, signal }: { cursor?: string | null; limit: number; signal?: AbortSignal }): Promise<PodSourceResult<PodListPage>> {
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) return { ok: false, error: 'failed' };
    const url = open(folder, 'month');
    if (url === undefined) return { ok: false, error: 'not-found' };
    let position: Position = { folder, page: null, offset: 0, visited: new Set() };
    if (cursor) {
      const known = cursors.get(cursor);
      // A cursor is a key this browser handed out for this folder, never something to parse.
      if (!known || known.folder !== folder) return { ok: false, error: 'failed' };
      position = known;
    }
    const items: PodAsset[] = [];
    let unreadable = 0;
    let page = position.page;
    let offset = position.offset;
    // Leave the saved position intact so a failed call can retry from the same cursor.
    const visited = new Set(position.visited);
    try {
      for (let pagesRead = 0; pagesRead < MAX_LISTING_PAGES_PER_CALL; pagesRead++) {
        // A folder switch aborts the walk; cached listing pages never throw, so check here.
        if (signal?.aborted) return { ok: false, error: 'failed' };
        if (visited.has(page ?? url)) return { ok: false, error: 'listing-loop' };
        const listed = await listing.list(url, { ...(page === null ? {} : { cursor: { url: page } }), ...(signal ? { signal } : {}) });
        if (signal?.aborted) return { ok: false, error: 'failed' };
        const candidates: FolderListingEntry[] = [];
        for (const entry of listed.items) {
          if (entry.kind !== 'resource') continue; // a folder inside a month: the store reads nothing there
          if (listing.protocol === 'solid' ? !isChild(url, entry.url) : !isInside(store.library ?? url, entry.url)) unreadable++;
          else if (isCandidate(entry)) candidates.push(entry);
        }
        candidates.sort(newestFirst);
        let index = offset;
        while (index < candidates.length && items.length < limit) {
          const chunk = candidates.slice(index, index + Math.min(CONCURRENCY, limit - items.length));
          const loaded = await Promise.all(chunk.map((entry) => store.get(entry.url, signal)));
          if (signal?.aborted) return { ok: false, error: 'failed' };
          for (const result of loaded) {
            index++;
            if (result.ok) items.push(toAsset(result.value));
            // Only a transport failure fails the page, as in the store's own listing: a refused
            // description (403, another app's or a shared copy) is skipped and counted like any other
            // unreadable one. A session that ended is still reported, through the session's fetch.
            else if (result.error.kind === 'offline') return { ok: false, error: 'offline' };
            // A description still being written (an upload in progress) is skipped without being
            // counted, as the store's listing skips it: it is not unreadable, only not there yet.
            else if (result.error.reason === 'description-pending') continue;
            else unreadable++; // refused, not this app's, unreadable, or outside the library: counted, never shown
          }
        }
        if (index < candidates.length) {
          offset = index;
          break;
        }
        visited.add(page ?? url);
        page = listed.next?.url ?? null;
        if (page === null) return { ok: true, value: { items, next: null, unreadable } };
        offset = 0;
        if (items.length >= limit) break;
      }
      if (signal?.aborted) return { ok: false, error: 'failed' };
      return { ok: true, value: { items, next: handOut({ folder, page, offset, visited }), unreadable } };
    } catch (error) {
      return { ok: false, error: kindOf(error) };
    }
  }

  return { folders, listFolder };
}

const modifiedAt = (entry: FolderListingEntry) => entry.modified?.getTime() ?? 0;
const newestFirst = (a: FolderListingEntry, b: FolderListingEntry) => modifiedAt(b) - modifiedAt(a) || a.url.localeCompare(b.url);

function isCandidate(entry: FolderListingEntry): boolean {
  if (entry.kind !== 'resource') return false;
  if (entry.contentType === null) return (entry.size ?? 0) <= MAX_UNTYPED_BYTES;
  return DESCRIPTION_TYPES.has(entry.contentType.split(';')[0]!.trim().toLowerCase());
}

/**
 * A folder's name as the store reads it: on Solid the address's last segment (a `dct:title` the
 * listing carries is ignored, as the store ignores it), on LWS, where addresses are opaque, the
 * listing's display name.
 */
function labelOf(entry: FolderListingEntry, protocol: ReadOnlyFolderListing['protocol']): string {
  if (protocol === 'lws' && entry.displayName) return entry.displayName;
  const segment = entry.url.replace(/\/$/, '').split('/').pop() ?? '';
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function monthName(label: string): string {
  return new Date(Date.UTC(2000, Number(label) - 1, 1)).toLocaleString('en-US', { month: 'long', timeZone: 'UTC' });
}

/**
 * A plain address strictly below `base` (Solid paths): same origin, no credentials, query or
 * fragment, written exactly as the URL parser would write it (so no dot segments, no
 * backslashes), no encoded delimiters, and no dot-named or empty segment below the base.
 */
function isBelow(base: string, url: string): boolean {
  let parsedBase: URL;
  let parsed: URL;
  try {
    parsedBase = new URL(base);
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.href !== url || parsed.origin !== parsedBase.origin || parsed.username || parsed.password || parsed.search || parsed.hash || url.includes('?') || url.includes('#')) return false;
  if (!parsedBase.pathname.endsWith('/') || !parsed.pathname.startsWith(parsedBase.pathname)) return false;
  const rest = parsed.pathname.slice(parsedBase.pathname.length);
  if (rest === '' || /%(2e|2f|5c|[01][0-9a-f]|7f)/i.test(rest)) return false;
  return rest.split('/').every((segment, index, all) => (index === all.length - 1 ? segment === '' || !segment.startsWith('.') : segment !== '' && !segment.startsWith('.')));
}

/** A direct child of `parent` (Solid): below it with one segment, and exactly `name` when given. */
function isChild(parent: string, url: string, name?: string): boolean {
  if (!isBelow(parent, url)) return false;
  const rest = new URL(url).pathname.slice(new URL(parent).pathname.length);
  return name === undefined ? !rest.includes('/') : rest === name;
}

function kindOf(error: unknown): PodSourceErrorKind {
  const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
  if (code === 'network') return 'offline';
  if (code === 'unauthenticated') return 'sign-in';
  if (code === 'forbidden') return 'forbidden';
  if (code === 'not-found') return 'not-found';
  return 'failed';
}
