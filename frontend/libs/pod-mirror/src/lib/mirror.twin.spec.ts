import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryMirrorJournal, type MirrorJournal, recordImportTwin } from './journal.js';
import { PodMirror } from './mirror.js';
import { ACCOUNT, fakeBytes, fakeEvents, fakeHosted, fakeNetwork, fakeSession, fakeStore, hostedFile, openFake, png, JOURNAL_ACCOUNT } from './testing.js';
import type { HostedMediaFile } from './types.js';

/**
 * An import twin: a hosted item that was made FROM a pod item. The pod already holds it, so the
 * mirror must treat the hosted token as saved at that pod description, from every source.
 */
const POD_ITEM = 'https://pod.example/alice/library/2026/06/original';

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-06-10T00:00:00Z'));
});
afterEach(() => vi.useRealTimers());

const hex = async (bytes: Uint8Array) =>
  [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource))].map((b) => b.toString(16).padStart(2, '0')).join('');

function setup(files: HostedMediaFile[], journal: MirrorJournal = createMemoryMirrorJournal()) {
  const hosted = fakeHosted(files);
  const store = fakeStore();
  const events = fakeEvents();
  const bytes = fakeBytes(hosted);
  const mirror = new PodMirror({
    account: ACCOUNT,
    journal,
    hosted,
    openStore: openFake(store),
    fetchPublicBytes: bytes.fetch,
    session: fakeSession(),
    network: fakeNetwork(),
    events,
    random: () => 0.5,
  });
  /** A hosted item that appears after the mirror started, with its bytes. */
  const appear = (n: number) => {
    t.hosted.files.set(hostedFile(n).token, hostedFile(n));
    bytes.bodies.set(hostedFile(n).media_links.cdn_url, png(n));
    t.hosted.listing = [hostedFile(n), ...t.hosted.listing];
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

const twin = async (journal: MirrorJournal, n: number) =>
  recordImportTwin(journal, JOURNAL_ACCOUNT, { token: hostedFile(n).token, descriptionUrl: POD_ITEM, sha256: await hex(png(n)) }, 1);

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
    await t.journal.putImport({ ...JOURNAL_ACCOUNT, sha256: await hex(png(2)), descriptionUrl: POD_ITEM, state: 'uploading', createdAt: 1, updatedAt: 1 });
    t.appear(2);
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
    await t.journal.putImport({ ...JOURNAL_ACCOUNT, sha256: await hex(png(9)), descriptionUrl: POD_ITEM, state: 'uploading', createdAt: 1, updatedAt: 1 });
    t.appear(2);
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
});
