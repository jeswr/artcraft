import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BytesError } from './bytes.js';
import { createMemoryMirrorJournal, type JournalRecord, type MirrorJournal } from './journal.js';
import type { MakeThumbnail } from './make-thumbnail.js';
import { PodMirror } from './mirror.js';
import { ACCOUNT, fakeBytes, fakeHosted, fakeNetwork, fakePreservingEdit, fakeSession, fakeStore, glb, hostedFile, JOURNAL_ACCOUNT, openFake, png, wav } from './testing.js';
import type { HostedMediaFile } from './types.js';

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

const bare = (n: number, overrides: Partial<HostedMediaFile> = {}) => hostedFile(n, { media_links: { cdn_url: `https://cdn.example/files/${n}.png` }, ...overrides });

function setup(files: HostedMediaFile[], make: MakeThumbnail | undefined, journal: MirrorJournal = createMemoryMirrorJournal()) {
  const hosted = fakeHosted(files);
  const store = fakeStore();
  const bytes = fakeBytes(hosted);
  const makeThumbnail = make && vi.fn(make);
  const mirror = new PodMirror({
    account: ACCOUNT,
    journal,
    hosted,
    openStore: openFake(store),
    fetchPublicBytes: bytes.fetch,
    session: fakeSession(),
    network: fakeNetwork(),
    random: () => 0.5,
    editDescription: fakePreservingEdit,
    thumbnailDelaysMs: [1_000, 1_000, 1_000],
    ...(makeThumbnail ? { makeThumbnail } : {}),
  });
  return { hosted, store, bytes, mirror, journal, makeThumbnail };
}

const small: MakeThumbnail = async () => new Blob([png(7) as BlobPart]);
const copy = async (t: ReturnType<typeof setup>, token: string) => {
  await t.mirror.start();
  await t.mirror.enqueue(token);
  await settle(t.mirror);
};

/** A saved item with no thumbnail, as an earlier version left it. */
async function savedBefore(t: ReturnType<typeof setup>, token: string, more: Partial<JournalRecord> = {}) {
  const url = `https://pod.example/alice/creative-assets/2026/06/${token}`;
  t.store.descriptions.set(url, `<${url}#it> a <https://schema.org/ImageObject>.`);
  await t.journal.create({ ...JOURNAL_ACCOUNT, token, state: 'saved', attempts: 0, createdAt: 1, updatedAt: 1, descriptionUrl: url, sha256: 'x', thumbnail: 'none', ...more });
}

describe('a thumbnail made here when the hosted side has none', () => {
  it('is attached from the bytes in hand once the item is saved', async () => {
    const file = bare(1);
    const t = setup([file], async (bytes, kind) => {
      expect(kind).toBe('image');
      expect(bytes.size).toBe(32);
      expect(t.mirror.stateOf(file.token)).toMatchObject({ kind: 'saved', thumbnail: 'waiting' });
      return new Blob([png(7) as BlobPart]);
    });
    await copy(t, file.token);
    expect(t.mirror.stateOf(file.token)).toMatchObject({ kind: 'saved', thumbnail: 'attached' });
    expect(t.store.attached).toHaveLength(1);
    expect(t.bytes.urls).toEqual([file.media_links.cdn_url]);
  });

  it.each([
    ['cannot be made', async () => undefined],
    ['fails', async () => Promise.reject(new Error('decoder'))],
    ['is not a picture', async () => new Blob(['<svg onload=alert(1)>'])],
  ] as [string, MakeThumbnail][])('never fails the item when it %s, and is not tried again', async (_name, make) => {
    const file = bare(1);
    const t = setup([file], make);
    await copy(t, file.token);
    expect(t.mirror.stateOf(file.token)).toMatchObject({ kind: 'saved', thumbnail: 'none' });
    expect(t.store.attached).toEqual([]);
    await t.mirror.stop();
    await t.mirror.start();
    await vi.advanceTimersByTimeAsync(60_000);
    await settle(t.mirror);
    expect(t.makeThumbnail).toHaveBeenCalledTimes(1);
  });

  it('is tried again later when it took too long, which says nothing about the file', async () => {
    const file = bare(1);
    let slow = true;
    const t = setup([file], async (...args) => (slow ? 'slow' : small(...args)));
    await copy(t, file.token);
    expect(t.mirror.stateOf(file.token)).toMatchObject({ kind: 'saved', thumbnail: 'waiting' });
    slow = false;
    await vi.advanceTimersByTimeAsync(5_000);
    await settle(t.mirror);
    expect(t.mirror.stateOf(file.token)).toMatchObject({ kind: 'saved', thumbnail: 'attached' });
  });

  it('comes after the hosted one has been retried', async () => {
    const file = hostedFile(1);
    const t = setup([file], small);
    t.bytes.bodies.delete('https://cdn.example/thumbs/1/512.png');
    await copy(t, file.token);
    expect(t.makeThumbnail).not.toHaveBeenCalled();
    for (let i = 0; i < 5; i++) {
      await vi.advanceTimersByTimeAsync(1_000);
      await settle(t.mirror);
    }
    expect(t.makeThumbnail).toHaveBeenCalledTimes(1);
    expect(t.mirror.stateOf(file.token)).toMatchObject({ thumbnail: 'attached' });
  });

  it('is not made for a 3D model or a sound', async () => {
    const mesh = bare(1, { media_type: 'glb', media_class: 'mesh' });
    const sound = bare(2, { media_type: 'wav', media_class: 'audio' });
    const t = setup([mesh, sound], small);
    t.bytes.bodies.set(mesh.media_links.cdn_url, glb());
    t.bytes.bodies.set(sound.media_links.cdn_url, wav());
    await copy(t, mesh.token);
    await t.mirror.enqueue(sound.token);
    await settle(t.mirror);
    for (const file of [mesh, sound]) expect(t.mirror.stateOf(file.token)).toMatchObject({ kind: 'saved', thumbnail: 'none' });
    expect(t.makeThumbnail).not.toHaveBeenCalled();
  });
});

describe('items copied before without a thumbnail', () => {
  it('get one at the next start, tried again when a download fails', async () => {
    const file = bare(1);
    const t = setup([file], small);
    await savedBefore(t, file.token);
    t.bytes.bodies.set(file.media_links.cdn_url, new BytesError('unavailable'));
    await t.mirror.start();
    await settle(t.mirror);
    expect(t.mirror.stateOf(file.token)).toMatchObject({ thumbnail: 'waiting' });
    t.bytes.bodies.set(file.media_links.cdn_url, png(1));
    await vi.advanceTimersByTimeAsync(1_500);
    await settle(t.mirror);
    expect(t.mirror.stateOf(file.token)).toMatchObject({ kind: 'saved', thumbnail: 'attached' });
    expect(t.store.puts).toEqual([]);
  });

  it('use the hosted thumbnail when there is one by now, without downloading the file', async () => {
    const file = hostedFile(1);
    const t = setup([file], small);
    await savedBefore(t, file.token);
    await t.mirror.start();
    await settle(t.mirror);
    expect(t.mirror.stateOf(file.token)).toMatchObject({ thumbnail: 'attached' });
    expect(t.bytes.urls).toEqual(['https://cdn.example/thumbs/1/512.png']);
  });

  it('are asked about once and not downloaded when they are 3D models', async () => {
    const mesh = bare(1, { media_type: 'glb', media_class: 'mesh' });
    const t = setup([mesh], small);
    await savedBefore(t, mesh.token);
    for (let i = 0; i < 2; i++) {
      await t.mirror.start();
      await settle(t.mirror);
      await t.mirror.stop();
    }
    expect(t.hosted.calls.filter((call) => call.startsWith('file:'))).toHaveLength(1);
    expect(t.bytes.urls).toEqual([]);
  });

  it('are left as they are when they came from the pod, and when nothing can make one', async () => {
    const file = bare(1);
    const fromPod = setup([file], small);
    await savedBefore(fromPod, file.token, { twin: true } as Partial<JournalRecord>);
    const cannot = setup([file], undefined);
    await savedBefore(cannot, file.token);
    for (const t of [fromPod, cannot]) {
      await t.mirror.start();
      await settle(t.mirror);
      expect(t.mirror.stateOf(file.token)).toMatchObject({ thumbnail: 'none' });
      expect(t.store.attached).toEqual([]);
    }
  });
});
