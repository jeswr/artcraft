import { createTypeIndex } from '@jeswr/pod-type-index';
import { CLASSES } from '@jeswr/solid-creative-assets';
import { createMemoryStorage } from '@jeswr/storage-client/memory';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { asPodStorePort, type CreativeAssetStore, openCreativeAssetStore } from './assets-store.js';
import { BytesError } from './bytes.js';
import { createMemoryMirrorJournal, type JournalRecord } from './journal.js';
import { PodMirror } from './mirror.js';
import { ACCOUNT, fakeBytes, fakeHosted, fakeNetwork, fakeSession, HOSTED_TOKEN_PREFIX, hostedFile, hostedPrompt, JOURNAL_ACCOUNT, mp4, png, wav } from './testing.js';
import type { HostedMediaFile, SkipReason } from './types.js';

const ROOT = 'https://pod.example/alice/';
const WEB_ID = `${ROOT}profile/card#me`;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-06-10T00:00:00Z'));
});
afterEach(() => vi.useRealTimers());

const settle = async (mirror: PodMirror) => {
  for (let i = 0; i < 2; i++) {
    await vi.advanceTimersByTimeAsync(0);
    await mirror.idle();
  }
};

const sound = (n: number, overrides: Partial<HostedMediaFile> = {}): HostedMediaFile =>
  hostedFile(n, { media_type: 'wav', media_class: 'audio', media_links: { cdn_url: `https://cdn.example/files/${n}.wav` }, ...overrides });

async function harness(files: HostedMediaFile[]) {
  const storage = createMemoryStorage({ protocol: 'solid', root: ROOT });
  await storage.write(`${ROOT}profile/card`, `<${WEB_ID}> a <http://xmlns.com/foaf/0.1/Person>.`, { contentType: 'text/turtle', ifMatch: '*' });
  const journal = createMemoryMirrorJournal();
  const hosted = fakeHosted(files);
  const bytes = fakeBytes();
  const typeIndex = createTypeIndex({ storage, features: storage.features, profile: WEB_ID });
  let store: CreativeAssetStore | undefined;
  const mirror = new PodMirror({
    account: ACCOUNT,
    journal,
    hosted,
    fetchPublicBytes: bytes.fetch,
    session: fakeSession(),
    network: fakeNetwork(),
    random: () => 0.5,
    openStore: async (signal, options) => {
      const opened = await openCreativeAssetStore({
        storage,
        features: storage.features,
        typeIndex,
        exposure: async () => 'private',
        journal: journal.deletesFor(WEB_ID, ROOT),
        allowUnknownExposureFor: options.allowUnknownExposureFor,
        signal,
      });
      if (!opened.ok) return { ok: false, reason: 'failed' };
      store = opened.value;
      return { ok: true, store: asPodStorePort(opened.value, ROOT) };
    },
  });
  const items = async () => {
    const listed = await (store as CreativeAssetStore).list();
    if (!listed.ok) throw new Error(listed.error.reason);
    return listed.value.items;
  };
  const skippedEarlier = (token: string, more: Partial<JournalRecord> = {}, reason: SkipReason = 'audio-unsupported') =>
    journal.create({ ...JOURNAL_ACCOUNT, token, state: 'skipped', lastError: reason, attempts: 1, createdAt: 1, updatedAt: 1, ...more });
  return { storage, journal, hosted, bytes, mirror, items, typeIndex, skippedEarlier };
}

describe('music and sound effects', () => {
  it('are saved as audio, with their name, length and prompt', async () => {
    const file = sound(1, { maybe_title: 'Rain on a tent', maybe_duration_millis: 92_400, maybe_prompt_token: 'p_1' });
    const h = await harness([file]);
    h.hosted.prompts.set('p_1', hostedPrompt('p_1', { maybe_positive_prompt: 'gentle rain' }));
    h.bytes.bodies.set(file.media_links.cdn_url, wav());
    await h.mirror.start();
    await h.mirror.enqueue(file.token);
    await settle(h.mirror);
    expect(h.mirror.stateOf(file.token)).toMatchObject({ kind: 'saved', thumbnail: 'none' });
    const [item] = await h.items();
    expect(item?.value).toMatchObject({ kind: 'audio', asset: { name: 'Rain on a tent', duration: 'PT92.4S', encodingFormat: 'audio/wav' }, generation: { prompt: 'gentle rain' } });
    expect(item?.binaryUrl).toMatch(/\.wav$/);
    expect((await h.typeIndex.findAll([CLASSES.audio])).get(CLASSES.audio)).toHaveLength(1);
  });

  it('stay audio when the sound is in an MP4, whose first bytes cannot say so', async () => {
    const file = sound(1, { media_type: 'm4a' });
    const h = await harness([file]);
    h.bytes.bodies.set(file.media_links.cdn_url, mp4());
    await h.mirror.start();
    await h.mirror.enqueue(file.token);
    await settle(h.mirror);
    expect((await h.items())[0]?.value.kind).toBe('audio');
  });

  it('go by the bytes when the record says image', async () => {
    const file = hostedFile(1);
    const h = await harness([file]);
    h.bytes.bodies.set(file.media_links.cdn_url, wav());
    await h.mirror.start();
    await h.mirror.enqueue(file.token);
    await settle(h.mirror);
    expect((await h.items())[0]?.value.kind).toBe('audio');
  });

  it('skipped by an earlier version are copied at the next start; other skipped items are left alone', async () => {
    const file = sound(1);
    const h = await harness([file]);
    h.bytes.bodies.set(file.media_links.cdn_url, wav());
    await h.skippedEarlier(file.token);
    await h.skippedEarlier(`${HOSTED_TOKEN_PREFIX}2`, {}, 'scene');
    await h.mirror.start();
    await settle(h.mirror);
    expect(h.mirror.stateOf(file.token)).toMatchObject({ kind: 'saved' });
    expect(h.mirror.stateOf(`${HOSTED_TOKEN_PREFIX}2`)).toEqual({ kind: 'skipped', reason: 'scene' });
  });

  it('skipped as too large by a version with a lower limit are copied; over this limit too, they are not asked for again', async () => {
    const file = sound(1);
    const huge = sound(2);
    const h = await harness([file, huge]);
    h.bytes.bodies.set(file.media_links.cdn_url, wav());
    h.bytes.bodies.set(huge.media_links.cdn_url, new BytesError('too-large'));
    await h.skippedEarlier(file.token, {}, 'too-large');
    await h.skippedEarlier(huge.token, {}, 'too-large');
    await h.mirror.start();
    await settle(h.mirror);
    expect(h.mirror.stateOf(file.token)).toMatchObject({ kind: 'saved' });
    expect(h.mirror.stateOf(huge.token)).toEqual({ kind: 'skipped', reason: 'too-large' });
    const asked = h.bytes.urls.length;
    await h.mirror.stop();
    await h.mirror.start();
    await settle(h.mirror);
    expect(h.bytes.urls).toHaveLength(asked);
  });

  it('of a type an earlier version did not know are tried once more, and only once', async () => {
    const file = sound(1);
    const odd = sound(2);
    const h = await harness([file, odd]);
    h.bytes.bodies.set(file.media_links.cdn_url, wav());
    h.bytes.bodies.set(odd.media_links.cdn_url, new TextEncoder().encode('not a sound'));
    await h.skippedEarlier(file.token, {}, 'unsupported-type');
    await h.skippedEarlier(odd.token, {}, 'unsupported-type');
    await h.mirror.start();
    await settle(h.mirror);
    expect(h.mirror.stateOf(file.token)).toMatchObject({ kind: 'saved' });
    expect(h.mirror.stateOf(odd.token)).toEqual({ kind: 'skipped', reason: 'unsupported-type' });
    const asked = h.bytes.urls.length;
    await h.mirror.stop();
    await h.mirror.start();
    await settle(h.mirror);
    expect(h.bytes.urls).toHaveLength(asked);
  });

  it('skipped in an import the person cancelled wait for the next import', async () => {
    const old = sound(1);
    const newest = hostedFile(2);
    const h = await harness([old, newest]);
    h.bytes.bodies.set(old.media_links.cdn_url, wav());
    await h.journal.ensureBaseline(JOURNAL_ACCOUNT, { kind: 'item', token: newest.token, createdAt: Date.parse(newest.created_at) });
    await h.journal.updateAccountState(JOURNAL_ACCOUNT, { import: { state: 'cancelled', walked: 2 } });
    await h.skippedEarlier(old.token, { source: 'import' });
    await h.mirror.start();
    await settle(h.mirror);
    expect(h.mirror.stateOf(old.token)).toBeUndefined();
    expect(await h.journal.get(JOURNAL_ACCOUNT, old.token)).toBeUndefined();
    h.bytes.bodies.set(newest.media_links.cdn_url, png());
    await h.mirror.startImport();
    await vi.advanceTimersByTimeAsync(100);
    await settle(h.mirror);
    expect(h.mirror.stateOf(old.token)).toMatchObject({ kind: 'saved' });
  });
});
