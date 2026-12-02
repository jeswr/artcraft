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
const intent = async (n: number, extra: { createdAt?: number } = {}) => ({
  ...JOURNAL_ACCOUNT,
  sha256: await hex(png(n)),
  descriptionUrl: POD_ITEM,
  state: 'uploading' as const,
  createdAt: extra.createdAt ?? NOW,
  updatedAt: extra.createdAt ?? NOW,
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
    t.hosted.files.delete(hostedFile(2).token);
    t.events.emit({ type: 'deleted', token: hostedFile(2).token });
    await settle(t.mirror);
    expect(t.store.removed).toEqual([]);
    expect(t.mirror.stateOf(hostedFile(2).token)).toBeUndefined();
    expect(await t.journal.getImport(JOURNAL_ACCOUNT, await hex(png(2)))).toBeUndefined();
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
