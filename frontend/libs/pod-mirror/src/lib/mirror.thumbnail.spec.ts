import { createTypeIndex } from '@jeswr/pod-type-index';
import { editAssetDocument } from '@jeswr/solid-creative-assets';
import type { StorageClient } from '@jeswr/storage-client';
import { createMemoryStorage } from '@jeswr/storage-client/memory';
import { Parser, type Quad } from 'n3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { asPodStorePort, openCreativeAssetStore } from './assets-store.js';
import { createMemoryMirrorJournal } from './journal.js';
import { PodMirror } from './mirror.js';
import { ACCOUNT, fakeBytes, fakeHosted, fakeNetwork, fakeSession, hostedFile } from './testing.js';

const ROOT = 'https://pod.example/alice/';
const WEB_ID = `${ROOT}profile/card#me`;
const FOREIGN = `
<#it> <https://other.example/ns#rating> 5.
<https://other.example/x> <https://other.example/ns#about> "kept".
<https://other.example/x> <https://other.example/ns#mentions> <#it>.
`;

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

const quads = (url: string, turtle: string): Set<string> =>
  new Set(new Parser({ baseIRI: url }).parse(turtle).map((q: Quad) => `${q.subject.value} ${q.predicate.value} ${q.object.termType}:${q.object.value}`));

/** One saved item whose thumbnail was not there at copy time, so it waits for the backfill. */
async function harness() {
  const storage: StorageClient = createMemoryStorage({ protocol: 'solid', root: ROOT });
  await storage.write(`${ROOT}profile/card`, `<${WEB_ID}> a <http://xmlns.com/foaf/0.1/Person>.`, { contentType: 'text/turtle', ifMatch: '*' });
  const journal = createMemoryMirrorJournal();
  const file = hostedFile(1, { maybe_title: 'Fox' });
  const hosted = fakeHosted([file]);
  const bytes = fakeBytes(hosted);
  const thumbUrl = 'https://cdn.example/thumbs/1/512.png';
  const thumbBody = bytes.bodies.get(thumbUrl);
  bytes.bodies.delete(thumbUrl);
  const mirror = new PodMirror({
    account: ACCOUNT,
    journal,
    hosted,
    fetchPublicBytes: bytes.fetch,
    session: fakeSession(),
    network: fakeNetwork(),
    random: () => 0.5,
    editDescription: editAssetDocument,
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
  if (state?.kind !== 'saved' || state.thumbnail !== 'waiting') throw new Error(`unexpected state ${JSON.stringify(state)}`);
  const url = state.descriptionUrl;
  const read = async () => (await storage.read(url)).text();
  const append = async (turtle: string) => storage.write(url, `${await read()}\n${turtle}\n`, { contentType: 'text/turtle', ifMatch: '*' });
  const podFiles = async () => {
    let text = '';
    const walk = async (container: string): Promise<void> => {
      for await (const entry of storage.listAll(container)) {
        text += `${entry.url}\n`;
        if (entry.url.endsWith('/')) await walk(entry.url);
      }
    };
    await walk(storage.root);
    return text;
  };
  const thumbFetches = () => bytes.urls.filter((u) => u === thumbUrl).length;
  return { mirror, file, url, read, append, podFiles, bytes, thumbUrl, thumbBody, thumbFetches };
}

describe('the late thumbnail backfill', () => {
  it('links the thumbnail and keeps every statement another app wrote', async () => {
    const h = await harness();
    await h.append(FOREIGN);
    const before = quads(h.url, await h.read());
    h.bytes.bodies.set(h.thumbUrl, h.thumbBody as Uint8Array);
    await vi.advanceTimersByTimeAsync(60_000);
    await settle(h.mirror);
    expect(h.mirror.stateOf(h.file.token)).toMatchObject({ kind: 'saved', thumbnail: 'attached' });
    const after = quads(h.url, await h.read());
    for (const quad of before) expect(after).toContain(quad);
    expect(after.size).toBeGreaterThan(before.size);
  });

  it('settles when the description cannot be edited safely: still saved, no thumbnail claimed, nothing tried again, nothing rewritten', async () => {
    const h = await harness();
    // A thumbnail link that leaves the document: the description reads as having none, and the editor refuses to touch it.
    await h.append('<#it> <https://schema.org/thumbnail> <https://other.example/t.png>.');
    const body = await h.read();
    h.bytes.bodies.set(h.thumbUrl, h.thumbBody as Uint8Array);
    await vi.advanceTimersByTimeAsync(60_000);
    await settle(h.mirror);
    expect(h.mirror.stateOf(h.file.token)).toMatchObject({ kind: 'saved', thumbnail: 'none' });
    expect(await h.read()).toBe(body);
    // Nothing was uploaded that no description links: no thumbnail file is on the pod at all.
    expect(await h.podFiles()).not.toContain('-thumb');
    const fetched = h.thumbFetches();
    await vi.advanceTimersByTimeAsync(3 * 24 * 60 * 60_000);
    await settle(h.mirror);
    expect(h.thumbFetches()).toBe(fetched);
    expect(h.mirror.stateOf(h.file.token)).toMatchObject({ thumbnail: 'none' });
  });
});
