// AUTHORED-BY Claude Opus 5.5
import type { ExposureCheck, MediaStoreError, Result } from '@jeswr/pod-media-store';
import { openProjectDocumentStore, type ProjectDocumentStore } from '@jeswr/pod-media-store/documents';
import { createTypeIndex } from '@jeswr/pod-type-index';
import { createMemoryStorage } from '@jeswr/storage-client/memory';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openCreativeAssetStore } from './assets-store.js';
import { boardGridEntries, type BoardSnapshot, buildPodBoardContent, type CanvasSnapshot, canvasEntries, jsonHash, partitionBoardMedia } from './board-content.js';
import { createMemoryBoardJournal } from './board-journal.js';
import { BoardMirror, type BoardSource, recordBoardDeletion } from './board-mirror.js';
import { createMemoryMirrorJournal } from './journal.js';
import { fakeNetwork, fakeSession } from './testing.js';
import type { ItemState, PauseReason } from './types.js';

const ROOT = 'https://pod.example/alice/';
const WEB_ID = `${ROOT}profile/card#me`;
const OWNER = 'user_alice';
const DEBOUNCE = 2000;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-10T00:00:00Z'));
});
afterEach(() => vi.useRealTimers());

describe('BoardMirror', () => {
  it('copies an owned board to the pod as a project document with its saved items as members', async () => {
    const h = await harness();
    h.assets.set('m_1', { kind: 'saved', descriptionUrl: `${ROOT}creative-assets/2026/12/a`, thumbnail: 'none' });
    h.source.set(board('b1', { items: { i1: image('i1', 'm_1') } }));
    await h.start();
    expect(h.mirror.stateOf('b1')).toEqual({ kind: 'saved' });
    const [row] = h.journal.rows();
    const got = await h.docs.get(row!.copyId);
    if (!got.ok) throw new Error(got.error.reason);
    expect(got.value.description.name).toBe('Colour studies');
    expect(got.value.description.hasPart).toEqual([`${ROOT}creative-assets/2026/12/a#it`]);
    expect(JSON.stringify(got.value.content)).not.toMatch(/m_1|cdn/);
  });

  it('mints one random copy id per board, records it before writing, and keeps it across edits (D1)', async () => {
    const h = await harness();
    h.source.set(board('b1'));
    const putSeesRow: boolean[] = [];
    h.onPut = () => putSeesRow.push(h.journal.rows().length === 1);
    await h.start();
    const first = h.journal.rows()[0]!.copyId;
    h.source.set(board('b1', { name: 'Evening colours' }));
    await h.settle(DEBOUNCE);
    expect(h.journal.rows().map((r) => r.copyId)).toEqual([first]);
    expect(putSeesRow.every(Boolean)).toBe(true);
    expect(h.puts()).toBe(2);
    const got = await h.docs.get(first);
    expect(got.ok && got.value.description.name).toBe('Evening colours');
  });

  it('copies only the signed-in account’s boards; unassigned and other accounts’ boards stay local (D1)', async () => {
    const h = await harness();
    h.source.set(board('mine'));
    h.source.set(board('legacy', { ownerId: null }));
    h.source.set(board('theirs', { ownerId: 'user_bob' }));
    await h.start();
    expect(h.journal.rows().map((r) => r.boardId)).toEqual(['mine']);
    expect(h.mirror.stateOf('legacy')).toEqual({ kind: 'not-owned', owner: 'none' });
    expect(h.mirror.stateOf('theirs')).toEqual({ kind: 'not-owned', owner: 'other' });
    // Assigning the board to the account copies it.
    h.source.set(board('legacy', { ownerId: OWNER }));
    await h.settle(DEBOUNCE);
    expect(h.mirror.stateOf('legacy')).toEqual({ kind: 'saved' });
  });

  it('debounces edits into one write and skips a write when nothing changed', async () => {
    const h = await harness();
    h.source.set(board('b1'));
    await h.start();
    const before = h.puts();
    for (let i = 0; i < 5; i++) {
      h.source.set(board('b1', { name: `Name ${i}` }));
      await vi.advanceTimersByTimeAsync(DEBOUNCE / 4);
    }
    expect(h.puts()).toBe(before);
    await h.settle(DEBOUNCE);
    expect(h.puts()).toBe(before + 1);
    // An unrelated change (asset mirror noise, an identical board) costs no pod write.
    h.source.set(board('b1', { name: 'Name 4' }));
    h.assets.set('m_other', { kind: 'pending', attempts: 0 });
    await h.settle(DEBOUNCE);
    expect(h.puts()).toBe(before + 1);
  });

  it('rewrites a board when one of its pending items is saved, so it becomes a member', async () => {
    const h = await harness();
    h.assets.set('m_1', { kind: 'pending', attempts: 0 });
    h.source.set(board('b1', { items: { i1: image('i1', 'm_1') } }));
    await h.start();
    const copyId = h.journal.rows()[0]!.copyId;
    expect((await h.docs.get(copyId)).ok && (await h.docs.get(copyId))).toBeTruthy();
    h.assets.set('m_1', { kind: 'saved', descriptionUrl: `${ROOT}creative-assets/2026/12/a`, thumbnail: 'none' });
    await h.settle(DEBOUNCE);
    const got = await h.docs.get(copyId);
    expect(got.ok && got.value.description.hasPart).toEqual([`${ROOT}creative-assets/2026/12/a#it`]);
  });

  it('refuses a board whose text, links or canvas hold a hosted media URL and writes nothing (D5)', async () => {
    const h = await harness();
    h.source.set(board('b1', { items: { t: { id: 't', kind: 'text', text: 'https://cdn-2.fakeyou.com/media/a.png' } } }));
    h.source.set(board('b2'));
    h.canvases.set('b2', { nodes: { n: { id: 'n', kind: 'text', text: 'https://cdn.storyteller.ai/x.png' } }, rootOrder: ['n'] });
    await h.start();
    expect(h.mirror.stateOf('b1')).toEqual({ kind: 'refused', reason: 'hosted-url' });
    expect(h.mirror.stateOf('b2')).toEqual({ kind: 'refused', reason: 'hosted-url' });
    expect(h.puts()).toBe(0);
    expect(h.journal.rows()).toEqual([]);
  });

  it('does not write a copy that Boards on my pod would refuse, and says so; the local board is kept', async () => {
    const h = await harness();
    const link = { id: 'l', kind: 'link', url: 'https://user:pw@example.org/', title: 'example.org', description: '', image: null, sectionId: null, createdAt: 1, tags: [], aspect: 1, rating: 0 };
    h.source.set(board('b1', { items: { l: link } }));
    // Nested deeper than the restore accepts.
    h.source.set(board('b2'));
    const nodes: Record<string, { id: string; kind: string } & Record<string, unknown>> = {};
    for (let i = 0; i <= 65; i++) nodes[`d${i}`] = { id: `d${i}`, kind: 'group', parentId: i === 0 ? null : `d${i - 1}`, childIds: i < 65 ? [`d${i + 1}`] : [], x: 0, y: 0, width: 1, height: 1, rotation: 0, zIndex: 0 };
    h.canvases.set('b2', { nodes, rootOrder: ['d0'] });
    await h.start();
    expect(h.mirror.stateOf('b1')).toEqual({ kind: 'refused', reason: 'unrestorable' });
    expect(h.mirror.stateOf('b2')).toEqual({ kind: 'refused', reason: 'unrestorable' });
    expect(h.puts()).toBe(0);
    expect(h.source.get('b1')?.items['l']).toEqual(link);
    // Once the board can come back, it is copied.
    h.source.set(board('b1', { items: { l: { ...link, url: 'https://example.org/' } } }));
    await h.settle(DEBOUNCE);
    expect(h.mirror.stateOf('b1')).toEqual({ kind: 'saved' });
  });

  it('never writes without a pod session, offline, or while the asset mirror is paused', async () => {
    const h = await harness();
    h.source.set(board('b1'));
    h.session.set(false);
    await h.start();
    expect(h.puts()).toBe(0);
    expect(h.mirror.summary().paused).toBe('session');
    h.network.set(false);
    h.session.set(true);
    await h.settle(0);
    expect(h.puts()).toBe(0);
    expect(h.mirror.summary().paused).toBe('offline');
    h.gate.set('exposed');
    h.network.set(true);
    await h.settle(0);
    expect(h.puts()).toBe(0);
    expect(h.mirror.summary().paused).toBe('exposed');
    h.gate.set(null);
    await h.settle(0);
    expect(h.mirror.stateOf('b1')).toEqual({ kind: 'saved' });
  });

  // Finding 7 of the 23 December review: six 503 answers used to end in a permanent "failed".
  it.each([
    ['a server error or throttling (5xx, 429)', { kind: 'failed', reason: 'storage' }],
    ['retries used up on a busy document', { kind: 'failed', reason: 'retries-exhausted' }],
    ['no network answer', { kind: 'offline', reason: 'storage' }],
  ] as const)('keeps trying through %s and saves by itself once the pod recovers', async (_name, error) => {
    const h = await harness();
    h.source.set(board('b1'));
    h.failPuts = error;
    await h.start();
    // Well over the attempts after which a lasting error waits for the person.
    for (let i = 0; i < 20; i++) await h.settle(10 * 60_000);
    expect(h.mirror.stateOf('b1')).toMatchObject({ kind: 'waiting' });
    const puts = h.puts();
    await h.settle(60 * 60_000);
    // Still trying, and at the slowest pace, not in a tight loop.
    expect(h.puts()).toBeGreaterThan(puts);
    expect(h.puts() - puts).toBeLessThan(60);
    h.failPuts = null;
    await h.settle(10 * 60_000);
    expect(h.mirror.stateOf('b1')).toEqual({ kind: 'saved' });
    expect(h.journal.rows()[0]).toMatchObject({ attempts: 0 });
  });

  it('retries a write that fails for good with back-off, then waits for the person, who can retry', async () => {
    const h = await harness();
    h.source.set(board('b1'));
    h.failPuts = { kind: 'failed', reason: 'unexpected' };
    await h.start();
    expect(h.mirror.stateOf('b1')).toMatchObject({ kind: 'waiting', attempts: 1 });
    for (let i = 0; i < 10; i++) await h.settle(10 * 60_000);
    expect(h.mirror.stateOf('b1')).toEqual({ kind: 'failed', reason: 'store' });
    const attempts = h.puts();
    await h.settle(60 * 60_000);
    expect(h.puts()).toBe(attempts);
    h.failPuts = null;
    h.journal.failWrites = true;
    await expect(h.mirror.retry('b1')).rejects.toMatchObject({ kind: 'unavailable' });
    expect(h.mirror.stateOf('b1')).toEqual({ kind: 'failed', reason: 'store' });
    h.journal.failWrites = false;
    await h.mirror.retry('b1');
    await h.settle(0);
    expect(h.mirror.stateOf('b1')).toEqual({ kind: 'saved' });
  });

  it('preserves a changed copy until the person chooses Replace and the journal records it', async () => {
    const h = await harness();
    h.source.set(board('b1'));
    await h.start();
    const row = h.journal.rows()[0]!;
    const got = await h.docs.get(row.copyId);
    if (!got.ok) throw new Error('missing');
    const foreign = await h.docs.put({ localId: row.copyId, name: 'Changed on the pod', hasPart: [], dateCreated: new Date(), dateModified: new Date(), json: '{"other":true}', ifMatch: got.value.version });
    expect(foreign.ok).toBe(true);
    h.source.set(board('b1', { name: 'Local edit' }));
    await h.settle(DEBOUNCE);
    expect(h.mirror.stateOf('b1')).toEqual({ kind: 'failed', reason: 'conflict' });
    expect((await h.docs.get(row.copyId)).ok && (await h.docs.get(row.copyId))).toMatchObject({ value: { description: { name: 'Changed on the pod' } } });
    await h.mirror.retry('b1');
    await h.settle(0);
    expect(h.mirror.stateOf('b1')).toEqual({ kind: 'failed', reason: 'conflict' });
    h.journal.failWrites = true;
    await expect(h.mirror.retry('b1', 'replace')).rejects.toMatchObject({ kind: 'unavailable' });
    expect(h.mirror.stateOf('b1')).toEqual({ kind: 'failed', reason: 'conflict' });
    h.journal.failWrites = false;
    await h.mirror.retry('b1', 'replace');
    await h.settle(0);
    expect(h.mirror.stateOf('b1')).toEqual({ kind: 'saved' });
    const after = await h.docs.get(row.copyId);
    expect(after.ok && after.value.description.name).toBe('Local edit');
  });

  it.each([false, true])('recovers a landed Replace after restart (later pod rename: %s)', async (renamed) => {
    const h = await conflictingBoard();
    const put = h.store.put.bind(h.store);
    vi.spyOn(h.store, 'put').mockImplementationOnce(async (input) => {
      expect((await put(input)).ok).toBe(true);
      return { ok: false, error: { kind: 'offline', reason: 'storage' } };
    });
    await h.mirror.retry('b1', 'replace');
    await h.settle(0);
    await h.mirror.stop();
    const { copyId } = h.journal.rows()[0]!;
    if (renamed) {
      const landed = await h.docs.get(copyId);
      if (!landed.ok) throw new Error(landed.error.reason);
      expect((await h.docs.put({ localId: copyId, name: 'Renamed on pod', json: JSON.stringify(landed.value.content),
        hasPart: [], dateCreated: new Date(), dateModified: new Date(), ifMatch: landed.value.version })).ok).toBe(true);
    }
    h.source.set(board('b1', { name: 'After restart' }));
    await (await h.restart()).start();
    if (renamed) {
      expect(h.mirror.stateOf('b1')).toEqual({ kind: 'failed', reason: 'conflict' });
      expect(await h.docs.get(copyId)).toMatchObject({ value: { description: { name: 'Renamed on pod' } } });
      return;
    }
    expect(h.mirror.stateOf('b1')).toEqual({ kind: 'saved' });
    expect(await h.docs.get(copyId)).toMatchObject({ value: { description: { name: 'After restart' } } });
    expect(h.journal.rows()[0]!.confirmed).toBeUndefined();
    expect(h.journal.rows()[0]!.conflictVersion).toBeUndefined();
  });

  it.each([false, true])('uses a create-only put when the Replace target disappears (reappears: %s)', async (reappears) => {
    const h = await conflictingBoard();
    const { copyId } = h.journal.rows()[0]!;
    expect((await h.docs.delete(copyId, {})).ok).toBe(true);
    const put = h.store.put.bind(h.store);
    const attempts = vi.spyOn(h.store, 'put').mockImplementation(async (input) => {
      if (reappears && !input.ifMatch) {
        expect((await h.docs.put({ ...input, name: 'Reappeared' })).ok).toBe(true);
      }
      return put(input);
    });
    await h.mirror.retry('b1', 'replace');
    await h.settle(0);
    expect(attempts.mock.calls.map(([input]) => input.ifMatch)).toEqual([expect.any(Object), undefined]);
    expect(h.mirror.stateOf('b1')).toEqual(reappears ? { kind: 'failed', reason: 'conflict' } : { kind: 'saved' });
    expect(await h.docs.get(copyId)).toMatchObject({ value: { description: { name: reappears ? 'Reappeared' : 'Local replacement' } } });
  });

  it.each([true, false])('refreshes a stale Replace choice before accepting a second click (recorded validators: %s)', async (recorded) => {
    const h = await conflictingBoard();
    const { copyId, conflictVersion } = h.journal.rows()[0]!;
    const changed = await h.docs.put({ localId: copyId, name: 'Changed again', hasPart: [], json: '{}',
      dateCreated: new Date(), dateModified: new Date(), ifMatch: conflictVersion });
    if (!changed.ok) throw new Error(changed.error.reason);
    // Another window revised the conflict. Older records may be missing the validators.
    await h.journal.patch(WEB_ID, ROOT, 'b1', { conflictVersion: recorded ? changed.value.version : undefined });
    await expect(h.mirror.retry('b1', 'replace')).resolves.toBe(recorded ? 'conflict-changed' : 'rechecking');
    await h.settle(0);
    expect(await h.docs.get(copyId)).toMatchObject({ value: { description: { name: 'Changed again' } } });
    await h.mirror.retry('b1', 'replace');
    await h.settle(0);
    expect(await h.docs.get(copyId)).toMatchObject({ value: { description: { name: 'Local replacement' } } });
  });

  it('ignores a late Replace when there is no longer a conflict', async () => {
    const h = await conflictingBoard();
    await h.mirror.retry('b1', 'replace');
    await h.settle(0);
    expect(h.mirror.stateOf('b1')).toEqual({ kind: 'saved' });
    const put = vi.spyOn(h.store, 'put');
    await expect(h.mirror.retry('b1', 'replace')).resolves.toBeUndefined();
    await h.settle(0);
    expect(put).not.toHaveBeenCalled();
  });

  it.each(['name', 'hasPart'])('preserves a description-only edit to %s until Replace', async (field) => {
    const h = await harness();
    h.source.set(board('b1'));
    await h.start();
    const { copyId } = h.journal.rows()[0]!;
    const got = await h.docs.get(copyId);
    if (!got.ok) throw new Error(got.error.reason);
    const description = {
      name: field === 'name' ? 'Pod title' : 'Colour studies',
      hasPart: field === 'hasPart' ? [`${ROOT}member#it`] : [],
    };
    expect((await h.docs.put({ localId: copyId, ...description, json: JSON.stringify(got.value.content),
      dateCreated: new Date(), dateModified: new Date(), ifMatch: got.value.version })).ok).toBe(true);
    h.source.set(board('b1', { name: 'Local edit' }));
    await h.settle(DEBOUNCE);
    expect(h.mirror.stateOf('b1')).toEqual({ kind: 'failed', reason: 'conflict' });
    const preserved = await h.docs.get(copyId);
    if (!preserved.ok) throw new Error(preserved.error.reason);
    expect(preserved.value.description.name).toBe(description.name);
    expect(preserved.value.description.hasPart ?? []).toEqual(description.hasPart);
    await h.mirror.retry('b1', 'replace');
    await h.settle(0);
    expect(await h.docs.get(copyId)).toMatchObject({ value: { description: { name: 'Local edit' } } });
  });

  it('retains Replace permission when copying pauses just before the put', async () => {
    const h = await harness();
    h.source.set(board('b1'));
    await h.start();
    await foreignEdit(h);
    h.source.set(board('b1', { name: 'Replacement' }));
    await h.settle(DEBOUNCE);
    expect(h.mirror.stateOf('b1')).toEqual({ kind: 'failed', reason: 'conflict' });
    const patch = h.journal.patch.bind(h.journal);
    vi.spyOn(h.journal, 'patch').mockImplementation(async (webId, root, id, fields) => {
      const updated = await patch(webId, root, id, fields);
      if (fields.writingJsonHash) h.network.set(false);
      return updated;
    });
    await h.mirror.retry('b1', 'replace');
    await h.settle(0);
    expect(h.mirror.summary().paused).toBe('offline');
    expect(await h.docs.get(h.journal.rows()[0]!.copyId)).toMatchObject({ value: { content: { foreign: true } } });
    await h.mirror.stop();
    vi.mocked(h.journal.patch).mockRestore();
    h.network.set(true);
    await (await h.restart()).start();
    expect(h.mirror.stateOf('b1')).toEqual({ kind: 'saved' });
    expect(await h.docs.get(h.journal.rows()[0]!.copyId)).toMatchObject({ value: { description: { name: 'Replacement' } } });
  });

  it.each(['scheduled', 'manual'])('requires a fresh Replace for a later pod version on a %s retry', async (retry) => {
    const h = await harness();
    h.source.set(board('b1'));
    await h.start();
    await foreignEdit(h);
    h.source.set(board('b1', { name: 'Local replacement' }));
    await h.settle(DEBOUNCE);
    expect(h.mirror.stateOf('b1')).toEqual({ kind: 'failed', reason: 'conflict' });

    // An outage is tried again by itself; an error that does not pass ends waiting for the person.
    h.failPuts = { kind: 'failed', reason: retry === 'manual' ? 'unexpected' : 'storage' };
    await h.mirror.retry('b1', 'replace');
    await h.settle(0);
    if (retry === 'manual') {
      for (let i = 0; i < 8; i++) await h.settle(600_000);
      expect(h.mirror.stateOf('b1')).toEqual({ kind: 'failed', reason: 'store' });
    }
    const { copyId } = h.journal.rows()[0]!;
    const seen = await h.docs.get(copyId);
    if (!seen.ok) throw new Error('missing copy');
    expect((await h.docs.put({
      localId: copyId, name: 'Later pod edit', hasPart: [], json: JSON.stringify(seen.value.content),
      dateCreated: new Date(), dateModified: new Date(), ifMatch: seen.value.version,
    })).ok).toBe(true);

    h.failPuts = null;
    if (retry === 'manual') await h.mirror.retry('b1');
    await h.settle(600_000);
    expect(h.mirror.stateOf('b1')).toEqual({ kind: 'failed', reason: 'conflict' });
    expect(await h.docs.get(copyId)).toMatchObject({ value: { description: { name: 'Later pod edit' } } });

    await h.mirror.retry('b1', 'replace');
    await h.settle(0);
    expect(await h.docs.get(copyId)).toMatchObject({ value: { description: { name: 'Local replacement' } } });
  });

  it('recognises its applied edit after the put answer is lost, even after another local edit', async () => {
    const h = await harness();
    h.source.set(board('b1'));
    await h.start();
    const put = h.store.put.bind(h.store);
    vi.spyOn(h.store, 'put').mockImplementationOnce(async (input) => {
      expect((await put(input)).ok).toBe(true);
      return { ok: false, error: { kind: 'offline', reason: 'storage' } };
    });
    h.source.set(board('b1', { name: 'Applied before disconnect' }));
    await h.settle(DEBOUNCE);
    h.source.set(board('b1', { name: 'Latest edit' }));
    await h.settle(60_000);
    expect(h.mirror.stateOf('b1')).toEqual({ kind: 'saved' });
    expect(await h.docs.get(h.journal.rows()[0]!.copyId)).toMatchObject({ value: { description: { name: 'Latest edit' } } });
  });

  it.each(['dateCreated', 'dateModified', 'schemaVersion'])('keeps another writer’s %s change on the pod until Replace', async (field) => {
    const h = await harness();
    h.source.set(board('b1'));
    await h.start();
    const { copyId } = h.journal.rows()[0]!;
    const got = await h.docs.get(copyId);
    if (!got.ok) throw new Error(got.error.reason);
    const { description } = got.value;
    const changed = {
      dateCreated: new Date(Date.UTC(2001, 0, 1)), dateModified: new Date(Date.UTC(2001, 0, 2)), schemaVersion: 'another-app/1',
    }[field];
    // Same JSON, name and members: only a field the board model does not edit differs.
    expect((await h.docs.put({ localId: copyId, name: description.name!, hasPart: description.hasPart ?? [],
      json: JSON.stringify(got.value.content), dateCreated: description.dateCreated!, dateModified: description.dateModified!,
      schemaVersion: description.schemaVersion, [field]: changed, ifMatch: got.value.version })).ok).toBe(true);
    h.source.set(board('b1', { name: 'Local edit' }));
    await h.settle(DEBOUNCE);
    expect(h.mirror.stateOf('b1')).toEqual({ kind: 'failed', reason: 'conflict' });
    const kept = await h.docs.get(copyId);
    if (!kept.ok) throw new Error(kept.error.reason);
    expect(kept.value.description[field as 'schemaVersion']).toEqual(changed);
    await h.mirror.retry('b1');
    await h.settle(0);
    expect(await h.docs.get(copyId)).toMatchObject({ value: { description: { [field]: changed } } });
    await h.mirror.retry('b1', 'replace');
    await h.settle(0);
    expect(await h.docs.get(copyId)).toMatchObject({ value: { description: { name: 'Local edit' } } });
  });

  it('still adopts its own last write when the record lost its validators', async () => {
    const h = await harness();
    h.source.set(board('b1'));
    await h.start();
    const { copyId } = h.journal.rows()[0]!;
    // A record with no pair: the next put is create-only and meets the existing copy.
    await h.journal.patch(WEB_ID, ROOT, 'b1', { version: undefined });
    h.source.set(board('b1', { name: 'Local edit' }));
    await h.settle(DEBOUNCE);
    expect(h.mirror.stateOf('b1')).toEqual({ kind: 'saved' });
    expect(await h.docs.get(copyId)).toMatchObject({ value: { description: { name: 'Local edit' } } });
  });

  it.each([
    ['a row that journals the written dateModified', false],
    ['a row from before that field', true],
  ])('recognises the untouched copy by its unchanged validator after a crash before the put, for %s (review finding 5)', async (_, legacy) => {
    const h = await harness();
    h.source.set(board('b1'));
    await h.start();
    const { copyId } = h.journal.rows()[0]!;
    await h.mirror.stop();
    // The journal mark of a write that never reached the pod: its JSON is not the one there, and
    // the copy's dateModified is not the journalled one, so only the unchanged validator says it
    // is this board's own.
    await h.journal.patch(WEB_ID, ROOT, 'b1', {
      writing: Date.now() - 60 * 60_000,
      writingJsonHash: await jsonHash('{"never":"written"}'),
      writtenModifiedAt: legacy ? undefined : 1,
    });
    // Copying is paused, so recovery runs and nothing is written after it.
    h.gate.set('exposed');
    await (await h.restart()).start();
    const pod = await h.docs.get(copyId);
    if (!pod.ok) throw new Error(pod.error.reason);
    const row = h.journal.rows()[0]!;
    expect(row.writing).toBeUndefined();
    expect(row.writtenModifiedAt).toBe(pod.value.description.dateModified?.getTime());
    // So the copy is still recognised once the record loses its validators.
    await h.journal.patch(WEB_ID, ROOT, 'b1', { version: undefined });
    h.gate.set(null);
    h.source.set(board('b1', { name: 'After the crash' }));
    await h.settle(DEBOUNCE);
    expect(h.mirror.stateOf('b1')).toEqual({ kind: 'saved' });
    expect(await h.docs.get(copyId)).toMatchObject({ value: { description: { name: 'After the crash' } } });
  });

  it('journals the dateModified of a write it adopts in recovery, so the copy stays its own once the record loses its validators (review finding 5)', async () => {
    const h = await harness();
    h.source.set(board('b1'));
    await h.start();
    const { copyId } = h.journal.rows()[0]!;
    const put = h.store.put.bind(h.store);
    // The put lands but its answer is lost; the window then closes before anything else runs.
    vi.spyOn(h.store, 'put').mockImplementationOnce(async (input) => {
      expect((await put(input)).ok).toBe(true);
      return { ok: false, error: { kind: 'offline', reason: 'storage' } };
    });
    h.source.set(board('b1', { name: 'Landed, answer lost' }));
    await h.settle(DEBOUNCE);
    await h.mirror.stop();
    const before = h.journal.rows()[0]!;
    expect(before.writing).toBeDefined();
    // Copying is paused, so recovery runs and nothing is written after it.
    h.gate.set('exposed');
    await (await h.restart()).start();
    const landed = await h.docs.get(copyId);
    if (!landed.ok) throw new Error(landed.error.reason);
    expect(landed.value.description.name).toBe('Landed, answer lost');
    const row = h.journal.rows()[0]!;
    expect(row.writing).toBeUndefined();
    expect(row.writtenModifiedAt).not.toBe(before.writtenModifiedAt);
    expect(row.writtenModifiedAt).toBe(landed.value.description.dateModified?.getTime());
    // Without validators the next put is create-only and meets the copy: the journalled
    // dateModified is what still recognises it as this board's own.
    await h.journal.patch(WEB_ID, ROOT, 'b1', { version: undefined });
    h.gate.set(null);
    h.source.set(board('b1', { name: 'Next edit' }));
    await h.settle(DEBOUNCE);
    expect(h.mirror.stateOf('b1')).toEqual({ kind: 'saved' });
    expect(await h.docs.get(copyId)).toMatchObject({ value: { description: { name: 'Next edit' } } });
  });

  it('does not adopt another writer’s description change while recovering an interrupted write', async () => {
    const h = await harness();
    h.source.set(board('b1'));
    await h.start();
    const { copyId } = h.journal.rows()[0]!;
    await h.mirror.stop();
    const got = await h.docs.get(copyId);
    if (!got.ok) throw new Error(got.error.reason);
    const { description } = got.value;
    const foreignCreated = new Date(Date.UTC(2001, 0, 1));
    expect((await h.docs.put({ localId: copyId, name: description.name!, hasPart: description.hasPart ?? [],
      json: JSON.stringify(got.value.content), dateCreated: foreignCreated, dateModified: description.dateModified!,
      schemaVersion: description.schemaVersion, ifMatch: got.value.version })).ok).toBe(true);
    await h.journal.patch(WEB_ID, ROOT, 'b1', { writing: Date.now() - 60 * 60_000 });
    h.source.set(board('b1', { name: 'After the crash' }));
    await (await h.restart()).start();
    expect(h.mirror.stateOf('b1')).toEqual({ kind: 'failed', reason: 'conflict' });
    expect(await h.docs.get(copyId)).toMatchObject({ value: { description: { dateCreated: foreignCreated } } });
  });

  it('an ordinary Retry after a store failure preserves a foreign edit', async () => {
    const h = await harness();
    h.source.set(board('b1'));
    await h.start();
    h.failPuts = { kind: 'failed', reason: 'unexpected' };
    h.source.set(board('b1', { name: 'Local' }));
    for (let i = 0; i < 8; i++) await h.settle(600_000);
    expect(h.mirror.stateOf('b1')).toEqual({ kind: 'failed', reason: 'store' });
    await foreignEdit(h);
    h.failPuts = null;
    await h.mirror.retry('b1');
    await h.settle(0);
    expect(h.mirror.stateOf('b1')).toEqual({ kind: 'failed', reason: 'conflict' });
    expect(await h.docs.get(h.journal.rows()[0]!.copyId)).toMatchObject({ value: { content: { foreign: true } } });
  });

  it('withdraws saved immediately on a disconnected edit', async () => {
    const h = await harness();
    h.source.set(board('b1'));
    await h.start();
    h.session.set(false);
    h.source.set(board('b1', { name: 'Uncopied' }));
    expect(h.mirror.stateOf('b1')?.kind).toBe('waiting');
    await h.settle(DEBOUNCE);
    expect(h.mirror.stateOf('b1')?.kind).toBe('waiting');
  });

  it('starts a fresh debounce after stopping with a pending edit', async () => {
    const h = await harness();
    h.source.set(board('b1'));
    await h.start();
    h.source.set(board('b1', { name: 'Before stop' }));
    await h.mirror.stop();
    await h.settle(60_000);
    await h.start();
    expect(h.mirror.stateOf('b1')).toEqual({ kind: 'saved' });
    const writes = h.puts();
    h.source.set(board('b1', { name: 'After restart' }));
    await h.settle(0);
    expect(h.puts()).toBe(writes);
    await h.settle(DEBOUNCE);
    expect(h.mirror.stateOf('b1')).toEqual({ kind: 'saved' });
  });

  it('flushes a continuously edited board without projecting an unaffected board again', async () => {
    const h = await harness();
    h.source.set(board('b1'));
    h.source.set(board('unrelated'));
    await h.start();
    const canvas = vi.spyOn(h.source, 'canvasFor');
    for (let i = 0; i < 12; i++) {
      h.source.set(board('b1', { name: String(i) }));
      await h.settle(DEBOUNCE / 2);
    }
    expect(h.puts()).toBeGreaterThan(2);
    expect(canvas).not.toHaveBeenCalledWith('unrelated');
  });

  it('writes the members the board line counts, from grid and canvas, and reports its storage root (D4)', async () => {
    const h = await harness();
    expect(h.mirror.summary().storageRoot).toBeUndefined();
    h.assets.set('m_1', { kind: 'saved', descriptionUrl: `${ROOT}creative-assets/2026/12/a`, thumbnail: 'none' });
    h.assets.set('m_2', { kind: 'saved', descriptionUrl: `${ROOT}creative-assets/2026/12/b`, thumbnail: 'none' });
    h.assets.set('m_3', { kind: 'pending', attempts: 0 });
    h.assets.set('m_far', { kind: 'saved', descriptionUrl: 'https://other.example/creative-assets/2026/12/f', thumbnail: 'none' });
    const b = board('b1', { items: { i1: image('i1', 'm_1'), i2: image('i2', 'm_3') } });
    const node = (id: string, mediaId: string) => ({ id, kind: 'image', mediaId, src: '', parentId: null, x: 0, y: 0, width: 1, height: 1, rotation: 0, zIndex: 0, naturalW: 1, naturalH: 1 });
    const c: CanvasSnapshot = { nodes: { n1: node('n1', 'm_1'), n2: node('n2', 'm_2'), n3: node('n3', 'm_far') }, rootOrder: ['n1', 'n2', 'n3'] };
    h.canvases.set('b1', c);
    h.source.set(b);
    await h.start();
    expect(h.mirror.stateOf('b1')).toEqual({ kind: 'saved' });
    const root = h.mirror.summary().storageRoot;
    expect(root).toBe(ROOT);
    const { plan } = partitionBoardMedia({ grid: boardGridEntries(b), nodes: canvasEntries(c) }, h.assets.stateOf, root);
    const got = await h.docs.get(h.journal.rows()[0]!.copyId);
    if (!got.ok) throw new Error(got.error.reason);
    expect(new Set(got.value.description.hasPart)).toEqual(new Set(plan.members));
    expect(plan.members).toHaveLength(2);
    expect([plan.mediaSaved, plan.mediaTotal]).toEqual([2, 4]);
  });

  it('writes the copy id into the board JSON and keeps it across writes (restore design 2.2)', async () => {
    const h = await harness();
    h.source.set(board('b1'));
    await h.start();
    const row = h.journal.rows()[0]!;
    const got = await h.docs.get(row.copyId);
    expect(got.ok && got.value.content.copyId).toBe(row.copyId);
  });

  it('upgrades a copy written before the copy id with one conditional put, then needs none (restore design 2.2)', async () => {
    const h = await harness();
    const asset = `${ROOT}creative-assets/2026/12/a`;
    h.assets.set('m_1', { kind: 'saved', descriptionUrl: asset, thumbnail: 'none' });
    h.source.set(board('b1', { items: { i1: image('i1', 'm_1') } }));
    await h.start();
    await h.mirror.stop();
    // Make the pod copy and the row what an earlier version wrote: the same board without `copyId`.
    const row = h.journal.rows()[0]!;
    const old = await buildPodBoardContent(board('b1', { items: { i1: image('i1', 'm_1') } }), null, (t) => (t === 'm_1' ? { kind: 'saved', descriptionUrl: asset, thumbnail: 'none' } : undefined), ROOT);
    if (!old.ok) throw new Error('refused');
    const at = Date.now();
    const written = await h.docs.put({ localId: row.copyId, name: old.name, hasPart: old.hasPart, json: old.json, schemaVersion: 'artcraft-mood-board/1',
      dateCreated: new Date(row.firstCopiedAt), dateModified: new Date(at), ifMatch: row.version });
    if (!written.ok) throw new Error('put');
    await h.journal.patch(WEB_ID, ROOT, 'b1', { version: written.value.version, writtenHash: old.hash, writtenJsonHash: await jsonHash(old.json), writtenModifiedAt: at });
    const put = vi.spyOn(h.store, 'put');
    const before = h.puts();
    await (await h.restart()).start();
    expect(h.puts()).toBe(before + 1);
    expect(put.mock.calls[0]?.[0].ifMatch).toEqual(written.value.version);
    const got = await h.docs.get(row.copyId);
    if (!got.ok) throw new Error(got.error.reason);
    expect(got.value.content.copyId).toBe(row.copyId);
    expect(got.value.description.hasPart).toEqual(old.hasPart);
    expect(h.mirror.stateOf('b1')).toEqual({ kind: 'saved' });
    await h.settle(10 * DEBOUNCE);
    await (await h.restart()).start();
    expect(h.puts()).toBe(before + 1);
  });

  // Finding 2: a pan or zoom counted as an edit, so looking at a board on two computers made a conflict.
  it('does not write for a pan or zoom, and does not make a conflict of one over a pod copy changed elsewhere', async () => {
    const h = await harness();
    h.source.set(board('b1'));
    h.canvases.set('b1', view(1));
    await h.start();
    const puts = h.puts();
    await foreignEdit(h);
    h.canvases.set('b1', view(3));
    h.source.set(board('b1'));
    await h.settle(DEBOUNCE);
    expect(h.puts()).toBe(puts);
    expect(h.mirror.stateOf('b1')).toEqual({ kind: 'saved' });
  });

  it.each([
    ['started with the pod in reach', {}],
    ['started without a pod session, and panned before it came', { offline: true }],
    ['whose record could not be brought up to date at once', { failOnce: true }],
  ] as const)('a board saved by the build that counted the view is neither rewritten nor in conflict after the update (%s)', async (_name, how: { offline?: boolean; failOnce?: boolean }) => {
    const h = await harness();
    h.source.set(board('b1'));
    h.canvases.set('b1', view(2));
    await h.start();
    await h.mirror.stop();
    const { copyId } = h.journal.rows()[0]!;
    const built = await buildPodBoardContent(h.source.get('b1')!, view(2), () => undefined, ROOT, copyId);
    if (!built.ok) throw new Error('refused');
    expect(built.legacyHash).not.toBe(built.hash);
    await h.journal.patch(WEB_ID, ROOT, 'b1', { writtenHash: built.legacyHash });
    const puts = h.puts();
    if (how.offline) h.session.set(false);
    if (how.failOnce) vi.spyOn(h.journal, 'patch').mockRejectedValueOnce(new Error('busy'));
    await (await h.restart()).start();
    if (how.offline) {
      h.canvases.set('b1', view(4));
      h.source.set(board('b1'));
      h.session.set(true);
      await h.settle(DEBOUNCE);
    }
    expect(h.mirror.stateOf('b1')).toEqual({ kind: 'saved' });
    // The record is brought up to date, so a later pan is no reason to write either.
    expect(h.journal.rows()[0]!.writtenHash).toBe(built.hash);
    h.canvases.set('b1', view(5));
    h.source.set(board('b1'));
    await h.settle(DEBOUNCE);
    expect(h.mirror.stateOf('b1')).toEqual({ kind: 'saved' });
    expect(h.puts()).toBe(puts);
  });

  describe('deletes (D2)', () => {
    it('removes the pod copy only on an explicit delete, recorded before the board leaves the library', async () => {
      const h = await harness();
      h.source.set(board('b1'));
      await h.start();
      const { copyId } = h.journal.rows()[0]!;
      await h.mirror.recordDelete('b1');
      expect(h.journal.rows()[0]?.state ?? 'removed').not.toBe('active');
      h.source.remove('b1');
      await h.settle(0);
      expect(h.journal.rows()).toEqual([]);
      const gone = await h.docs.get(copyId);
      expect(!gone.ok && gone.error.kind).toBe('not-found');
    });

    it('records the owner’s delete after the pod disconnects and removes the copy on reconnect', async () => {
      const h = await harness();
      h.source.set(board('b1'));
      await h.start();
      const { copyId } = h.journal.rows()[0]!;
      h.session.set(false);
      await h.mirror.recordDelete('b1');
      h.source.remove('b1');
      expect(h.journal.rows()[0]?.state).toBe('deleting');
      expect((await h.docs.get(copyId)).ok).toBe(true);
      h.session.set(true);
      await h.settle(0);
      expect(await h.docs.get(copyId)).toMatchObject({ error: { kind: 'not-found' } });
    });

    it('records a delete that races the first journal create', async () => {
      const h = await harness();
      await h.start();
      const create = h.journal.create.bind(h.journal);
      let unblock!: () => void;
      const gate = new Promise<void>((resolve) => { unblock = resolve; });
      let entered!: () => void;
      const enteredCreate = new Promise<void>((resolve) => { entered = resolve; });
      vi.spyOn(h.journal, 'create').mockImplementationOnce(async (r) => {
        entered();
        await gate;
        return create(r);
      });
      h.source.set(board('b2'));
      await vi.advanceTimersByTimeAsync(DEBOUNCE);
      await enteredCreate;
      await h.mirror.recordDelete('b2');
      h.source.remove('b2');
      unblock();
      await h.settle(0);
      expect(h.puts()).toBe(0);
      expect(h.journal.rows()).toEqual([]);
    });

    it('keeps a changed pod copy across restarts until its deletion is confirmed', async () => {
      const h = await harness();
      h.source.set(board('b1'));
      await h.start();
      const { copyId } = h.journal.rows()[0]!;
      await foreignEdit(h);
      const remove = vi.spyOn(h.store, 'delete');
      await h.mirror.recordDelete('b1');
      h.source.remove('b1');
      await h.settle(0);
      await h.mirror.stop();
      await (await h.restart()).start();
      await h.settle(600_000);
      expect(remove).toHaveBeenCalledTimes(1);
      expect(h.mirror.summary().deleteConflicts).toMatchObject([{ boardId: 'b1', copyId }]);
      expect((await h.docs.get(copyId)).ok).toBe(true);
      await h.mirror.confirmDelete('b1', copyId);
      await h.settle(0);
      expect(h.journal.rows()).toEqual([]);
      expect((await h.docs.get(copyId)).ok).toBe(false);
    });

    it('can keep a particular changed copy while paused, even after restarting', async () => {
      const h = await harness();
      h.source.set(board('b1'));
      await h.start();
      const row = h.journal.rows()[0]!;
      await foreignEdit(h);
      await h.mirror.recordDelete('b1');
      h.source.remove('b1');
      await h.settle(0);
      h.network.set(false);
      await h.mirror.keepPodCopy('b1', 'stale-copy-id');
      expect(h.mirror.summary().deleteConflicts).toHaveLength(1);
      await h.mirror.keepPodCopy('b1', row.copyId);
      expect(h.mirror.summary().pendingDeletes).toBe(0);
      await h.mirror.stop();
      h.network.set(true);
      await (await h.restart()).start();
      expect(h.journal.rows()).toEqual([]);
      expect(await h.journal.create({ ...row, webId: 'another-pod' })).toEqual({ blocked: 'deleted' });
      expect(await h.docs.get(row.copyId)).toMatchObject({ value: { content: { foreign: true } } });
    });

    it('retries a confirmed delete after a temporary store failure without asking again', async () => {
      const h = await harness();
      h.source.set(board('b1'));
      await h.start();
      const { copyId } = h.journal.rows()[0]!;
      await foreignEdit(h);
      await h.mirror.recordDelete('b1');
      h.source.remove('b1');
      await h.settle(0);
      h.failDeletes = { kind: 'offline', reason: 'storage' };
      await h.mirror.confirmDelete('b1', copyId);
      expect(h.mirror.summary().pendingDeletes).toBe(1);
      expect(h.mirror.summary().deleteConflicts).toEqual([]);
      await h.mirror.stop();
      h.failDeletes = null;
      await (await h.restart()).start();
      await h.settle(60_000);
      expect(await h.docs.get(copyId)).toMatchObject({ error: { kind: 'not-found' } });
    });

    it('keeps the original delete validators after a lost answer and a description-only foreign edit', async () => {
      const h = await harness();
      h.source.set(board('b1'));
      await h.start();
      const row = h.journal.rows()[0]!;
      const original = await h.docs.get(row.copyId);
      if (!original.ok) throw new Error('missing board');
      h.failDeletes = { kind: 'offline', reason: 'storage' };
      await h.mirror.recordDelete('b1');
      h.source.remove('b1');
      await h.settle(0);
      expect((await h.docs.put({
        localId: row.copyId, name: 'Foreign title', hasPart: [], dateCreated: new Date(), dateModified: new Date(),
        json: JSON.stringify(original.value.content), ifMatch: row.version,
      })).ok).toBe(true);
      h.failDeletes = null;
      await h.settle(600_000);
      expect(h.mirror.summary().deleteConflicts).toHaveLength(1);
      expect(await h.docs.get(row.copyId)).toMatchObject({ value: { description: { name: 'Foreign title' } } });
    });

    it('picks up a fallback tombstone on the next work pass in the same session', async () => {
      const h = await harness();
      h.source.set(board('b1'));
      await h.start();
      await recordBoardDeletion(h.journal, 'b1', OWNER);
      h.source.remove('b1');
      await h.settle(DEBOUNCE);
      expect(h.journal.rows()).toEqual([]);
    });

    it('never deletes a pod copy because the board is missing from the library', async () => {
      const h = await harness();
      h.source.set(board('b1'));
      await h.start();
      const { copyId } = h.journal.rows()[0]!;
      await h.mirror.stop();
      h.source.remove('b1');
      const again = await h.restart();
      await again.start();
      expect((await h.docs.get(copyId)).ok).toBe(true);
      expect(h.journal.rows()).toHaveLength(1);
    });

    it('keeps a delete made while copying is not running and carries it out when it can', async () => {
      const h = await harness();
      h.source.set(board('b1'));
      await h.start();
      const { copyId } = h.journal.rows()[0]!;
      await h.mirror.stop();
      await recordBoardDeletion(h.journal, 'b1', OWNER);
      h.source.remove('b1');
      h.session.set(false);
      const again = await h.restart();
      await again.start();
      expect((await h.docs.get(copyId)).ok).toBe(true);
      h.session.set(true);
      await h.settle(0);
      expect((await h.docs.get(copyId)).ok).toBe(false);
      expect(h.journal.rows()).toEqual([]);
    });

    it('refuses the delete when it cannot be recorded, so the caller keeps the board', async () => {
      const h = await harness();
      h.source.set(board('b1'));
      await h.start();
      h.journal.failWrites = true;
      await expect(h.mirror.recordDelete('b1')).rejects.toBeTruthy();
      await expect(recordBoardDeletion(h.journal, 'b1', OWNER)).rejects.toBeTruthy();
    });

    it('keeps the tombstone while the pod delete fails, and tries again', async () => {
      const h = await harness();
      h.source.set(board('b1'));
      await h.start();
      h.failDeletes = { kind: 'failed', reason: 'storage' };
      await h.mirror.recordDelete('b1');
      h.source.remove('b1');
      await h.settle(0);
      expect(h.journal.rows()[0]?.state).toBe('deleting');
      expect(h.mirror.summary().pendingDeletes).toBe(1);
      h.failDeletes = null;
      await h.settle(10 * 60_000);
      expect(h.journal.rows()).toEqual([]);
    });
  });

  describe('recovery at start-up', () => {
    it('recovers an interrupted write before writing again', async () => {
      const h = await harness();
      h.source.set(board('b1'));
      await h.start();
      const row = h.journal.rows()[0]!;
      await h.mirror.stop();
      await h.journal.patch(WEB_ID, ROOT, 'b1', { writing: Date.now() - 60 * 60_000 });
      h.pendingOnce = { startedAt: Date.now() - 60 * 60_000, lastProgressAt: Date.now() - 60 * 60_000 };
      h.source.set(board('b1', { name: 'After the crash' }));
      const again = await h.restart();
      await again.start();
      expect(h.recovers()).toEqual([row.copyId]);
      expect(h.journal.rows()[0]!.writing).toBeUndefined();
      const got = await h.docs.get(row.copyId);
      expect(got.ok && got.value.description.name).toBe('After the crash');
    });

    it('immediately repairs a torn update larger than the SDK rollback backup', async () => {
      const h = await harness();
      // Over the SDK's rollback backup, in notes of a length a restore accepts.
      const items = Object.fromEntries(Array.from({ length: 14 }, (_, i) => [`text${i}`, { id: `text${i}`, kind: 'text', text: 'x'.repeat(19_500), sectionId: null, createdAt: i, tags: [], aspect: 1, rating: 0 }]));
      h.source.set(board('large', { items }));
      await h.start();
      const [row] = h.journal.rows();
      // Interrupt the real store after the JSON is applied and before its description changes.
      const write = h.storage.write.bind(h.storage);
      const interrupt = vi.spyOn(h.storage, 'write').mockImplementation((url, body, options) => {
        if (url === row!.descriptionUrl) throw new TypeError('connection lost');
        return write(url, body, options);
      });
      h.source.set(board('large', { items, name: 'Edited large board' }));
      await h.settle(DEBOUNCE);
      expect(await h.docs.get(row!.copyId)).toMatchObject({ error: { reason: 'description-pending' } });
      await h.mirror.stop();
      interrupt.mockRestore();
      vi.setSystemTime(Date.now() + 60_000);
      const recover = vi.spyOn(h.store, 'recover');
      await (await h.restart()).start();
      expect(await recover.mock.results[0]?.value).toMatchObject({ value: { rollbackSkipped: true } });
      expect(h.mirror.stateOf('large')).toEqual({ kind: 'saved' });
      expect(await h.docs.get(row!.copyId)).toMatchObject({ value: { description: { name: 'Edited large board' } } });
    });

    it('stops visibly when the SDK releases a torn pair that cannot be read', async () => {
      const h = await harness();
      h.source.set(board('b1'));
      await h.start();
      await h.mirror.stop();
      await h.journal.patch(WEB_ID, ROOT, 'b1', { writing: Date.now() });
      vi.spyOn(h.store, 'get')
        .mockResolvedValueOnce({ ok: false, error: { kind: 'conflict', reason: 'description-pending' } })
        .mockResolvedValue({ ok: false, error: { kind: 'failed', reason: 'description-invalid' } });
      vi.spyOn(h.store, 'recover').mockResolvedValue({ ok: true, value: { rollbackSkipped: true } });
      const writes = h.puts();
      await (await h.restart()).start();
      expect(h.mirror.stateOf('b1')).toEqual({ kind: 'failed', reason: 'unreadable' });
      await h.settle(600_000);
      expect(h.puts()).toBe(writes);
      expect(h.store.recover).toHaveBeenCalledTimes(1);
    });

    it('leaves a journal whose writer made progress recently, and recovers it later', async () => {
      const h = await harness();
      h.source.set(board('b1'));
      await h.start();
      await h.mirror.stop();
      await h.journal.patch(WEB_ID, ROOT, 'b1', { writing: Date.now() });
      h.pendingOnce = { startedAt: Date.now(), lastProgressAt: Date.now() };
      const again = await h.restart();
      await again.start();
      expect(h.recovers()).toEqual([]);
      await h.settle(20 * DEBOUNCE);
      expect(h.recovers()).toHaveLength(1);
    });
  });
});

// ---- helpers ---------------------------------------------------------------------------

async function conflictingBoard() {
  const h = await harness();
  h.source.set(board('b1'));
  await h.start();
  await foreignEdit(h);
  h.source.set(board('b1', { name: 'Local replacement' }));
  await h.settle(DEBOUNCE);
  expect(h.mirror.stateOf('b1')).toEqual({ kind: 'failed', reason: 'conflict' });
  return h;
}

async function podBoards(h: Awaited<ReturnType<typeof harness>>) {
  const listed = await h.docs.list();
  if (!listed.ok) throw new Error(listed.error.reason);
  return listed.value;
}

async function foreignEdit(h: Awaited<ReturnType<typeof harness>>) {
  const row = h.journal.rows()[0]!;
  const result = await h.docs.put({ localId: row.copyId, name: 'Foreign edit', json: '{"foreign":true}', hasPart: [],
    dateCreated: new Date(), dateModified: new Date(), ifMatch: row.version });
  expect(result.ok).toBe(true);
}

describe('BoardMirror: a lost board journal (webview round 10, R10-4)', () => {
  it('records the copy id on the board when it is first copied', async () => {
    const h = await harness();
    h.source.set(board('b1'));
    await h.start();
    const copyId = h.journal.rows()[0]!.copyId;
    expect(h.source.get('b1')?.podCopyId).toBe(copyId);
  });

  it('journal lost, board still local and unchanged: pairs with its pod copy, no second document and no write', async () => {
    const h = await harness();
    h.source.set(board('b1', { items: { t: { id: 't', kind: 'text', text: 'warm', sectionId: null, createdAt: 1, tags: [], aspect: 1, rating: 0 } } }));
    await h.start();
    const copyId = h.journal.rows()[0]!.copyId;
    const puts = h.puts();
    await h.mirror.stop();
    await (await h.restart({ journalLost: true })).start();
    expect(await podBoards(h)).toHaveLength(1);
    expect(h.puts()).toBe(puts);
    expect(h.journal.rows().map((r) => [r.boardId, r.copyId])).toEqual([['b1', copyId]]);
    expect(h.mirror.stateOf('b1')).toEqual({ kind: 'saved' });
    // The pairing never claims authorship of what is on the pod.
    expect(h.journal.rows()[0]!.writtenJsonHash).toBeUndefined();
    // But it knows how old that is, so that an old backup put there later is asked about, not taken.
    const doc = await h.docs.get(copyId);
    expect(doc.ok && doc.value.description.dateModified?.getTime()).toBe(h.journal.rows()[0]!.takenModifiedAt);
    expect(h.journal.rows()[0]!.takenModifiedAt).toEqual(expect.any(Number));
    // A later edit updates the same document.
    h.source.set({ ...h.source.get('b1')!, name: 'Evening colours' });
    await h.settle(DEBOUNCE);
    expect(await podBoards(h)).toHaveLength(1);
    expect(await h.docs.get(copyId)).toMatchObject({ ok: true, value: { description: { name: 'Evening colours' } } });
  });

  it('journal lost and the board changed meanwhile: asks before replacing the pod copy, never a second document', async () => {
    const h = await harness();
    h.source.set(board('b1'));
    await h.start();
    const copyId = h.journal.rows()[0]!.copyId;
    await h.mirror.stop();
    h.source.set({ ...h.source.get('b1')!, name: 'Changed while the journal was gone' });
    await (await h.restart({ journalLost: true })).start();
    expect(await podBoards(h)).toHaveLength(1);
    expect(h.mirror.stateOf('b1')).toEqual({ kind: 'failed', reason: 'conflict' });
    expect(await h.docs.get(copyId)).toMatchObject({ ok: true, value: { description: { name: 'Colour studies' } } });
    // Replace pod copy writes the board over the same document, conditionally on what was read.
    await h.mirror.retry('b1', 'replace');
    await h.settle(0);
    expect(h.mirror.stateOf('b1')).toEqual({ kind: 'saved' });
    expect(await podBoards(h)).toHaveLength(1);
    expect(await h.docs.get(copyId)).toMatchObject({ ok: true, value: { description: { name: 'Changed while the journal was gone' } } });
  });

  it('journal lost and the pod copy gone: writes it again under the same copy id', async () => {
    const h = await harness();
    h.source.set(board('b1'));
    await h.start();
    const copyId = h.journal.rows()[0]!.copyId;
    await h.mirror.stop();
    expect((await h.docs.delete(copyId)).ok).toBe(true);
    await (await h.restart({ journalLost: true })).start();
    expect((await podBoards(h)).length).toBe(1);
    expect(h.journal.rows().map((r) => r.copyId)).toEqual([copyId]);
    expect(h.mirror.stateOf('b1')).toEqual({ kind: 'saved' });
  });

  it('a pod that cannot be read waits: no new document is minted on a guess', async () => {
    const h = await harness();
    h.source.set(board('b1'));
    await h.start();
    await h.mirror.stop();
    const get = vi.spyOn(h.store, 'get').mockResolvedValue({ ok: false, error: { kind: 'offline', reason: 'network' } } as never);
    await (await h.restart({ journalLost: true })).start();
    expect(h.journal.rows()).toEqual([]);
    expect(h.mirror.stateOf('b1')).toMatchObject({ kind: 'waiting' });
    get.mockRestore();
    await h.settle(60_000);
    expect(await podBoards(h)).toHaveLength(1);
    expect(h.mirror.stateOf('b1')).toEqual({ kind: 'saved' });
  });

  it('a copy id held by another board here is not taken over: the board gets its own copy', async () => {
    const h = await harness();
    h.source.set(board('b1'));
    await h.start();
    const copyId = h.journal.rows()[0]!.copyId;
    h.source.set(board('b2', { podCopyId: copyId }));
    await h.settle(DEBOUNCE);
    const rows = h.journal.rows();
    expect(rows.find((r) => r.boardId === 'b2')?.copyId).not.toBe(copyId);
    expect(await podBoards(h)).toHaveLength(2);
  });

  // Final review at a881cf5, finding 5: the pairing's proof. A document under the recorded id that
  // does not itself name that copy id is not this board's copy, so it is neither paired nor asked about.
  it('journal lost and the document under the copy id names another copy: not paired, the board gets its own', async () => {
    const h = await harness();
    h.source.set(board('b1'));
    await h.start();
    const copyId = h.journal.rows()[0]!.copyId;
    await h.mirror.stop();
    const before = await h.docs.get(copyId);
    if (!before.ok) throw new Error('no pod copy');
    const json = JSON.stringify({ ...before.value.content, copyId: 'another-copy' });
    const rewritten = await h.docs.put({ localId: copyId, name: 'Colour studies', json, hasPart: [],
      dateCreated: new Date(), dateModified: new Date(), ifMatch: before.value.version });
    expect(rewritten.ok).toBe(true);
    await (await h.restart({ journalLost: true })).start();
    expect(h.mirror.stateOf('b1')).toEqual({ kind: 'saved' });
    expect(await podBoards(h)).toHaveLength(2);
    expect(h.journal.rows().map((r) => r.copyId)).not.toContain(copyId);
    expect(await h.docs.get(copyId)).toMatchObject({ ok: true, value: { content: { copyId: 'another-copy' } } });
  });

  it('legacy: a board copied before boards carried their copy id gets it recorded while its journal row is there', async () => {
    const h = await harness();
    h.source.set(board('b1'));
    await h.start();
    const copyId = h.journal.rows()[0]!.copyId;
    // As stored by the previous version: no copy id on the board.
    h.source.set(board('b1'));
    await h.settle(DEBOUNCE);
    expect(h.source.get('b1')?.podCopyId).toBe(copyId);
  });

  it('legacy: a board with no recorded copy id whose journal was lost gets a new document (nothing proves the old one is its)', async () => {
    const h = await harness();
    h.source.set(board('b1'));
    await h.start();
    await h.mirror.stop();
    h.source.set(board('b1'));
    await (await h.restart({ journalLost: true })).start();
    expect(await podBoards(h)).toHaveLength(2);
  });
});

describe('BoardMirror: a privacy check that could not be answered (webview round 10, R10-5)', () => {
  // The pod is unreachable, so the store cannot confirm that the library is private; then it is back.
  function outage() {
    const pod = { down: false };
    const exposure: ExposureCheck = async () => (pod.down ? 'unknown' : 'private');
    return { pod, exposure };
  }

  it('writes nothing while the check cannot be answered, then saves by itself once it can', async () => {
    const { pod, exposure } = outage();
    const h = await harness(exposure);
    h.source.set(board('b1'));
    pod.down = true;
    await h.start();
    expect(h.mirror.summary()).toMatchObject({ paused: 'exposure-unknown', recheckable: true });
    expect(await podBoards(h)).toHaveLength(0);
    // Still down: asked again with back-off, and still nothing is written.
    await h.settle(60_000);
    expect(h.mirror.summary().paused).toBe('exposure-unknown');
    expect(await podBoards(h)).toHaveLength(0);
    // Back, with no session, network or asset-mirror change to tell the copier.
    pod.down = false;
    await h.settle(10 * 60_000);
    expect(h.mirror.summary().paused).toBeNull();
    expect(h.mirror.stateOf('b1')).toEqual({ kind: 'saved' });
    expect(await podBoards(h)).toHaveLength(1);
  });

  it('asks again at once when the person chooses Retry, and still refuses while unconfirmed', async () => {
    const { pod, exposure } = outage();
    const h = await harness(exposure);
    h.source.set(board('b1'));
    pod.down = true;
    await h.start();
    expect(h.mirror.summary().paused).toBe('exposure-unknown');
    await h.mirror.retry('b1');
    await h.settle(0);
    expect(h.mirror.summary().paused).toBe('exposure-unknown');
    expect(await podBoards(h)).toHaveLength(0);
    pod.down = false;
    await h.mirror.retry('b1');
    await h.settle(0);
    expect(h.mirror.stateOf('b1')).toEqual({ kind: 'saved' });
  });

  it('asks again when the network comes back', async () => {
    const { pod, exposure } = outage();
    const h = await harness(exposure);
    h.source.set(board('b1'));
    pod.down = true;
    await h.start();
    h.network.set(false);
    pod.down = false;
    h.network.set(true);
    await h.settle(0);
    expect(h.mirror.stateOf('b1')).toEqual({ kind: 'saved' });
  });

  it('keeps an exposed library paused until the person acts, and offers it as theirs to retry', async () => {
    const pod = { exposed: false };
    const h = await harness(async () => (pod.exposed ? 'exposed' : 'private'));
    h.source.set(board('b1'));
    pod.exposed = true;
    await h.start();
    expect(h.mirror.summary()).toMatchObject({ paused: 'exposed', recheckable: true });
    pod.exposed = false;
    await h.settle(60 * 60_000);
    expect(h.mirror.summary().paused).toBe('exposed');
    expect(await podBoards(h)).toHaveLength(0);
    await h.mirror.retry('b1');
    await h.settle(0);
    expect(h.mirror.stateOf('b1')).toEqual({ kind: 'saved' });
  });

  // Webview round 11, R11-1: with the pod unreachable, the automatic re-check's write failed as
  // offline and the line fell back to "waiting to be saved" with no Retry, for as long as the pod
  // stayed down.
  it('stays paused with its Retry across back-off steps while the pod cannot be reached, then saves', async () => {
    const { pod, exposure } = outage();
    const h = await harness(exposure);
    h.source.set(board('b1'));
    pod.down = true;
    await h.start();
    expect(h.mirror.summary()).toMatchObject({ paused: 'exposure-unknown', recheckable: true });
    // Every request now fails to reach the pod.
    h.failPuts = { kind: 'offline', reason: 'storage' };
    const reported: Array<[PauseReason | null, boolean]> = [];
    h.mirror.subscribe(() => {
      const { paused, recheckable } = h.mirror.summary();
      reported.push([paused, recheckable === true]);
    });
    const gaps: number[] = [];
    for (let step = 0; step < 3; step++) {
      const before = h.puts();
      let waited = 0;
      while (h.puts() === before && waited < 30 * 60_000) {
        await h.settle(1000);
        waited += 1000;
      }
      expect(h.puts()).toBe(before + 1);
      gaps.push(waited);
      expect(h.mirror.summary()).toMatchObject({ paused: 'exposure-unknown', recheckable: true });
      expect(h.mirror.stateOf('b1')).toMatchObject({ kind: 'waiting' });
    }
    // Never reported as merely waiting, and the back-off grew.
    expect(reported.length).toBeGreaterThan(0);
    expect(reported.every(([paused, recheckable]) => paused === 'exposure-unknown' && recheckable)).toBe(true);
    expect(gaps[2]).toBeGreaterThan(gaps[0]!);
    expect(await podBoards(h)).toHaveLength(0);
    // Retry while still down lands on the pause too.
    await h.mirror.retry('b1');
    await h.settle(0);
    expect(h.mirror.summary()).toMatchObject({ paused: 'exposure-unknown', recheckable: true });
    // Back: the next step saves, with nothing touched.
    h.failPuts = null;
    pod.down = false;
    await h.settle(10 * 60_000);
    expect(h.mirror.summary().paused).toBeNull();
    expect(h.mirror.stateOf('b1')).toEqual({ kind: 'saved' });
    expect(await podBoards(h)).toHaveLength(1);
  });

  // Final review at a881cf5, finding 5: only an unanswered check is asked again when the network
  // returns; an `exposed` answer is the pod's own and waits for the person.
  it('keeps an exposed pause when the network comes back', async () => {
    const pod = { exposed: false };
    const h = await harness(async () => (pod.exposed ? 'exposed' : 'private'));
    h.source.set(board('b1'));
    pod.exposed = true;
    await h.start();
    expect(h.mirror.summary()).toMatchObject({ paused: 'exposed', recheckable: true });
    h.network.set(false);
    // Private by now, but nobody has told ArtCraft: the network coming back is not that.
    pod.exposed = false;
    h.network.set(true);
    await h.settle(60 * 60_000);
    expect(h.mirror.summary()).toMatchObject({ paused: 'exposed', recheckable: true });
    expect(await podBoards(h)).toHaveLength(0);
  });

  // Closing review at 7b9389a, finding 6: the re-check of an unanswered privacy check ends with its
  // first answer. The next three tests each fail when one of the lines that end it is removed.
  it('ends the re-check with the first write: a later board the pod does not answer for is only waiting', async () => {
    const { pod, exposure } = outage();
    const h = await harness(exposure);
    h.source.set(board('b1'));
    h.source.set(board('b2'));
    pod.down = true;
    await h.start();
    expect(h.mirror.summary().paused).toBe('exposure-unknown');
    // The check answers for the first board; the pod is gone again for the second, in the same pass.
    pod.down = false;
    const before = h.puts();
    h.onPut = () => {
      if (h.puts() === before + 2) h.failPuts = { kind: 'offline', reason: 'storage' };
    };
    await h.mirror.retry('b1');
    await h.settle(0);
    expect(h.puts()).toBe(before + 2);
    expect(await podBoards(h)).toHaveLength(1);
    expect(['b1', 'b2'].map((id) => h.mirror.stateOf(id)?.kind).sort()).toEqual(['saved', 'waiting']);
    expect(h.mirror.summary().paused).toBeNull();
  });

  it('ends the re-check when nothing is left to save', async () => {
    const { pod, exposure } = outage();
    const h = await harness(exposure);
    h.source.set(board('b1'));
    pod.down = true;
    await h.start();
    expect(h.mirror.summary().paused).toBe('exposure-unknown');
    // The person deletes the only board, so no write will answer the check. (The library's own change
    // event, which would queue the board once more, has not come yet.)
    await h.mirror.recordDelete('b1');
    const before = h.puts();
    await h.settle(60 * 60_000);
    expect(h.puts()).toBe(before);
    expect(h.mirror.summary().paused).toBeNull();
  });

  it('ends the re-check with an exposed answer: a later Retry that cannot reach the pod is only waiting', async () => {
    const pod: { answer: 'unknown' | 'exposed' | 'private' } = { answer: 'private' };
    const h = await harness(async () => pod.answer);
    h.source.set(board('b1'));
    pod.answer = 'unknown';
    await h.start();
    expect(h.mirror.summary().paused).toBe('exposure-unknown');
    pod.answer = 'exposed';
    await h.settle(10 * 60_000);
    expect(h.mirror.summary()).toMatchObject({ paused: 'exposed', recheckable: true });
    pod.answer = 'private';
    h.failPuts = { kind: 'offline', reason: 'storage' };
    await h.mirror.retry('b1');
    await h.settle(0);
    expect(h.mirror.stateOf('b1')).toMatchObject({ kind: 'waiting' });
    expect(h.mirror.summary().paused).toBeNull();
  });

  it('does not offer its own retry for the asset mirror\'s pause', async () => {
    const h = await harness();
    h.source.set(board('b1'));
    h.gate.set('exposure-unknown');
    await h.start();
    expect(h.mirror.summary()).toMatchObject({ paused: 'exposure-unknown', recheckable: false });
  });
});

function board(id: string, overrides: Partial<BoardSnapshot> = {}): BoardSnapshot {
  const items = overrides.items ?? {};
  return { id, name: 'Colour studies', ownerId: OWNER, itemOrder: Object.keys(items), items, sections: [], ...overrides };
}

/** A canvas with one note, looked at with this zoom. */
function view(zoom: number): CanvasSnapshot {
  return { nodes: { n: { id: 'n', kind: 'text', text: 'note', parentId: null, x: 0, y: 0, width: 10, height: 10, rotation: 0, zIndex: 0, fontSize: 12, color: '#FFFFFF' } },
    rootOrder: ['n'], viewport: { zoom, pan: { x: zoom * 10, y: 0 } }, canvasSize: { width: 800, height: 600 }, gridSpacing: 32, snapEnabled: true };
}

function image(id: string, mediaId: string) {
  return { id, kind: 'image', mediaId, src: `https://cdn-2.fakeyou.com/${mediaId}.png`, sectionId: null, createdAt: 1, tags: [], aspect: 1, rating: 0, naturalW: 1, naturalH: 1, caption: '' };
}

function listeners() {
  const set = new Set<(ids?: readonly string[]) => void>();
  return {
    subscribe(listener: (ids?: readonly string[]) => void) {
      set.add(listener);
      return () => set.delete(listener);
    },
    emit(ids?: readonly string[]) {
      for (const listener of [...set]) listener(ids);
    },
  };
}

async function harness(exposure: ExposureCheck = async () => 'private') {
  const storage = createMemoryStorage({ protocol: 'solid', root: ROOT });
  await storage.write(`${ROOT}profile/card`, `<${WEB_ID}> a <http://xmlns.com/foaf/0.1/Person>.`, { contentType: 'text/turtle', ifMatch: '*' });
  const typeIndex = createTypeIndex({ storage, features: storage.features, profile: WEB_ID });
  const media = await openCreativeAssetStore({ storage, features: storage.features, typeIndex, exposure, journal: createMemoryMirrorJournal().deletesFor(WEB_ID, ROOT) });
  if (!media.ok) throw new Error('media store');
  const library = await media.value.ensureLibrary({});
  if (!library.ok || !library.value.url) throw new Error('library');
  const opened = openProjectDocumentStore({ storage, typeIndex, exposure, libraryUrl: library.value.url });
  if (!opened.ok) throw new Error('documents');
  const docs = opened.value;

  let puts = 0;
  const recovers: string[] = [];
  const state = {
    failPuts: null as Pick<MediaStoreError, 'kind' | 'reason'> | null,
    failDeletes: null as Pick<MediaStoreError, 'kind' | 'reason'> | null,
    pendingOnce: null as { startedAt: number; lastProgressAt: number } | null,
    onPut: () => {},
  };
  const fail = <T>(error: Pick<MediaStoreError, 'kind' | 'reason'>): Result<T> => ({ ok: false, error });
  const wrapped: ProjectDocumentStore = {
    ...docs,
    async put(input) {
      puts++;
      state.onPut();
      if (state.failPuts) return fail(state.failPuts);
      return docs.put(input);
    },
    async get(id, signal) {
      if (state.pendingOnce) {
        const timing = state.pendingOnce;
        return { ok: false, error: { kind: 'conflict', reason: 'description-pending', ...timing } };
      }
      return docs.get(id, signal);
    },
    async recover(id, signal) {
      recovers.push(typeof id === 'string' ? id : id.key);
      state.pendingOnce = null;
      return docs.recover(id, signal);
    },
    async delete(id, options) {
      if (state.failDeletes) return fail(state.failDeletes);
      return docs.delete(id, options);
    },
  };
  wrapped.abandon = wrapped.recover;

  const boards = new Map<string, BoardSnapshot>();
  const canvases = new Map<string, CanvasSnapshot>();
  const boardEvents = listeners();
  const source: BoardSource & { set(b: BoardSnapshot): void; remove(id: string): void } = {
    list: () => [...boards.values()],
    get: (id) => boards.get(id),
    canvasFor: (id) => canvases.get(id) ?? null,
    subscribe: boardEvents.subscribe,
    // As the moodboard's source: recording the copy id is not an edit, so no change is reported.
    recordCopyId(id, copyId) {
      const current = boards.get(id);
      if (current) boards.set(id, { ...current, podCopyId: copyId });
    },
    set(b) {
      boards.set(b.id, b);
      boardEvents.emit([b.id]);
    },
    remove(id) {
      boards.delete(id);
      boardEvents.emit([id]);
    },
  };
  const assetStates = new Map<string, ItemState>();
  const assetEvents = listeners();
  const assets = {
    stateOf: (token: string) => assetStates.get(token),
    subscribe: assetEvents.subscribe,
    set(token: string, s: ItemState) {
      assetStates.set(token, s);
      assetEvents.emit();
    },
  };
  let paused: PauseReason | null = null;
  const gateEvents = listeners();
  const gate = {
    paused: () => paused,
    subscribe: gateEvents.subscribe,
    set(next: PauseReason | null) {
      paused = next;
      gateEvents.emit();
    },
  };
  const journals = { current: createMemoryBoardJournal() };
  const session = fakeSession();
  const network = fakeNetwork();
  let ids = 0;
  const make = () =>
    new BoardMirror({
      account: { webId: WEB_ID, ownerId: OWNER },
      journal: journals.current,
      openDocuments: async () => ({ ok: true, store: wrapped, storageRoot: ROOT }),
      boards: source,
      assets,
      gate,
      session,
      network,
      debounceMs: DEBOUNCE,
      random: () => 0.5,
      randomId: () => `copy-${++ids}-${Math.random().toString(36).slice(2)}`,
    });
  const h = {
    mirror: make(),
    docs,
    store: wrapped,
    storage,
    get journal() {
      return journals.current;
    },
    source,
    canvases,
    assets,
    gate,
    session,
    network,
    puts: () => puts,
    recovers: () => [...recovers],
    get failPuts() {
      return state.failPuts;
    },
    set failPuts(v) {
      state.failPuts = v;
    },
    get failDeletes() {
      return state.failDeletes;
    },
    set failDeletes(v) {
      state.failDeletes = v;
    },
    set pendingOnce(v: { startedAt: number; lastProgressAt: number } | null) {
      state.pendingOnce = v;
    },
    set onPut(v: () => void) {
      state.onPut = v;
    },
    async settle(ms: number) {
      await vi.advanceTimersByTimeAsync(ms);
      for (let i = 0; i < 5; i++) {
        await h.mirror.idle();
        await vi.advanceTimersByTimeAsync(0);
      }
    },
    async start() {
      await h.mirror.start();
      await h.settle(0);
    },
    /** A new copier; with `journalLost`, over an empty board journal (this computer's journal was lost). */
    async restart(options: { journalLost?: boolean } = {}) {
      if (options.journalLost) journals.current = createMemoryBoardJournal();
      h.mirror = make();
      return { start: () => h.start() };
    },
  };
  return h;
}
