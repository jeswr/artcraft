// AUTHORED-BY Claude Opus 5.6
// What the mirror tells the person: that the pod is not answering, what is worth a notice, what was not copied.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryMirrorJournal, type MirrorJournal } from './journal.js';
import { PodMirror, type PodMirrorOptions } from './mirror.js';
import { ACCOUNT, fakeBytes, fakeHosted, fakeNetwork, fakeSession, fakeStore, HOSTED_TOKEN_PREFIX, hostedFile, openFake } from './testing.js';
import type { HostedMediaFile, MirrorNotice } from './types.js';

const token = (n: number) => `${HOSTED_TOKEN_PREFIX}${n}`;
const NO_ANSWER = { kind: 'offline', reason: 'storage' } as const;
const SERVER_ERROR = { kind: 'failed', reason: 'storage' } as const;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-06-10T00:00:00Z'));
});
afterEach(() => {
  vi.useRealTimers();
});

function setup(files: HostedMediaFile[], { journal = createMemoryMirrorJournal(), ...overrides }: Partial<PodMirrorOptions> & { journal?: MirrorJournal } = {}) {
  const hosted = fakeHosted(files);
  const store = fakeStore();
  const network = fakeNetwork();
  const session = fakeSession();
  const open = openFake(store);
  const notices: MirrorNotice[] = [];
  const mirror = new PodMirror({
    account: ACCOUNT,
    journal,
    hosted,
    openStore: open,
    fetchPublicBytes: fakeBytes(hosted).fetch,
    session,
    network,
    random: () => 0.5,
    onNotice: (notice) => notices.push(notice),
    ...overrides,
  });
  return { hosted, store, network, session, open, mirror, journal, notices };
}

const settle = async (mirror: PodMirror, rounds = 20) => {
  for (let i = 0; i < rounds; i++) {
    await vi.advanceTimersByTimeAsync(0);
    await mirror.idle();
  }
};
const wait = async (mirror: PodMirror, ms: number) => {
  await vi.advanceTimersByTimeAsync(ms);
  await settle(mirror);
};

describe('a pod that does not answer', () => {
  it('is waited for at first, then said not to answer, until it takes something again', async () => {
    const t = setup([hostedFile(1)]);
    await t.mirror.start();
    await settle(t.mirror);
    expect(t.mirror.summary().podTrouble).toBeUndefined();
    t.store.putFailures.push(NO_ANSWER, NO_ANSWER);
    await t.mirror.enqueue(token(1));
    await settle(t.mirror);
    expect(t.mirror.summary().podTrouble).toBe('waiting');
    await wait(t.mirror, 6_000);
    expect(t.mirror.summary()).toMatchObject({ podTrouble: 'silent', counts: { pending: 1 } });
    await wait(t.mirror, 60_000);
    expect(t.mirror.stateOf(token(1))?.kind).toBe('saved');
    expect(t.mirror.summary().podTrouble).toBeUndefined();
  });

  it('is said so when its library cannot be opened either', async () => {
    const t = setup([]);
    t.open.fail = 'offline';
    await t.mirror.start();
    await settle(t.mirror);
    await wait(t.mirror, 6_000);
    expect(t.mirror.summary()).toMatchObject({ paused: 'store-unavailable', podTrouble: 'silent' });
    t.open.fail = null;
    await wait(t.mirror, 60_000);
    expect(t.mirror.summary()).toMatchObject({ paused: null });
    expect(t.mirror.summary().podTrouble).toBeUndefined();
  });

  it('is not blamed when this computer is offline, nor for a server error on one item', async () => {
    const t = setup([hostedFile(1)]);
    await t.mirror.start();
    await settle(t.mirror);
    for (let i = 0; i < 6; i++) t.store.putFailures.push(SERVER_ERROR);
    await t.mirror.enqueue(token(1));
    await settle(t.mirror);
    await wait(t.mirror, 30_000);
    expect(t.mirror.summary().podTrouble).toBeUndefined();
    t.store.putFailures.length = 0;
    t.store.putFailures.push(NO_ANSWER, NO_ANSWER, NO_ANSWER);
    await wait(t.mirror, 120_000);
    t.network.set(false);
    expect(t.mirror.summary().paused).toBe('offline');
    expect(t.mirror.summary().podTrouble).toBeUndefined();
  });

  it('that answers several items with errors is said to be failing, not silent', async () => {
    const t = setup([1, 2, 3, 4].map((n) => hostedFile(n)));
    t.store.libraryProbe = 'unknown';
    await t.mirror.start();
    await settle(t.mirror);
    for (let i = 0; i < 100; i++) t.store.putFailures.push(SERVER_ERROR);
    for (const n of [1, 2, 3, 4]) await t.mirror.enqueue(token(n));
    await settle(t.mirror);
    await wait(t.mirror, 60_000);
    expect(t.mirror.summary().podTrouble).toBe('failing');
  });

  it('is asked at once when the person says so, without waiting out the time between tries', async () => {
    const t = setup([hostedFile(1)]);
    await t.mirror.start();
    await settle(t.mirror);
    for (let i = 0; i < 100; i++) t.store.putFailures.push(NO_ANSWER);
    await t.mirror.enqueue(token(1));
    for (let i = 0; i < 60; i++) await wait(t.mirror, 60_000);
    t.store.putFailures.length = 0;
    t.mirror.recheckExposure();
    await settle(t.mirror);
    expect(t.mirror.stateOf(token(1))?.kind).toBe('saved');
  });

  it('is no longer news once nothing waits for it', async () => {
    const t = setup([hostedFile(1)]);
    await t.mirror.start();
    await settle(t.mirror);
    for (let i = 0; i < 3; i++) t.store.putFailures.push(NO_ANSWER);
    await t.mirror.enqueue(token(1));
    await settle(t.mirror);
    await wait(t.mirror, 6_000);
    expect(t.mirror.summary().podTrouble).toBe('silent');
    // Deleted in ArtCraft before it was ever copied.
    t.hosted.files.delete(token(1));
    await wait(t.mirror, 60_000);
    expect(t.mirror.summary().counts.pending).toBe(0);
    expect(t.mirror.summary().podTrouble).toBeUndefined();
  });
});

describe('notices', () => {
  it('tells of the first saved item once, not of the next ones, and not after a restart', async () => {
    const journal = createMemoryMirrorJournal();
    const files = [hostedFile(1), hostedFile(2), hostedFile(3)];
    const t = setup(files, { journal });
    await t.mirror.start();
    await settle(t.mirror);
    await t.mirror.enqueue(token(1));
    await settle(t.mirror);
    await t.mirror.enqueue(token(2));
    await settle(t.mirror);
    expect(t.notices).toEqual([{ kind: 'first-saved', what: 'image' }]);
    await t.mirror.stop();

    const again = setup(files, { journal });
    await again.mirror.start();
    await settle(again.mirror);
    await again.mirror.enqueue(token(3));
    await settle(again.mirror);
    expect(again.mirror.stateOf(token(3))?.kind).toBe('saved');
    expect(again.notices).toEqual([]);
  });

  it('says once how the library copy ended, with no notice for any picture, then or later', async () => {
    const journal = createMemoryMirrorJournal();
    const files = [hostedFile(1), hostedFile(2), hostedFile(3), hostedFile(4, { media_type: 'csv', media_class: 'dimensional' })];
    const fresh = hostedFile(5);
    const t = setup([...files, fresh], { journal });
    t.hosted.listing = t.hosted.listing.filter((file) => file !== fresh);
    await t.mirror.start();
    await settle(t.mirror);
    await t.mirror.startImport(4);
    await settle(t.mirror);
    expect(t.notices).toEqual([{ kind: 'library-copied', saved: 3, left: 1 }]);
    await t.mirror.enqueue(fresh.token);
    await settle(t.mirror);
    expect(t.mirror.stateOf(fresh.token)?.kind).toBe('saved');
    expect(t.notices).toHaveLength(1);
    await t.mirror.stop();

    const again = setup(files, { journal });
    await again.mirror.start();
    await settle(again.mirror);
    expect(again.notices).toEqual([]);
  });
});

describe('what was not copied', () => {
  it('names each item with its reason, and leaves out what nobody misses', async () => {
    const files = [
      hostedFile(1, { maybe_title: 'Fox', media_type: 'csv', media_class: 'dimensional' }),
      hostedFile(2, { maybe_title: 'Working file' }),
      hostedFile(3, { media_type: 'scene_json', media_class: 'project' }),
      hostedFile(4, { maybe_title: 'Fine' }),
      hostedFile(5, { maybe_title: 'Refused' }),
    ];
    const t = setup(files, { isIntermediate: (file) => file.token === token(2) });
    await t.mirror.start();
    await settle(t.mirror);
    await t.mirror.enqueue(token(6)); // gone from ArtCraft
    for (const n of [1, 2, 3, 4]) await t.mirror.enqueue(token(n));
    await settle(t.mirror);
    t.store.putFailures.push(...Array.from({ length: 10 }, () => ({ kind: 'forbidden', reason: 'storage' }) as const));
    await t.mirror.enqueue(token(5));
    for (let i = 0; i < 6; i++) await wait(t.mirror, 60_000);

    const list = await t.mirror.notCopied();
    expect(list.map(({ name, state }) => [name, state.kind]).sort()).toEqual([['Fox', 'skipped'], ['Refused', 'failed']]);
    const { counts } = t.mirror.summary();
    expect(counts.skipped - (counts.projects ?? 0) - (counts.notMissed ?? 0)).toBe(1);

    t.hosted.batchDown = true;
    expect((await t.mirror.notCopied()).map(({ name }) => name)).toEqual([null, null]);
  });
});
