import type { MediaItem, Result } from '@jeswr/pod-media-store';
import type { AssetDescription } from '@jeswr/solid-creative-assets';
import { describe, expect, it, vi } from 'vitest';
import type { PodFolderRef } from './folder.js';
import type { FolderListingEntry, ReadOnlyFolderListing } from './folders.js';
import { podAssetDescriptionUrl } from './ref.js';
import { createPodLibrarySource } from './source.js';
import { MAX_FOLDER_CURSORS, MAX_LISTING_PAGES_PER_CALL } from './folders.js';

const LIB = 'https://pod.example/creative-assets/';

describe('folders of the pod library', () => {
  it('offers only the year and month containers directly inside the library, and never lists anything else', async () => {
    const pod = fakePod({
      [LIB]: [
        container(`${LIB}2026/`),
        container(`${LIB}2025/`),
        container(`${LIB}albums/`), // not the store's layout: the store reads no items there
        container('https://elsewhere.example/creative-assets/2024/'), // another origin
        container(`${LIB}2023/x/`), // not a direct child
        container(`${LIB}%2e%2e/`),
        resource(`${LIB}2022`),
      ],
      [`${LIB}2026/`]: [container(`${LIB}2026/06/`), container(`${LIB}2026/13/`), container(`${LIB}2026/05/`), container(`${LIB}2025/04/`)],
    });
    const years = await pod.source.folders!(null);
    if (!years.ok) throw new Error('expected folders');
    expect(years.value.map((folder) => folder.name)).toEqual(['2026', '2025']);
    const months = await pod.source.folders!(years.value[0]!.ref);
    if (!months.ok) throw new Error('expected folders');
    expect(months.value.map((folder) => folder.name)).toEqual(['June', 'May']);
    expect(pod.listed).toEqual([LIB, `${LIB}2026/`]);
  });

  it('refuses, without a request, a folder it did not list: a forged one, one of another source, a month asked for its folders', async () => {
    const pod = fakePod({ [LIB]: [container(`${LIB}2026/`)], [`${LIB}2026/`]: [container(`${LIB}2026/06/`)] });
    const other = fakePod({ [LIB]: [container(`${LIB}2026/`)], [`${LIB}2026/`]: [container(`${LIB}2026/06/`)] });
    const foreignYears = await other.source.folders!(null);
    if (!foreignYears.ok) throw new Error('expected folders');
    const foreignMonths = await other.source.folders!(foreignYears.value[0]!.ref);
    if (!foreignMonths.ok) throw new Error('expected folders');
    const years = await pod.source.folders!(null);
    if (!years.ok) throw new Error('expected folders');
    const before = pod.listed.length;
    const forged = Object.freeze({}) as PodFolderRef;
    expect(await pod.source.listFolder!(forged, {})).toEqual({ ok: false, error: 'not-found' });
    expect(await pod.source.folders!(forged)).toEqual({ ok: false, error: 'not-found' });
    expect(await pod.source.listFolder!(foreignMonths.value[0]!.ref, {})).toEqual({ ok: false, error: 'not-found' });
    // A year has no items of its own: asking for them is refused, not answered with a listing.
    expect(await pod.source.listFolder!(years.value[0]!.ref, {})).toEqual({ ok: false, error: 'not-found' });
    expect(pod.listed.length).toBe(before);
    expect(pod.store.get).not.toHaveBeenCalled();
  });

  it('refuses a folder once the store has resolved a different library', async () => {
    const pod = fakePod({ [LIB]: [container(`${LIB}2026/`)], [`${LIB}2026/`]: [container(`${LIB}2026/06/`)] });
    const years = await pod.source.folders!(null);
    if (!years.ok) throw new Error('expected folders');
    pod.store.library = 'https://pod.example/other-library/';
    const before = pod.listed.length;
    expect(await pod.source.folders!(years.value[0]!.ref)).toEqual({ ok: false, error: 'not-found' });
    expect(pod.listed.length).toBe(before);
  });

  it("reads only a month's own descriptions, newest first, and counts members outside it without reading them", async () => {
    const month = `${LIB}2026/06/`;
    const pod = fakePod({
      [LIB]: [container(`${LIB}2026/`)],
      [`${LIB}2026/`]: [container(month)],
      [month]: [
        resource(`${month}d1`, 'text/turtle', 1),
        resource(`${month}d2`, 'text/turtle', 2),
        resource(`${month}b1.png`, 'image/png', 3), // media: never read to list
        resource(`${LIB}2026/05/d9`, 'text/turtle', 4), // not in this folder
        container(`${month}sub/`),
      ],
    });
    const june = await monthRef(pod);
    const page = await pod.source.listFolder!(june, {});
    if (!page.ok) throw new Error('expected a page');
    expect(page.value.items.map((item) => podAssetDescriptionUrl(item.ref))).toEqual([`${month}d2`, `${month}d1`]);
    expect(page.value.unreadable).toBe(1);
    expect(pod.store.get.mock.calls.map((call) => call[0])).toEqual([`${month}d2`, `${month}d1`]);
  });

  it('pages a month with cursors it handed out itself, and refuses a cursor of another folder', async () => {
    const month = `${LIB}2026/06/`;
    const pod = fakePod({
      [LIB]: [container(`${LIB}2026/`)],
      [`${LIB}2026/`]: [container(month), container(`${LIB}2026/05/`)],
      [month]: [1, 2, 3].map((n) => resource(`${month}d${n}`, 'text/turtle', n)),
      [`${LIB}2026/05/`]: [],
    });
    const years = await pod.source.folders!(null);
    const months = years.ok ? await pod.source.folders!(years.value[0]!.ref) : null;
    if (!months?.ok) throw new Error('expected folders');
    const [june, may] = months.value;
    const first = await pod.source.listFolder!(june!.ref, { limit: 2 });
    if (!first.ok || first.value.next === null) throw new Error('expected a cursor');
    expect(await pod.source.listFolder!(may!.ref, { cursor: first.value.next })).toEqual({ ok: false, error: 'failed' });
    expect(await pod.source.listFolder!(june!.ref, { cursor: 'folder-999' })).toEqual({ ok: false, error: 'failed' });
    const second = await pod.source.listFolder!(june!.ref, { cursor: first.value.next, limit: 2 });
    if (!second.ok) throw new Error('expected a page');
    expect(second.value.items).toHaveLength(1);
    expect(second.value.next).toBeNull();
  });

  it('fails a page as offline when the pod cannot be reached, never as an empty folder', async () => {
    const month = `${LIB}2026/06/`;
    const pod = fakePod({ [LIB]: [container(`${LIB}2026/`)], [`${LIB}2026/`]: [container(month)], [month]: [resource(`${month}d1`, 'text/turtle', 1)] });
    const june = await monthRef(pod);
    pod.store.get.mockResolvedValueOnce({ ok: false, error: { kind: 'offline', reason: 'storage' } });
    expect(await pod.source.listFolder!(june, {})).toEqual({ ok: false, error: 'offline' });
    pod.failListing = Object.assign(new Error('down'), { code: 'network' });
    expect(await pod.source.listFolder!(june, {})).toEqual({ ok: false, error: 'offline' });
  });
});

describe('folders of the pod library: unreadable members', () => {
  it('counts a refused description as unreadable, as the store does, and still shows the readable ones', async () => {
    const month = `${LIB}2026/06/`;
    const pod = fakePod({
      [LIB]: [container(`${LIB}2026/`)],
      [`${LIB}2026/`]: [container(month)],
      [month]: [1, 2, 3].map((n) => resource(`${month}d${n}`, 'text/turtle', n)),
    });
    const june = await monthRef(pod);
    const readable = pod.store.get.getMockImplementation()!;
    pod.store.get.mockImplementation(async (url: string) => (url === `${month}d2` ? { ok: false, error: { kind: 'forbidden', reason: 'storage' } } : readable(url)));
    const page = await pod.source.listFolder!(june, {});
    if (!page.ok) throw new Error(`expected a page, got ${page.error}`);
    expect(page.value.items.map((item) => podAssetDescriptionUrl(item.ref))).toEqual([`${month}d3`, `${month}d1`]);
    expect(page.value.unreadable).toBe(1);
  });

  it('skips a description still being written without counting it, as the store does', async () => {
    const month = `${LIB}2026/06/`;
    const pod = fakePod({
      [LIB]: [container(`${LIB}2026/`)],
      [`${LIB}2026/`]: [container(month)],
      [month]: [1, 2, 3].map((n) => resource(`${month}d${n}`, 'text/turtle', n)),
    });
    const june = await monthRef(pod);
    const readable = pod.store.get.getMockImplementation()!;
    pod.store.get.mockImplementation(async (url: string) =>
      url === `${month}d3`
        ? { ok: false, error: { kind: 'failed', reason: 'description-pending' } }
        : url === `${month}d2`
          ? { ok: false, error: { kind: 'failed', reason: 'description-unparseable' } }
          : readable(url),
    );
    const page = await pod.source.listFolder!(june, {});
    if (!page.ok) throw new Error(`expected a page, got ${page.error}`);
    expect(page.value.items.map((item) => podAssetDescriptionUrl(item.ref))).toEqual([`${month}d1`]);
    expect(page.value.unreadable).toBe(1);
  });
});

describe('folders of the pod library: walking listing pages', () => {
  const month = `${LIB}2026/06/`;
  const layout = { [LIB]: [container(`${LIB}2026/`)], [`${LIB}2026/`]: [container(month)] };

  it('fails a month whose listing pages loop (A to B to A) instead of walking them forever', async () => {
    const pod = fakePod(layout, {
      [month]: { items: [], next: { url: `${month}?page=2` } },
      [`${month}?page=2`]: { items: [], next: { url: month } },
    });
    const june = await monthRef(pod);
    expect(await pod.source.listFolder!(june, {})).toEqual({ ok: false, error: 'listing-loop' });
    expect(pod.listed.filter((at) => at.startsWith(month))).toEqual([month, `${month}?page=2`]);
  });

  it('stops at the page cap with a cursor that resumes the walk where it stopped', async () => {
    const pageUrl = (n: number) => (n === 0 ? month : `${month}?page=${n}`);
    const paged: Record<string, { items: FolderListingEntry[]; next: { url: string } | null }> = {};
    const total = MAX_LISTING_PAGES_PER_CALL + 2;
    for (let n = 0; n < total; n++) paged[pageUrl(n)] = { items: n === total - 1 ? [resource(`${month}d1`, 'text/turtle', 1)] : [], next: n === total - 1 ? null : { url: pageUrl(n + 1) } };
    const pod = fakePod(layout, paged);
    const june = await monthRef(pod);
    const first = await pod.source.listFolder!(june, {});
    if (!first.ok || first.value.next === null) throw new Error('expected a cursor at the cap');
    expect(first.value.items).toEqual([]);
    expect(pod.listed.filter((at) => at.startsWith(month))).toHaveLength(MAX_LISTING_PAGES_PER_CALL);
    const second = await pod.source.listFolder!(june, { cursor: first.value.next });
    if (!second.ok) throw new Error('expected a page');
    expect(second.value.items.map((item) => podAssetDescriptionUrl(item.ref))).toEqual([`${month}d1`]);
    expect(second.value.next).toBeNull();
  });

  it('resumes within a listing page but refuses a next link back to a page consumed by an earlier call', async () => {
    const second = `${month}?page=2`;
    const pod = fakePod(layout, {
      [month]: { items: [resource(`${month}a`), resource(`${month}b`)], next: { url: second } },
      [second]: { items: [resource(`${month}c`)], next: { url: month } },
    });
    const june = await monthRef(pod);
    let cursor: string | null = null;
    for (const name of ['a', 'b', 'c']) {
      const result = await pod.source.listFolder!(june, { limit: 1, cursor });
      if (!result.ok || !result.value.next) throw new Error('expected an item and a cursor');
      expect(result.value.items.map((item) => podAssetDescriptionUrl(item.ref))).toEqual([month + name]);
      cursor = result.value.next;
    }
    expect(await pod.source.listFolder!(june, { limit: 1, cursor })).toEqual({ ok: false, error: 'listing-loop' });
    expect(pod.listed.filter((url) => url.startsWith(month))).toEqual([month, month, second]);
    expect(pod.store.get).toHaveBeenCalledTimes(3);
  });

  it('stops walking when the signal is aborted, even when every page comes from a cache', async () => {
    const abort = new AbortController();
    const pod = fakePod(layout, {
      [month]: { items: [], next: { url: `${month}?page=2` } },
      [`${month}?page=2`]: { items: [], next: null },
    });
    const june = await monthRef(pod);
    const before = pod.listed.length;
    abort.abort();
    expect(await pod.source.listFolder!(june, { signal: abort.signal })).toEqual({ ok: false, error: 'failed' });
    expect(pod.listed.length).toBe(before);
  });
});

describe('folders of the pod library: page sizes and cursors', () => {
  const month = `${LIB}2026/06/`;
  const months = Array.from({ length: MAX_FOLDER_CURSORS + 2 }, (_, n) => `${LIB}2026/${String((n % 12) + 1).padStart(2, '0')}/`);

  it('refuses a page size the store would refuse, without a request', async () => {
    const pod = fakePod({ [LIB]: [container(`${LIB}2026/`)], [`${LIB}2026/`]: [container(month)], [month]: [resource(`${month}d1`, 'text/turtle', 1)] });
    const june = await monthRef(pod);
    const before = pod.listed.length;
    for (const limit of [0, -1, 201, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(await pod.source.listFolder!(june, { limit })).toEqual({ ok: false, error: 'failed' });
    }
    expect(pod.listed.length).toBe(before);
    expect(pod.store.get).not.toHaveBeenCalled();
    expect((await pod.source.listFolder!(june, { limit: 200 })).ok).toBe(true);
  });

  it('keeps only the latest cursor of a folder, and still lets a failed page be retried with its cursor', async () => {
    const pod = fakePod({ [LIB]: [container(`${LIB}2026/`)], [`${LIB}2026/`]: [container(month)], [month]: [1, 2, 3].map((n) => resource(`${month}d${n}`, 'text/turtle', n)) });
    const june = await monthRef(pod);
    const first = await pod.source.listFolder!(june, { limit: 1 });
    if (!first.ok || first.value.next === null) throw new Error('expected a cursor');
    pod.failListing = Object.assign(new Error('down'), { code: 'network' });
    expect(await pod.source.listFolder!(june, { cursor: first.value.next, limit: 1 })).toEqual({ ok: false, error: 'offline' });
    pod.failListing = null;
    const second = await pod.source.listFolder!(june, { cursor: first.value.next, limit: 1 });
    if (!second.ok || second.value.next === null) throw new Error('expected a cursor');
    // The first cursor was replaced by the second: it is no longer kept.
    expect(await pod.source.listFolder!(june, { cursor: first.value.next, limit: 1 })).toEqual({ ok: false, error: 'failed' });
    expect((await pod.source.listFolder!(june, { cursor: second.value.next, limit: 1 })).ok).toBe(true);
  });

  it('preserves the replacement cursor when an aborted description read finishes late', async () => {
    const pod = fakePod({ [LIB]: [container(`${LIB}2026/`)], [`${LIB}2026/`]: [container(month)], [month]: [resource(`${month}a`), resource(`${month}b`)] });
    const june = await monthRef(pod);
    const abort = new AbortController();
    const read = pod.store.get.getMockImplementation()!;
    let finish!: () => void;
    const started = new Promise<void>((resolve) => {
      pod.store.get.mockImplementationOnce((url) => new Promise((release) => {
        finish = () => release(read(url));
        resolve();
      }));
    });
    const old = pod.source.listFolder!(june, { limit: 1, signal: abort.signal });
    await started;
    abort.abort();
    const live = await pod.source.listFolder!(june, { limit: 1 });
    if (!live.ok || !live.value.next) throw new Error('expected a replacement cursor');
    finish();
    expect(await old).toEqual({ ok: false, error: 'failed' });
    const next = await pod.source.listFolder!(june, { limit: 1, cursor: live.value.next });
    expect(next.ok && next.value.items.map((item) => podAssetDescriptionUrl(item.ref))).toEqual([`${month}b`]);
  });

  it(`keeps cursors for at most ${MAX_FOLDER_CURSORS} folders, dropping the oldest`, async () => {
    // Twelve months, opened over and over by fresh refs (as a remount would mint): each listing a cursor.
    const unique = [...new Set(months)];
    const pod = fakePod({
      [LIB]: [container(`${LIB}2026/`)],
      [`${LIB}2026/`]: unique.map((url) => container(url)),
      ...Object.fromEntries(unique.map((url) => [url, [1, 2].map((n) => resource(`${url}d${n}`, 'text/turtle', n))])),
    });
    const handed: { ref: PodFolderRef; next: string }[] = [];
    for (let round = 0; handed.length < MAX_FOLDER_CURSORS + 2; round++) {
      const years = await pod.source.folders!(null);
      const listed = years.ok ? await pod.source.folders!(years.value[0]!.ref) : null;
      if (!listed?.ok) throw new Error('expected folders');
      for (const folder of listed.value) {
        if (handed.length >= MAX_FOLDER_CURSORS + 2) break;
        const page = await pod.source.listFolder!(folder.ref, { limit: 1 });
        if (!page.ok || page.value.next === null) throw new Error('expected a cursor');
        handed.push({ ref: folder.ref, next: page.value.next });
      }
    }
    const usable = async ({ ref, next }: { ref: PodFolderRef; next: string }) => (await pod.source.listFolder!(ref, { cursor: next, limit: 1 })).ok;
    expect(await usable(handed[0]!)).toBe(false);
    expect(await usable(handed[1]!)).toBe(false);
    expect(await usable(handed[2]!)).toBe(true);
    expect(await usable(handed[handed.length - 1]!)).toBe(true);
  });
});

describe('folders of the pod library: names', () => {
  it('names a Solid folder by its address, as the store does, so a titled year or month container is still offered', async () => {
    const pod = fakePod({
      [LIB]: [{ ...container(`${LIB}2026/`), displayName: 'Photos 2026' }, { ...container(`${LIB}2025/`), displayName: '2024' }],
      [`${LIB}2026/`]: [{ ...container(`${LIB}2026/06/`), displayName: 'Summer' }],
    });
    const years = await pod.source.folders!(null);
    if (!years.ok) throw new Error('expected folders');
    expect(years.value.map((folder) => folder.name)).toEqual(['2026', '2025']);
    const months = await pod.source.folders!(years.value[0]!.ref);
    expect(months.ok && months.value.map((folder) => folder.name)).toEqual(['June']);
  });
});

function container(url: string): FolderListingEntry {
  return { url, kind: 'container', contentType: null, size: null, modified: null };
}

function resource(url: string, contentType: string | null = null, minute = 0): FolderListingEntry {
  return { url, kind: 'resource', contentType, size: 10, modified: new Date(Date.UTC(2026, 5, 1, 10, minute)) };
}

async function monthRef(pod: ReturnType<typeof fakePod>): Promise<PodFolderRef> {
  const years = await pod.source.folders!(null);
  const months = years.ok ? await pod.source.folders!(years.value[0]!.ref) : null;
  if (!months?.ok || !months.value[0]) throw new Error('expected a month');
  return months.value[0].ref;
}

/** `paged`: listing pages by address (the container for the first), each with its `next` link. */
function fakePod(containers: Record<string, FolderListingEntry[]>, paged: Record<string, { items: FolderListingEntry[]; next: { url: string } | null }> = {}) {
  const listed: string[] = [];
  const state: { failListing: Error | null } = { failListing: null };
  const read = (container: string) => {
    listed.push(container);
    if (state.failListing) throw state.failListing;
    const items = containers[container];
    if (!items) throw Object.assign(new Error('missing'), { code: 'not-found' });
    return items;
  };
  const listing: ReadOnlyFolderListing = {
    protocol: 'solid',
    isWithinStorage: (url) => url.startsWith('https://pod.example/'),
    list: async (container, options) => {
      const at = options?.cursor?.url ?? container;
      const known = paged[at];
      if (!known) return { items: read(container), next: null };
      listed.push(at);
      return known;
    },
    async *listAll(container) {
      yield* read(container);
    },
  };
  const store = {
    library: LIB as string | null,
    list: vi.fn(),
    get: vi.fn(async (url: string): Promise<Result<MediaItem<AssetDescription>>> => ({
      ok: true,
      value: {
        descriptionUrl: url,
        value: { kind: 'image', asset: { name: url } } as AssetDescription,
        binaryUrl: `${url}.png`,
        thumbnailUrl: undefined,
        etag: null,
        modified: null,
      },
    })),
  };
  const source = createPodLibrarySource(store, listing);
  return {
    source,
    store,
    listed,
    set failListing(error: Error | null) {
      state.failListing = error;
    },
  };
}
