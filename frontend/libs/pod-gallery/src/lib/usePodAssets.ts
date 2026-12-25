import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PodGalleryAccess } from './context.js';
import { type PodFolder, podFolderRecord } from './folder.js';
import { PodLibraryOpenError, type PodLibrary } from './library.js';
import { mintPodAssetRef, podAssetDescriptionUrl } from './ref.js';
import type { PodAsset, PodSourceErrorKind } from './types.js';

export type PodAssetsErrorKind = PodSourceErrorKind | 'not-connected' | 'code-unavailable';

export type PodAssetsState =
  | { status: 'loading' }
  | { status: 'error'; error: PodAssetsErrorKind }
  | {
      status: 'ready';
      library: PodLibrary;
      items: readonly PodAsset[];
      hasMore: boolean;
      /** A continuation hit a listing loop or offered another cursor with only duplicate items. */
      pagingStopped: 'listing-loop' | 'duplicates' | null;
      loadingMore: boolean;
      /** The last "load more" failed; the items already shown stay. */
      loadMoreFailed: boolean;
      /** Why it failed: `sign-in` when the session has ended, so it is never shown as "offline". */
      loadMoreError: PodAssetsErrorKind | null;
      /** Descriptions in the library that cannot be shown (other apps' documents, unreadable ones). */
      unreadable: number;
      /** The folders inside the one shown (years in the library, months in a year), newest first. */
      folders: readonly PodFolder[];
    };

const LOADING: PodAssetsState = Object.freeze({ status: 'loading' });

/** After a failed "load more", scrolling does not try again for this long, doubling up to the cap. */
export const RETRY_BACKOFF_MS = 2000;
export const RETRY_BACKOFF_CAP_MS = 30_000;

/** A list that could not be read is asked for again by itself after this long, doubling up to the cap. */
export const LIST_RETRY_MS = 5000;
export const LIST_RETRY_CAP_MS = 60_000;

export interface PodAssets {
  state: PodAssetsState;
  /**
   * Fetches the next page: a no-op while one is loading, at the end, or inside the back-off after
   * a failure. `force` (the person pressed Retry) skips the back-off.
   */
  loadMore(options?: { force?: boolean }): void;
  /** Starts again from the newest item, listing the pod afresh. */
  refresh(): void;
  /**
   * Whether an item that was just saved at this address belongs in what is shown and is not there yet.
   * In a year it is about the months: true when none of those listed holds it.
   */
  lacks(descriptionUrl: string): boolean;
  /** Reads just-saved items, one request each, and puts them into the list. False when one could not be read. */
  add(descriptionUrls: readonly string[]): Promise<boolean>;
  /** Takes an item that was deleted from the pod out of the list; the pod is listed afresh at the next refresh. */
  remove(asset: PodAsset): void;
}

/**
 * Lists the pod library page by page for the gallery. It reads only: the source it uses has no
 * other operation. A new mount and a refresh list the pod afresh; later pages and folder changes
 * reuse the container listings the source cached. It starts again when the pod's account changes. While
 * the pod does not answer it tries again by itself, more and more slowly, and at once when the network
 * comes back; the failure stays on screen until an attempt succeeds. Items are kept in the order the store lists
 * them (newest month first, newest first within a month).
 *
 * `folder` shows one folder instead of the whole library: a year folder lists its month folders
 * (it holds no items of its own), a month folder pages its items. Each folder starts afresh with
 * the same paging, error and back-off behaviour, over the listings already cached (only a mount,
 * a refresh or another account drops them). The library itself lists its year folders as well as
 * every item.
 */
export function usePodAssets(access: PodGalleryAccess, folder: PodFolder | null = null): PodAssets {
  // The state is tagged with the folder it was loaded for: after a switch, until the new folder's
  // run settles, the hook answers "loading" rather than the old folder's items under the new path.
  const [tagged, setTagged] = useState<{ folder: PodFolder | null; value: PodAssetsState }>({ folder, value: LOADING });
  const setState = useCallback((value: PodAssetsState) => setTagged({ folder, value }), [folder]);
  const updateReady = useCallback(
    (change: (current: Extract<PodAssetsState, { status: 'ready' }>) => PodAssetsState) =>
      setTagged((current) => (current.value.status === 'ready' ? { ...current, value: change(current.value) } : current)),
    [],
  );
  const [generation, setGeneration] = useState(0);
  const cursorRef = useRef<string | null>(null);
  const seenRef = useRef(new Set<string>());
  const busyRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const libraryRef = useRef<PodLibrary | null>(null);
  /** The folder the cursor belongs to: "load more" pages it, never a folder switched to since. */
  const loadedFolderRef = useRef<PodFolder | null>(null);
  const failuresRef = useRef(0);
  const notBeforeRef = useRef(0);
  /** Attempts the list made by itself since it was last asked for, and whether the next run is one of them. */
  const retriesRef = useRef(0);
  const quietRef = useRef(false);
  /** The mount, refresh or account the container listings were last dropped for. */
  const listedForRef = useRef<{ access: PodGalleryAccess; generation: number; library: PodLibrary } | null>(null);

  useEffect(() => {
    const abort = new AbortController();
    abortRef.current = abort;
    cursorRef.current = null;
    seenRef.current.clear();
    libraryRef.current = null;
    loadedFolderRef.current = null;
    failuresRef.current = 0;
    notBeforeRef.current = 0;
    busyRef.current = true;
    // An attempt nobody asked for leaves what is on screen, and the focus in it, alone until it succeeds.
    if (quietRef.current) quietRef.current = false;
    else {
      retriesRef.current = 0;
      setState(LOADING);
    }
    void (async () => {
      try {
        const library = await access.open();
        if (abort.signal.aborted) return;
        library.resetSessionProblem?.();
        // A mount, a refresh or another account lists the pod afresh. Moving between folders keeps
        // the cached listings, so a folder the library page already listed costs no listing request.
        const last = listedForRef.current;
        if (!last || last.access !== access || last.generation !== generation || last.library !== library) {
          library.invalidateListing?.();
          listedForRef.current = { access, generation, library };
        }
        const first = await listPage(library, folder, null, abort.signal);
        if (abort.signal.aborted) return;
        if (!first.ok) return setState({ status: 'error', error: first.error });
        // After the first page: the store has found the library by then, and the library's listing is cached.
        const inner = await listFolders(library, folder, abort.signal);
        if (abort.signal.aborted) return;
        if (!inner.ok) return setState({ status: 'error', error: inner.error });
        cursorRef.current = first.value.next;
        libraryRef.current = library;
        loadedFolderRef.current = folder;
        setState({
          status: 'ready',
          library,
          items: newItems(first.value.items, seenRef.current),
          hasMore: first.value.next !== null,
          pagingStopped: null,
          loadingMore: false,
          loadMoreFailed: false,
          loadMoreError: null,
          unreadable: first.value.unreadable,
          folders: inner.value,
        });
      } catch (error) {
        if (abort.signal.aborted) return;
        setState({ status: 'error', error: error instanceof PodLibraryOpenError ? error.kind : 'failed' });
      } finally {
        // A run that was replaced must not clear the flag of the run that replaced it.
        if (abortRef.current === abort) busyRef.current = false;
      }
    })();
    return () => abort.abort();
  }, [access, generation, folder, setState]);
  const loadMore = useCallback((options?: { force?: boolean }) => {
    const cursor = cursorRef.current;
    const abort = abortRef.current;
    const library = libraryRef.current;
    if (busyRef.current || cursor === null || !abort || !library || abort.signal.aborted) return;
    if (!options?.force && Date.now() < notBeforeRef.current) return;
    busyRef.current = true;
    updateReady((current) => ({ ...current, loadingMore: true, loadMoreFailed: false, loadMoreError: null }));
    void (async () => {
      try {
        const page = await listPage(library, loadedFolderRef.current, cursor, abort.signal);
        if (abort.signal.aborted) return;
        if (!page.ok) {
          if (page.error === 'listing-loop') {
            cursorRef.current = null;
            updateReady((current) => ({ ...current, hasMore: false, pagingStopped: 'listing-loop', loadingMore: false }));
            return;
          }
          failuresRef.current += 1;
          notBeforeRef.current = Date.now() + Math.min(RETRY_BACKOFF_CAP_MS, RETRY_BACKOFF_MS * 2 ** (failuresRef.current - 1));
          const error = page.error;
          updateReady((current) => ({ ...current, loadingMore: false, loadMoreFailed: true, loadMoreError: error }));
          return;
        }
        failuresRef.current = 0;
        const added = newItems(page.value.items, seenRef.current);
        // A month can reach its per-call listing cap without finding any items; its cursor still advances.
        const pagingStopped = page.value.items.length > 0 && added.length === 0 && page.value.next !== null ? 'duplicates' : null;
        const next = pagingStopped ? null : page.value.next;
        cursorRef.current = next;
        updateReady((current) => ({
          ...current,
          items: [...current.items, ...added],
          hasMore: next !== null,
          pagingStopped,
          loadingMore: false,
          unreadable: current.unreadable + page.value.unreadable,
        }));
      } catch {
        if (abort.signal.aborted) return;
        failuresRef.current += 1;
        notBeforeRef.current = Date.now() + Math.min(RETRY_BACKOFF_CAP_MS, RETRY_BACKOFF_MS * 2 ** (failuresRef.current - 1));
        updateReady((current) => ({ ...current, loadingMore: false, loadMoreFailed: true, loadMoreError: 'failed' }));
      } finally {
        if (abortRef.current === abort) busyRef.current = false;
      }
    })();
  }, [updateReady]);

  const remove = useCallback(
    (asset: PodAsset) => {
      const id = podAssetDescriptionUrl(asset.ref);
      // `seen` keeps it, so a later page read from a listing cached before the deletion does not bring it back.
      libraryRef.current?.invalidateListing?.();
      updateReady((current) => ({ ...current, items: current.items.filter((item) => podAssetDescriptionUrl(item.ref) !== id) }));
    },
    [updateReady],
  );
  const refresh = useCallback(() => setGeneration((value) => value + 1), []);
  const listed = tagged.folder === folder && tagged.value.status === 'ready' ? tagged.value.folders : null;
  const lacks = useCallback(
    (descriptionUrl: string) => {
      if (listed === null) return false;
      if (folder?.kind !== 'year' && seenRef.current.has(descriptionUrl)) return false;
      if (folder !== null && !isUnder(folder, descriptionUrl)) return false;
      return folder?.kind !== 'year' || !listed.some((inner) => isUnder(inner, descriptionUrl));
    },
    [listed, folder],
  );
  const add = useCallback(
    async (descriptionUrls: readonly string[]) => {
      const library = libraryRef.current;
      const abort = abortRef.current;
      const shown = loadedFolderRef.current;
      if (!library || !abort || abort.signal.aborted) return false;
      const wanted = [...new Set(descriptionUrls)].filter(lacks);
      if (wanted.length === 0) return true;
      try {
        library.invalidateListing?.();
        const read = shown?.kind === 'year' ? [] : await Promise.all(wanted.map((url) => library.source.get(mintPodAssetRef(url), abort.signal)));
        // The first item of a year or a month brings its folder.
        const unfiled = shown?.kind !== 'month' && wanted.some((url) => !listed?.some((inner) => isUnder(inner, url)));
        const folders = unfiled ? await listFolders(library, shown, abort.signal) : null;
        if (abort.signal.aborted) return false;
        const added = newItems(read.flatMap((one) => (one.ok ? [one.value] : [])), seenRef.current);
        updateReady((current) => ({ ...current, items: [...added, ...current.items], ...(folders?.ok ? { folders: folders.value } : {}) }));
        return read.every((one) => one.ok) && folders?.ok !== false;
      } catch {
        return false;
      }
    },
    [lacks, listed, updateReady],
  );
  const loaded = tagged.folder === folder ? tagged.value : LOADING;
  const state = useMemo(() => (folder === null ? withoutEmptyFolders(loaded) : loaded), [loaded, folder]);

  // No answer from the pod: ask again without a click. Each failed attempt sets a new state, so this runs again.
  useEffect(() => {
    if (state.status !== 'error' || (state.error !== 'offline' && state.error !== 'failed')) return;
    const again = () => {
      quietRef.current = true;
      setGeneration((value) => value + 1);
    };
    const timer = setTimeout(() => {
      // Without a network the attempt cannot help; the event below makes it.
      if (navigator.onLine === false) return;
      retriesRef.current += 1;
      again();
    }, Math.min(LIST_RETRY_CAP_MS, LIST_RETRY_MS * 2 ** retriesRef.current));
    window.addEventListener('online', again);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('online', again);
    };
  }, [state]);

  return { state, loadMore, refresh, lacks, add, remove };
}

type PageResult = Awaited<ReturnType<PodLibrary['source']['list']>>;
type FoldersResult = { ok: true; value: readonly PodFolder[] } | { ok: false; error: PodSourceErrorKind };

/** A page of the library, or of a month folder; a year folder has no items of its own. */
function listPage(library: PodLibrary, folder: PodFolder | null, cursor: string | null, signal: AbortSignal): Promise<PageResult> {
  if (folder === null) return library.source.list({ cursor, signal });
  if (folder.kind === 'year') return Promise.resolve({ ok: true, value: { items: [], next: null, unreadable: 0 } });
  if (!library.source.listFolder) return Promise.resolve({ ok: false, error: 'failed' });
  return library.source.listFolder(folder.ref, { cursor, signal });
}

/** The folders inside the one shown: none for a month, none from a source without folders. */
async function listFolders(library: PodLibrary, folder: PodFolder | null, signal: AbortSignal): Promise<FoldersResult> {
  if (folder?.kind === 'month' || !library.source.folders) return { ok: true, value: [] };
  return library.source.folders(folder?.ref ?? null, signal);
}

/** Whether the address lies in the folder. Only an address the folder listing recorded says so. */
function isUnder(folder: PodFolder, descriptionUrl: string): boolean {
  const url = podFolderRecord(folder.ref)?.url;
  return url !== undefined && descriptionUrl.startsWith(url);
}

/** A description that appears on two pages (the listing moved while paging) is shown once. */
function newItems(items: readonly PodAsset[], seen: Set<string>): readonly PodAsset[] {
  return items.filter((item) => {
    const id = podAssetDescriptionUrl(item.ref);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

/**
 * Once every item is listed, a year with none of them has nothing to open (its last picture was deleted,
 * for example) and is left out. Kept when something in the library could not be read, and whenever the
 * addresses do not match up: a folder that holds something is never hidden.
 */
function withoutEmptyFolders(state: PodAssetsState): PodAssetsState {
  if (state.status !== 'ready' || state.hasMore || state.pagingStopped || state.unreadable > 0 || state.folders.length === 0) return state;
  const folders = state.folders.map((folder) => ({ folder, url: podFolderRecord(folder.ref)?.url }));
  const used = new Set<string>();
  for (const item of state.items) {
    const holder = folders.find(({ url }) => url !== undefined && podAssetDescriptionUrl(item.ref).startsWith(url));
    if (!holder?.url) return state;
    used.add(holder.url);
  }
  const left = folders.filter(({ url }) => url === undefined || used.has(url));
  return left.length === folders.length ? state : { ...state, folders: left.map(({ folder }) => folder) };
}
