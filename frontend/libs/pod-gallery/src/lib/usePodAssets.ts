import { useCallback, useEffect, useRef, useState } from 'react';
import type { PodGalleryAccess } from './context.js';
import type { PodFolder } from './folder.js';
import { PodLibraryOpenError, type PodLibrary } from './library.js';
import { podAssetDescriptionUrl } from './ref.js';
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

/** After a failed "load more", scrolling does not try again for this long, doubling up to the cap. */
export const RETRY_BACKOFF_MS = 2000;
export const RETRY_BACKOFF_CAP_MS = 30_000;

export interface PodAssets {
  state: PodAssetsState;
  /**
   * Fetches the next page: a no-op while one is loading, at the end, or inside the back-off after
   * a failure. `force` (the person pressed Retry) skips the back-off.
   */
  loadMore(options?: { force?: boolean }): void;
  /** Starts again from the newest item, listing the pod afresh. */
  refresh(): void;
}

/**
 * Lists the pod library page by page for the gallery. It reads only: the source it uses has no
 * other operation. A new mount and a refresh list the pod afresh; later pages and folder changes
 * reuse the container listings the source cached. It starts again when the pod's account changes and when
 * the network comes back after an offline failure. Items are kept in the order the store lists
 * them (newest month first, newest first within a month).
 *
 * `folder` shows one folder instead of the whole library: a year folder lists its month folders
 * (it holds no items of its own), a month folder pages its items. Each folder starts afresh with
 * the same paging, error and back-off behaviour, over the listings already cached (only a mount,
 * a refresh or another account drops them). The library itself lists its year folders as well as
 * every item.
 */
export function usePodAssets(access: PodGalleryAccess, folder: PodFolder | null = null): PodAssets {
  const [state, setState] = useState<PodAssetsState>({ status: 'loading' });
  const [generation, setGeneration] = useState(0);
  const cursorRef = useRef<string | null>(null);
  const busyRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const libraryRef = useRef<PodLibrary | null>(null);
  const failuresRef = useRef(0);
  const notBeforeRef = useRef(0);
  /** The mount, refresh or account the container listings were last dropped for. */
  const listedForRef = useRef<{ access: PodGalleryAccess; generation: number; library: PodLibrary } | null>(null);

  useEffect(() => {
    const abort = new AbortController();
    abortRef.current = abort;
    cursorRef.current = null;
    libraryRef.current = null;
    failuresRef.current = 0;
    notBeforeRef.current = 0;
    busyRef.current = true;
    setState({ status: 'loading' });
    void (async () => {
      try {
        const library = await access.open();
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
        setState({
          status: 'ready',
          library,
          items: first.value.items,
          hasMore: first.value.next !== null,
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
  }, [access, generation, folder]);

  const folderRef = useRef(folder);
  folderRef.current = folder;
  const loadMore = useCallback((options?: { force?: boolean }) => {
    const cursor = cursorRef.current;
    const abort = abortRef.current;
    const library = libraryRef.current;
    if (busyRef.current || cursor === null || !abort || !library || abort.signal.aborted) return;
    if (!options?.force && Date.now() < notBeforeRef.current) return;
    busyRef.current = true;
    setState((current) => (current.status === 'ready' ? { ...current, loadingMore: true, loadMoreFailed: false, loadMoreError: null } : current));
    void (async () => {
      try {
        const page = await listPage(library, folderRef.current, cursor, abort.signal);
        if (abort.signal.aborted) return;
        if (!page.ok) {
          failuresRef.current += 1;
          notBeforeRef.current = Date.now() + Math.min(RETRY_BACKOFF_CAP_MS, RETRY_BACKOFF_MS * 2 ** (failuresRef.current - 1));
          const error = page.error;
          setState((current) => (current.status === 'ready' ? { ...current, loadingMore: false, loadMoreFailed: true, loadMoreError: error } : current));
          return;
        }
        failuresRef.current = 0;
        cursorRef.current = page.value.next;
        setState((current) =>
          current.status === 'ready'
            ? {
                ...current,
                items: mergeById(current.items, page.value.items),
                hasMore: page.value.next !== null,
                loadingMore: false,
                unreadable: current.unreadable + page.value.unreadable,
              }
            : current,
        );
      } catch {
        if (abort.signal.aborted) return;
        failuresRef.current += 1;
        notBeforeRef.current = Date.now() + Math.min(RETRY_BACKOFF_CAP_MS, RETRY_BACKOFF_MS * 2 ** (failuresRef.current - 1));
        setState((current) => (current.status === 'ready' ? { ...current, loadingMore: false, loadMoreFailed: true, loadMoreError: 'failed' } : current));
      } finally {
        if (abortRef.current === abort) busyRef.current = false;
      }
    })();
  }, []);

  const refresh = useCallback(() => setGeneration((value) => value + 1), []);

  // Back online after an offline failure: try again once, without a click.
  const offline = state.status === 'error' && state.error === 'offline';
  useEffect(() => {
    if (!offline) return;
    window.addEventListener('online', refresh);
    return () => window.removeEventListener('online', refresh);
  }, [offline, refresh]);

  return { state, loadMore, refresh };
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

/** A description that appears on two pages (the listing moved while paging) is shown once. */
function mergeById(existing: readonly PodAsset[], added: readonly PodAsset[]): readonly PodAsset[] {
  const seen = new Set(existing.map((item) => podAssetDescriptionUrl(item.ref)));
  return [...existing, ...added.filter((item) => !seen.has(podAssetDescriptionUrl(item.ref)))];
}
