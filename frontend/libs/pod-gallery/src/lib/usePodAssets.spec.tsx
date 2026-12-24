// @vitest-environment jsdom
import { act, cleanup, render, renderHook, screen, waitFor } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PodGalleryAccess } from './context.js';
import { mintPodFolderRef, type PodFolder, type PodFolderRef } from './folder.js';
import { PodLibraryOpenError } from './library.js';
import type { PodAsset } from './types.js';
import { podAssetDescriptionUrl } from './ref.js';
import { asset, fakeLibrary, fakeSource, page } from './testing.js';
import { LIST_RETRY_MS, RETRY_BACKOFF_MS, usePodAssets, type PodAssets } from './usePodAssets.js';

afterEach(cleanup);

function harness(access: PodGalleryAccess) {
  const latest: { current: PodAssets | null } = { current: null };
  function Probe() {
    latest.current = usePodAssets(access);
    return <p data-testid="status">{latest.current.state.status}</p>;
  }
  render(<Probe />);
  return latest as { current: PodAssets };
}

function accessFor(library: ReturnType<typeof fakeLibrary>): PodGalleryAccess & { open: ReturnType<typeof vi.fn> } {
  return { sessionKey: 'https://alice.example/profile/card#me', open: vi.fn(async () => library) };
}

describe('listing the pod library', () => {
  it('shows loading, then the first page in the order listed', async () => {
    const library = fakeLibrary(fakeSource([page([asset(2), asset(1)], 'c2')]));
    const view = harness(accessFor(library));
    expect(screen.getByTestId('status').textContent).toBe('loading');
    await waitFor(() => expect(view.current.state.status).toBe('ready'));
    const state = view.current.state;
    if (state.status !== 'ready') throw new Error('not ready');
    expect(state.items.map((item) => item.name)).toEqual(['Item 2', 'Item 1']);
    expect(state.hasMore).toBe(true);
  });

  it('pages on request, shows an item that appears twice once, and stops at the end', async () => {
    const source = fakeSource([page([asset(2), asset(1)], 'c2'), page([asset(1), asset(0)], null, 2)]);
    const view = harness(accessFor(fakeLibrary(source)));
    await waitFor(() => expect(view.current.state.status).toBe('ready'));
    act(() => view.current.loadMore());
    await waitFor(() => {
      const state = view.current.state;
      expect(state.status === 'ready' && state.items.length).toBe(3);
    });
    const state = view.current.state;
    if (state.status !== 'ready') throw new Error('not ready');
    expect(state.items.map((item) => podAssetDescriptionUrl(item.ref).slice(-2))).toEqual(['d2', 'd1', 'd0']);
    expect(state.hasMore).toBe(false);
    expect(state.unreadable).toBe(2);
    expect(source.list.mock.calls[1]?.[0]).toMatchObject({ cursor: 'c2' });
    act(() => view.current.loadMore());
    expect(source.list).toHaveBeenCalledTimes(2);
  });

  it('keeps what is shown when a later page fails, and can try again', async () => {
    const source = fakeSource([page([asset(1)], 'c2'), { ok: false, error: 'offline' }, page([asset(0)])]);
    const view = harness(accessFor(fakeLibrary(source)));
    await waitFor(() => expect(view.current.state.status).toBe('ready'));
    act(() => view.current.loadMore());
    await waitFor(() => expect(view.current.state.status === 'ready' && view.current.state.loadMoreFailed).toBe(true));
    expect(view.current.state.status === 'ready' && view.current.state.items.length).toBe(1);
    act(() => view.current.loadMore({ force: true }));
    await waitFor(() => expect(view.current.state.status === 'ready' && view.current.state.items.length).toBe(2));
  });

  it('stops paging when a continuation contains only duplicate descriptions and offers another cursor', async () => {
    const source = fakeSource([page([asset(1)], 'c2'), page([asset(1)], 'c3', 2)]);
    const view = harness(accessFor(fakeLibrary(source)));
    await waitFor(() => expect(view.current.state.status).toBe('ready'));
    act(() => view.current.loadMore());
    await waitFor(() => expect(view.current.state).toMatchObject({ hasMore: false, unreadable: 2, items: [{ name: 'Item 1' }] }));
    act(() => view.current.loadMore({ force: true }));
    expect(source.list).toHaveBeenCalledTimes(2);
  });

  it('keeps a cursor from an empty continuation and loads the items beyond it', async () => {
    const source = fakeSource([page([asset(1)], 'c2'), page([], 'c3', 2), page([asset(0)])]);
    const view = harness(accessFor(fakeLibrary(source)));
    await waitFor(() => expect(view.current.state.status).toBe('ready'));
    act(() => view.current.loadMore());
    await waitFor(() => expect(view.current.state).toMatchObject({ hasMore: true, unreadable: 2, loadingMore: false }));
    act(() => view.current.loadMore());
    await waitFor(() => expect(view.current.state).toMatchObject({ hasMore: false, items: [{ name: 'Item 1' }, { name: 'Item 0' }] }));
    expect(source.list.mock.calls[2]?.[0]).toMatchObject({ cursor: 'c3' });
  });

  it('reads an empty library as ready with nothing in it', async () => {
    const view = harness(accessFor(fakeLibrary(fakeSource([page([])]))));
    await waitFor(() => expect(view.current.state.status).toBe('ready'));
    expect(view.current.state.status === 'ready' && view.current.state.items).toEqual([]);
  });

  it('lists the pod afresh on mount and on refresh, and says so to the library', async () => {
    const library = Object.assign(fakeLibrary(fakeSource([page([asset(1)])])), { invalidateListing: vi.fn() });
    const view = harness(accessFor(library));
    await waitFor(() => expect(view.current.state.status).toBe('ready'));
    expect(library.invalidateListing).toHaveBeenCalledTimes(1);
    act(() => view.current.refresh());
    await waitFor(() => expect(library.invalidateListing).toHaveBeenCalledTimes(2));
  });

  it('keeps the cached listings when the folder changes: only a mount or a refresh drops them', async () => {
    const source = Object.assign(fakeSource([page([asset(1)]), page([asset(1)])]), {
      listFolder: vi.fn(async () => page([asset(2)])),
    });
    const library = Object.assign(fakeLibrary(source), { invalidateListing: vi.fn() });
    const access = accessFor(library);
    const month: PodFolder = { ref: Object.freeze({}) as PodFolder['ref'], kind: 'month', name: 'June' };
    const view = renderHook(({ folder }: { folder: PodFolder | null }) => usePodAssets(access, folder), { initialProps: { folder: null as PodFolder | null } });
    await waitFor(() => expect(view.result.current.state.status).toBe('ready'));
    expect(library.invalidateListing).toHaveBeenCalledTimes(1);
    view.rerender({ folder: month });
    await waitFor(() => expect(source.listFolder).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(view.result.current.state.status).toBe('ready'));
    view.rerender({ folder: null });
    await waitFor(() => expect(source.list).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(view.result.current.state.status).toBe('ready'));
    expect(library.invalidateListing).toHaveBeenCalledTimes(1);
    act(() => view.result.current.refresh());
    await waitFor(() => expect(library.invalidateListing).toHaveBeenCalledTimes(2));
  });

  it("never shows the old folder's items under the new folder, not even for the render before the new one loads", async () => {
    let finish!: (value: ReturnType<typeof page>) => void;
    const monthPage = new Promise<ReturnType<typeof page>>((resolve) => {
      finish = resolve;
    });
    const source = Object.assign(fakeSource([page([asset(1)], 'c2')]), { listFolder: vi.fn((_folder: unknown, _options: unknown) => monthPage) });
    const access = accessFor(fakeLibrary(source));
    const month: PodFolder = { ref: Object.freeze({}) as PodFolder['ref'], kind: 'month', name: 'June' };
    const seen: { folder: PodFolder | null; status: string; items: number }[] = [];
    const view = renderHook(
      ({ folder }: { folder: PodFolder | null }) => {
        const assets = usePodAssets(access, folder);
        seen.push({ folder, status: assets.state.status, items: assets.state.status === 'ready' ? assets.state.items.length : 0 });
        return assets;
      },
      { initialProps: { folder: null as PodFolder | null } },
    );
    await waitFor(() => expect(view.result.current.state.status).toBe('ready'));
    seen.length = 0;
    view.rerender({ folder: month });
    // A load-more request while the first month page is busy has no effect.
    act(() => view.result.current.loadMore({ force: true }));
    expect(seen.filter((entry) => entry.folder === month).map((entry) => entry.status)).not.toContain('ready');
    expect(view.result.current.state.status).toBe('loading');
    await act(async () => finish(page([asset(2), asset(3)])));
    await waitFor(() => expect(view.result.current.state.status === 'ready' && view.result.current.state.items.length).toBe(2));
    expect(seen.filter((entry) => entry.folder === month && entry.status === 'ready').every((entry) => entry.items === 2)).toBe(true);
    expect(source.listFolder).toHaveBeenCalledTimes(1);
    expect(source.listFolder.mock.calls[0]?.[1]).toMatchObject({ cursor: null });
  });

  it('does not retry a failed "load more" on every scroll event: it backs off, then doubles, and a click skips it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const source = fakeSource([page([asset(3)], 'c2'), { ok: false, error: 'offline' }, { ok: false, error: 'offline' }, page([asset(2)], 'c3'), page([asset(1)])]);
      const view = harness(accessFor(fakeLibrary(source)));
      await waitFor(() => expect(view.current.state.status).toBe('ready'));
      const failed = () => view.current.state.status === 'ready' && view.current.state.loadMoreFailed;
      act(() => view.current.loadMore());
      await waitFor(() => expect(failed()).toBe(true));
      expect(source.list).toHaveBeenCalledTimes(2);
      // A burst of scroll events inside the back-off asks nothing.
      for (let i = 0; i < 20; i++) act(() => view.current.loadMore());
      expect(source.list).toHaveBeenCalledTimes(2);
      vi.setSystemTime(Date.now() + RETRY_BACKOFF_MS + 1);
      act(() => view.current.loadMore());
      await waitFor(() => expect(source.list).toHaveBeenCalledTimes(3));
      await waitFor(() => expect(failed()).toBe(true));
      // The second failure doubles the wait.
      vi.setSystemTime(Date.now() + RETRY_BACKOFF_MS + 1);
      act(() => view.current.loadMore());
      expect(source.list).toHaveBeenCalledTimes(3);
      vi.setSystemTime(Date.now() + RETRY_BACKOFF_MS * 2);
      act(() => view.current.loadMore());
      await waitFor(() => expect(source.list).toHaveBeenCalledTimes(4));
      await waitFor(() => expect(view.current.state.status === 'ready' && view.current.state.items.length).toBe(2));
    } finally {
      vi.useRealTimers();
    }
  });

  it('a click on Retry skips the back-off', async () => {
    const source = fakeSource([page([asset(2)], 'c2'), { ok: false, error: 'offline' }, page([asset(1)])]);
    const view = harness(accessFor(fakeLibrary(source)));
    await waitFor(() => expect(view.current.state.status).toBe('ready'));
    act(() => view.current.loadMore());
    await waitFor(() => expect(view.current.state.status === 'ready' && view.current.state.loadMoreFailed).toBe(true));
    act(() => view.current.loadMore({ force: true }));
    await waitFor(() => expect(view.current.state.status === 'ready' && view.current.state.items.length).toBe(2));
  });

  it('asks the library for each page once: a page is one list call', async () => {
    const source = fakeSource([page([asset(2)], 'c2'), page([asset(1)])]);
    const view = harness(accessFor(fakeLibrary(source)));
    await waitFor(() => expect(view.current.state.status).toBe('ready'));
    act(() => view.current.loadMore());
    await waitFor(() => expect(source.list).toHaveBeenCalledTimes(2));
  });

  it('keeps why a "load more" failed: an ended session is not shown as a plain failure', async () => {
    const source = fakeSource([page([asset(2)], 'c2'), { ok: false, error: 'sign-in' }]);
    const view = harness(accessFor(fakeLibrary(source)));
    await waitFor(() => expect(view.current.state.status).toBe('ready'));
    act(() => view.current.loadMore());
    await waitFor(() => expect(view.current.state.status === 'ready' && view.current.state.loadMoreError).toBe('sign-in'));
  });

  it('survives a source that throws while paging', async () => {
    const source = fakeSource([page([asset(2)], 'c2')]);
    const view = harness(accessFor(fakeLibrary(source)));
    await waitFor(() => expect(view.current.state.status).toBe('ready'));
    source.list.mockRejectedValueOnce(new Error('boom'));
    act(() => view.current.loadMore());
    await waitFor(() => expect(view.current.state.status === 'ready' && view.current.state.loadMoreFailed).toBe(true));
    expect(view.current.state.status === 'ready' && view.current.state.loadingMore).toBe(false);
  });

  it('reports a session that has ended as its own state', async () => {
    const source = fakeSource([{ ok: false, error: 'sign-in' }]);
    const view = harness(accessFor(fakeLibrary(source)));
    await waitFor(() => expect(view.current.state).toEqual({ status: 'error', error: 'sign-in' }));
  });

  it('reports a failed first page as a closed error and refreshes on request', async () => {
    const source = fakeSource([{ ok: false, error: 'forbidden' }, page([asset(1)])]);
    const view = harness(accessFor(fakeLibrary(source)));
    await waitFor(() => expect(view.current.state).toEqual({ status: 'error', error: 'forbidden' }));
    act(() => view.current.refresh());
    await waitFor(() => expect(view.current.state.status).toBe('ready'));
  });

  it('reports a pod that could not be opened, without its reason', async () => {
    const access: PodGalleryAccess = { sessionKey: 'k', open: async () => Promise.reject(new PodLibraryOpenError('offline')) };
    const view = harness(access);
    await waitFor(() => expect(view.current.state).toEqual({ status: 'error', error: 'offline' }));
  });

  it('tries again by itself when the network returns after an offline failure', async () => {
    const source = fakeSource([{ ok: false, error: 'offline' }, page([asset(1)])]);
    const view = harness(accessFor(fakeLibrary(source)));
    await waitFor(() => expect(view.current.state).toEqual({ status: 'error', error: 'offline' }));
    act(() => {
      window.dispatchEvent(new Event('online'));
    });
    await waitFor(() => expect(view.current.state.status).toBe('ready'));
  });

  it('keeps trying by itself while the pod does not answer, more and more slowly, without going back to loading', async () => {
    vi.useFakeTimers();
    try {
      const down = { ok: false as const, error: 'offline' as const };
      const source = fakeSource([down, down, down, page([asset(1)])]);
      const view = harness(accessFor(fakeLibrary(source)));
      const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
      await wait(0);
      expect(view.current.state.status).toBe('error');
      await wait(LIST_RETRY_MS);
      expect(source.list).toHaveBeenCalledTimes(2);
      await wait(LIST_RETRY_MS);
      expect(source.list).toHaveBeenCalledTimes(2);
      await wait(LIST_RETRY_MS);
      expect(source.list).toHaveBeenCalledTimes(3);
      expect(view.current.state.status).toBe('error');
      await wait(LIST_RETRY_MS * 4);
      expect(view.current.state.status).toBe('ready');
      await wait(LIST_RETRY_MS * 100);
      expect(source.list).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows what was there while an attempt of its own is under way, and does not repeat what only the person can cure', async () => {
    vi.useFakeTimers();
    try {
      let answer!: (value: ReturnType<typeof page>) => void;
      const source = fakeSource([]);
      source.list.mockResolvedValueOnce({ ok: false, error: 'offline' }).mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
      const view = harness(accessFor(fakeLibrary(source)));
      await act(() => vi.advanceTimersByTimeAsync(0));
      await act(() => vi.advanceTimersByTimeAsync(LIST_RETRY_MS));
      expect(source.list).toHaveBeenCalledTimes(2);
      expect(view.current.state.status).toBe('error');
      await act(async () => answer({ ok: false, error: 'sign-in' }));
      expect(view.current.state).toEqual({ status: 'error', error: 'sign-in' });
      await act(() => vi.advanceTimersByTimeAsync(LIST_RETRY_MS * 100));
      expect(source.list).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves out a year with nothing in it once everything is listed, and only then', async () => {
    const year = (name: string): PodFolder => ({ ref: mintPodFolderRef({ url: `https://pod.example/lib/${name}/`, kind: 'year', library: 'https://pod.example/lib/', parent: null }), kind: 'year', name });
    const years = [year('2026'), year('2025')];
    const source = Object.assign(fakeSource([page([asset(1)], 'c2'), page([asset(0)])]), { folders: vi.fn(async () => ({ ok: true as const, value: years })) });
    const view = harness(accessFor(fakeLibrary(source)));
    const names = () => (view.current.state.status === 'ready' ? view.current.state.folders.map((one) => one.name) : null);
    await waitFor(() => expect(names()).toEqual(['2026', '2025']));
    act(() => view.current.loadMore());
    await waitFor(() => expect(names()).toEqual(['2026']));
    // The last pictures of 2026 are deleted.
    const state = view.current.state;
    if (state.status !== 'ready') throw new Error('not ready');
    act(() => state.items.forEach((item) => view.current.remove(item)));
    expect(names()).toEqual([]);
  });

  it('starts over for a different account', async () => {
    const alice = accessFor(fakeLibrary(fakeSource([page([asset(1)])])));
    const bob: PodGalleryAccess = { sessionKey: 'https://bob.example/profile/card#me', open: vi.fn(async () => fakeLibrary(fakeSource([page([asset(7)])]))) };
    const latest: { current: PodAssets | null } = { current: null };
    function Probe({ access }: { access: PodGalleryAccess }) {
      latest.current = usePodAssets(access);
      return null;
    }
    const { rerender } = render(<Probe access={alice} />);
    await waitFor(() => expect(latest.current?.state.status).toBe('ready'));
    rerender(<Probe access={bob} />);
    await waitFor(() => {
      const state = latest.current?.state;
      expect(state?.status === 'ready' && state.items[0]?.name).toBe('Item 7');
    });
  });
});

describe('listing a folder of the pod library', () => {
  const year = { ref: Object.freeze({}) as PodFolderRef, kind: 'year' as const, name: '2026' };
  const june = { ref: Object.freeze({}) as PodFolderRef, kind: 'month' as const, name: 'June' };
  const may = { ref: Object.freeze({}) as PodFolderRef, kind: 'month' as const, name: 'May' };

  function folderHarness(access: PodGalleryAccess, initial: PodFolder | null) {
    const latest: { current: PodAssets | null } = { current: null };
    function Probe({ folder }: { folder: PodFolder | null }) {
      latest.current = usePodAssets(access, folder);
      return null;
    }
    const view = render(<Probe folder={initial} />);
    return { latest: latest as { current: PodAssets }, show: (folder: PodFolder | null) => view.rerender(<Probe folder={folder} />) };
  }

  it('routes an outstanding cursor to its own folder during navigation and discards its late answer', async () => {
    let finish!: (value: ReturnType<typeof page>) => void;
    const late = new Promise<ReturnType<typeof page>>((resolve) => { finish = resolve; });
    const source = {
      ...fakeSource([page([])]),
      listFolder: vi.fn(async (ref: PodFolderRef, { cursor }: { cursor?: string | null }) => {
        if (cursor === 'june-2') return late;
        if (ref === june.ref) return page([asset(1)], 'june-2');
        return cursor ? page([asset(4)]) : page([asset(3)], 'may-2');
      }),
    };
    const access = accessFor(fakeLibrary(source));
    const view = renderHook(({ folder }: { folder: PodFolder }) => {
      const assets = usePodAssets(access, folder);
      // The render shows May, but June still owns the cursor until the passive effects run.
      useLayoutEffect(() => {
        if (folder === may) assets.loadMore();
      }, [folder, assets.loadMore]);
      return assets;
    }, { initialProps: { folder: june as PodFolder } });
    await waitFor(() => expect(view.result.current.state.status).toBe('ready'));
    view.rerender({ folder: may });
    await waitFor(() => expect(view.result.current.state).toMatchObject({ items: [{ name: 'Item 3' }] }));
    await act(async () => finish(page([asset(2)], 'june-3')));
    act(() => view.result.current.loadMore());
    await waitFor(() => expect(view.result.current.state).toMatchObject({ items: [{ name: 'Item 3' }, { name: 'Item 4' }], hasMore: false }));
    expect(source.listFolder.mock.calls.map(([ref, { cursor }]) => [ref === june.ref ? 'June' : 'May', cursor])).toEqual([
      ['June', null], ['June', 'june-2'], ['May', null], ['May', 'may-2'],
    ]);
  });

  it("lists the library's folders with its items, a year's months without items, and pages a month on its own", async () => {
    const source = {
      ...fakeSource([page([asset(1)])]),
      folders: vi.fn(async (parent: PodFolderRef | null) => ({ ok: true as const, value: parent === null ? [year] : [june, may] })),
      listFolder: vi.fn(async (_folder: PodFolderRef, { cursor }: { cursor?: string | null }) => (cursor ? page([asset(5)]) : page([asset(6)], 'f2'))),
    };
    const { latest, show } = folderHarness(accessFor(fakeLibrary(source)), null);
    await waitFor(() => expect(latest.current.state.status === 'ready' && latest.current.state.folders).toEqual([year]));
    show(year);
    await waitFor(() => expect(latest.current.state.status === 'ready' && latest.current.state.folders).toEqual([june, may]));
    expect(latest.current.state.status === 'ready' && latest.current.state.items).toEqual([]);
    show(june);
    await waitFor(() => expect(latest.current.state.status === 'ready' && latest.current.state.items.length).toBe(1));
    act(() => latest.current.loadMore());
    await waitFor(() => expect(latest.current.state.status === 'ready' && latest.current.state.items.length).toBe(2));
    expect(source.listFolder.mock.calls.map((call) => [call[0], call[1].cursor])).toEqual([
      [june.ref, null],
      [june.ref, 'f2'],
    ]);
    expect(source.list).toHaveBeenCalledTimes(1); // the library's own listing is not asked for a folder
  });

  it("backs off after a folder's failed page, and starts afresh in the next folder", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const pages = new Map([
        [june.ref, [page([asset(1)], 'j2'), { ok: false as const, error: 'offline' as const }]],
        [may.ref, [page([asset(2)], 'm2'), page([asset(3)])]],
      ]);
      const source = {
        ...fakeSource([page([])]),
        listFolder: vi.fn(async (folder: PodFolderRef, { cursor }: { cursor?: string | null }) => pages.get(folder)![cursor ? 1 : 0]!),
      };
      const { latest, show } = folderHarness(accessFor(fakeLibrary(source)), june);
      await waitFor(() => expect(latest.current.state.status).toBe('ready'));
      act(() => latest.current.loadMore());
      await waitFor(() => expect(latest.current.state.status === 'ready' && latest.current.state.loadMoreFailed).toBe(true));
      act(() => latest.current.loadMore()); // inside the back-off: not asked
      expect(source.listFolder).toHaveBeenCalledTimes(2);
      show(may);
      await waitFor(() => expect(latest.current.state.status === 'ready' && latest.current.state.items.map((item) => item.name)).toEqual(['Item 2']));
      act(() => latest.current.loadMore()); // a new folder carries no back-off of the last one
      await waitFor(() => expect(latest.current.state.status === 'ready' && latest.current.state.items.length).toBe(2));
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('items saved while the list is open', () => {
  const LIB = 'https://pod.example/lib/';
  const folder = (path: string, kind: 'year' | 'month'): PodFolder => ({ ref: mintPodFolderRef({ url: `${LIB}${path}/`, kind, library: LIB, parent: null }), kind, name: path });
  const YEAR = folder('2026', 'year');
  const JUNE = folder('2026/06', 'month');
  const urlOf = (n: number) => podAssetDescriptionUrl(asset(n).ref);
  const names = (assets: PodAssets) => (assets.state.status === 'ready' ? assets.state.items.map((item) => item.name) : null);

  function open(items: PodAsset[], shown: PodFolder | null, years: PodFolder[] = [YEAR]) {
    const source = Object.assign(fakeSource([page(items)]), {
      get: vi.fn(async (ref: PodAsset['ref']) => ({ ok: true as const, value: asset(Number(podAssetDescriptionUrl(ref).split('/d').pop()), { ref }) })),
      listFolder: vi.fn(async () => page(items)),
      folders: vi.fn(async (parent: PodFolderRef | null) => ({ ok: true as const, value: parent === null ? years : [JUNE] })),
    });
    const access = accessFor(fakeLibrary(source));
    return { source, years, view: renderHook(() => usePodAssets(access, shown)) };
  }

  it('go in front with one request each, once, and what is already listed is not read again', async () => {
    const { source, view } = open([asset(1)], null);
    await waitFor(() => expect(names(view.result.current)).toEqual(['Item 1']));
    expect(view.result.current.lacks(urlOf(1))).toBe(false);
    expect(view.result.current.lacks(urlOf(2))).toBe(true);
    let all: boolean | undefined;
    await act(async () => void (all = await view.result.current.add([urlOf(1), urlOf(2), urlOf(2)])));
    expect(all).toBe(true);
    expect(names(view.result.current)).toEqual(['Item 2', 'Item 1']);
    expect(source.get).toHaveBeenCalledTimes(1);
    expect(source.list).toHaveBeenCalledTimes(1);
    expect(view.result.current.lacks(urlOf(2))).toBe(false);
  });

  it('bring the folder of a new year with them', async () => {
    const { view, years } = open([], null, []);
    await waitFor(() => expect(names(view.result.current)).toEqual([]));
    years.push(YEAR);
    await act(async () => void (await view.result.current.add([urlOf(1)])));
    expect(view.result.current.state).toMatchObject({ items: [{ name: 'Item 1' }], folders: [{ name: '2026' }] });
  });

  it('belong only in the folder that holds them', async () => {
    const { view } = open([asset(1)], JUNE);
    await waitFor(() => expect(names(view.result.current)).toEqual(['Item 1']));
    expect(view.result.current.lacks(urlOf(2))).toBe(true);
    expect(view.result.current.lacks(`${LIB}2026/07/d3`)).toBe(false);
    const year = open([], YEAR);
    await waitFor(() => expect(year.view.result.current.state.status).toBe('ready'));
    // A year shows months: June is there, July is not.
    expect(year.view.result.current.lacks(urlOf(2))).toBe(false);
    expect(year.view.result.current.lacks(`${LIB}2026/07/d3`)).toBe(true);
  });

  it('say so when one could not be read, and keep the rest', async () => {
    const { source, view } = open([asset(1)], null);
    await waitFor(() => expect(names(view.result.current)).toEqual(['Item 1']));
    source.get.mockResolvedValueOnce({ ok: false, error: 'offline' } as never);
    let all: boolean | undefined;
    await act(async () => void (all = await view.result.current.add([urlOf(2), urlOf(3)])));
    expect(all).toBe(false);
    expect(names(view.result.current)).toEqual(['Item 3', 'Item 1']);
    expect(view.result.current.lacks(urlOf(2))).toBe(true);
  });
});
