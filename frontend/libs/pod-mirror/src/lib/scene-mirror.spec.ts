// AUTHORED-BY Claude Opus 5.6
import type { ExposureCheck, MediaStoreError } from '@jeswr/pod-media-store';
import { openProjectDocumentStore, type ProjectDocumentStore, type PutProjectDocument } from '@jeswr/pod-media-store/documents';
import { createTypeIndex } from '@jeswr/pod-type-index';
import { StorageError } from '@jeswr/storage-client';
import { createMemoryStorage } from '@jeswr/storage-client/memory';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, assert, beforeEach, describe, expect, it, vi } from 'vitest';
import { openCreativeAssetStore } from './assets-store.js';
import { BOARD_POD_FORMAT, jsonHash } from './board-content.js';
import { createMemoryBoardJournal } from './board-journal.js';
import { type BoardRestoreDeps, listPodBoards } from './board-restore.js';
import { BytesError } from './bytes.js';
import { createMemoryMirrorJournal } from './journal.js';
import { readPodScene, SCENE_POD_FORMAT, sceneCopyId, sceneHash } from './scene-content.js';
import { openSceneDocumentStore } from './scene-documents.js';
import { type HostedScene, type SceneCopyFailure, SceneMirror } from './scene-mirror.js';
import { listPodScenes, openPodScene } from './scene-open.js';
import { openSceneRecords, type SceneRecord, type SceneRecords } from './scene-records.js';
import { fakeNetwork, fakeSession } from './testing.js';
import type { ImportState, PauseReason } from './types.js';

const ROOT = 'https://pod.example/alice/';
const WEB_ID = `${ROOT}profile/card#me`;
const LIST_EVERY = 600_000;
const HOUR = 3_600_000;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-20T00:00:00Z'));
});
afterEach(() => vi.useRealTimers());

describe('saving a scene', () => {
  it('checks 40 unchanged scenes within the original request budget', async () => {
    const pod = await memoryPod();
    const a = computer(pod);
    await a.start();
    for (let i = 0; i < 40; i++) a.save('m_' + i, 'Harbour', String(i));
    await a.mirror.idle();
    expect(a.mirror.summary().saved).toBe(40);
    const reads = pod.reads(), puts = pod.puts(), listings = a.listings, downloads = a.fetched.length;
    await a.mirror.checkLibrary();
    await a.mirror.idle();
    expect(a.mirror.summary()).toMatchObject({ saved: 40, waiting: 0 });
    expect(pod.reads() - reads).toBeLessThanOrEqual(3520);
    expect(a.listings - listings).toBe(1);
    expect(a.fetched).toHaveLength(downloads);
    expect(pod.puts()).toBe(puts);
  }, 30_000);

  it('puts it on the pod, and a later save replaces the same document', async () => {
    const pod = await memoryPod();
    const a = computer(pod);
    await a.start();
    a.save('m_1', 'Harbour', 'first');
    await a.settle();
    expect(await scenesOn(pod)).toEqual([{ name: 'Harbour', prompt: 'first' }]);
    expect(a.told).toEqual([{ name: 'Harbour', problem: null }]);
    a.save('m_1', 'Harbour at dusk', 'second');
    await a.settle();
    expect(await scenesOn(pod)).toEqual([{ name: 'Harbour at dusk', prompt: 'second' }]);
    expect(a.mirror.summary()).toMatchObject({ saved: 1, waiting: 0, problems: [] });
  });

  it('writes only the last of several quick saves, and nothing for a save without a change', async () => {
    const pod = await memoryPod();
    const a = computer(pod);
    await a.start();
    for (const prompt of ['a', 'b', 'c']) a.save('m_1', 'Harbour', prompt);
    await a.settle();
    expect(await scenesOn(pod)).toEqual([{ name: 'Harbour', prompt: 'c' }]);
    const puts = pod.puts();
    a.save('m_1', 'Harbour', 'c');
    await a.settle();
    expect(pod.puts()).toBe(puts);
  });

  it('checks the pod even when the live save matches the last local save', async () => {
    const pod = await memoryPod();
    const a = computer(pod);
    await a.start();
    a.save('m_1', 'Harbour', 'first');
    await a.settle();
    await editOnPod(pod, 'm_1', 'edited elsewhere');
    a.save('m_1', 'Harbour', 'first');
    await a.settle();
    expect(a.mirror.summary()).toMatchObject({ saved: 0, problems: [{ reason: 'conflict' }] });
    expect(await scenesOn(pod)).toEqual([{ name: 'Harbour', prompt: 'edited elsewhere' }]);
  });

  it('does not adopt a matching read as a local write, even if it once wrote those bytes', async () => {
    const pod = await memoryPod();
    const a = computer(pod);
    await a.start();
    a.save('m_1', 'Harbour', 'first');
    await a.settle();
    await editOnPod(pod, 'm_1', 'changed');
    await editOnPod(pod, 'm_1', 'first');
    a.host('m_1', 'Harbour', 'first', 'restored');
    await a.mirror.checkLibrary();
    await a.settle();
    expect(a.mirror.summary()).toMatchObject({ saved: 1, problems: [] });
    const puts = pod.puts();
    a.save('m_1', 'Harbour', 'next');
    await a.settle();
    expect(pod.puts()).toBe(puts);
    expect(a.mirror.summary().problems).toMatchObject([{ reason: 'conflict' }]);
  });

  it('keeps a save that arrives while an older one is being written', async () => {
    const pod = await memoryPod();
    const a = computer(pod);
    await a.start();
    pod.beforePut = async () => {
      pod.beforePut = undefined;
      a.save('m_1', 'Harbour', 'newer');
    };
    a.save('m_1', 'Harbour', 'older');
    await a.settle();
    expect(await scenesOn(pod)).toEqual([{ name: 'Harbour', prompt: 'newer' }]);
  });

  it('from another computer replaces ArtCraft’s own copy only after asking', async () => {
    const pod = await memoryPod();
    const a = computer(pod);
    const b = computer(pod);
    await a.start();
    await b.start();
    a.save('m_1', 'Harbour', 'from a');
    await a.settle();
    b.save('m_1', 'Harbour', 'from b');
    await b.settle();
    expect(await scenesOn(pod)).toEqual([{ name: 'Harbour', prompt: 'from a' }]);
    await confirmReplacement(b);
    expect(b.mirror.summary().problems).toEqual([]);
    expect(await scenesOn(pod)).toEqual([{ name: 'Harbour', prompt: 'from b' }]);
  });

  it('that is too large or unreadable is named as not copied', async () => {
    const pod = await memoryPod();
    const a = computer(pod);
    await a.start();
    a.save('m_big', 'Big', 'x'.repeat(2 * 1024 * 1024));
    a.hostJson('m_bad', 'Bad', '{"scene":', 'bad');
    a.mirror.sceneSaved({ token: 'm_bad', title: 'Bad', json: '{"scene":' });
    await a.settle();
    expect(a.mirror.summary().problems.map(({ name, reason }) => [name, reason])).toEqual([['Big', 'too-large'], ['Bad', 'unreadable-scene']]);
    expect(await scenesOn(pod)).toEqual([]);
  });
});

describe('a pod copy that something else changed', () => {
  async function edited() {
    const pod = await memoryPod();
    const a = computer(pod);
    await a.start();
    a.save('m_1', 'Harbour', 'first');
    await a.settle();
    await editOnPod(pod, 'm_1', 'edited elsewhere');
    a.save('m_1', 'Harbour', 'second');
    await a.settle();
    return { pod, a };
  }

  async function competingCopies() {
    const { pod, a } = await edited();
    const laptop = computer(pod);
    await laptop.start();
    laptop.save('m_1', 'Harbour', 'on the laptop');
    await laptop.settle();
    laptop.mirror.retry('m_1', 'both');
    await laptop.settle();
    await laptop.mirror.stop();
    a.mirror.retry('m_1', 'both');
    await a.settle();
    const question = a.mirror.summary().problems;
    expect(question).toMatchObject([{ reason: 'conflict', podName: expect.stringMatching(/from ArtCraft/) }]);
    return { pod, a, question };
  }

  it.each(['replace', 'both'] as const)('rechecks a live save undone in ArtCraft before %s', async (action) => {
    const { pod, a } = await edited();
    expect(a.mirror.summary().problems).toMatchObject([{ reason: 'conflict' }]);
    a.host('m_1', 'Harbour', 'edited elsewhere', 'restored');
    const before = await scenesOn(pod);
    const puts = pod.puts();
    a.mirror.retry('m_1', action);
    await a.settle();
    expect(pod.puts()).toBe(puts);
    expect(await scenesOn(pod)).toEqual(before);
    expect(a.mirror.summary()).toMatchObject({ saved: 1, problems: [] });
    expect(a.told.at(-1)).not.toMatchObject({ keptBoth: true });
    await a.mirror.stop();
    const again = computer(pod, a.records);
    again.host('m_1', 'Harbour', 'edited elsewhere', 'restored');
    await again.start();
    expect(again.mirror.summary()).toMatchObject({ saved: 1, problems: [] });
    expect(pod.puts()).toBe(puts);
  });

  it('asks about the latest hosted file and title if they changed after the question', async () => {
    const { pod, a } = await edited();
    a.host('m_1', 'New name', 'third', 'latest');
    const puts = pod.puts();
    a.mirror.retry('m_1', 'replace');
    await a.settle();
    expect(pod.puts()).toBe(puts);
    expect(a.mirror.summary().problems).toMatchObject([{ name: 'New name', reason: 'conflict' }]);
    await confirmReplacement(a);
    expect(await scenesOn(pod)).toEqual([{ name: 'New name', prompt: 'third' }]);
  });

  it('never writes the cached live save if the hosted scene is gone', async () => {
    const { pod, a } = await edited();
    a.unhost('m_1');
    const puts = pod.puts();
    a.mirror.retry('m_1', 'both');
    await a.settle();
    expect(pod.puts()).toBe(puts);
    expect(a.mirror.summary()).toMatchObject({ saved: 0, problems: [] });
    expect(a.told.at(-1)).toMatchObject({ problem: 'removed' });
  });

  it('rechecks a decision after an outage instead of replaying the previous download', async () => {
    const { pod, a } = await edited();
    a.host('m_1', 'Harbour', 'second', 'listed');
    await a.mirror.checkLibrary();
    await a.settle();
    pod.refuse = { kind: 'failed', reason: 'storage' };
    a.mirror.retry('m_1', 'replace');
    await a.settle();
    expect(a.mirror.summary().waiting).toBe(1);
    const puts = pod.puts();
    a.host('m_1', 'Harbour', 'edited elsewhere', 'restored');
    pod.refuse = undefined;
    await a.settle(120_000);
    expect(pod.puts()).toBe(puts);
    expect(a.mirror.summary()).toMatchObject({ saved: 1, problems: [] });
    expect(await scenesOn(pod)).toEqual([{ name: 'Harbour', prompt: 'edited elsewhere' }]);
  });

  it('does not undo a freshly confirmed replacement with an older library listing', async () => {
    const { pod, a } = await edited();
    a.host('m_1', 'Harbour', 'discarded', 'older');
    let release: () => void = () => undefined;
    a.hold = new Promise<void>((resolve) => (release = resolve));
    const checking = a.mirror.checkLibrary();
    a.hold = undefined;
    a.host('m_1', 'Harbour', 'second', 'current');
    const puts = pod.puts();
    a.mirror.retry('m_1', 'replace');
    await vi.waitFor(() => expect(a.mirror.summary().saved).toBe(1));
    release();
    await checking;
    await a.settle();
    expect(await scenesOn(pod)).toEqual([{ name: 'Harbour', prompt: 'second' }]);
    expect(pod.puts()).toBe(puts + 1);
    expect(a.mirror.summary().problems).toEqual([]);
  });

  it.each([
    ['unanswered', 'unchanged'],
    ['kept', 'unchanged'],
    ['unanswered', 'rewritten'],
    ['kept', 'rewritten'],
  ])('with a decision %s on the desktop, the laptop checks whether its copy is %s', async (decision, version) => {
    const pod = await memoryPod();
    const laptop = computer(pod);
    const desktop = computer(pod);
    await laptop.start();
    await desktop.start();
    laptop.save('m_1', 'Harbour', 'first');
    await laptop.settle();
    await editOnPod(pod, 'm_1', 'edited elsewhere');
    laptop.save('m_1', 'Harbour', 'A');
    await laptop.settle();
    desktop.save('m_1', 'Harbour', 'B');
    await desktop.settle();
    laptop.mirror.retry('m_1', 'both');
    await laptop.settle();
    if (version === 'rewritten') {
      // The very same content can be a different version of the separate copy.
      await editOnPod(pod, 'm_1', 'new edit', 1);
      await editOnPod(pod, 'm_1', 'A', 1);
    }
    desktop.mirror.retry('m_1', 'both');
    await desktop.settle();
    const question = desktop.mirror.summary().problems;
    expect(question).toMatchObject([{ reason: 'conflict', podName: expect.stringMatching(/from ArtCraft/) }]);
    if (decision === 'kept') {
      desktop.mirror.retry('m_1', 'leave');
      await desktop.settle();
    }
    const before = await scenesOn(pod);
    const puts = pod.puts();
    // Both computers see B in the same hosted library. The laptop wrote A itself.
    const checking = decision === 'kept' ? computer(pod, laptop.records) : laptop;
    checking.host('m_1', 'Harbour', 'B', 'latest');
    if (checking === laptop) {
      await checking.mirror.checkLibrary();
      await checking.settle();
    } else {
      await laptop.mirror.stop();
      await checking.start();
    }
    if (version === 'unchanged' && decision === 'unanswered') {
      // Only an unanswered question leaves the laptop's last write untouched.
      expect(pod.puts()).toBe(puts + 1);
      expect((await scenesOn(pod)).map(({ prompt }) => prompt)).toEqual(['edited elsewhere', 'B']);
      expect(checking.mirror.summary()).toMatchObject({ saved: 1, problems: [] });
      return;
    }
    expect(pod.puts()).toBe(puts);
    expect(await scenesOn(pod)).toEqual(before);
    expect(checking.mirror.summary().problems).toEqual(question);
  });

  it('asks before changing a restored original when a separate copy is missing in the middle', async () => {
    const { pod, a } = await edited();
    a.mirror.retry('m_1', 'both');
    await a.settle();
    await editOnPod(pod, 'm_1', 'edited separately', 1);
    a.save('m_1', 'Harbour', 'third');
    await a.settle();
    a.mirror.retry('m_1', 'both');
    await a.settle();
    // Simulate moving the intermediate pair out of this in-memory project store.
    const middle = await sceneCopyId('m_1', 1);
    const moved = await pod.docs.get(middle);
    assert.isTrue(moved.ok);
    expect((await pod.docs.delete(middle, { ifMatch: moved.value.version })).ok).toBe(true);
    await editOnPod(pod, 'm_1', 'first');
    const before = await scenesOn(pod);
    expect(before.map((item) => item.prompt)).toEqual(['first', 'third']);
    const puts = pod.puts();
    const fresh = computer(pod);
    await fresh.start();
    fresh.save('m_1', 'Harbour', 'fourth');
    await fresh.settle();
    expect(pod.puts()).toBe(puts);
    expect(await scenesOn(pod)).toEqual(before);
    expect(fresh.mirror.summary().problems).toMatchObject([{ reason: 'conflict' }]);
    fresh.mirror.retry('m_1', 'both');
    await fresh.settle();
    expect((await scenesOn(pod)).map((item) => item.prompt).sort()).toEqual(['first', 'fourth', 'third']);
  });

  it('clears an old question when both edits were undone before the restart', async () => {
    const { pod, a } = await edited();
    await a.mirror.stop();
    await editOnPod(pod, 'm_1', 'first');
    const again = computer(pod, a.records);
    again.host('m_1', 'Harbour', 'first', 'undone');
    const puts = pod.puts();
    await again.start();
    expect(again.mirror.summary()).toMatchObject({ saved: 1, problems: [] });
    again.mirror.retry('m_1', 'both');
    await again.settle();
    expect(pod.puts()).toBe(puts);
    expect(await scenesOn(pod)).toEqual([{ name: 'Harbour', prompt: 'first' }]);
  });

  it('recognizes a matching title and scene that arrived before Keep both was pressed', async () => {
    const { pod, a } = await edited();
    await editOnPod(pod, 'm_1', 'second');
    const puts = pod.puts();
    a.mirror.retry('m_1', 'both');
    await a.settle();
    expect(a.mirror.summary()).toMatchObject({ saved: 1, problems: [] });
    expect(pod.puts()).toBe(puts);
    expect(await scenesOn(pod)).toEqual([{ name: 'Harbour', prompt: 'second' }]);
    expect(a.told.at(-1)).not.toMatchObject({ keptBoth: true });
  });

  it.each(['a library check', 'a restart'])('keeps the second question open through %s until the person answers', async (when) => {
    const { pod, a, question } = await competingCopies();
    const before = await scenesOn(pod);
    const puts = pod.puts();
    const desktop = when === 'a restart' ? computer(pod, a.records) : a;
    desktop.host('m_1', 'Harbour', 'second', 'new revision');
    if (desktop === a) {
      await desktop.mirror.checkLibrary();
      await desktop.settle();
    } else {
      await a.mirror.stop();
      await desktop.start();
    }
    expect(pod.puts()).toBe(puts);
    expect(await scenesOn(pod)).toEqual(before);
    expect(desktop.mirror.summary().problems).toEqual(question);
    desktop.mirror.retry('m_1', 'both');
    await desktop.settle();
    expect((await scenesOn(pod)).map(({ prompt }) => prompt).sort()).toEqual(['edited elsewhere', 'on the laptop', 'second']);
  });

  it('asks again after keeping the other computer’s copy and editing the scene', async () => {
    const { pod, a, question } = await competingCopies();
    const before = await scenesOn(pod);
    a.mirror.retry('m_1', 'leave');
    a.save('m_1', 'Harbour', 'second');
    await a.settle();
    expect(a.mirror.summary().problems).toEqual([]);
    a.save('m_1', 'Harbour', 'a new edit');
    await a.settle();
    expect(await scenesOn(pod)).toEqual(before);
    expect(a.mirror.summary().problems).toEqual(question);
  });

  it('follows the separate copy from a fresh computer even after undoing the external edit', async () => {
    const { pod, a } = await edited();
    a.mirror.retry('m_1', 'both');
    await a.settle();
    await editOnPod(pod, 'm_1', 'first');
    const original = await pod.docs.get(await sceneCopyId('m_1'));
    const fresh = computer(pod);
    await fresh.start();
    fresh.save('m_1', 'Harbour', 'next edit');
    await fresh.settle();
    expect((await scenesOn(pod)).map(({ prompt }) => prompt)).toEqual(['first', 'second']);
    await confirmReplacement(fresh);
    expect((await scenesOn(pod)).map(({ prompt }) => prompt)).toEqual(['first', 'next edit']);
    expect(await pod.docs.get(await sceneCopyId('m_1'))).toEqual(original);
  });

  it('is not overwritten until the person says so', async () => {
    const { pod, a } = await edited();
    expect(await scenesOn(pod)).toEqual([{ name: 'Harbour', prompt: 'edited elsewhere' }]);
    expect(a.told.at(-1)).toEqual({ name: 'Harbour', problem: 'conflict' });
    a.mirror.retry('m_1', 'retry');
    await a.settle();
    expect(a.mirror.summary().problems).toMatchObject([{ reason: 'conflict' }]);
    a.mirror.retry('m_1', 'replace');
    await a.settle();
    expect(a.mirror.summary().problems).toEqual([]);
    expect(await scenesOn(pod)).toEqual([{ name: 'Harbour', prompt: 'second' }]);
  });

  it('keeps both as separately openable scenes and follows only ArtCraft’s copy after a restart', async () => {
    const { pod, a } = await edited();
    const id = await sceneCopyId('m_1');
    const before = await pod.docs.get(id);
    assert.isTrue(before.ok);
    a.mirror.retry('m_1', 'both');
    await a.settle();
    expect(a.mirror.summary()).toMatchObject({ saved: 1, waiting: 0, problems: [] });
    const original = await pod.docs.get(id);
    assert.isTrue(original.ok);
    expect(original.value.version.contentEtag).not.toBe(before.value.version.contentEtag);
    expect(original.value.description).toEqual(before.value.description);
    expect(original.value.content).toEqual({ ...before.value.content, artcraftKept: { action: 'both', id: expect.any(String) } });
    const list = await listPodScenes(pod.docs);
    if (!list.ok) throw new Error(list.reason);
    expect(new Set(list.rows.map((row) => row.name)).size).toBe(2);
    const opened = await Promise.all(list.rows.map((row) => openPodScene(pod.docs, row.handle)));
    expect(opened.map((read) => read.ok && JSON.parse(read.json).positivePrompt).sort()).toEqual(['edited elsewhere', 'second']);
    const copy = list.rows.find((row) => row.name !== 'Harbour');
    assert.exists(copy);
    expect(copy.name).toMatch(/Harbour.*ArtCraft/);
    expect(a.told.at(-1)).toMatchObject({ problem: null, name: copy.name, keptBoth: true });
    await a.mirror.stop();

    const again = computer(pod, a.records);
    again.host('m_1', 'Harbour', 'second', 'r2');
    const puts = pod.puts();
    await again.start();
    expect(pod.puts()).toBe(puts);
    again.save('m_1', 'Harbour', 'third');
    await again.settle();
    expect(await pod.docs.get(id)).toEqual(original);
    expect(await scenesOn(pod)).toEqual([{ name: 'Harbour', prompt: 'edited elsewhere' }, { name: copy.name, prompt: 'third' }]);
  });

  it('finds the separate ArtCraft copy on another computer, without writing a third one', async () => {
    const { pod, a } = await edited();
    a.mirror.retry('m_1', 'both');
    await a.settle();
    const b = computer(pod);
    await b.start();
    b.save('m_1', 'New set', 'next edit');
    await b.settle();
    expect((await scenesOn(pod)).map(({ prompt }) => prompt)).toEqual(['edited elsewhere', 'second']);
    await confirmReplacement(b);
    expect(b.mirror.summary()).toMatchObject({ saved: 1, problems: [] });
    expect(await scenesOn(pod)).toEqual([{ name: 'Harbour', prompt: 'edited elsewhere' }, { name: expect.stringMatching(/New set/), prompt: 'next edit' }]);
  });

  it('preserves later edits to either scene and follows a second Keep both on another computer', async () => {
    const { pod, a } = await edited();
    a.mirror.retry('m_1', 'both');
    await a.settle();
    await editOnPod(pod, 'm_1', 'another edit', 1);
    a.save('m_1', 'Harbour', 'third');
    await a.settle();
    expect(a.mirror.summary().problems).toMatchObject([{ reason: 'conflict' }]);
    a.mirror.retry('m_1', 'both');
    await a.settle();
    const b = computer(pod);
    await b.start();
    b.save('m_1', 'Harbour', 'fourth');
    await b.settle();
    expect((await scenesOn(pod)).map(({ prompt }) => prompt).sort()).toEqual(['another edit', 'edited elsewhere', 'third']);
    await confirmReplacement(b);
    const scenes = await scenesOn(pod);
    expect(new Set(scenes.map(({ name }) => name)).size).toBe(3);
    expect(scenes.map(({ prompt }) => prompt).sort()).toEqual(['another edit', 'edited elsewhere', 'fourth']);
  });

  it('asks again when the pod copy changed before Keep both, then leaves that newest version alone', async () => {
    const { pod, a } = await edited();
    await editOnPod(pod, 'm_1', 'newest');
    const puts = pod.puts();
    a.mirror.retry('m_1', 'both');
    await a.settle();
    expect(pod.puts()).toBe(puts);
    expect(a.mirror.summary().problems).toMatchObject([{ reason: 'conflict' }]);
    a.mirror.retry('m_1', 'both');
    await a.settle();
    expect((await scenesOn(pod)).map((item) => item.prompt).sort()).toEqual(['newest', 'second']);
  });

  it('can keep both again if another computer filled the separate copy first', async () => {
    const { pod, a } = await edited();
    const b = computer(pod);
    await b.start();
    b.save('m_1', 'Harbour', 'on the laptop');
    await b.settle();
    b.mirror.retry('m_1', 'both');
    await b.settle();
    const before = await scenesOn(pod);
    expect(before.map(({ prompt }) => prompt)).toEqual(['edited elsewhere', 'on the laptop']);

    // The first answer was only about the original. A new conflict gets a fresh answer.
    a.mirror.retry('m_1', 'both');
    await a.settle();
    expect(await scenesOn(pod)).toEqual(before);
    expect(a.mirror.summary().problems).toMatchObject([{ reason: 'conflict' }]);
    assert.exists(before[1]);
    expect(a.mirror.summary().problems[0]).toMatchObject({ podName: before[1].name });
    a.mirror.retry('m_1', 'both');
    await a.settle();
    expect(a.mirror.summary().problems).toEqual([]);
    expect((await scenesOn(pod)).map(({ prompt }) => prompt).sort()).toEqual(['edited elsewhere', 'on the laptop', 'second']);

    // A computer that remembers the earlier copy must leave it alone on the next save.
    b.save('m_1', 'Harbour', 'next edit');
    await b.settle();
    expect((await scenesOn(pod)).map(({ prompt }) => prompt).sort()).toEqual(['edited elsewhere', 'on the laptop', 'second']);
    await confirmReplacement(b);
    expect((await scenesOn(pod)).map(({ prompt }) => prompt).sort()).toEqual(['edited elsewhere', 'next edit', 'on the laptop']);
  });

  it('reports a failed Keep both and retries the separate copy without replacing the original', async () => {
    const { pod, a } = await edited();
    pod.refuse = { kind: 'too-large', reason: 'insufficient-storage' };
    a.mirror.retry('m_1', 'both');
    for (let tries = 0; tries < 7; tries++) await a.settle(LIST_EVERY);
    expect(a.mirror.summary()).toMatchObject({ saved: 0, problems: [{ reason: 'pod-full' }] });
    expect(await scenesOn(pod)).toEqual([{ name: 'Harbour', prompt: 'edited elsewhere' }]);
    pod.refuse = undefined;
    a.mirror.retry('m_1');
    await a.settle();
    expect(a.mirror.summary().problems).toMatchObject([{ reason: 'conflict' }]);
    a.mirror.retry('m_1', 'both');
    await a.settle();
    expect((await scenesOn(pod)).map((item) => item.prompt)).toEqual(['edited elsewhere', 'second']);
    expect(a.mirror.summary()).toMatchObject({ saved: 1, problems: [] });
  });

  it('stays when the person keeps it, without asking again, until the scene is changed', async () => {
    const { pod, a } = await edited();
    a.mirror.retry('m_1', 'leave');
    await a.settle();
    expect(a.mirror.summary()).toMatchObject({ problems: [], saved: 0, older: 0 });
    // The next looks through the library, and the same save once more, ask nothing.
    a.host('m_1', 'Harbour', 'second', 'r9');
    const puts = pod.puts();
    await vi.advanceTimersByTimeAsync(2 * LIST_EVERY);
    await a.settle();
    a.save('m_1', 'Harbour', 'second');
    await a.settle();
    expect(a.mirror.summary().problems).toEqual([]);
    expect(pod.puts()).toBe(puts);
    expect(await scenesOn(pod)).toEqual([{ name: 'Harbour', prompt: 'edited elsewhere' }]);
    // Another change of the scene, or of the pod copy, is a new question.
    a.save('m_1', 'Harbour', 'third');
    await a.settle();
    expect(a.mirror.summary().problems).toMatchObject([{ reason: 'conflict' }]);
    a.mirror.retry('m_1', 'leave');
    await editOnPod(pod, 'm_1', 'edited twice');
    a.save('m_1', 'Harbour', 'third');
    await a.settle();
    expect(a.mirror.summary().problems).toMatchObject([{ reason: 'conflict' }]);
    expect(await scenesOn(pod)).toEqual([{ name: 'Harbour', prompt: 'edited twice' }]);
  });

  it('that changed again after the question is asked about again', async () => {
    const { pod, a } = await edited();
    await editOnPod(pod, 'm_1', 'edited twice');
    a.mirror.retry('m_1', 'replace');
    await a.settle();
    expect(await scenesOn(pod)).toEqual([{ name: 'Harbour', prompt: 'edited twice' }]);
    expect(a.mirror.summary().problems).toMatchObject([{ reason: 'conflict' }]);
  });

  it('between the read and the write is kept too', async () => {
    const pod = await memoryPod();
    const a = computer(pod);
    await a.start();
    a.save('m_1', 'Harbour', 'first');
    await a.settle();
    pod.beforePut = async () => {
      pod.beforePut = undefined;
      await editOnPod(pod, 'm_1', 'edited elsewhere');
    };
    a.save('m_1', 'Harbour', 'second');
    await a.settle();
    expect(await scenesOn(pod)).toEqual([{ name: 'Harbour', prompt: 'edited elsewhere' }]);
    expect(a.mirror.summary().problems).toMatchObject([{ reason: 'conflict' }]);
  });
});

describe('when nothing may be written', () => {
  it('refreshes the first attempt when ArtCraft changed while the pod was disconnected', async () => {
    const pod = await memoryPod();
    const a = computer(pod);
    await a.start();
    a.save('m_1', 'Harbour', 'first');
    await a.settle();
    const puts = pod.puts();
    a.session.set(false);
    a.save('m_1', 'Harbour', 'discarded');
    await a.settle();
    a.host('m_1', 'Harbour', 'first', 'restored');
    a.session.set(true);
    await a.settle();
    expect(pod.puts()).toBe(puts);
    expect(await scenesOn(pod)).toEqual([{ name: 'Harbour', prompt: 'first' }]);
    expect(a.mirror.summary()).toMatchObject({ saved: 1, problems: [] });
  });

  it('stops at a library that others can read, and goes on once the person asks again and it is private', async () => {
    let exposure: 'private' | 'exposed' = 'private';
    const pod = await memoryPod(async () => exposure);
    const a = computer(pod);
    await a.start();
    exposure = 'exposed';
    a.save('m_1', 'Harbour', 'secret');
    await a.settle();
    expect(pod.writes()).toBe(0);
    expect(a.mirror.summary()).toMatchObject({ paused: 'exposed', recheckable: true, waiting: 1, saved: 0 });
    a.save('m_1', 'Harbour', 'secret too');
    await a.settle();
    expect(pod.writes()).toBe(0);
    exposure = 'private';
    a.mirror.recheck();
    await a.settle();
    expect(await scenesOn(pod)).toEqual([{ name: 'Harbour', prompt: 'secret too' }]);
  });

  it('waits for the asset mirror’s pause, the network and the pod session', async () => {
    const pod = await memoryPod();
    const a = computer(pod);
    a.assets.set({ paused: 'exposed' });
    await a.start();
    a.save('m_1', 'Harbour', 'one');
    await a.settle();
    expect(pod.puts()).toBe(0);
    a.assets.set({ paused: null });
    await a.settle();
    expect(pod.puts()).toBe(1);
    a.session.set(false);
    a.save('m_1', 'Harbour', 'two');
    await a.settle();
    expect(pod.puts()).toBe(1);
    expect(a.mirror.summary().paused).toBe('session');
    a.session.set(true);
    await a.settle();
    expect(await scenesOn(pod)).toEqual([{ name: 'Harbour', prompt: 'two' }]);
  });
});

describe('scenes found in the hosted library', () => {
  it.each(['a changed revision', 'a cached match from an older app'])('refuses matching unreadable scenes after restarting with %s', async (when) => {
    const pod = await memoryPod();
    const a = computer(pod);
    await a.start();
    a.host('m_1', 'Harbour', 'first', 'r1');
    await a.settle(LIST_EVERY);
    await a.mirror.stop();
    const invalid = { version: 1, scene: 'not a list' };
    await changePodScene(pod, 'm_1', invalid, 0);
    if (when === 'a cached match from an older app') {
      await a.records.put('m_1', { state: 'copied', copyNumber: 0, revision: 'r2', hash: await sceneHash('Harbour', invalid) });
    }
    const again = computer(pod, a.records);
    again.hostJson('m_1', 'Harbour', JSON.stringify(invalid), 'r2');
    const puts = pod.puts();
    await again.start();
    expect(again.mirror.summary()).toMatchObject({ saved: 0, problems: [{ reason: 'unreadable-scene' }] });
    expect(pod.puts()).toBe(puts);
  });

  it('are not counted as waiting for the library copy once deleted in ArtCraft', async () => {
    const pod = await memoryPod();
    const a = computer(pod);
    a.host('m_1', 'Old', 'x', 'r1');
    a.host('m_2', 'Older', 'x', 'r1');
    await a.start();
    await a.settle();
    expect(a.mirror.summary().older).toBe(2);
    a.unhost('m_1');
    await a.settle(LIST_EVERY);
    expect(a.mirror.summary().older).toBe(1);
  });

  it('are not marked as listed for an account that has gone meanwhile', async () => {
    const pod = await memoryPod();
    const a = computer(pod);
    let go = () => {};
    a.hold = new Promise<void>((resolve) => (go = resolve));
    await a.mirror.start();
    a.sameAccount = false;
    go();
    await a.settle();
    expect((await a.records.load()).listed).toBe(false);
  });

  it('older than the connection wait for the library copy; newer and changed ones do not', async () => {
    const pod = await memoryPod();
    const a = computer(pod);
    a.host('m_old', 'Old', 'old', 'r1');
    await a.start();
    a.host('m_new', 'New', 'new', 'r1');
    await a.settle(LIST_EVERY);
    expect(await scenesOn(pod)).toEqual([{ name: 'New', prompt: 'new' }]);
    a.assets.set({ importState: 'running' });
    await a.settle();
    expect(await scenesOn(pod)).toEqual([{ name: 'New', prompt: 'new' }, { name: 'Old', prompt: 'old' }]);
    a.host('m_old', 'Old', 'edited on the website', 'r2');
    await a.settle(LIST_EVERY);
    expect(await scenesOn(pod)).toContainEqual({ name: 'Old', prompt: 'edited on the website' });
  });

  it('are held while the library copy is paused and dropped when it is stopped', async () => {
    const pod = await memoryPod();
    const a = computer(pod);
    for (let i = 0; i < 4; i++) a.host(`m_${i}`, `Scene ${i}`, 'x', 'r1');
    await a.start();
    pod.beforePut = async () => {
      pod.beforePut = undefined;
      a.assets.set({ importState: 'paused' });
    };
    a.assets.set({ importState: 'running' });
    await a.settle();
    expect(await scenesOn(pod)).toHaveLength(1);
    a.assets.set({ importState: 'cancelled' });
    await a.settle(LIST_EVERY);
    expect(await scenesOn(pod)).toHaveLength(1);
    expect(a.mirror.summary().waiting).toBe(0);
  });

  it('are read and written once; after a restart nothing is asked for again', async () => {
    const pod = await memoryPod();
    const a = computer(pod);
    a.assets.set({ importState: 'done' });
    a.host('m_1', 'Harbour', 'x', 'r1');
    await a.start();
    await a.mirror.stop();
    expect(a.fetched).toHaveLength(1);
    const again = computer(pod, a.records);
    again.assets.set({ importState: 'done' });
    again.host('m_1', 'Harbour', 'x', 'r1');
    await again.start();
    expect(again.fetched).toHaveLength(0);
    expect(pod.puts()).toBe(1);
  });

  it('without a name keep the one they were saved under', async () => {
    const pod = await memoryPod();
    const a = computer(pod);
    await a.start();
    a.save('m_1', 'Named at save', 'x');
    await a.settle();
    const puts = pod.puts();
    a.host('m_1', '', 'x', 'r2');
    await a.settle(LIST_EVERY);
    expect(await scenesOn(pod)).toEqual([{ name: 'Named at save', prompt: 'x' }]);
    expect(pod.puts()).toBe(puts);
  });

  it('that a stale list still shows as older do not undo a save made meanwhile', async () => {
    const pod = await memoryPod();
    const a = computer(pod);
    a.assets.set({ importState: 'done' });
    a.host('m_1', 'Harbour', 'old', 'r1');
    let release = () => {};
    a.hold = new Promise<void>((resolve) => (release = resolve));
    await a.mirror.start();
    a.save('m_1', 'Harbour', 'new');
    await vi.advanceTimersByTimeAsync(10);
    release();
    await a.settle();
    expect(await scenesOn(pod)).toEqual([{ name: 'Harbour', prompt: 'new' }]);
  });
});

describe('scenes and boards in one store', () => {
  it('each list shows only its own, and a document without a format is neither', async () => {
    const pod = await memoryPod();
    await put(pod, 'board', 'A board', '{}', BOARD_POD_FORMAT);
    await put(pod, 'other', 'No format', '{}');
    const a = computer(pod);
    await a.start();
    a.save('m_1', 'Harbour', 'x');
    await a.settle();
    const scenes = await listPodScenes(pod.docs);
    expect(scenes.ok && scenes.rows.map((row) => row.name)).toEqual(['Harbour']);
    const boards = await listPodBoards({ account: { webId: WEB_ID, ownerId: 'u' }, journal: createMemoryBoardJournal(), store: pod.docs, storageRoot: ROOT, boards: { get: () => undefined }, now: () => Date.now() } as unknown as BoardRestoreDeps);
    expect(boards.ok && boards.rows.map((row) => row.name)).toEqual(['A board']);
    expect(boards.ok && boards.notBoards).toBe(1);
  });

  it('a document of another kind at the scene’s place is not replaced', async () => {
    const pod = await memoryPod();
    const id = await sceneCopyId('m_1');
    await put(pod, id, 'A board', '{"schemaVersion":"artcraft-mood-board/1"}', BOARD_POD_FORMAT);
    const a = computer(pod);
    await a.start();
    a.save('m_1', 'Harbour', 'x');
    await a.settle();
    const kept = await pod.docs.get(id);
    expect(kept.ok && kept.value.description.schemaVersion).toBe(BOARD_POD_FORMAT);
    expect(a.mirror.summary().problems).toMatchObject([{ reason: 'conflict' }]);
    a.mirror.retry('m_1', 'replace');
    await a.settle();
    expect(await pod.docs.get(id)).toEqual(kept);
    a.mirror.retry('m_1', 'both');
    await a.settle();
    expect(await pod.docs.get(id)).toEqual(kept);
    expect(await scenesOn(pod)).toMatchObject([{ prompt: 'x' }]);
  });
});

describe('opening a scene from the pod', () => {
  it('gives a checked scene for the loader, with the media it needs', async () => {
    const pod = await memoryPod();
    const a = computer(pod);
    await a.start();
    a.save('m_1', 'Harbour', 'x');
    await a.settle();
    const list = await listPodScenes(pod.docs);
    if (!list.ok) throw new Error(list.reason);
    expect(list.rows[0]?.savedAt).toBeInstanceOf(Date);
    const opened = await openPodScene(pod.docs, list.rows[0]!.handle);
    expect(opened).toMatchObject({ ok: true, name: 'Harbour', tokens: ['m_model'], leftOut: { elsewhere: 0, invalid: 0 } });
    expect(opened.ok && JSON.parse(opened.json).positivePrompt).toBe('x');
  });

  it('refuses a scene that is gone or is not one', async () => {
    const pod = await memoryPod();
    await put(pod, 'bad', 'Bad', '{"scene":"<script>"}', SCENE_POD_FORMAT);
    const list = await listPodScenes(pod.docs);
    if (!list.ok) throw new Error(list.reason);
    expect(await openPodScene(pod.docs, list.rows[0]!.handle)).toEqual({ ok: false, reason: 'invalid' });
    const read = await pod.docs.get('bad');
    if (!read.ok) throw new Error(read.error.reason);
    await pod.docs.delete('bad', { ifMatch: read.value.version });
    expect(await openPodScene(pod.docs, list.rows[0]!.handle)).toEqual({ ok: false, reason: 'gone' });
  });
});

describe('what the pod or ArtCraft refuses', () => {
  it.each([
    ['forbidden', { kind: 'forbidden', reason: 'storage' }],
    ['pod-full', { kind: 'too-large', reason: 'insufficient-storage' }],
    ['too-large-for-pod', { kind: 'too-large', reason: 'payload-too-large' }],
  ] as const)('is named as %s, and a retry copies the scene once the pod takes it', async (reason, error) => {
    const pod = await memoryPod();
    const a = computer(pod);
    await a.start();
    pod.refuse = error;
    a.save('m_1', 'Harbour', 'first');
    for (let tries = 0; tries < 10; tries++) await a.settle(LIST_EVERY);
    expect(a.mirror.summary()).toMatchObject({ waiting: 0, problems: [{ reason }] });
    expect(a.told).toEqual([{ name: 'Harbour', problem: reason }]);
    pod.refuse = undefined;
    a.mirror.retry('m_1');
    await a.settle();
    expect(await scenesOn(pod)).toEqual([{ name: 'Harbour', prompt: 'first' }]);
  });

  it('is waited out when it is an outage', async () => {
    const pod = await memoryPod();
    const a = computer(pod);
    await a.start();
    pod.refuse = { kind: 'failed', reason: 'storage' };
    a.save('m_1', 'Harbour', 'first');
    for (let tries = 0; tries < 10; tries++) await a.settle(LIST_EVERY);
    expect(a.mirror.summary()).toMatchObject({ waiting: 1, problems: [] });
    pod.refuse = undefined;
    await a.settle(HOUR);
    expect(await scenesOn(pod)).toHaveLength(1);
  });

  // A scene without a file was asked for at every check, and never mentioned.
  it.each([
    ['too-large', (a: Computer): void => void (a.unreadable = new BytesError('too-large'))],
    ['unreadable-scene', (a: Computer): void => void (a.broken = true)],
  ] as const)('as %s is downloaded once per version, also after a restart, and named each time', async (reason, spoil) => {
    const pod = await memoryPod();
    const a = computer(pod);
    await a.start();
    a.host('m_1', 'Harbour', 'first', 'r1');
    spoil(a);
    await a.settle(3 * LIST_EVERY);
    await a.mirror.stop();
    await a.start();
    await a.settle(LIST_EVERY);
    expect(a.mirror.summary()).toMatchObject({ older: 0, problems: [{ name: 'Harbour', reason }] });
    expect(a.fetched).toHaveLength(1);
    a.unreadable = undefined;
    a.broken = false;
    a.host('m_1', 'Harbour', 'second', 'r2');
    await a.settle(LIST_EVERY);
    expect(await scenesOn(pod)).toEqual([{ name: 'Harbour', prompt: 'second' }]);
    expect(a.mirror.summary().problems).toEqual([]);
  });

  it('is named when its file is not there yet, asked for once at each check, and copied when it is', async () => {
    const pod = await memoryPod();
    const a = computer(pod);
    await a.start();
    a.host('m_1', 'Harbour', 'first', 'r1');
    a.unreadable = new BytesError('gone');
    await a.settle(LIST_EVERY);
    expect(a.mirror.summary().problems).toMatchObject([{ reason: 'missing-file' }]);
    expect(a.fetched).toHaveLength(1);
    await a.settle(LIST_EVERY);
    expect(a.fetched).toHaveLength(2);
    a.unreadable = undefined;
    await a.settle(LIST_EVERY);
    expect(await scenesOn(pod)).toEqual([{ name: 'Harbour', prompt: 'first' }]);
  });

  it('is still asked for after a retry when it is older and the library copy was stopped', async () => {
    const pod = await memoryPod();
    const a = computer(pod);
    a.host('m_1', 'Old', 'first', 'r1');
    await a.start();
    a.unreadable = new BytesError('gone');
    a.assets.set({ importState: 'running' });
    await a.settle();
    a.assets.set({ importState: 'cancelled' });
    await a.settle(LIST_EVERY);
    expect(a.fetched).toHaveLength(1);
    a.mirror.retry('m_1');
    await a.settle();
    a.unreadable = undefined;
    await a.settle(LIST_EVERY);
    expect(await scenesOn(pod)).toEqual([{ name: 'Old', prompt: 'first' }]);
  });

  it('is no longer held to a problem that a retry disproved, also after a restart', async () => {
    const pod = await memoryPod();
    const a = computer(pod);
    await a.start();
    a.host('m_1', 'Harbour', 'first', 'r1');
    a.unreadable = new BytesError('too-large');
    await a.settle(LIST_EVERY);
    a.unreadable = new BytesError('network');
    a.mirror.retry('m_1');
    await a.settle();
    await a.mirror.stop();
    a.unreadable = undefined;
    await a.start();
    await a.settle(LIST_EVERY);
    expect(await scenesOn(pod)).toEqual([{ name: 'Harbour', prompt: 'first' }]);
  });

  it('gets its full tries after an outage, which costs none', async () => {
    const pod = await memoryPod();
    const a = computer(pod);
    await a.start();
    pod.refuse = { kind: 'failed', reason: 'storage' } as never;
    a.save('m_1', 'Harbour', 'first');
    for (let i = 0; i < 10; i++) await a.settle(LIST_EVERY);
    const before = pod.puts();
    pod.refuse = { kind: 'forbidden', reason: 'storage' } as never;
    pod.beforePut = async () => {
      if (pod.puts() > before + 1) pod.refuse = undefined;
    };
    for (let i = 0; i < 10; i++) await a.settle(LIST_EVERY);
    expect(await scenesOn(pod)).toEqual([{ name: 'Harbour', prompt: 'first' }]);
  });

  it('is named when the file cannot be downloaded, tried at each check, and copied when it can', async () => {
    const pod = await memoryPod();
    const a = computer(pod);
    await a.start();
    a.host('m_1', 'Harbour', 'first', 'r1');
    a.unreadable = new BytesError('network');
    await a.settle(LIST_EVERY + HOUR);
    expect(a.mirror.summary().problems).toMatchObject([{ reason: 'file-unreachable' }]);
    const asked = a.fetched.length;
    await a.settle(LIST_EVERY);
    expect(a.fetched.length - asked).toBeLessThanOrEqual(2);
    a.unreadable = undefined;
    await a.settle(LIST_EVERY);
    expect(await scenesOn(pod)).toHaveLength(1);
  });
});

describe('another ArtCraft account', () => {
  it('is never copied from: not its list, not its save, not what was waiting', async () => {
    const pod = await memoryPod();
    const a = computer(pod);
    await a.start();
    a.host('m_theirs', 'Theirs', 'x', 'r1');
    let answer: () => void = () => undefined;
    a.hold = new Promise<void>((resolve) => (answer = resolve));
    // The other account signs in while the list is being read.
    const check = a.mirror.checkLibrary();
    a.sameAccount = false;
    answer();
    await check;
    a.save('m_saved', 'Theirs too', 'y');
    await a.settle(LIST_EVERY);
    expect(await scenesOn(pod)).toEqual([]);
    expect(a.fetched).toEqual([]);
  });

  it('that signs in during a write is not written for', async () => {
    const pod = await memoryPod();
    const a = computer(pod);
    await a.start();
    a.host('m_1', 'Harbour', 'first', 'r1');
    const read = pod.docs.get;
    pod.store.get = async (...args) => {
      a.sameAccount = false;
      return read(...args);
    };
    await a.settle(LIST_EVERY);
    expect(pod.puts()).toBe(0);
  });
});

// The laptop wrote A. The desktop may have seen a different hosted version B and answered there.
// Each row observes the actual conditional writes and reopens the laptop's local records.
describe('scene decisions across computers', () => {
  const copies = ['local', 'foreign', 'missing', 'unreadable'] as const;
  const questions = ['none', 'open', 'leave', 'both', 'replace'] as const;
  const changes = ['unchanged', 'here', 'elsewhere', 'reverted', 'removed'] as const;
  const rows = copies.flatMap((copy) => questions.flatMap((question) => changes.map((change) => ({ copy, question, change }))));

  it.each(rows)('$copy copy, $question question, ArtCraft $change', async ({ copy, question, change }) => {
    const pod = await memoryPod();
    const laptop = computer(pod);
    const desktop = computer(pod);
    await laptop.start();
    await desktop.start();
    laptop.host('m_1', 'Harbour', 'A', 'r1');
    await laptop.mirror.checkLibrary();
    await laptop.settle();
    const id = await sceneCopyId('m_1');
    if (copy === 'foreign') {
      await editOnPod(pod, 'm_1', 'another edit');
      await editOnPod(pod, 'm_1', 'A');
    }
    if (question !== 'none') {
      desktop.save('m_1', 'Harbour', 'B');
      await desktop.settle();
      expect(desktop.mirror.summary().problems).toMatchObject([{ reason: 'conflict' }]);
    }
    if (copy === 'missing') await removeCopy(pod, 0);
    if (copy === 'unreadable') await changePodScene(pod, 'm_1', { version: 1, scene: 'broken' }, 0);

    const during: string[] = [];
    const after: string[] = [];
    pod.beforePut = async (input) => {
      const before = await pod.docs.get(input.localId);
      const conditional = before.ok ? JSON.stringify(before.value.version) === JSON.stringify(input.ifMatch) : !input.ifMatch;
      during.push(conditional ? JSON.parse(input.json).scene.positivePrompt : 'wrong precondition');
    };
    pod.afterPut = async ({ localId }) => {
      const read = await pod.docs.get(localId);
      after.push(read.ok ? String(read.value.content['scene'] && readPodScene(read.value.content)?.scene['positivePrompt']) : 'missing');
    };

    if (question !== 'none' && question !== 'open') {
      desktop.mirror.retry('m_1', question);
      await desktop.settle();
    }
    const readable = copy === 'local' || copy === 'foreign';
    const answers = readable ? { none: [], open: [], leave: ['A'], both: ['A', 'B'], replace: ['B'] }[question] : [];
    expect(during).toEqual(answers);
    expect(after).toEqual(answers);
    await desktop.mirror.stop();
    during.length = after.length = 0;

    const current = question === 'none' ? 'A' : 'B';
    const hosted = { unchanged: current, here: 'C', elsewhere: 'C', reverted: 'A', removed: null }[change];
    const revision = change === 'unchanged' && current === 'A' ? 'r1' : change === 'here' ? 'save-1' : 'r2';
    if (change === 'here') laptop.save('m_1', 'Harbour', 'C');
    else if (hosted === null) laptop.unhost('m_1');
    else laptop.host('m_1', 'Harbour', hosted, revision);
    await laptop.mirror.checkLibrary();
    await laptop.settle();

    const latest = question === 'replace' || question === 'both' ? 'B' : 'A';
    const owns = copy === 'local' && (question === 'none' || question === 'open');
    const create = copy === 'missing' && revision !== 'r1';
    const writes = hosted && (create || (owns && hosted !== latest)) ? [hosted] : [];
    expect(during).toEqual(writes);
    expect(after).toEqual(writes);
    const matches = Boolean(hosted && (writes.length || (readable && hosted === latest)));
    const issue = !hosted || matches || copy === 'missing' ? [] : [readable ? 'conflict' : 'unreadable-copy'];
    const check = (c: typeof laptop) => {
      expect(c.mirror.summary().saved).toBe(matches ? 1 : 0);
      expect(c.mirror.summary().problems.map((p) => p.reason)).toEqual(issue);
    };
    check(laptop);
    const preserved = await pod.docs.get(id);
    await laptop.mirror.stop();
    const again = computer(pod, laptop.records);
    if (hosted) again.host('m_1', 'Harbour', hosted, revision);
    await again.start();
    check(again);
    expect(await pod.docs.get(id)).toEqual(preserved);
    expect(during).toEqual(writes);
  });
});

async function removeCopy(pod: Pod, number: number) {
  const id = await sceneCopyId('m_1', number);
  const got = await pod.docs.get(id);
  assert.isTrue(got.ok);
  expect((await pod.docs.delete(id, { ifMatch: got.value.version })).ok).toBe(true);
}

it.each(['complete', 'head', 'read'] as const)('finds a lone renamed legacy copy on a fresh computer (listing: %s)', async (listing) => {
  const pod = await memoryPod();
  // Before numbered descriptions, a rename could leave only the document key to identify a sibling.
  const localId = await sceneCopyId('m_1', 40);
  const name = 'Dawn';
  const scene = JSON.parse(sceneJson('pod edit'));
  await put(pod, localId, name, JSON.stringify({ schemaVersion: SCENE_POD_FORMAT, copyId: localId, name, scene }), SCENE_POD_FORMAT);
  const copy = await pod.docs.get(localId);
  assert.isTrue(copy.ok);
  const writes = pod.writes();
  if (listing !== 'complete') pod.missing[listing] = listing === 'head' ? copy.value.contentUrl : copy.value.descriptionUrl;
  const fresh = computer(pod);
  await fresh.start();
  fresh.save('m_1', 'Harbour', 'hosted edit');
  await fresh.settle();
  if (listing !== 'complete') {
    expect(fresh.mirror.summary()).toMatchObject({ waiting: 1, saved: 0, checkingName: 'Harbour' });
    expect(pod.writes()).toBe(writes);
    pod.missing[listing] = '';
    await fresh.settle(LIST_EVERY);
  }
  expect(fresh.mirror.summary().problems).toMatchObject([{ reason: 'conflict', podName: name }]);
  expect(pod.writes()).toBe(writes);
  fresh.mirror.retry('m_1', 'both');
  await fresh.settle();
  expect(fresh.mirror.summary()).toMatchObject({ saved: 1, problems: [] });
  expect(await scenesOn(pod)).toEqual([{ name, prompt: 'pod edit' }, { name: 'Harbour (from ArtCraft 41)', prompt: 'hosted edit' }]);
  expect((await pod.docs.get(await sceneCopyId('m_1', 41))).ok).toBe(true);
});

it('finds a renamed fortieth copy across random gaps, a restart and a second computer', async () => {
  const pod = await memoryPod();
  let seed = 873;
  const random = () => (seed = seed * 16807 % 2147483647) / 2147483647;
  let a = computer(pod);
  await a.start();
  for (let i = 1; i < 40; i++) {
    // The old app wrote only a title and an opaque id. Leave the last title intact.
    const copyId = await jsonHash(JSON.stringify(['artcraft-scene', 'm_1', i]));
    const name = i < 39 && random() < 0.6 ? 'Fog ' + i : 'Harbour (from ArtCraft ' + i + ')';
    await put(pod, copyId, name, JSON.stringify({ schemaVersion: SCENE_POD_FORMAT, copyId, name, scene: JSON.parse(sceneJson(String(i))) }), SCENE_POD_FORMAT);
    if (i < 39 && (i > 12 || random() < 0.25)) await removeCopy(pod, i);
    if (i === 20) {
      a.save('m_1', 'Harbour', 'earlier');
      await a.settle();
      await a.mirror.stop();
      a = computer(pod, a.records);
      await a.start();
    }
  }
  a.save('m_1', 'Harbour', 'new');
  await a.settle();
  a.mirror.retry('m_1', 'both');
  await a.settle();
  await removeCopy(pod, 39);
  const localId = await jsonHash(JSON.stringify(['artcraft-scene', 'm_1', 40]));
  const copy = await pod.docs.get(localId);
  assert.isTrue(copy.ok);
  const { content, version } = copy.value;
  // A rename by an older client. It knows nothing of extra description fields.
  const name = 'Dawn';
  const renamed = await pod.docs.put({ localId, name, ifMatch: version, schemaVersion: SCENE_POD_FORMAT, hasPart: [],
    json: JSON.stringify({ ...content, name }), dateCreated: new Date(), dateModified: new Date() });
  assert.isTrue(renamed.ok);
  const before = await scenesOn(pod);
  const b = computer(pod);
  await b.start();
  b.save('m_1', 'Harbour', 'earlier');
  await b.settle();
  expect(b.mirror.summary().problems).toMatchObject([{ reason: 'conflict', podName: name }]);
  expect(await scenesOn(pod)).toEqual(before);
  b.save('m_2', 'Harbour', 'another');
  await b.settle();
  expect((await pod.docs.get(await sceneCopyId('m_2'))).ok).toBe(true);
  expect((await pod.docs.get(await sceneCopyId('m_2', 40))).ok).toBe(false);
});

it.each(['both', 'leave'] as const)('leaves the artist’s Turtle tags intact when marking %s', async (action) => {
  const pod = await memoryPod();
  const a = computer(pod);
  const b = computer(pod);
  await a.start();
  await b.start();
  a.save('m_1', 'Harbour', 'original');
  await a.settle();
  const id = await sceneCopyId('m_1');
  const scene = await pod.docs.get(id);
  assert.isTrue(scene.ok);
  const url = scene.value.descriptionUrl;
  const tag = '<> <http://purl.org/dc/terms/subject> "portfolio" .';
  const tagged = (await (await pod.storage.read(url)).text()) + '\n' + tag;
  const { etag } = await pod.storage.write(url, tagged, { contentType: 'text/turtle', ifMatch: scene.value.version.descriptionEtag });
  b.save('m_1', 'Harbour', 'second');
  await b.settle();
  b.mirror.retry('m_1', action);
  await b.settle();
  expect(b.mirror.summary().problems).toEqual([]);
  const kept = await pod.docs.get(id);
  assert.isTrue(kept.ok);
  expect(kept.value.content.artcraftKept).toMatchObject({ action });
  expect(await (await pod.storage.read(url)).text()).toEqual(tagged);
  expect(kept.value.version.descriptionEtag).toBe(etag);
  expect(await scenesOn(pod)).toHaveLength(action === 'both' ? 2 : 1);
});

it.each([false, true])('does not restore a copy deleted on another computer while this reader was away, prior write=%s', async (wrote) => {
  const pod = await memoryPod();
  const a = computer(pod);
  const b = computer(pod);
  await a.start();
  await b.start();
  if (wrote) {
    b.host('m_1', 'Harbour', 'zero', 'save-0');
    await b.mirror.checkLibrary();
    await b.settle();
  }
  a.save('m_1', 'Harbour', 'one');
  await a.settle();
  if (wrote) await confirmReplacement(a);
  b.host('m_1', 'Harbour', 'one', 'save-1');
  await b.mirror.checkLibrary();
  await b.settle();
  expect(b.mirror.summary().saved).toBe(1);
  await b.mirror.stop();

  a.save('m_1', 'Harbour', 'two');
  await a.settle();
  expect(a.mirror.summary().saved).toBe(1);
  await removeCopy(pod, 0);
  await a.mirror.checkLibrary();
  await a.settle();
  const back = computer(pod, b.records);
  back.host('m_1', 'Harbour', 'two', 'save-2');
  await back.start();
  expect(await scenesOn(pod)).toEqual([]);
  expect(back.mirror.summary().problems).toMatchObject([{ reason: 'copy-changed' }]);
  back.mirror.retry('m_1');
  await back.settle(LIST_EVERY);
  expect(await scenesOn(pod)).toEqual([]);
  back.host('m_1', 'Harbour', 'three', 'save-3');
  await back.mirror.checkLibrary();
  await back.settle();
  expect(await scenesOn(pod)).toMatchObject([{ prompt: 'three' }]);
});

it.each(['checking', 'paused', 'closing'])('remembers a new save before the first complete hosted list, even while %s', async (when) => {
  const pod = await memoryPod();
  const a = computer(pod);
  a.incomplete = true;
  await a.start();
  if (when === 'paused') a.assets.set({ paused: 'offline' });
  a.save('m_1', 'New', 'mine');
  if (when !== 'closing') await a.mirror.idle();
  await a.mirror.stop();
  expect(await scenesOn(pod)).toEqual([]);

  const back = computer(pod, a.records);
  back.host('m_1', 'New', 'mine', 'save-1');
  back.host('m_2', 'Old', 'predates connection', 'old');
  await back.start();
  expect(await scenesOn(pod)).toEqual([{ name: 'New', prompt: 'mine' }]);
  expect(back.mirror.summary()).toMatchObject({ saved: 1, older: 1 });
});

it.each(['during update', 'during identification'])('does not resurrect a deletion %s on retry or restart', async (moment) => {
  const pod = await memoryPod();
  const a = computer(pod);
  await a.start();
  let deleted = false;
  if (moment === 'during update') {
    a.save('m_1', 'Harbour', 'first');
    await a.settle();
    pod.beforePut = async (input) => {
      pod.beforePut = undefined;
      expect(input.ifMatch).toBeDefined();
      await removeCopy(pod, 0);
      deleted = true;
    };
  } else {
    const id = await sceneCopyId('m_1', 40);
    const created = await pod.docs.put({ localId: id, name: 'Rain', schemaVersion: SCENE_POD_FORMAT, additionalType: 'artcraft-scene-copy/40',
      hasPart: [], dateCreated: new Date(), dateModified: new Date(), json: JSON.stringify({ schemaVersion: SCENE_POD_FORMAT, copyId: id, scene: JSON.parse(sceneJson('old')) }) });
    assert.isTrue(created.ok);
    pod.store.get = async (...args) => {
      if (args[0] === id) {
        pod.store.get = pod.docs.get;
        await removeCopy(pod, 40);
        deleted = true;
      }
      return pod.docs.get(...args);
    };
  }
  a.save('m_1', 'Harbour', 'new');
  await a.settle();
  expect(deleted).toBe(true);
  a.mirror.retry('m_1');
  await a.settle(LIST_EVERY);
  expect(await scenesOn(pod)).toEqual([]);
  await a.mirror.stop();
  const again = computer(pod, a.records);
  again.host('m_1', 'Harbour', 'new', moment === 'during update' ? 'save-2' : 'save-1');
  await again.start();
  expect(again.mirror.summary().saved).toBe(0);
  expect(await scenesOn(pod)).toEqual([]);
});

it('does not retry a lost update response as a create after deletion', async () => {
  const pod = await memoryPod();
  const a = computer(pod);
  await a.start();
  a.save('m_1', 'Harbour', 'first');
  await a.settle();
  const put = pod.store.put;
  pod.store.put = async (input) => {
    pod.store.put = put;
    expect(input.ifMatch).toBeDefined();
    const saved = await put(input);
    assert.isTrue(saved.ok);
    await removeCopy(pod, 0);
    return { ok: false, error: { kind: 'offline', reason: 'storage' } };
  };
  a.save('m_1', 'Harbour', 'update');
  await a.settle(LIST_EVERY);
  expect(await scenesOn(pod)).toEqual([]);
  expect(a.mirror.summary().saved).toBe(0);
});

it('does not recreate a deleted scene when a window delivers the same accepted save twice', async () => {
  const pod = await memoryPod();
  const a = computer(pod);
  await a.start();
  a.save('m_1', 'Harbour', 'version');
  await a.settle();
  const before = pod.puts();
  await removeCopy(pod, 0);
  a.mirror.sceneSaved({ token: 'm_1', title: 'Harbour', json: sceneJson('version') });
  await a.settle();
  expect(pod.puts()).toBe(before);
  expect(await scenesOn(pod)).toEqual([]);
  expect(a.mirror.summary().saved).toBe(0);
});

it('reports the two save times for identifying a conflict without showing pod addresses', async () => {
  const pod = await memoryPod();
  const a = computer(pod);
  await a.start();
  a.save('m_1', 'Harbour', 'first');
  await a.settle();
  await editOnPod(pod, 'm_1', 'other');
  const got = await pod.docs.get(await sceneCopyId('m_1'));
  assert.isTrue(got.ok);
  const hostedSavedAt = Date.now();
  a.host('m_1', 'Harbour', 'second', new Date(hostedSavedAt).toISOString());
  await a.mirror.checkLibrary();
  await a.settle();
  const problem = a.mirror.summary().problems[0];
  expect(problem).toMatchObject({ reason: 'conflict', hostedSavedAt, podSavedAt: got.value.description.dateModified?.getTime() });
  expect(JSON.stringify(problem)).not.toContain(ROOT);
});

it.each(['head', 'read'] as const)('waits only for the scene omitted by the SDK after a failed %s', async (method) => {
  const pod = await memoryPod();
  const original = computer(pod);
  await original.start();
  original.save('m_1', 'First', 'old');
  await original.settle();
  await editOnPod(pod, 'm_1', 'edited');
  original.save('m_1', 'First', 'new');
  await original.settle();
  original.mirror.retry('m_1', 'both');
  await original.settle();
  await removeCopy(pod, 0);
  const copy = await pod.docs.get(await sceneCopyId('m_1', 1));
  assert.isTrue(copy.ok);
  pod.missing[method] = method === 'head' ? copy.value.contentUrl : copy.value.descriptionUrl;
  const fresh = computer(pod);
  await fresh.start();
  fresh.save('m_1', 'First', 'new');
  fresh.save('m_2', 'Second', 'other');
  await fresh.settle();
  expect(fresh.mirror.summary()).toMatchObject({ checkingName: 'First', waiting: 1, saved: 1 });
  pod.missing[method] = '';
  expect((await scenesOn(pod)).map(({ prompt }) => prompt).sort()).toEqual(['new', 'other']);
  await fresh.settle(LIST_EVERY);
  expect(fresh.mirror.summary()).toMatchObject({ saved: 2, waiting: 0 });
});

it.each(['omitted', 'failed', 'threw'] as const)('reports a temporary incomplete listing (%s) and waits for a complete one', async (how) => {
  const pod = await memoryPod();
  const a = computer(pod);
  await a.start();
  a.save('m_1', 'Harbour', 'one');
  await a.settle();
  const puts = pod.puts();
  pod.store.list = async () => {
    if (how === 'threw') throw new Error('interrupted');
    if (how === 'failed') return { ok: false, error: { kind: 'failed', reason: 'storage' } };
    return { ok: true, value: [] };
  };
  a.save('m_1', 'Harbour', 'two');
  await a.settle();
  expect(a.mirror.summary()).toMatchObject({ checkingName: 'Harbour', waiting: 1 });
  expect(pod.puts()).toBe(puts);
  pod.store.list = pod.docs.list;
  await a.settle(LIST_EVERY);
  expect(await scenesOn(pod)).toEqual([{ name: 'Harbour', prompt: 'two' }]);
});

it('keeps waiting for an incomplete hosted list without blaming the scene file', async () => {
  const pod = await memoryPod();
  const a = computer(pod);
  await a.start();
  a.incomplete = true;
  a.save('m_1', 'Harbour', 'one');
  await a.settle(HOUR);
  expect(a.mirror.summary()).toMatchObject({ waiting: 1, checkingName: 'Harbour', problems: [] });
  expect(pod.puts()).toBe(0);
  a.incomplete = false;
  await a.settle(LIST_EVERY);
  expect(a.mirror.summary().saved).toBe(1);
});

it('uses the number hint to isolate a failed HEAD on a renamed copy beyond the window', async () => {
  const pod = await memoryPod();
  const localId = await sceneCopyId('m_1', 40);
  const copy = await pod.docs.put({ localId, name: 'Dawn', schemaVersion: SCENE_POD_FORMAT, additionalType: 'artcraft-scene-copy/40',
    hasPart: [], dateCreated: new Date(), dateModified: new Date(), json: JSON.stringify({ schemaVersion: SCENE_POD_FORMAT, copyId: localId, scene: JSON.parse(sceneJson('old')) }) });
  assert.isTrue(copy.ok);
  pod.missing.head = copy.value.contentUrl;
  const a = computer(pod);
  await a.start();
  a.save('m_1', 'First', 'new');
  a.save('m_2', 'Second', 'other');
  await a.settle();
  expect(a.mirror.summary()).toMatchObject({ saved: 1, waiting: 1, checkingName: 'First' });
  expect((await pod.docs.get(await sceneCopyId('m_1'))).ok).toBe(false);
});

it.each([[1, false], [1, true], [40, false], [40, true]] as const)('checks for a renamed copy %i restored during the hosted recheck, update=%s', async (number, update) => {
  const pod = await memoryPod();
  const a = computer(pod);
  await a.start();
  if (update) {
    a.save('m_1', 'Harbour', 'first');
    await a.settle();
  }
  const before = pod.puts();
  let checks = 0;
  a.onList = async () => {
    if (++checks !== 2) return;
    const localId = await sceneCopyId('m_1', number);
    const saved = await pod.docs.put({
      localId, name: 'Dawn', schemaVersion: SCENE_POD_FORMAT, hasPart: [], dateCreated: new Date(), dateModified: new Date(),
      additionalType: number > 16 ? 'artcraft-scene-copy/' + number : undefined,
      json: JSON.stringify({ schemaVersion: SCENE_POD_FORMAT, copyId: localId, name: 'Dawn', scene: JSON.parse(sceneJson('restored')) }),
    });
    assert.isTrue(saved.ok);
  };
  a.save('m_1', 'Harbour', 'next');
  await a.settle();
  expect(pod.puts()).toBe(before);
  expect(a.mirror.summary().problems).toMatchObject([{ reason: 'conflict', podName: 'Dawn' }]);
  expect((await scenesOn(pod)).map((row) => row.prompt)).toEqual(update ? ['restored', 'first'] : ['restored']);
  await a.mirror.stop();
});

describe('the boundary of a scene write', () => {
  async function twoComputers() {
    const pod = await memoryPod();
    const laptop = computer(pod);
    const desktop = computer(pod);
    await laptop.start();
    await desktop.start();
    laptop.save('m_1', 'Harbour', 'A');
    await laptop.settle();
    desktop.save('m_1', 'Harbour', 'B');
    await desktop.settle();
    expect(desktop.mirror.summary().problems).toMatchObject([{ reason: 'conflict' }]);
    return { pod, laptop, desktop };
  }

  it.each(['reading', 'verifying both'])('withdraws the conflict if deleted on the website while %s', async (when) => {
    const { pod, desktop } = await twoComputers();
    if (when === 'reading') {
      pod.store.get = async (...args) => {
        desktop.unhost('m_1');
        return pod.docs.get(...args);
      };
      desktop.save('m_1', 'Harbour', 'new');
    } else {
      const sibling = await sceneCopyId('m_1', 1);
      pod.afterPut = async ({ localId }) => {
        if (localId !== sibling) return;
        await editOnPod(pod, 'm_1', 'other edit', 1);
        desktop.unhost('m_1');
      };
      desktop.mirror.retry('m_1', 'both');
    }
    await desktop.settle();
    expect(desktop.mirror.summary().problems).toEqual([]);
    expect(desktop.told.at(-1)).toMatchObject({ problem: 'removed' });
    expect((await scenesOn(pod)).map(({ prompt }) => prompt)).toEqual(when === 'reading' ? ['A'] : ['A', 'other edit']);
  });

  it.each(['matching read', 'cached check', 'keep pod'])('does not confirm a copy deleted during the %s response', async (moment) => {
    const { pod, laptop, desktop } = await twoComputers();
    const active = moment === 'keep pod' ? desktop : laptop;
    const notices = active.told.length;
    if (moment === 'keep pod') {
      pod.afterPut = async () => {
        pod.afterPut = undefined;
        await removeCopy(pod, 0);
      };
      desktop.mirror.retry('m_1', 'leave');
    } else {
      pod.store.get = async (...args) => {
        pod.store.get = pod.docs.get;
        const read = await pod.docs.get(...args);
        await removeCopy(pod, 0);
        return read;
      };
      if (moment === 'matching read') laptop.save('m_1', 'Harbour', 'A');
      else await laptop.mirror.checkLibrary();
    }
    await active.settle();
    expect(active.told.slice(notices).some((notice) => notice.problem === null)).toBe(false);
    expect(active.mirror.summary().saved).toBe(0);
    expect(await scenesOn(pod)).toEqual([]);
  });

  it('does not write against a directory that gained a separate copy after discovery', async () => {
    const { pod, laptop } = await twoComputers();
    const list = pod.store.list;
    pod.store.list = async (signal) => {
      pod.store.list = list;
      const checked = await list(signal);
      const copyId = await sceneCopyId('m_1', 1);
      await put(pod, copyId, 'Dawn', JSON.stringify({ schemaVersion: SCENE_POD_FORMAT, copyId, name: 'Dawn', scene: JSON.parse(sceneJson('restored')) }), SCENE_POD_FORMAT);
      return checked;
    };
    laptop.save('m_1', 'Harbour', 'new');
    await laptop.settle();
    expect((await scenesOn(pod)).map((scene) => scene.prompt)).toEqual(['restored', 'A']);
    expect(laptop.mirror.summary().problems).toMatchObject([{ reason: 'conflict', podName: 'Dawn' }]);
  });

  it('respects a deletion after an incomplete recheck of a newly encountered sibling and restart', async () => {
    const { pod, desktop } = await twoComputers();
    desktop.mirror.retry('m_1', 'both');
    await desktop.settle();
    await removeCopy(pod, 0);
    const fresh = computer(pod);
    await fresh.start();
    let checks = 0;
    fresh.onList = async () => { if (++checks === 2) fresh.incomplete = true; };
    fresh.save('m_1', 'Harbour', 'B');
    await fresh.mirror.idle();
    await fresh.mirror.stop();
    await removeCopy(pod, 1);
    const again = computer(pod, fresh.records);
    again.host('m_1', 'Harbour', 'B', 'save-1');
    await again.start();
    expect(await scenesOn(pod)).toEqual([]);
    expect(again.mirror.summary().saved).toBe(0);
  });

  it('retains a keep decision through a timestamp change, deletion and restart', async () => {
    const { pod, desktop, laptop } = await twoComputers();
    await laptop.mirror.stop();
    desktop.mirror.retry('m_1', 'leave');
    await desktop.settle();
    desktop.host('m_1', 'Harbour', 'B', 'same-scene');
    await desktop.mirror.checkLibrary();
    await desktop.settle();
    await desktop.mirror.stop();
    await removeCopy(pod, 0);
    const back = computer(pod, desktop.records);
    back.host('m_1', 'Harbour', 'B', 'unchanged-bytes');
    await back.start();
    expect(await scenesOn(pod)).toEqual([]);
    expect(back.mirror.summary()).toMatchObject({ saved: 0, waiting: 0, problems: [] });
  });

  it('does not revive a deletion on the returning computer that wrote the previous version', async () => {
    const { pod, laptop, desktop } = await twoComputers();
    await laptop.mirror.stop();
    await confirmReplacement(desktop);
    expect(desktop.mirror.summary().saved).toBe(1);
    await removeCopy(pod, 0);
    await desktop.mirror.checkLibrary();
    await desktop.settle();
    const back = computer(pod, laptop.records);
    back.host('m_1', 'Harbour', 'B', 'web-B');
    await back.start();
    expect(await scenesOn(pod)).toEqual([]);
    expect(back.mirror.summary().problems).toMatchObject([{ reason: 'copy-changed' }]);
  });

  it.each([true, false])('waits when a replacement disappears before the response, disconnected=%s', async (disconnect) => {
    const { pod, desktop } = await twoComputers();
    const notices = desktop.told.length;
    pod.afterPut = async () => {
      await removeCopy(pod, 0);
      if (disconnect) desktop.session.set(false);
    };
    desktop.mirror.retry('m_1', 'replace');
    await desktop.settle();
    expect((await desktop.records.load()).scenes.get('m_1')?.written).toBeDefined();
    expect(desktop.mirror.summary()).toMatchObject({ saved: 0, waiting: 1 });
    desktop.incomplete = true;
    if (disconnect) desktop.session.set(true);
    await desktop.settle(2 * LIST_EVERY);
    expect(desktop.mirror.summary()).toMatchObject({ saved: 0, waiting: 1 });
    expect(desktop.told).toHaveLength(notices);
    desktop.incomplete = false;
    pod.afterPut = undefined;
    await desktop.mirror.checkLibrary();
    await desktop.settle();
    expect(desktop.mirror.summary()).toMatchObject({ saved: 0, waiting: 0 });
    expect(await scenesOn(pod)).toEqual([]);
  });

  it('waits for the next check when a website edit goes unnoticed during replacement', async () => {
    const { pod, desktop } = await twoComputers();
    desktop.host('m_1', 'Harbour', 'B', 'web-B');
    await desktop.mirror.checkLibrary();
    await desktop.settle();
    const notices = desktop.told.length;
    pod.beforePut = async () => {
      desktop.host('m_1', 'Harbour', 'C', 'web-C');
    };
    await confirmReplacement(desktop);
    expect(await scenesOn(pod)).toMatchObject([{ prompt: 'B' }]);
    expect(desktop.mirror.summary()).toMatchObject({ saved: 0, waiting: 1 });
    expect(desktop.told).toHaveLength(notices);
    pod.beforePut = undefined;
    await desktop.mirror.checkLibrary();
    await desktop.settle();
    expect(await scenesOn(pod)).toMatchObject([{ prompt: 'C' }]);
    expect(desktop.mirror.summary()).toMatchObject({ saved: 1, waiting: 0, problems: [] });
  });

  it('leaves a deleted kept copy absent across restart until the hosted scene changes', async () => {
    const { pod, desktop } = await twoComputers();
    desktop.mirror.retry('m_1', 'leave');
    await desktop.settle();
    await desktop.mirror.stop();
    await removeCopy(pod, 0);
    const again = computer(pod, desktop.records);
    again.host('m_1', 'Harbour', 'B', 'save-1');
    await again.start();
    await again.settle(LIST_EVERY);
    expect(await scenesOn(pod)).toEqual([]);
    expect(again.mirror.summary()).toMatchObject({ saved: 0, waiting: 0, problems: [] });
    again.host('m_1', 'Harbour', 'C', 'web-C');
    await again.mirror.checkLibrary();
    await again.settle();
    expect(await scenesOn(pod)).toMatchObject([{ prompt: 'C' }]);
  });

  it('follows a renamed seventeenth copy from a fresh computer and can keep both again', async () => {
    const pod = await memoryPod();
    for (const number of [16, 17]) {
      const copyId = await sceneCopyId('m_1', number);
      const name = number === 16 ? 'Harbour (from ArtCraft 16)' : 'In the fog';
      const scene = JSON.parse(sceneJson(String(number)));
      await put(pod, copyId, name, JSON.stringify({ schemaVersion: SCENE_POD_FORMAT, copyId, name, scene }), SCENE_POD_FORMAT);
    }
    const fresh = computer(pod);
    await fresh.start();
    fresh.save('m_1', 'Harbour', 'latest');
    await fresh.settle();
    expect(fresh.mirror.summary().problems).toMatchObject([{ reason: 'conflict', podName: 'In the fog' }]);
    fresh.mirror.retry('m_1', 'both');
    await fresh.settle();
    expect(fresh.mirror.summary()).toMatchObject({ saved: 1, problems: [] });
    expect((await scenesOn(pod)).map((s) => s.prompt).sort()).toEqual(['16', '17', 'latest']);
  });

  const phases = (['before', 'during', 'after'] as const).flatMap((moment) =>
    (['replace', 'leave', 'both'] as const).flatMap((action) =>
      (['here', 'elsewhere'] as const).map((where) => ({ action, moment, where }))),
  );

  it.each(phases)('handles an edit $where $moment the $action write, including after restart', async ({ action, moment, where }) => {
    const { pod, desktop } = await twoComputers();
    const id = await sceneCopyId('m_1', action === 'both' ? 1 : 0);
    const revision = where === 'here' ? 'save-2' : 'web';
    const change = async () => {
      if (where === 'here') desktop.save('m_1', 'Harbour', 'C');
      else {
        desktop.host('m_1', 'Harbour', 'C', revision);
        await desktop.mirror.checkLibrary();
      }
    };
    if (moment === 'before') {
      pod.store.get = async (...args) => {
        pod.store.get = pod.docs.get;
        await change();
        return pod.docs.get(...args);
      };
    } else {
      const hook = moment === 'during' ? 'beforePut' : 'afterPut';
      pod[hook] = async (input) => {
        if (input.localId !== id) return;
        pod[hook] = undefined;
        await change();
      };
    }
    desktop.mirror.retry('m_1', action);
    await desktop.settle();
    const ask = moment === 'before' || action === 'leave';
    const expected = ask ? ['A'] : action === 'both' ? ['A', 'C'] : ['C'];
    const check = async (c: typeof desktop) => {
      expect((await scenesOn(pod)).map((s) => s.prompt)).toEqual(expected);
      expect(c.mirror.summary().problems.map((problem) => problem.reason)).toEqual(ask ? ['conflict'] : []);
      expect(c.mirror.summary().saved).toBe(ask ? 0 : 1);
    };
    await check(desktop);
    await desktop.mirror.stop();
    const again = computer(pod, desktop.records);
    again.host('m_1', 'Harbour', 'C', revision);
    await again.start();
    await check(again);
  });

  it('retains a confirmed choice to keep the pod version if the session drops with the response', async () => {
    const { pod, desktop } = await twoComputers();
    pod.afterPut = async () => { desktop.session.set(false); };
    desktop.mirror.retry('m_1', 'leave');
    await desktop.settle();
    pod.afterPut = undefined;
    desktop.session.set(true);
    await desktop.settle();
    expect(desktop.mirror.summary()).toMatchObject({ problems: [], saved: 0, waiting: 0 });
    expect((await scenesOn(pod)).map((s) => s.prompt)).toEqual(['A']);
  });

  it('does not turn an interrupted readback into a matching-save notice on reconnect', async () => {
    const { pod, desktop } = await twoComputers();
    const separate = await sceneCopyId('m_1', 1);
    pod.afterPut = async ({ localId }) => {
      if (localId !== separate) return;
      desktop.session.set(false);
      await editOnPod(pod, 'm_1', 'another edit');
    };
    desktop.mirror.retry('m_1', 'both');
    await desktop.settle();
    desktop.session.set(true);
    await desktop.settle();
    expect(desktop.mirror.summary()).toMatchObject({ saved: 0, problems: [{ reason: 'both-unverified' }] });
    expect(desktop.told.at(-1)).toMatchObject({ problem: 'both-unverified' });
    expect((await scenesOn(pod)).map((s) => s.prompt)).toEqual(['another edit', 'B']);
  });

  it('does not treat a matching read of a different version as a receipt for the earlier write', async () => {
    const pod = await memoryPod();
    const a = computer(pod);
    await a.start();
    a.save('m_1', 'Harbour', 'A');
    await a.settle();
    const original = await pod.docs.get(await sceneCopyId('m_1'));
    assert.isTrue(original.ok);
    await editOnPod(pod, 'm_1', 'B');
    a.host('m_1', 'Harbour', 'B', 'web');
    await a.mirror.checkLibrary();
    await a.settle();
    expect(a.mirror.summary().saved).toBe(1);
    // A server with content-derived validators can return the original document again.
    // No later write may rely on the hosted revision of B to certify A.
    pod.store.get = async () => original;
    const writes: PutProjectDocument[] = [];
    pod.beforePut = async (input) => {
      writes.push(input);
      pod.store.get = pod.docs.get;
    };
    await a.mirror.checkLibrary();
    await a.settle();
    expect(writes.map((write) => JSON.parse(write.json).scene.positivePrompt)).toEqual(['B']);
    expect(writes[0]?.ifMatch).toEqual(original.value.version);
  });

  it('asks again after a lost mark even when the competing writer leaves the same version', async () => {
    const { pod, desktop } = await twoComputers();
    const put = pod.store.put;
    pod.store.put = async () => {
      pod.store.put = put;
      return { ok: false, error: { kind: 'conflict', reason: 'storage' } };
    };
    desktop.mirror.retry('m_1', 'both');
    await desktop.settle();
    expect(desktop.mirror.summary().problems).toMatchObject([{ reason: 'conflict' }]);
    expect((await scenesOn(pod)).map((s) => s.prompt)).toEqual(['A']);
  });

  it.each([0, 1])('still reports an unverified pair after restart when document %i changes during Keep both', async (number) => {
    const { pod, desktop } = await twoComputers();
    const separate = await sceneCopyId('m_1', 1);
    pod.afterPut = async ({ localId }) => {
      if (localId === separate) await editOnPod(pod, 'm_1', 'newest', number);
    };
    desktop.mirror.retry('m_1', 'both');
    await desktop.settle();
    expect(desktop.told.at(-1)).toMatchObject({ problem: 'both-unverified' });
    const check = (c: typeof desktop) => {
      expect(c.mirror.summary()).toMatchObject({ saved: 0, problems: [{ reason: number === 1 ? 'conflict' : 'both-unverified' }] });
    };
    check(desktop);
    await desktop.mirror.stop();
    const again = computer(pod, desktop.records);
    again.host('m_1', 'Harbour', 'B', 'save-1');
    await again.start();
    check(again);
    expect((await scenesOn(pod)).map((s) => s.prompt)[number]).toBe('newest');
  });

  it.each(['leave', 'both'] as const)('asks again when another writer wins the conditional %s', async (action) => {
    const { pod, desktop } = await twoComputers();
    pod.beforePut = async () => {
      pod.beforePut = undefined;
      await editOnPod(pod, 'm_1', 'newest');
    };
    desktop.mirror.retry('m_1', action);
    await desktop.settle();
    expect(await scenesOn(pod)).toEqual([{ name: 'Harbour', prompt: 'newest' }]);
    expect(desktop.mirror.summary().problems).toMatchObject([{ reason: 'conflict' }]);
    expect(desktop.told.at(-1)).not.toMatchObject({ keptBoth: true });
  });

  it('protects A before starting the separate B even if the old writer returns during creation', async () => {
    const { pod, laptop, desktop } = await twoComputers();
    const original = await sceneCopyId('m_1');
    const before = await pod.docs.get(original);
    assert.isTrue(before.ok);
    await laptop.mirror.stop();
    let checked = false;
    pod.beforePut = async ({ localId }) => {
      if (localId === original) return;
      // A separate computer does not share this window's Web Lock. It still has the old validators.
      const now = await pod.docs.get(original);
      checked = true;
      if (now.ok && now.value.version.contentEtag === before.value.version.contentEtag) await editOnPod(pod, 'm_1', 'B');
    };
    desktop.mirror.retry('m_1', 'both');
    await desktop.settle();
    expect(checked).toBe(true);
    expect((await scenesOn(pod)).map(({ prompt }) => prompt)).toEqual(['A', 'B']);
    expect(desktop.told.at(-1)).toMatchObject({ problem: null, keptBoth: true });
  });

  it.each([0, 1])('does not claim both when copy %i changes before readback', async (number) => {
    const { pod, desktop } = await twoComputers();
    const separate = await sceneCopyId('m_1', 1);
    pod.afterPut = async ({ localId }) => {
      if (localId === separate) await editOnPod(pod, 'm_1', 'newest', number);
    };
    desktop.mirror.retry('m_1', 'both');
    await desktop.settle();
    expect(desktop.told.at(-1)?.problem).toBeTruthy();
    expect(desktop.told.at(-1)).not.toMatchObject({ keptBoth: true });
    expect(desktop.mirror.summary()).toMatchObject({ saved: 0, problems: [expect.objectContaining({ token: 'm_1' })] });
    expect((await scenesOn(pod)).map(({ prompt }) => prompt)[number]).toBe('newest');
  });

  it('finds copy two after the middle pair is moved, including on the computer that wrote zero', async () => {
    const { pod, laptop, desktop } = await twoComputers();
    await laptop.mirror.stop();
    desktop.mirror.retry('m_1', 'both');
    await desktop.settle();
    await editOnPod(pod, 'm_1', 'changed', 1);
    desktop.save('m_1', 'Harbour', 'C');
    await desktop.settle();
    desktop.mirror.retry('m_1', 'both');
    await desktop.settle();
    await removeCopy(pod, 1);
    const puts = pod.puts();
    const again = computer(pod, laptop.records);
    again.host('m_1', 'Harbour', 'C', 'latest');
    await again.start();
    expect((await scenesOn(pod)).map(({ prompt }) => prompt)).toEqual(['A', 'C']);
    expect(pod.puts()).toBe(puts);
    expect(again.mirror.summary()).toMatchObject({ saved: 1, problems: [] });
  });

  it.each(['waiting', 'reading the pod'])('uses the latest hosted version while %s', async (moment) => {
    const pod = await memoryPod();
    const a = computer(pod);
    await a.start();
    a.save('m_1', 'Harbour', 'A');
    await a.settle();
    const writes: string[] = [];
    const revert = async () => {
      a.host('m_1', 'Harbour', 'A', 'restored');
      await a.mirror.checkLibrary();
    };
    if (moment === 'waiting') {
      pod.beforePut = async (input) => {
        writes.push(JSON.parse(input.json).scene.positivePrompt);
        if (writes.length !== 1) return;
        a.save('m_1', 'Harbour', 'B');
        await revert();
      };
      a.save('m_block', 'Other', 'block');
    } else {
      pod.beforePut = async (input) => { writes.push(JSON.parse(input.json).scene.positivePrompt); };
      pod.store.get = async (...args) => {
        pod.store.get = pod.docs.get;
        await revert();
        return pod.docs.get(...args);
      };
      a.save('m_1', 'Harbour', 'B');
    }
    await a.settle();
    expect(writes).not.toContain('B');
    expect(await scenesOn(pod)).toContainEqual({ name: 'Harbour', prompt: 'A' });
  });

  it.each(['disconnect', 'matching tab'])('preserves the last local write across a %s and restart', async (event) => {
    const pod = await memoryPod();
    const a = computer(pod);
    const b = computer(pod, a.records);
    await a.start();
    await b.start();
    if (event === 'disconnect') {
      a.save('m_1', 'Harbour', 'A');
      await a.settle();
      pod.afterPut = async () => { a.session.set(false); };
    }
    a.save('m_1', 'Harbour', 'B');
    await a.settle();
    pod.afterPut = undefined;
    if (event === 'disconnect') a.session.set(true);
    const checking = event === 'disconnect' ? a : b;
    checking.host('m_1', 'Harbour', 'B', 'r2');
    await checking.mirror.checkLibrary();
    await checking.settle();
    await a.mirror.stop();
    await b.mirror.stop();
    const again = computer(pod, a.records);
    again.host('m_1', 'Harbour', 'C', 'r3');
    await again.start();
    expect(await scenesOn(pod)).toEqual([{ name: 'Harbour', prompt: 'C' }]);
    expect(again.mirror.summary()).toMatchObject({ saved: 1, problems: [] });
  });

  it('preserves evidence between independent connections to the same IndexedDB', async () => {
    vi.useRealTimers();
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    const pod = await memoryPod();
    const factory = new IDBFactory();
    const open = async () => computer(pod, await openSceneRecords({ webId: WEB_ID, ownerId: 'artist' }, factory));
    const first = await open();
    const second = await open();
    const close = async (tab: typeof first) => {
      await tab.mirror.stop();
      tab.records.close();
    };
    try {
      await Promise.all([first.mirror.start(), second.mirror.start()]);
      await Promise.all([first.mirror.idle(), second.mirror.idle()]);
      first.save('m_1', 'Harbour', 'A');
      await first.mirror.idle();
      const evidence = (await first.records.load()).scenes.get('m_1')?.written;
      expect(evidence).toBeDefined();
      second.host('m_1', 'Harbour', 'A', 'save-1');
      await second.mirror.checkLibrary();
      await second.mirror.idle();
      expect((await second.records.load()).scenes.get('m_1')?.written).toEqual(evidence);
    } finally {
      await Promise.all([close(first), close(second)]);
    }
    const again = await open();
    try {
      again.host('m_1', 'Harbour', 'B', 'website');
      await again.mirror.start();
      await again.mirror.idle();
      expect((await scenesOn(pod)).map((s) => s.prompt)).toEqual(['B']);
    } finally {
      await close(again);
      vi.unstubAllGlobals();
    }
  });

  it('no longer counts a confirmed replacement removed on the pod before restart', async () => {
    const { pod, desktop } = await twoComputers();
    await confirmReplacement(desktop);
    await desktop.mirror.stop();
    await removeCopy(pod, 0);
    const again = computer(pod, desktop.records);
    again.host('m_1', 'Harbour', 'B', 'save-1');
    await again.start();
    await again.settle(LIST_EVERY * 2);
    expect(again.mirror.summary().saved).toBe(0);
    expect(await scenesOn(pod)).toEqual([]);
  });

  it.each(['both', 'replace', 'leave'] as const)('retires a removed hosted scene instead of applying %s', async (action) => {
    const { pod, desktop } = await twoComputers();
    const puts = pod.puts();
    desktop.unhost('m_1');
    desktop.mirror.retry('m_1', action);
    await desktop.settle();
    expect(desktop.told.at(-1)).toMatchObject({ problem: 'removed' });
    await desktop.settle(LIST_EVERY);
    expect(desktop.mirror.summary()).toMatchObject({ saved: 0, waiting: 0, problems: [] });
    expect(pod.puts()).toBe(puts);
  });
});

it('an older version left by another computer is replaced only after confirmation at the next check', async () => {
  const pod = await memoryPod();
  const a = computer(pod);
  const b = computer(pod);
  await a.start();
  await b.start();
  a.save('m_1', 'Harbour', 'new');
  await a.settle();
  b.save('m_1', 'Harbour', 'stale');
  await b.settle();
  await confirmReplacement(b);
  await b.mirror.stop();
  a.host('m_1', 'Harbour', 'new', 'r2');
  await a.settle(LIST_EVERY);
  expect(await scenesOn(pod)).toEqual([{ name: 'Harbour', prompt: 'stale' }]);
  await confirmReplacement(a);
  expect(await scenesOn(pod)).toEqual([{ name: 'Harbour', prompt: 'new' }]);
});

async function confirmReplacement(c: ReturnType<typeof computer>, token = 'm_1') {
  expect(c.mirror.summary().problems).toMatchObject([{ token, reason: 'conflict' }]);
  c.mirror.retry(token, 'replace');
  await c.settle();
}

async function put(pod: Pod, localId: string, name: string, json: string, schemaVersion?: string) {
  const now = new Date();
  const written = await pod.docs.put({ localId, name, json, hasPart: [], dateCreated: now, dateModified: now, ...(schemaVersion ? { schemaVersion } : {}) });
  if (!written.ok) throw new Error(written.error.reason);
}

function sceneJson(prompt: string): string {
  const object = { version: 1, position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0 }, scale: { x: 1, y: 1, z: 1 }, object_name: 'Chair', object_uuid: 'u1', object_user_data_name: 'Chair', media_file_token: 'm_model', user_data: { media_id: 'm_model' } };
  return JSON.stringify({ version: 1, scene: [object], positivePrompt: prompt });
}

/** What is on the pod, by name. */
async function scenesOn(pod: Pod) {
  const listed = await pod.docs.list();
  if (!listed.ok) throw new Error(listed.error.reason);
  const found: { name: string; prompt: unknown }[] = [];
  for (const item of listed.value) {
    if (item.state !== 'ok' || item.description.schemaVersion !== SCENE_POD_FORMAT) continue;
    const got = await pod.docs.get({ key: item.key });
    if (!got.ok) throw new Error(got.error.reason);
    found.push({ name: item.description.name ?? '', prompt: readPodScene(got.value.content)?.scene['positivePrompt'] });
  }
  return found.sort((x, y) => x.name.localeCompare(y.name));
}

/** Another app's edit: the document stays valid, but is not what ArtCraft wrote. */
async function editOnPod(pod: Pod, token: string, prompt: string, copyNumber = 0) {
  await changePodScene(pod, token, JSON.parse(sceneJson(prompt)), copyNumber);
}

async function changePodScene(pod: Pod, token: string, scene: unknown, copyNumber: number) {
  const id = await sceneCopyId(token, copyNumber);
  const got = await pod.docs.get(id);
  if (!got.ok) throw new Error(got.error.reason);
  const { description, content, version } = got.value;
  const written = await pod.docs.put({
    localId: id,
    name: description.name ?? '',
    schemaVersion: SCENE_POD_FORMAT,
    hasPart: description.hasPart ?? [],
    dateCreated: description.dateCreated ?? new Date(),
    dateModified: description.dateModified ?? new Date(),
    json: JSON.stringify({ ...content, scene }),
    ifMatch: version,
  });
  if (!written.ok) throw new Error(written.error.reason);
}

async function memoryPod(exposure: ExposureCheck = async () => 'private') {
  const memory = createMemoryStorage({ protocol: 'solid', root: ROOT });
  let writes = 0;
  let reads = 0;
  const missing = { head: '', read: '' };
  const storage = new Proxy(memory, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver);
      if (typeof value === 'function' && ['read', 'head', 'list', 'listAll'].includes(String(key))) {
        return (...args: unknown[]) => {
          reads++;
          if ((key === 'read' || key === 'head') && missing[key] === args[0]) {
            return Promise.reject(new StorageError('not-found', { method: key, url: missing[key] }));
          }
          return value.apply(target, args);
        };
      }
      if (key !== 'write' || typeof value !== 'function') return typeof value === 'function' ? value.bind(target) : value;
      return (...args: unknown[]) => {
        writes++;
        return value.apply(target, args);
      };
    },
  });
  await storage.write(`${ROOT}profile/card`, `<${WEB_ID}> a <http://xmlns.com/foaf/0.1/Person>.`, { contentType: 'text/turtle', ifMatch: '*' });
  const typeIndex = createTypeIndex({ storage, features: storage.features, profile: WEB_ID });
  const media = await openCreativeAssetStore({ storage, features: storage.features, typeIndex, exposure, journal: createMemoryMirrorJournal().deletesFor(WEB_ID, ROOT) });
  if (!media.ok) throw new Error('media store');
  const library = await media.value.ensureLibrary({});
  if (!library.ok || !library.value.url) throw new Error('library');
  const options = { storage, typeIndex, exposure, libraryUrl: library.value.url };
  const opened = openProjectDocumentStore(options);
  const mirror = openSceneDocumentStore(options);
  if (!mirror.ok) throw new Error('scene documents');
  if (!opened.ok) throw new Error('documents');
  const docs = opened.value;
  const before = writes;
  let puts = 0;
  const pod = {
    docs,
    storage,
    /** Answers every write with this error, as the store reports it. */
    refuse: undefined as MediaStoreError | undefined,
    beforePut: undefined as ((input: PutProjectDocument) => Promise<void>) | undefined,
    afterPut: undefined as ((input: PutProjectDocument) => Promise<void>) | undefined,
    puts: () => puts,
    reads: () => reads,
    missing,
    /** Storage writes since the pod was set up. */
    writes: () => writes - before,
    store: {
      ...mirror.value,
      async put(input): ReturnType<ProjectDocumentStore['put']> {
        puts++;
        await pod.beforePut?.(input);
        if (pod.refuse) return { ok: false, error: pod.refuse };
        const result = await mirror.value.put(input);
        if (result.ok) await pod.afterPut?.(input);
        return result;
      },
    } as ProjectDocumentStore,
  };
  return pod;
}

type Pod = Awaited<ReturnType<typeof memoryPod>>;

function memoryRecords(): SceneRecords {
  const scenes = new Map<string, SceneRecord>();
  let listed = false;
  return {
    load: async () => ({ listed, scenes: new Map(scenes) }),
    put: async (token, record) => void scenes.set(token, record),
    setListed: async () => void (listed = true),
    clear: async () => {
      scenes.clear();
      listed = false;
    },
    close: () => {},
  };
}

interface Computer {
  unreadable: BytesError | undefined;
  broken: boolean;
}

function computer(pod: Pod, records = memoryRecords()) {
  const hosted = new Map<string, HostedScene>();
  // A URL from an old list can still return that revision's file.
  const files = new Map<string, string>();
  let saves = 0;
  const listeners = new Set<() => void>();
  let state: { paused: PauseReason | null; importState: ImportState } = { paused: null, importState: 'idle' };
  const assets = {
    set(change: Partial<typeof state>) {
      state = { ...state, ...change };
      listeners.forEach((listener) => listener());
    },
  };
  const session = fakeSession();
  const told: { name: string; problem: SceneCopyFailure | null }[] = [];
  const fetched: string[] = [];
  const c = {
    records,
    assets,
    session,
    told,
    fetched,
    hold: undefined as Promise<void> | undefined,
    incomplete: false,
    listings: 0,
    onList: undefined as (() => Promise<void>) | undefined,
    sameAccount: true,
    /** Scene files hold no scene. */
    broken: false,
    /** What reading a scene file fails with. */
    unreadable: undefined as BytesError | undefined,
    unhost: (token: string) => hosted.delete(token),
    hostJson(token: string, title: string, json: string, revision: string) {
      const url = `https://cdn.example/${token}/${revision}`;
      hosted.set(token, { token, title, revision, url });
      files.set(url, json);
    },
    host(token: string, title: string, prompt: string, revision: string) {
      c.hostJson(token, title, sceneJson(prompt), revision);
    },
    save(token: string, title: string, prompt: string) {
      // SceneMirror receives the save only after ArtCraft has accepted it.
      c.host(token, title, prompt, `save-${++saves}`);
      c.mirror.sceneSaved({ token, title, json: sceneJson(prompt) });
    },
    async settle(ms = 1000) {
      await vi.advanceTimersByTimeAsync(ms);
      await c.mirror.idle();
      await vi.advanceTimersByTimeAsync(30_000);
      await c.mirror.idle();
    },
    async start() {
      await c.mirror.start();
      await c.settle(0);
    },
    mirror: new SceneMirror({
      records,
      async listScenes(): Promise<{ scenes: HostedScene[]; complete: boolean }> {
        c.listings++;
        await c.onList?.();
        const scenes = [...hosted.values()];
        await c.hold;
        return c.incomplete ? { scenes: [], complete: false } : { scenes, complete: true };
      },
      async fetchScene(url): Promise<string> {
        fetched.push(url);
        if (c.unreadable) throw c.unreadable;
        const json = files.get(url);
        if (json === undefined) throw new BytesError('gone');
        return c.broken ? '{"scene":' : json;
      },
      openDocuments: async () => ({ ok: true, store: pod.store, storageRoot: ROOT }),
      assets: {
        stateOf: () => undefined,
        paused: () => state.paused,
        importState: () => state.importState,
        subscribe: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
      session,
      sameAccount: (): boolean => c.sameAccount,
      network: fakeNetwork(),
      onSaved: (outcome) => told.push(outcome),
      listIntervalMs: LIST_EVERY,
      random: () => 0.5,
    }),
  };
  return c;
}
