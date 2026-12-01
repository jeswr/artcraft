import type { MediaStoreError } from '@jeswr/pod-media-store';
import { createTypeIndex } from '@jeswr/pod-type-index';
import { createMemoryStorage } from '@jeswr/storage-client/memory';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { asPodStorePort, openCreativeAssetStore } from './assets-store.js';
import { createMemoryMirrorJournal, type MirrorJournal } from './journal.js';
import { PodMirror, type PodMirrorOptions } from './mirror.js';
import {
  ACCOUNT,
  JOURNAL_ACCOUNT,
  fakeBytes,
  fakeEvents,
  fakeHosted,
  fakeNetwork,
  fakePreservingEdit,
  fakeSession,
  fakeStore,
  hostedFile,
  openFake,
} from './testing.js';
import type { HostedMediaFile } from './types.js';

const FOREIGN = '<#it> <https://other.example/ns#rating> 5.';

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-06-10T00:00:00Z'));
});
afterEach(() => vi.useRealTimers());

const settle = async (mirror: PodMirror) => {
  await vi.advanceTimersByTimeAsync(0);
  await mirror.idle();
  await vi.advanceTimersByTimeAsync(0);
  await mirror.idle();
};

/** Hosted title changes, the way the app would have made them before announcing the edit. */
function rename(hosted: ReturnType<typeof fakeHosted>, file: HostedMediaFile, title: string) {
  hosted.files.set(file.token, { ...file, maybe_title: title });
}

function setup(files: HostedMediaFile[], overrides: Partial<PodMirrorOptions> = {}, journal: MirrorJournal = createMemoryMirrorJournal()) {
  const hosted = fakeHosted(files);
  const store = fakeStore();
  const session = fakeSession();
  const network = fakeNetwork();
  const events = fakeEvents();
  const mirror = new PodMirror({
    account: ACCOUNT,
    journal,
    hosted,
    openStore: openFake(store),
    fetchPublicBytes: fakeBytes(hosted).fetch,
    session,
    network,
    events,
    editDescription: fakePreservingEdit,
    random: () => 0.5,
    ...overrides,
  });
  return { hosted, store, session, network, events, mirror, journal };
}

async function saved(files: HostedMediaFile[], overrides: Partial<PodMirrorOptions> = {}) {
  const t = setup(files, overrides);
  await t.mirror.start();
  for (const file of files) await t.mirror.enqueue(file.token);
  await settle(t.mirror);
  return t;
}

const nameOnPod = (t: { store: ReturnType<typeof fakeStore> }, token: string, mirror: PodMirror) => {
  const state = mirror.stateOf(token);
  const url = state?.kind === 'saved' ? state.descriptionUrl : '';
  return t.store.descriptions.get(url) ?? '';
};

describe('an edit of a saved item reaches its pod description', () => {
  it('writes the new title, and writes nothing when the pod already says it', async () => {
    const file = hostedFile(1, { maybe_title: 'Fox' });
    const t = await saved([file]);
    rename(t.hosted, file, 'Red fox');
    t.events.emit({ type: 'edited', token: file.token });
    await settle(t.mirror);
    expect(nameOnPod(t, file.token, t.mirror)).toContain('"Red fox"');
    expect(t.mirror.stateOf(file.token)).toEqual(expect.not.objectContaining({ update: expect.anything() }));
    expect((await t.journal.get(JOURNAL_ACCOUNT, file.token))?.edit).toBeUndefined();

    // The same title announced again, and an edit that changed nothing hosted-side: no pod request.
    const before = t.store.updates.length;
    t.events.emit({ type: 'edited', token: file.token });
    await settle(t.mirror);
    expect(t.store.updates.length).toBe(before);
  });

  it('writes the title the hosted side has now when several edits arrive together', async () => {
    const file = hostedFile(1, { maybe_title: 'Fox' });
    const t = await saved([file]);
    rename(t.hosted, file, 'One');
    t.events.emit({ type: 'edited', token: file.token });
    rename(t.hosted, file, 'Two');
    t.events.emit({ type: 'edited', token: file.token });
    await settle(t.mirror);
    expect(nameOnPod(t, file.token, t.mirror)).toContain('"Two"');
    expect(nameOnPod(t, file.token, t.mirror)).not.toContain('"One"');
  });

  it('ignores an edit of an item the journal does not pair, without asking anyone', async () => {
    const stranger = hostedFile(9, { maybe_title: 'Not mine' });
    const t = await saved([hostedFile(1)]);
    t.hosted.files.set(stranger.token, stranger);
    t.hosted.calls.length = 0;
    t.events.emit({ type: 'edited', token: stranger.token });
    await settle(t.mirror);
    expect(t.store.updates).toHaveLength(0);
    expect(t.hosted.calls).toHaveLength(0);
  });

  it('writes nothing while another hosted account is signed in, and writes once the right one is back', async () => {
    const file = hostedFile(1, { maybe_title: 'Fox' });
    const t = await saved([file]);
    // The edit is owed (made while offline), then a different hosted account signs in.
    t.network.set(false);
    rename(t.hosted, file, 'Changed');
    t.events.emit({ type: 'edited', token: file.token });
    await settle(t.mirror);
    t.hosted.user = 'someone_else';
    t.network.set(true);
    await vi.advanceTimersByTimeAsync(60_000);
    await settle(t.mirror);
    expect(t.store.updates).toHaveLength(0);

    t.hosted.user = ACCOUNT.username;
    await vi.advanceTimersByTimeAsync(60_000);
    await settle(t.mirror);
    expect(nameOnPod(t, file.token, t.mirror)).toContain('"Changed"');
  });
});

describe('an edit is not lost', () => {
  it('waits while offline and is written once the connection returns', async () => {
    const file = hostedFile(1, { maybe_title: 'Fox' });
    const t = await saved([file]);
    t.network.set(false);
    rename(t.hosted, file, 'Offline edit');
    t.events.emit({ type: 'edited', token: file.token });
    await settle(t.mirror);
    expect(t.store.updates).toHaveLength(0);
    expect(t.mirror.stateOf(file.token)).toMatchObject({ kind: 'saved', update: 'updating' });
    expect(t.mirror.summary().counts).toMatchObject({ saved: 1, updating: 1, updateFailed: 0 });

    t.network.set(true);
    await vi.advanceTimersByTimeAsync(60_000);
    await settle(t.mirror);
    expect(nameOnPod(t, file.token, t.mirror)).toContain('"Offline edit"');
    expect(t.mirror.summary().counts.updating).toBe(0);
  });

  it('survives a restart: the marker is in the journal and the next run writes it', async () => {
    const file = hostedFile(1, { maybe_title: 'Fox' });
    const t = await saved([file]);
    t.session.set(false);
    rename(t.hosted, file, 'Signed out edit');
    t.events.emit({ type: 'edited', token: file.token });
    await settle(t.mirror);
    expect(t.store.updates).toHaveLength(0);
    await t.mirror.stop();
    expect((await t.journal.get(JOURNAL_ACCOUNT, file.token))?.edit).toBeDefined();

    const again = new PodMirror({
      account: ACCOUNT,
      journal: t.journal,
      hosted: t.hosted,
      openStore: openFake(t.store),
      fetchPublicBytes: fakeBytes(t.hosted).fetch,
      session: fakeSession(),
      editDescription: fakePreservingEdit,
      random: () => 0.5,
    });
    await again.start();
    await settle(again);
    expect(nameOnPod(t, file.token, again)).toContain('"Signed out edit"');
    expect((await t.journal.get(JOURNAL_ACCOUNT, file.token))?.edit).toBeUndefined();
    await again.stop();
  });

  it('applies an edit made while the first copy was still being written', async () => {
    const file = hostedFile(1, { maybe_title: 'Fox' });
    const t = setup([file]);
    let release!: () => void;
    t.store.gate = new Promise<void>((resolve) => (release = resolve));
    await t.mirror.start();
    await t.mirror.enqueue(file.token);
    await vi.advanceTimersByTimeAsync(0);
    // The copy read the title "Fox"; the person renames while it is in flight.
    rename(t.hosted, file, 'Renamed mid-copy');
    t.events.emit({ type: 'edited', token: file.token });
    release();
    await settle(t.mirror);
    expect(nameOnPod(t, file.token, t.mirror)).toContain('"Renamed mid-copy"');
    expect(t.mirror.stateOf(file.token)).toMatchObject({ kind: 'saved' });
  });

  it('catches up an edit made while ArtCraft was closed, on the verification pass and for changed items only', async () => {
    const files = [hostedFile(1, { maybe_title: 'One' }), hostedFile(2, { maybe_title: 'Two' }), hostedFile(3, { maybe_title: 'Three' })];
    const t = await saved(files);
    rename(t.hosted, files[1], 'Two, renamed on another device');
    await t.mirror.verify(true);
    await settle(t.mirror);
    expect(t.store.updates).toHaveLength(1);
    expect(nameOnPod(t, files[1].token, t.mirror)).toContain('renamed on another device');
    // A second pass finds everything matching: no further pod writes or reads for update.
    await t.mirror.verify(true);
    await settle(t.mirror);
    expect(t.store.updates).toHaveLength(1);
  });

  it('does not write for a record from before write-back existed; it adopts the hosted title as its start', async () => {
    const file = hostedFile(1, { maybe_title: 'Fox' });
    const t = await saved([file]);
    await t.journal.update(JOURNAL_ACCOUNT, file.token, { writtenName: undefined }, 1);
    await t.mirror.stop();
    const again = new PodMirror({ account: ACCOUNT, journal: t.journal, hosted: t.hosted, openStore: openFake(t.store), fetchPublicBytes: fakeBytes(t.hosted).fetch, session: fakeSession(), editDescription: fakePreservingEdit, random: () => 0.5 });
    await again.start();
    await again.verify(true);
    await settle(again);
    expect(t.store.updates).toHaveLength(0);
    expect((await t.journal.get(JOURNAL_ACCOUNT, file.token))?.writtenName).toBe('Fox');
    await again.stop();
  });
});

describe('an update that cannot be made is shown, not hidden', () => {
  const forbidden: MediaStoreError = { kind: 'forbidden', reason: 'storage' };

  it('ends as "update failed" when the pod keeps refusing, and a retry writes it once the pod allows it', async () => {
    const file = hostedFile(1, { maybe_title: 'Fox' });
    const t = await saved([file]);
    t.store.updateFailures.push(forbidden, forbidden, forbidden, forbidden);
    rename(t.hosted, file, 'Refused');
    t.events.emit({ type: 'edited', token: file.token });
    for (let i = 0; i < 6; i++) {
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      await settle(t.mirror);
    }
    expect(t.mirror.stateOf(file.token)).toMatchObject({ kind: 'saved', updateFailed: 'forbidden' });
    expect(t.mirror.summary().counts).toMatchObject({ saved: 1, updating: 0, updateFailed: 1 });
    const stopped = t.store.updates.length;
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(t.store.updates.length).toBe(stopped);

    t.store.updateFailures.length = 0;
    await t.mirror.retry(file.token);
    await settle(t.mirror);
    expect(nameOnPod(t, file.token, t.mirror)).toContain('"Refused"');
    expect(t.mirror.summary().counts.updateFailed).toBe(0);
  });

  it('reports a description the pod no longer has, and neither recreates nor deletes anything', async () => {
    const file = hostedFile(1, { maybe_title: 'Fox' });
    const t = await saved([file]);
    const state = t.mirror.stateOf(file.token);
    if (state?.kind !== 'saved') throw new Error('not saved');
    t.store.missing.add(state.descriptionUrl);
    rename(t.hosted, file, 'Gone');
    t.events.emit({ type: 'edited', token: file.token });
    for (let i = 0; i < 6; i++) {
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      await settle(t.mirror);
    }
    expect(t.mirror.stateOf(file.token)).toMatchObject({ kind: 'saved', updateFailed: 'description-gone' });
    expect(t.store.puts).toHaveLength(1);
    expect(t.store.removed).toHaveLength(0);
  });

  it('reports a description it cannot read', async () => {
    const file = hostedFile(1, { maybe_title: 'Fox' });
    const t = await saved([file]);
    const state = t.mirror.stateOf(file.token);
    if (state?.kind !== 'saved') throw new Error('not saved');
    t.store.descriptions.set(state.descriptionUrl, 'this is not turtle <<<');
    rename(t.hosted, file, 'Unreadable');
    t.events.emit({ type: 'edited', token: file.token });
    await settle(t.mirror);
    expect(t.mirror.stateOf(file.token)).toMatchObject({ kind: 'saved', updateFailed: 'invalid-description' });
    expect(t.store.descriptions.get(state.descriptionUrl)).toBe('this is not turtle <<<');
  });

  it('does not rename a description that other hosted items share', async () => {
    const files = [hostedFile(1, { maybe_title: 'A' }), hostedFile(2, { maybe_title: 'B' })];
    const t = setup(files);
    t.store.fixedUrl = 'https://pod.example/alice/creative-assets/2026/06/same';
    await t.mirror.start();
    for (const file of files) await t.mirror.enqueue(file.token);
    await settle(t.mirror);
    rename(t.hosted, files[0], 'A, renamed');
    t.events.emit({ type: 'edited', token: files[0].token });
    await settle(t.mirror);
    expect(t.mirror.stateOf(files[0].token)).toMatchObject({ updateFailed: 'shared-copy' });
    expect(t.store.updates).toHaveLength(0);
  });

  it('shows "update failed" when this build has no description editor, and writes once it has one', async () => {
    const file = hostedFile(1, { maybe_title: 'Fox' });
    const t = await saved([file], { editDescription: undefined });
    rename(t.hosted, file, 'No editor');
    t.events.emit({ type: 'edited', token: file.token });
    await settle(t.mirror);
    expect(t.mirror.stateOf(file.token)).toMatchObject({ kind: 'saved', updateFailed: 'unsupported' });
    expect(t.store.updates).toHaveLength(0);
    await t.mirror.stop();

    const later = new PodMirror({ account: ACCOUNT, journal: t.journal, hosted: t.hosted, openStore: openFake(t.store), fetchPublicBytes: fakeBytes(t.hosted).fetch, session: fakeSession(), editDescription: fakePreservingEdit, random: () => 0.5 });
    await later.start();
    await settle(later);
    expect(nameOnPod(t, file.token, later)).toContain('"No editor"');
    await later.stop();
  });
});

describe('against the real store and a memory pod', () => {
  const ROOT = 'https://pod.example/alice/';
  const WEB_ID = `${ROOT}profile/card#me`;

  async function podHarness(edit = fakePreservingEdit) {
    const storage = createMemoryStorage({ protocol: 'solid', root: ROOT });
    await storage.write(`${ROOT}profile/card`, `<${WEB_ID}> a <http://xmlns.com/foaf/0.1/Person>.`, { contentType: 'text/turtle', ifMatch: '*' });
    const journal = createMemoryMirrorJournal();
    const file = hostedFile(1, { maybe_title: 'Fox' });
    const hosted = fakeHosted([file]);
    const events = fakeEvents();
    const bytes = fakeBytes(hosted);
    const mirror = new PodMirror({
      account: ACCOUNT,
      journal,
      hosted,
      fetchPublicBytes: bytes.fetch,
      session: fakeSession(),
      network: fakeNetwork(),
      events,
      random: () => 0.5,
      editDescription: edit,
      openStore: async (signal, options) => {
        const opened = await openCreativeAssetStore({
          storage,
          features: storage.features,
          typeIndex: createTypeIndex({ storage, features: storage.features, profile: WEB_ID }),
          exposure: async () => 'private',
          journal: journal.deletesFor(WEB_ID, ROOT),
          allowUnknownExposureFor: options.allowUnknownExposureFor,
          signal,
        });
        return opened.ok ? { ok: true, store: asPodStorePort(opened.value, ROOT) } : { ok: false, reason: 'failed' };
      },
    });
    await mirror.start();
    await mirror.enqueue(file.token);
    await settle(mirror);
    const state = mirror.stateOf(file.token);
    if (state?.kind !== 'saved') throw new Error('not saved');
    const url = state.descriptionUrl;
    const read = async () => (await storage.read(url)).text();
    const foreignWrite = async () => storage.write(url, `${await read()}\n${FOREIGN}\n`, { contentType: 'text/turtle', ifMatch: '*' });
    return { storage, hosted, events, mirror, file, url, read, foreignWrite };
  }

  it('keeps a statement another app wrote when the title changes', async () => {
    const h = await podHarness();
    await h.foreignWrite();
    rename(h.hosted, h.file, 'Red fox');
    h.events.emit({ type: 'edited', token: h.file.token });
    await settle(h.mirror);
    const body = await h.read();
    expect(body).toContain('"Red fox"');
    expect(body).not.toContain('"Fox"');
    expect(body).toContain('https://other.example/ns#rating');
  });

  it('converges when the description changes between the read and the write', async () => {
    let raced = false;
    let foreign: (() => Promise<unknown>) | undefined;
    const h = await podHarness(async (url, body, contentType, patch) => {
      const edited = await fakePreservingEdit(url, body, contentType, patch);
      if (!raced) {
        raced = true;
        await foreign?.();
      }
      return edited;
    });
    foreign = h.foreignWrite;
    rename(h.hosted, h.file, 'Raced');
    h.events.emit({ type: 'edited', token: h.file.token });
    await settle(h.mirror);
    const body = await h.read();
    expect(raced).toBe(true);
    expect(body).toContain('"Raced"');
    expect(body).toContain('https://other.example/ns#rating');
    expect(h.mirror.stateOf(h.file.token)).toEqual(expect.not.objectContaining({ update: expect.anything(), updateFailed: expect.anything() }));
  });
});
