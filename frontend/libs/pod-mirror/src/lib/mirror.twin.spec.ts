import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryMirrorJournal, type MirrorJournal, recordImportTwin } from './journal.js';
import { PodMirror } from './mirror.js';
import { ACCOUNT, fakeBytes, fakeEvents, fakeHosted, fakeNetwork, fakePreservingEdit, fakeSession, fakeStore, hostedFile, openFake, png, JOURNAL_ACCOUNT } from './testing.js';
import type { HostedMediaFile } from './types.js';

/**
 * An import twin: a hosted item that was made FROM a pod item. The pod already holds it, so the
 * mirror must treat the hosted token as saved at that pod description, from every source.
 */
const POD_ITEM = 'https://pod.example/alice/library/2026/06/original';
/** The fake clock's "now", and a hosted item created a few seconds after it (an upload that just landed). */
const NOW = Date.parse('2026-06-10T00:00:00Z');
const JUST_UPLOADED = { created_at: '2026-06-10T00:00:05Z' };
const intent = async (n: number, extra: { createdAt?: number; updatedAt?: number } = {}) => ({
  ...JOURNAL_ACCOUNT,
  sha256: await hex(png(n)),
  descriptionUrl: POD_ITEM,
  state: 'uploading' as const,
  createdAt: extra.createdAt ?? NOW,
  updatedAt: extra.updatedAt ?? extra.createdAt ?? NOW,
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-06-10T00:00:00Z'));
});
afterEach(() => vi.useRealTimers());

const hex = async (bytes: Uint8Array) =>
  [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource))].map((b) => b.toString(16).padStart(2, '0')).join('');

function setup(files: HostedMediaFile[], journal: MirrorJournal = createMemoryMirrorJournal(), fetchGate: Promise<void> | null = null) {
  const hosted = fakeHosted(files);
  const store = fakeStore();
  const events = fakeEvents();
  const bytes = fakeBytes(hosted);
  const mirror = new PodMirror({
    account: ACCOUNT,
    journal,
    hosted,
    openStore: openFake(store),
    fetchPublicBytes: async (url, options) => {
      if (fetchGate) await fetchGate;
      return bytes.fetch(url, options);
    },
    session: fakeSession(),
    network: fakeNetwork(),
    events,
    // A real editor, so a rename WOULD be written if the mirror asked for one.
    editDescription: fakePreservingEdit,
    random: () => 0.5,
  });
  /** A hosted item that appears after the mirror started, with its bytes. */
  const appear = (n: number, overrides: Partial<HostedMediaFile> = {}) => {
    const file = hostedFile(n, overrides);
    t.hosted.files.set(file.token, file);
    bytes.bodies.set(file.media_links.cdn_url, png(n));
    t.hosted.listing = [file, ...t.hosted.listing];
  };
  const t = { hosted, store, events, mirror, journal, appear };
  return t;
}

const settle = async (mirror: PodMirror) => {
  for (let i = 0; i < 3; i++) {
    await vi.advanceTimersByTimeAsync(0);
    await mirror.idle();
  }
};

const twin = async (journal: MirrorJournal, n: number) => {
  await journal.putImport(await intent(n));
  await recordImportTwin(journal, JOURNAL_ACCOUNT, { token: hostedFile(n).token, descriptionUrl: POD_ITEM, sha256: await hex(png(n)) }, 1);
};

describe('an item imported from the pod', () => {
  it('is not copied back when a completion event names it', async () => {
    const t = setup([hostedFile(1)]);
    await twin(t.journal, 2);
    await t.mirror.start();
    await settle(t.mirror);
    t.appear(2);
    t.events.emit({ type: 'added', tokens: [hostedFile(2).token] });
    await settle(t.mirror);
    expect(t.store.puts).toHaveLength(0);
    expect(t.mirror.stateOf(hostedFile(2).token)).toMatchObject({ kind: 'saved', descriptionUrl: POD_ITEM });
  });

  it('is not copied back by the reconcile walk, even with no journal row yet (the app died after the upload)', async () => {
    const t = setup([hostedFile(1)]);
    await t.mirror.start();
    await settle(t.mirror);
    // Intent written before the upload, token never recorded.
    await t.journal.putImport(await intent(2));
    t.appear(2, JUST_UPLOADED);
    await t.mirror.reconcile();
    await settle(t.mirror);
    expect(t.store.puts).toHaveLength(0);
    expect(t.mirror.stateOf(hostedFile(2).token)).toMatchObject({ kind: 'saved', descriptionUrl: POD_ITEM });
    // The entry now carries the token, so a later import finds the twin instead of uploading again.
    expect(await t.journal.getImport(JOURNAL_ACCOUNT, await hex(png(2)))).toMatchObject({ state: 'done', token: hostedFile(2).token });
  });

  it('is not copied back when only the import entry (with its token) was written before the app died', async () => {
    const t = setup([hostedFile(1)]);
    await t.mirror.start();
    await settle(t.mirror);
    await t.journal.putImport({ ...JOURNAL_ACCOUNT, sha256: await hex(png(2)), descriptionUrl: POD_ITEM, state: 'done', token: hostedFile(2).token, createdAt: 1, updatedAt: 1 });
    t.appear(2);
    await t.mirror.enqueue(hostedFile(2).token);
    await settle(t.mirror);
    expect(t.store.puts).toHaveLength(0);
    expect(t.mirror.stateOf(hostedFile(2).token)).toMatchObject({ kind: 'saved', descriptionUrl: POD_ITEM });
  });

  it('counts a twin the relay recorded while the mirror ran, as a restart would (webview R8-3)', async () => {
    const t = setup([hostedFile(1)]);
    await t.mirror.start();
    await settle(t.mirror);
    const before = t.mirror.summary().counts.saved;
    // The relay uploads and records the twin straight into the journal; the mirror then walks the listing.
    t.appear(2, JUST_UPLOADED);
    await twin(t.journal, 2);
    await t.mirror.reconcile();
    await settle(t.mirror);
    expect(t.store.puts).toHaveLength(0);
    expect(t.mirror.summary().counts.saved).toBe(before + 1);
    expect(t.mirror.stateOf(hostedFile(2).token)).toMatchObject({ kind: 'saved', descriptionUrl: POD_ITEM });
    const running = t.mirror.summary().counts.saved;
    await t.mirror.stop();
    const next = new PodMirror({ account: ACCOUNT, journal: t.journal, hosted: t.hosted, openStore: openFake(t.store), fetchPublicBytes: fakeBytes(t.hosted).fetch, session: fakeSession(), network: fakeNetwork(), events: fakeEvents(), random: () => 0.5 });
    await next.start();
    await settle(next);
    expect(next.summary().counts.saved).toBe(running);
  });

  it('leaves a row another window\'s mirror is working on to that mirror when its walk meets it (F3)', async () => {
    const t = setup([hostedFile(1)]);
    await t.mirror.start();
    await settle(t.mirror);
    const before = t.store.puts.length;
    t.appear(2, JUST_UPLOADED);
    // Another window admitted item 2 and is copying it: a pending row, not a twin.
    await t.journal.create({ ...JOURNAL_ACCOUNT, token: hostedFile(2).token, state: 'pending', attempts: 0, createdAt: NOW, updatedAt: NOW });
    await t.mirror.reconcile();
    await settle(t.mirror);
    expect(t.store.puts).toHaveLength(before);
    expect(t.mirror.stateOf(hostedFile(2).token)).toBeUndefined();
  });

  it('counts a twin the relay recorded while "copy my existing library" walks (webview R8-3)', async () => {
    const t = setup([hostedFile(1), hostedFile(2)]);
    await t.mirror.start();
    await settle(t.mirror);
    await twin(t.journal, 2);
    const before = t.mirror.summary().counts.saved;
    await t.mirror.startImport(2);
    await settle(t.mirror);
    await vi.advanceTimersByTimeAsync(60_000);
    await settle(t.mirror);
    expect(t.mirror.stateOf(hostedFile(2).token)).toMatchObject({ kind: 'saved', descriptionUrl: POD_ITEM });
    // Item 1 copied, item 2 the twin: both saved.
    expect(t.mirror.summary().counts.saved).toBe(before + 2);
  });

  it('is not copied back by "copy my existing library"', async () => {
    const t = setup([hostedFile(1), hostedFile(2), hostedFile(3)]);
    await twin(t.journal, 1);
    await t.mirror.start();
    await settle(t.mirror);
    await t.mirror.startImport(3);
    await settle(t.mirror);
    await vi.advanceTimersByTimeAsync(60_000);
    await settle(t.mirror);
    const copied = t.store.puts.map((put) => put.bytes.size);
    expect(copied).toHaveLength(2); // items 2 and 3; item 1 is the twin
    expect(t.mirror.stateOf(hostedFile(1).token)).toMatchObject({ kind: 'saved', descriptionUrl: POD_ITEM });
  });

  it('still copies a different item whose bytes are not in flight as an import', async () => {
    const t = setup([hostedFile(1)]);
    await t.mirror.start();
    await settle(t.mirror);
    await t.journal.putImport({ ...(await intent(9)) });
    t.appear(2, JUST_UPLOADED);
    t.events.emit({ type: 'added', tokens: [hostedFile(2).token] });
    await settle(t.mirror);
    expect(t.store.puts).toHaveLength(1);
  });

  it('takes over a token the mirror had already queued before the twin was recorded', async () => {
    const t = setup([hostedFile(1)]);
    await t.mirror.start();
    await settle(t.mirror);
    t.store.gate = new Promise(() => undefined); // the pod never answers: the copy stays in flight
    t.appear(2);
    await t.mirror.enqueue(hostedFile(2).token);
    await t.journal.putImport(await intent(2));
    await recordImportTwin(t.journal, JOURNAL_ACCOUNT, { token: hostedFile(2).token, descriptionUrl: POD_ITEM, sha256: await hex(png(2)) }, 5);
    expect(await t.journal.get(JOURNAL_ACCOUNT, hostedFile(2).token)).toMatchObject({ state: 'saved', twin: true, descriptionUrl: POD_ITEM });
  });

  it('keeps the pod item when the hosted twin is deleted, and forgets the twin', async () => {
    const t = setup([hostedFile(1)]);
    await twin(t.journal, 2);
    await t.mirror.start();
    await settle(t.mirror);
    t.appear(2);
    await t.mirror.enqueue(hostedFile(2).token);
    await settle(t.mirror);
    expect(t.mirror.copiesDeletedWith([hostedFile(2).token])).toBe(0);
    t.hosted.files.delete(hostedFile(2).token);
    t.events.emit({ type: 'deleted', token: hostedFile(2).token });
    await settle(t.mirror);
    expect(t.store.removed).toEqual([]);
    expect(t.mirror.stateOf(hostedFile(2).token)).toBeUndefined();
    expect(await t.journal.getImport(JOURNAL_ACCOUNT, await hex(png(2)))).toBeUndefined();
  });

  it('keeps the import entry of a newer twin of the same bytes when an older twin is deleted (review R3)', async () => {
    const t = setup([hostedFile(1)]);
    await twin(t.journal, 2);
    // A later import of the same bytes was recorded with another hosted token: the entry is now that twin's.
    const sha = await hex(png(2));
    const entry = await t.journal.getImport(JOURNAL_ACCOUNT, sha);
    await t.journal.putImport({ ...entry!, token: 'm_newer_twin' });
    await t.mirror.start();
    await settle(t.mirror);
    t.appear(2);
    await t.mirror.enqueue(hostedFile(2).token);
    await settle(t.mirror);
    t.hosted.files.delete(hostedFile(2).token);
    t.events.emit({ type: 'deleted', token: hostedFile(2).token });
    await settle(t.mirror);
    expect(t.mirror.stateOf(hostedFile(2).token)).toBeUndefined();
    expect(await t.journal.getImport(JOURNAL_ACCOUNT, sha)).toMatchObject({ state: 'done', token: 'm_newer_twin' });
  });

  it('adopts an item whose twin is completed while the mirror is still downloading it', async () => {
    let open!: () => void;
    const t = setup([hostedFile(1)], undefined, new Promise<void>((resolve) => (open = resolve)));
    await t.mirror.start();
    await settle(t.mirror);
    await t.journal.putImport(await intent(2));
    t.appear(2, JUST_UPLOADED);
    void t.mirror.enqueue(hostedFile(2).token);
    await vi.advanceTimersByTimeAsync(0); // the copy is now waiting for its download
    await recordImportTwin(t.journal, JOURNAL_ACCOUNT, { token: hostedFile(2).token, descriptionUrl: POD_ITEM, sha256: await hex(png(2)) }, NOW);
    open();
    await settle(t.mirror);
    expect(t.store.puts).toHaveLength(0);
    expect(await t.journal.get(JOURNAL_ACCOUNT, hostedFile(2).token)).toMatchObject({ state: 'saved', twin: true, descriptionUrl: POD_ITEM });
  });

  describe('an open intent', () => {
    it('is not adopted after it has expired', async () => {
      const t = setup([hostedFile(1)]);
      await t.mirror.start();
      await settle(t.mirror);
      await t.journal.putImport(await intent(2, { createdAt: NOW - 25 * 60 * 60_000 }));
      t.appear(2, JUST_UPLOADED);
      t.events.emit({ type: 'added', tokens: [hostedFile(2).token] });
      await settle(t.mirror);
      expect(t.store.puts).toHaveLength(1);
    });

    it('adopts the upload of a lost answer although ArtCraft then stayed closed for days (review N5: measured from the intent, not now)', async () => {
      const t = setup([hostedFile(1)]);
      await t.mirror.start();
      await settle(t.mirror);
      const began = NOW - 3 * 24 * 60 * 60_000;
      await t.journal.putImport(await intent(2, { createdAt: began }));
      t.appear(2, { created_at: new Date(began + 5_000).toISOString() });
      t.events.emit({ type: 'added', tokens: [hostedFile(2).token] });
      await settle(t.mirror);
      expect(t.store.puts).toHaveLength(0);
      expect(t.mirror.stateOf(hostedFile(2).token)).toMatchObject({ kind: 'saved', descriptionUrl: POD_ITEM });
    });

    it('adopts the upload of a retry made late in the window, for a day after that retry (review N5)', async () => {
      const t = setup([hostedFile(1)]);
      await t.mirror.start();
      await settle(t.mirror);
      // First tried 47 hours ago, retried 23 hours ago; the retry's upload landed just now.
      await t.journal.putImport(await intent(2, { createdAt: NOW - 47 * 60 * 60_000, updatedAt: NOW - 23 * 60 * 60_000 }));
      t.appear(2, JUST_UPLOADED);
      t.events.emit({ type: 'added', tokens: [hostedFile(2).token] });
      await settle(t.mirror);
      expect(t.store.puts).toHaveLength(0);
    });

    it('is not adopted by a hosted item that existed before the upload began', async () => {
      const t = setup([hostedFile(1)]);
      await t.mirror.start();
      await settle(t.mirror);
      await t.journal.putImport(await intent(2));
      t.appear(2, { created_at: '2026-06-09T23:00:00Z' });
      t.events.emit({ type: 'added', tokens: [hostedFile(2).token] });
      await settle(t.mirror);
      expect(t.store.puts).toHaveLength(1);
    });

    it.each([
      ['forbidden (403)', { kind: 'forbidden', reason: 'storage' }],
      ['outside the library', { kind: 'not-found', reason: 'out-of-scope' }],
      ['an unreadable description', { kind: 'failed', reason: 'description-unparseable' }],
    ] as const)('is adopted, writing nothing, when the pod answers %s about the original (review N7: not held for ever)', async (_label, failure) => {
      const t = setup([hostedFile(1)]);
      await t.mirror.start();
      await settle(t.mirror);
      await t.journal.putImport(await intent(2));
      t.store.getFailure = failure;
      t.appear(2, JUST_UPLOADED);
      t.events.emit({ type: 'added', tokens: [hostedFile(2).token] });
      await settle(t.mirror);
      expect(t.store.puts).toHaveLength(0);
      expect(t.store.removed).toEqual([]);
      expect(t.mirror.stateOf(hostedFile(2).token)).toMatchObject({ kind: 'saved', descriptionUrl: POD_ITEM });
    });

    it('waits, copying nothing, while the pod cannot answer about the original (offline)', async () => {
      const t = setup([hostedFile(1)]);
      await t.mirror.start();
      await settle(t.mirror);
      await t.journal.putImport(await intent(2));
      t.store.getFailure = { kind: 'offline', reason: 'storage' };
      t.appear(2, JUST_UPLOADED);
      t.events.emit({ type: 'added', tokens: [hostedFile(2).token] });
      await settle(t.mirror);
      expect(t.store.puts).toHaveLength(0);
      expect(t.mirror.stateOf(hostedFile(2).token)).toMatchObject({ kind: 'pending' });
      t.store.getFailure = null;
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      await settle(t.mirror);
      expect(t.mirror.stateOf(hostedFile(2).token)).toMatchObject({ kind: 'saved', descriptionUrl: POD_ITEM });
    });

    it('is not adopted when the pod item it points at is gone', async () => {
      const t = setup([hostedFile(1)]);
      await t.mirror.start();
      await settle(t.mirror);
      await t.journal.putImport(await intent(2));
      t.store.missing.add(POD_ITEM);
      t.appear(2, JUST_UPLOADED);
      t.events.emit({ type: 'added', tokens: [hostedFile(2).token] });
      await settle(t.mirror);
      expect(t.store.puts).toHaveLength(1);
      expect(await t.journal.get(JOURNAL_ACCOUNT, hostedFile(2).token)).not.toHaveProperty('twin');
    });
  });

  it('only flags a twin whose pod item is gone: never copies it, never deletes anything', async () => {
    const t = setup([hostedFile(1)]);
    await twin(t.journal, 2);
    await t.mirror.start();
    await settle(t.mirror);
    t.store.missing.add(POD_ITEM);
    await t.mirror.verify(true, 0);
    await settle(t.mirror);
    expect(t.store.puts).toHaveLength(0);
    expect(t.store.removed).toEqual([]);
    expect(await t.journal.get(JOURNAL_ACCOUNT, hostedFile(2).token)).toMatchObject({ state: 'saved', twin: true, twinOriginalMissing: true });
    // Shown, not only journalled (review N6); and cleared once the pod has it again.
    expect(t.mirror.stateOf(hostedFile(2).token)).toMatchObject({ kind: 'saved', originalMissing: true });
    t.store.missing.delete(POD_ITEM);
    await t.mirror.verify(true, 0);
    await settle(t.mirror);
    expect(t.mirror.stateOf(hostedFile(2).token)).not.toHaveProperty('originalMissing');
  });

  it('writes no twin when there is no intent for it (the account was forgotten meanwhile)', async () => {
    const t = setup([hostedFile(1)]);
    await recordImportTwin(t.journal, JOURNAL_ACCOUNT, { token: hostedFile(2).token, descriptionUrl: POD_ITEM, sha256: await hex(png(2)) }, NOW);
    expect(await t.journal.get(JOURNAL_ACCOUNT, hostedFile(2).token)).toBeUndefined();
    expect(await t.journal.listImports(JOURNAL_ACCOUNT)).toEqual([]);
  });
});

describe('a rename in ArtCraft of an imported item (review N1: the pod original is left alone)', () => {
  const renamed = (n: number, title: string) => ({ ...hostedFile(n), maybe_title: title });

  it('is not written to the pod original when the edit event names the twin', async () => {
    const t = setup([hostedFile(1)]);
    await twin(t.journal, 2);
    t.appear(2);
    await t.mirror.start();
    await t.mirror.enqueue(hostedFile(2).token);
    await settle(t.mirror);
    t.hosted.files.set(hostedFile(2).token, renamed(2, 'Renamed in ArtCraft'));
    t.events.emit({ type: 'edited', token: hostedFile(2).token });
    await settle(t.mirror);
    expect(t.store.updates).toEqual([]);
    const state = t.mirror.stateOf(hostedFile(2).token);
    expect(state).toMatchObject({ kind: 'saved', descriptionUrl: POD_ITEM });
    expect(state).not.toHaveProperty('update');
    expect(state).not.toHaveProperty('updateFailed');
    expect(await t.journal.get(JOURNAL_ACCOUNT, hostedFile(2).token)).not.toHaveProperty('edit');
  });

  it('is not written by the verification pass (a rename made on another device or while ArtCraft was closed)', async () => {
    const t = setup([hostedFile(1)]);
    await twin(t.journal, 2);
    t.appear(2);
    await t.mirror.start();
    await t.mirror.enqueue(hostedFile(2).token);
    await settle(t.mirror);
    t.hosted.files.set(hostedFile(2).token, renamed(2, 'Renamed elsewhere'));
    await t.mirror.verify(true, 0);
    await settle(t.mirror);
    await t.mirror.verify(true, 0);
    await settle(t.mirror);
    expect(t.store.updates).toEqual([]);
    expect(await t.journal.get(JOURNAL_ACCOUNT, hostedFile(2).token)).not.toHaveProperty('edit');
  });

  it('is not written when it arrives before the import is recorded (the mirror had queued the item)', async () => {
    let open!: () => void;
    const t = setup([hostedFile(1)], undefined, new Promise<void>((resolve) => (open = resolve)));
    await t.mirror.start();
    await settle(t.mirror);
    await t.journal.putImport(await intent(2));
    t.appear(2, { ...JUST_UPLOADED, maybe_title: 'Renamed in ArtCraft' });
    void t.mirror.enqueue(hostedFile(2).token);
    await vi.advanceTimersByTimeAsync(0); // queued, waiting for its download
    t.events.emit({ type: 'edited', token: hostedFile(2).token });
    await vi.advanceTimersByTimeAsync(0);
    await recordImportTwin(t.journal, JOURNAL_ACCOUNT, { token: hostedFile(2).token, descriptionUrl: POD_ITEM, sha256: await hex(png(2)) }, NOW);
    open();
    await settle(t.mirror);
    await vi.advanceTimersByTimeAsync(60_000);
    await settle(t.mirror);
    expect(t.store.puts).toHaveLength(0);
    expect(t.store.updates).toEqual([]);
    expect(t.mirror.stateOf(hostedFile(2).token)).not.toHaveProperty('update');
    expect(await t.journal.get(JOURNAL_ACCOUNT, hostedFile(2).token)).toMatchObject({ state: 'saved', twin: true, descriptionUrl: POD_ITEM });
    expect(await t.journal.get(JOURNAL_ACCOUNT, hostedFile(2).token)).not.toHaveProperty('edit');
  });

  it('drops, unwritten, a marker a twin carries from an older build when ArtCraft starts', async () => {
    const t = setup([hostedFile(1), renamed(2, 'Renamed in ArtCraft')]);
    await twin(t.journal, 2);
    await t.journal.update(JOURNAL_ACCOUNT, hostedFile(2).token, { edit: { gen: 1, attempts: 0 }, writtenName: 'Original' }, NOW);
    await t.mirror.start();
    await settle(t.mirror);
    await vi.advanceTimersByTimeAsync(60_000);
    await settle(t.mirror);
    expect(t.store.updates).toEqual([]);
    expect(await t.journal.get(JOURNAL_ACCOUNT, hostedFile(2).token)).not.toHaveProperty('edit');
  });

  it('clears a copy-only name when the import is recorded over a row the mirror had written', async () => {
    const journal = createMemoryMirrorJournal();
    await journal.create({ ...JOURNAL_ACCOUNT, token: hostedFile(2).token, state: 'pending', attempts: 0, edit: { gen: 1, attempts: 0 }, writtenName: 'x', createdAt: 1, updatedAt: 1 });
    await twin(journal, 2);
    const row = await journal.get(JOURNAL_ACCOUNT, hostedFile(2).token);
    expect(row).toMatchObject({ twin: true });
    expect(row).not.toHaveProperty('edit');
    expect(row).not.toHaveProperty('writtenName');
  });
});

describe('the copy the mirror made of an item that turns out to be an import twin (review N3, N4, N11)', () => {
  const COPY = 'https://pod.example/alice/creative-assets/2026/06/desc1';
  /** A second mirror over the same journal and pod: what the next start of ArtCraft sees. */
  const reopen = (t: ReturnType<typeof setup>) =>
    new PodMirror({
      account: ACCOUNT,
      journal: t.journal,
      hosted: t.hosted,
      openStore: openFake(t.store),
      fetchPublicBytes: fakeBytes(t.hosted).fetch,
      session: fakeSession(),
      network: fakeNetwork(),
      events: fakeEvents(),
      random: () => 0.5,
    });
  /** Item 2 is copied with its put held open; `complete` is recorded while the put is writing. */
  async function twinLandsMidPut(t: ReturnType<typeof setup>, beforeRelease: () => void = () => undefined) {
    await t.mirror.start();
    await settle(t.mirror);
    let release!: () => void;
    t.store.gate = new Promise<void>((resolve) => (release = resolve));
    const before = t.store.puts.length;
    t.appear(2);
    void t.mirror.enqueue(hostedFile(2).token);
    for (let i = 0; i < 20 && t.store.puts.length === before; i++) await vi.advanceTimersByTimeAsync(0);
    expect(t.store.puts).toHaveLength(before + 1);
    await t.journal.putImport(await intent(2));
    await recordImportTwin(t.journal, JOURNAL_ACCOUNT, { token: hostedFile(2).token, descriptionUrl: POD_ITEM, sha256: await hex(png(2)) }, NOW);
    beforeRelease();
    t.store.gate = null;
    release();
    await settle(t.mirror);
  }

  it('removes the fresh copy when the twin is adopted after the put, and keeps the original', async () => {
    const t = setup([hostedFile(1)]);
    await twinLandsMidPut(t);
    expect(t.store.removed).toEqual([COPY]);
    expect(await t.journal.get(JOURNAL_ACCOUNT, hostedFile(2).token)).toMatchObject({ state: 'saved', twin: true, descriptionUrl: POD_ITEM });
    expect((await t.journal.getAccountState(JOURNAL_ACCOUNT))?.createdStrayCopies).toBeUndefined();
  });

  it('does not record its copy over the twin when the pod cannot say whether the original is there (N3)', async () => {
    const t = setup([hostedFile(1)]);
    await twinLandsMidPut(t, () => {
      t.store.getFailure = { kind: 'failed', reason: 'storage' };
    });
    expect(await t.journal.get(JOURNAL_ACCOUNT, hostedFile(2).token)).toMatchObject({ state: 'saved', twin: true, descriptionUrl: POD_ITEM });
    expect(t.store.removed).toEqual([COPY]);
    // The pod answers again: the next attempt adopts the twin, with no second put.
    t.store.getFailure = null;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await settle(t.mirror);
    expect(t.store.puts).toHaveLength(1);
    expect(t.mirror.stateOf(hostedFile(2).token)).toMatchObject({ kind: 'saved', descriptionUrl: POD_ITEM });
    expect(await t.journal.get(JOURNAL_ACCOUNT, hostedFile(2).token)).toMatchObject({ twin: true, descriptionUrl: POD_ITEM });
  });

  it('does not delete a copy another record pairs with, and keeps it listed (N11: the removal is pairing-checked)', async () => {
    const t = setup([hostedFile(1)]);
    // Item 3 holds item 2's bytes and is already saved at the address the store names those bytes by.
    t.store.fixedUrl = COPY;
    t.appear(3);
    await t.mirror.start();
    await t.mirror.enqueue(hostedFile(3).token);
    await settle(t.mirror);
    expect(t.mirror.stateOf(hostedFile(3).token)).toMatchObject({ kind: 'saved', descriptionUrl: COPY });
    await twinLandsMidPut(t);
    expect(t.store.removed).toEqual([]);
    expect(t.mirror.stateOf(hostedFile(3).token)).toMatchObject({ kind: 'saved', descriptionUrl: COPY });
    expect((await t.journal.getAccountState(JOURNAL_ACCOUNT))?.createdStrayCopies).toEqual([COPY]);
  });

  it('keeps a removal that failed listed and finishes it at the next start (N11: the failure is not swallowed)', async () => {
    const t = setup([hostedFile(1)]);
    t.store.removeFailures.push({ kind: 'offline', reason: 'storage' });
    await twinLandsMidPut(t);
    expect(t.store.removed).toEqual([]);
    expect((await t.journal.getAccountState(JOURNAL_ACCOUNT))?.createdStrayCopies).toEqual([COPY]);
    await t.mirror.stop();
    const next = reopen(t);
    await next.start();
    await settle(next);
    expect(t.store.removed).toEqual([COPY]);
    expect((await t.journal.getAccountState(JOURNAL_ACCOUNT))?.createdStrayCopies).toBeUndefined();
  });

  it('lists the copy the mirror had already saved when the import is recorded after it, and removes it at the next start (N4)', async () => {
    const t = setup([hostedFile(1)]);
    await t.mirror.start();
    await settle(t.mirror);
    t.appear(2);
    await t.mirror.enqueue(hostedFile(2).token);
    await settle(t.mirror);
    expect(t.mirror.stateOf(hostedFile(2).token)).toMatchObject({ kind: 'saved', descriptionUrl: COPY });
    // `complete` arrives late (the bytes could not be matched to the intent in time).
    await t.journal.putImport(await intent(2));
    await recordImportTwin(t.journal, JOURNAL_ACCOUNT, { token: hostedFile(2).token, descriptionUrl: POD_ITEM, sha256: await hex(png(2)) }, NOW);
    const row = await t.journal.get(JOURNAL_ACCOUNT, hostedFile(2).token);
    expect(row).toMatchObject({ state: 'saved', twin: true, descriptionUrl: POD_ITEM });
    expect(row).not.toHaveProperty('writtenName');
    expect(row).not.toHaveProperty('thumbnailNextAt');
    expect((await t.journal.getAccountState(JOURNAL_ACCOUNT))?.createdStrayCopies).toEqual([COPY]);
    await t.mirror.stop();
    const next = reopen(t);
    await next.start();
    await settle(next);
    expect(t.store.removed).toEqual([COPY]);
    expect(t.store.removed).not.toContain(POD_ITEM);
    expect(next.stateOf(hostedFile(2).token)).toMatchObject({ kind: 'saved', descriptionUrl: POD_ITEM });
  });

  it('never lists or removes a pod item the mirror found already there when the import is recorded after it (R1)', async () => {
    const t = setup([hostedFile(1)]);
    // The bytes are already a pod item of the person's (another month's shard): the put adopts it.
    const OWN = 'https://pod.example/alice/creative-assets/2026/06/own';
    t.store.fixedUrl = OWN;
    t.store.existed = true;
    await t.mirror.start();
    await settle(t.mirror);
    t.appear(2);
    await t.mirror.enqueue(hostedFile(2).token);
    await settle(t.mirror);
    expect(t.mirror.stateOf(hostedFile(2).token)).toMatchObject({ kind: 'saved', descriptionUrl: OWN });
    await t.journal.putImport(await intent(2));
    await recordImportTwin(t.journal, JOURNAL_ACCOUNT, { token: hostedFile(2).token, descriptionUrl: POD_ITEM, sha256: await hex(png(2)) }, NOW);
    expect(await t.journal.get(JOURNAL_ACCOUNT, hostedFile(2).token)).toMatchObject({ twin: true, descriptionUrl: POD_ITEM });
    expect((await t.journal.getAccountState(JOURNAL_ACCOUNT))?.createdStrayCopies ?? []).not.toContain(OWN);
    await t.mirror.stop();
    const next = reopen(t);
    await next.start();
    await settle(next);
    expect(t.store.removed).not.toContain(OWN);
  });

  it('leaves the copy of a row saved by an older build (no createdCopy flag) when the import is recorded after it (R1)', async () => {
    const journal = createMemoryMirrorJournal();
    await journal.create({ ...JOURNAL_ACCOUNT, token: hostedFile(2).token, state: 'saved', attempts: 0, descriptionUrl: COPY, sha256: 'ab'.repeat(32), createdAt: 1, updatedAt: 1 });
    await twin(journal, 2);
    expect(await journal.get(JOURNAL_ACCOUNT, hostedFile(2).token)).toMatchObject({ twin: true, descriptionUrl: POD_ITEM });
    expect((await journal.getAccountState(JOURNAL_ACCOUNT))?.createdStrayCopies).toBeUndefined();
  });

  it('records the address its put created the copy at, and none for a copy it found already there (F2)', async () => {
    const t = setup([hostedFile(1)]);
    await t.mirror.start();
    await settle(t.mirror);
    t.appear(2);
    await t.mirror.enqueue(hostedFile(2).token);
    await settle(t.mirror);
    const created = await t.journal.get(JOURNAL_ACCOUNT, hostedFile(2).token);
    expect(created?.createdCopyAt).toBe(created?.descriptionUrl);
    t.store.existed = true;
    t.appear(3);
    await t.mirror.enqueue(hostedFile(3).token);
    await settle(t.mirror);
    expect(await t.journal.get(JOURNAL_ACCOUNT, hostedFile(3).token)).not.toHaveProperty('createdCopyAt');
  });

  it('leaves a row another build moved away from the address it created (a downgrade re-saved it elsewhere) (F2)', async () => {
    const journal = createMemoryMirrorJournal();
    const OWN = 'https://pod.example/alice/creative-assets/2026/06/own';
    // Saved at COPY by this build, then re-queued and re-saved at the person's item OWN by a build that keeps the field.
    await journal.create({ ...JOURNAL_ACCOUNT, token: hostedFile(2).token, state: 'saved', attempts: 0, descriptionUrl: OWN, createdCopyAt: COPY, sha256: 'ab'.repeat(32), createdAt: 1, updatedAt: 1 });
    await twin(journal, 2);
    expect(await journal.get(JOURNAL_ACCOUNT, hostedFile(2).token)).toMatchObject({ twin: true, descriptionUrl: POD_ITEM });
    expect((await journal.getAccountState(JOURNAL_ACCOUNT))?.createdStrayCopies).toBeUndefined();
  });

  it('leaves the copy of a row saved by the interim build (createdCopy: true, no address) (F2)', async () => {
    const journal = createMemoryMirrorJournal();
    await journal.create({ ...JOURNAL_ACCOUNT, token: hostedFile(2).token, state: 'saved', attempts: 0, descriptionUrl: COPY, createdCopy: true, sha256: 'ab'.repeat(32), createdAt: 1, updatedAt: 1 });
    await twin(journal, 2);
    const state = await journal.getAccountState(JOURNAL_ACCOUNT);
    expect(state?.createdStrayCopies).toBeUndefined();
    expect(state?.strayCopies).toBeUndefined();
  });

  it('never removes an entry of the stray list older builds kept (it cannot be checked again) (F2)', async () => {
    const t = setup([hostedFile(1)]);
    await t.journal.updateAccountState(JOURNAL_ACCOUNT, { strayCopies: [COPY] });
    await t.mirror.start();
    await settle(t.mirror);
    expect(t.store.removed).toEqual([]);
    expect((await t.journal.getAccountState(JOURNAL_ACCOUNT))?.strayCopies).toEqual([COPY]);
  });
});
