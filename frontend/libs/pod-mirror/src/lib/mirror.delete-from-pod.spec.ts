// AUTHORED-BY Claude Opus 5.6
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryMirrorJournal, type MirrorJournal, recordImportTwin } from './journal.js';
import { PodMirror } from './mirror.js';
import { ACCOUNT, fakeBytes, fakeEvents, fakeHosted, fakeNetwork, fakePreservingEdit, fakeSession, fakeStore, hostedFile, JOURNAL_ACCOUNT, openFake } from './testing.js';
import type { MirrorAccount } from './types.js';

/** The person deletes a pod item from "My pod". The ArtCraft item stays, and the mirror must leave it at that. */
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-06-10T00:00:00Z'));
});
afterEach(() => vi.useRealTimers());

const TOKEN = hostedFile(2).token;
const TWIN_ITEM = 'https://pod.example/alice/library/2026/06/original';

function setup(journal: MirrorJournal = createMemoryMirrorJournal(), account: MirrorAccount = ACCOUNT) {
  const hosted = fakeHosted([hostedFile(1)]);
  hosted.user = account.username;
  const store = fakeStore();
  const events = fakeEvents();
  const bytes = fakeBytes(fakeHosted([hostedFile(1), hostedFile(2)]));
  const network = fakeNetwork();
  const mirror = new PodMirror({ account, journal, hosted, openStore: openFake(store), fetchPublicBytes: bytes.fetch, session: fakeSession(), network, events, editDescription: fakePreservingEdit, random: () => 0.5 });
  return { hosted, store, events, network, mirror, journal };
}
type World = ReturnType<typeof setup>;

const settle = async (mirror: PodMirror) => {
  for (let i = 0; i < 4; i++) {
    await vi.advanceTimersByTimeAsync(0);
    await mirror.idle();
  }
};

/** Item 2 is generated in ArtCraft and copied; returns the copy's address. */
async function copied(w: World): Promise<string> {
  await w.mirror.start();
  await settle(w.mirror);
  w.hosted.files.set(TOKEN, hostedFile(2));
  w.hosted.listing = [hostedFile(2), ...w.hosted.listing];
  w.events.emit({ type: 'added', tokens: [TOKEN] });
  await settle(w.mirror);
  const state = w.mirror.stateOf(TOKEN);
  if (state?.kind !== 'saved') throw new Error('not copied');
  return state.descriptionUrl;
}

const GONE = { kind: 'skipped', reason: 'removed-by-person' };

describe('news of a saved item', () => {
  it('names the address once it is on the pod, once, and a listener that throws or left changes nothing', async () => {
    const w = setup();
    const heard: string[] = [];
    w.mirror.onSaved(() => {
      throw new Error('faulty');
    });
    w.mirror.onSaved((url) => heard.push(url));
    w.mirror.onSaved((url) => heard.push(`left ${url}`))();
    const url = await copied(w);
    w.events.emit({ type: 'edited', token: TOKEN });
    await settle(w.mirror);
    expect(heard).toEqual([url]);
  });
});

describe('the question before a delete in ArtCraft', () => {
  it('counts the items whose pod copy goes too: not one that was never copied, nor one already deleted from the pod', async () => {
    const w = setup();
    const url = await copied(w);
    expect(w.mirror.copiesDeletedWith([TOKEN, hostedFile(1).token])).toBe(1);
    await w.mirror.deleteFromPod(url);
    expect(w.mirror.copiesDeletedWith([TOKEN])).toBe(0);
  });
});

describe('a copy that another account on this computer uses', () => {
  it('is counted before the question, and is the one that a delete keeps', async () => {
    const w = setup();
    const url = await copied(w);
    expect(await w.mirror.copiesKeptForOthers([TOKEN])).toBe(0);
    const other = { ...JOURNAL_ACCOUNT, username: 'someone_else' };
    await w.journal.create({ ...other, token: 'm_other', state: 'saved', attempts: 0, createdAt: 1, updatedAt: 1, descriptionUrl: url });
    expect(await w.mirror.copiesKeptForOthers([TOKEN, hostedFile(1).token])).toBe(1);
    w.events.emit({ type: 'deleted', token: TOKEN });
    await settle(w.mirror);
    expect(w.store.removed).toEqual([]);
  });

  it('is not one that this account holds twice and deletes in one go', async () => {
    const w = setup();
    const url = await copied(w);
    const twice = w.journal.isPairedElsewhere;
    await w.journal.create({ ...JOURNAL_ACCOUNT, token: 'm_twice', state: 'saved', attempts: 0, createdAt: 1, updatedAt: 1, descriptionUrl: url });
    expect(await twice(url, { ...JOURNAL_ACCOUNT, token: TOKEN })).toBe(true);
    expect(await w.mirror.copiesKeptForOthers([TOKEN])).toBe(0);
  });
});

describe('deleting a pod item', () => {
  it('in the desktop gallery only removes copies this account created here', async () => {
    const w = setup();
    const url = await copied(w);
    const scope = { onlyCopies: true };
    expect(await w.mirror.deleteFromPod(TWIN_ITEM, scope)).toBe('unverified');
    const imp = { ...JOURNAL_ACCOUNT, sha256: 'cd'.repeat(32), descriptionUrl: TWIN_ITEM };
    await w.journal.putImport({ ...imp, state: 'uploading', createdAt: 1, updatedAt: 1 });
    await recordImportTwin(w.journal, JOURNAL_ACCOUNT, { ...imp, token: 'm_imported' }, 1);
    expect(await w.mirror.deleteFromPod(TWIN_ITEM, scope)).toBe('unverified');
    expect(await w.journal.get(JOURNAL_ACCOUNT, 'm_imported')).toMatchObject({ state: 'saved', twin: true });
    expect(w.store.removed).toEqual([]);
    expect(await w.mirror.deleteFromPod(url, scope)).toBe('deleted');
    expect(w.store.removed).toEqual([url]);
  });

  it('deletes through the store, and nothing copies the item again or calls it missing', async () => {
    const w = setup();
    const url = await copied(w);
    expect(await w.mirror.deleteFromPod(url)).toBe('deleted');
    expect(w.store.removed).toEqual([url]);
    expect(w.mirror.stateOf(TOKEN)).toEqual(GONE);
    const gets = w.store.gets.length;
    w.events.emit({ type: 'added', tokens: [TOKEN] });
    w.events.emit({ type: 'edited', token: TOKEN });
    await w.mirror.reconcile();
    expect(await w.mirror.verify(true)).toMatchObject({ flagged: 0, requeued: 0 });
    await settle(w.mirror);
    expect(w.store.puts).toHaveLength(1);
    expect(w.store.gets.length).toBe(gets);
    expect(w.mirror.stateOf(TOKEN)).toEqual(GONE);
    expect(w.mirror.summary()).toMatchObject({ libraryMissing: null, goneFromArtcraft: 0 });

    // Nor after a restart, nor when the whole library is copied.
    await w.mirror.stop();
    await w.mirror.start();
    await settle(w.mirror);
    await w.mirror.startImport(2);
    await settle(w.mirror);
    expect(w.mirror.stateOf(TOKEN)).toEqual(GONE);
    expect(w.store.puts.length).toBe(2); // the import copied item 1, not item 2

    // Deleted in ArtCraft later: only the record goes, no second delete is asked of the pod.
    w.events.emit({ type: 'deleted', token: TOKEN });
    await settle(w.mirror);
    expect(w.mirror.stateOf(TOKEN)).toBeUndefined();
    expect(w.store.removed).toEqual([url]);
  });

  it('deletes an item no record knows (made by another app or device)', async () => {
    const w = setup();
    await w.mirror.start();
    await settle(w.mirror);
    expect(await w.mirror.deleteFromPod(TWIN_ITEM)).toBe('deleted');
    expect(w.store.removed).toEqual([TWIN_ITEM]);
  });

  it('deletes the original of an item added to ArtCraft, also when only the journal knows the twin', async () => {
    const w = setup();
    await w.mirror.start();
    await settle(w.mirror);
    await w.journal.putImport({ ...JOURNAL_ACCOUNT, sha256: 'cd'.repeat(32), descriptionUrl: TWIN_ITEM, state: 'uploading', createdAt: 1, updatedAt: 1 });
    await recordImportTwin(w.journal, JOURNAL_ACCOUNT, { token: TOKEN, descriptionUrl: TWIN_ITEM, sha256: 'cd'.repeat(32) }, 1);
    w.hosted.files.set(TOKEN, hostedFile(2));
    w.hosted.listing = [hostedFile(2), ...w.hosted.listing];
    expect(await w.mirror.deleteFromPod(TWIN_ITEM)).toBe('deleted');
    expect(await w.journal.get(JOURNAL_ACCOUNT, TOKEN)).toMatchObject({ state: 'skipped', lastError: 'removed-by-person', twin: true });
    await w.mirror.reconcile();
    await w.mirror.verify(true);
    await settle(w.mirror);
    expect(w.store.puts).toHaveLength(0);
    expect(w.mirror.stateOf(TOKEN)).toEqual(GONE);
  });

  it('keeps a copy another ArtCraft account on this computer uses, and changes nothing', async () => {
    const w = setup();
    const url = await copied(w);
    const before = await w.journal.get(JOURNAL_ACCOUNT, TOKEN);
    const other = { ...before!, username: 'bob_hosted|https://api.example', token: 'm_bob' };
    await w.journal.create(other);
    expect(await w.mirror.deleteFromPod(url)).toBe('shared');
    expect(w.store.removed).toEqual([]);
    expect({ ...(await w.journal.get(JOURNAL_ACCOUNT, TOKEN)), updatedAt: 0 }).toEqual({ ...before, updatedAt: 0 });
    expect(w.mirror.stateOf(TOKEN)).toMatchObject({ kind: 'saved', descriptionUrl: url });
  });

  it('puts everything back when the pod refuses', async () => {
    const w = setup();
    const url = await copied(w);
    w.store.removeFailures.push({ kind: 'forbidden', reason: 'storage' });
    w.store.withdrawResult = 'none';
    expect(await w.mirror.deleteFromPod(url)).toBe('failed');
    expect(w.mirror.stateOf(TOKEN)).toMatchObject({ kind: 'saved', descriptionUrl: url });
    // Still paired: a delete in ArtCraft still takes the copy with it.
    w.events.emit({ type: 'deleted', token: TOKEN });
    await settle(w.mirror);
    expect(w.store.removed).toEqual([url]);
  });

  it('leaves a delete that was cut off to be completed, and does not copy the item again meanwhile', async () => {
    const w = setup();
    const url = await copied(w);
    w.store.removeFailures.push({ kind: 'offline', reason: 'storage' });
    w.store.withdrawPending = async () => ({ ok: false, error: { kind: 'offline', reason: 'storage' } });
    w.store.pendingDeletes = [{ descriptionUrl: url, shardUrl: 'https://pod.example/alice/creative-assets/2026/06/', phase: 'intent' }];
    expect(await w.mirror.deleteFromPod(url)).toBe('finishing');
    expect(w.mirror.stateOf(TOKEN)).toEqual(GONE);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await settle(w.mirror);
    expect(w.store.vetoes).toContain(true);
    expect(w.store.removed).toContain(url);
    expect(w.store.puts).toHaveLength(1);
  });

  it('deletes nothing while offline, while the copy is being changed, or when the journal cannot be written', async () => {
    const w = setup();
    const url = await copied(w);
    w.network.set(false);
    expect(await w.mirror.deleteFromPod(url)).toBe('failed');
    w.network.set(true);
    await settle(w.mirror);
    const update = w.journal.update;
    w.journal.update = async () => Promise.reject(new Error('full'));
    expect(await w.mirror.deleteFromPod(url)).toBe('failed');
    w.journal.update = update;
    expect(w.store.removed).toEqual([]);
    expect(w.mirror.stateOf(TOKEN)).toMatchObject({ kind: 'saved' });
  });

  it('is honoured by another window that still thinks the copy is there', async () => {
    const journal = createMemoryMirrorJournal();
    const here = setup(journal);
    const url = await copied(here);
    const there = setup(journal);
    there.hosted.files.set(TOKEN, hostedFile(2));
    await there.mirror.start();
    await settle(there.mirror);
    expect(there.mirror.stateOf(TOKEN)).toMatchObject({ kind: 'saved' });
    expect(await here.mirror.deleteFromPod(url)).toBe('deleted');
    there.store.missing.add(url);
    await there.mirror.verify(true);
    await settle(there.mirror);
    expect(there.store.puts).toHaveLength(0);
    expect(there.mirror.stateOf(TOKEN)).toEqual(GONE);
  });
});
