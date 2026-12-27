// AUTHORED-BY Claude Opus 5.5
import type { ExposureCheck } from '@jeswr/pod-media-store';
import { openProjectDocumentStore, type ProjectDocumentStore, type ProjectListItem } from '@jeswr/pod-media-store/documents';
import { createTypeIndex } from '@jeswr/pod-type-index';
import { createMemoryStorage } from '@jeswr/storage-client/memory';
import { afterEach, assert, beforeEach, describe, expect, it, vi } from 'vitest';
import { openCreativeAssetStore } from './assets-store.js';
import type { BoardSnapshot, CanvasSnapshot } from './board-content.js';
import { type BoardJournal, createMemoryBoardJournal } from './board-journal.js';
import { BoardMirror, type BoardSource } from './board-mirror.js';
import type { LocalBoardParts } from './board-restore-content.js';
import { type BoardRestoreDeps, checkPodVersion, keepBothVersions, type KeepBothDeps, listPodBoards, lookupHostedTwins, type PodBoardHandle, type PodBoardRow, restorePodBoard, takePodVersion, type TakePodVersionDeps } from './board-restore.js';
import type { JournalRecord } from './journal.js';
import { createMemoryMirrorJournal } from './journal.js';
import { fakeNetwork, fakeSession } from './testing.js';
import type { HostedMediaFile, ItemState } from './types.js';

const ROOT = 'https://pod.example/alice/';
const WEB_ID = `${ROOT}profile/card#me`;
const OWNER = 'user_alice';
const DEBOUNCE = 2000;
const PLACEHOLDER = 'data:image/svg+xml,placeholder';
const DOC = (name: string) => `${ROOT}creative-assets/2026/12/${name}`;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-16T00:00:00Z'));
});
afterEach(() => vi.useRealTimers());

describe('restore followed by a copier pass (the write-back hazard)', () => {
  it('makes no pod request and leaves members, references and validators as they were', async () => {
    const pod = await memoryPod();
    const a = computer(pod, { m_1: saved('a'), m_2: saved('b'), m_3: { kind: 'pending', attempts: 0 }, m_4: saved('c') });
    a.boards.set('b1', boardWith());
    a.canvases.set('b1', canvasWith());
    await a.run();
    const before = await onlyDocument(pod.docs);
    expect(before.description.hasPart).toHaveLength(3);

    const b = computer(pod, {});
    const [row] = await listed(b);
    const result = await restorePodBoard(b.deps(), row!.handle);
    expect(result).toMatchObject({ ok: true, outcome: 'restored', rewrite: false });
    const puts = pod.puts();
    await b.run();
    expect(pod.puts()).toBe(puts);
    const after = await onlyDocument(pod.docs);
    expect(after.version).toEqual(before.version);
    expect(after.description.hasPart).toEqual(before.description.hasPart);
    expect(podRefs(after.content)).toEqual(podRefs(before.content));
    expect(b.mirror!.stateOf(b.journal.rows()[0]!.boardId)).toEqual({ kind: 'saved' });

    // A rename is one conditional put on the version read at restore, keeping every member.
    const boardId = b.journal.rows()[0]!.boardId;
    b.boards.set(boardId, { ...b.boards.get(boardId)!, name: 'Evening colours' });
    await b.settle(DEBOUNCE);
    expect(pod.puts()).toBe(puts + 1);
    expect(pod.lastPut()?.ifMatch).toEqual(before.version);
    const renamed = await onlyDocument(pod.docs);
    expect(renamed.description.name).toBe('Evening colours');
    expect(renamed.description.hasPart).toEqual(before.description.hasPart);
    expect(podRefs(renamed.content)).toEqual(podRefs(before.content));
  });
});

describe('opening a restored board (webview round 10, R10-3)', () => {
  it('makes no pod request when the board is opened in Grid view or Canvas view, until a real edit', async () => {
    const pod = await memoryPod();
    const a = computer(pod, { m_1: saved('a') });
    a.boards.set('b1', boardWith());
    a.canvases.set('b1', { ...canvasWith(), canvasSize: { width: 1440, height: 844 } });
    await a.run();
    const before = await onlyDocument(pod.docs);

    const b = computer(pod, {});
    const [row] = await listed(b);
    const result = await restorePodBoard(b.deps(), row!.handle);
    expect(result).toMatchObject({ ok: true, outcome: 'restored', rewrite: false });
    const boardId = b.journal.rows()[0]!.boardId;
    await b.run();
    const puts = pod.puts();
    const restored = b.canvases.get(boardId)!;
    // Grid view: the live canvas has the stage's default size, never measured.
    b.canvases.set(boardId, { ...restored, canvasSize: { width: 800, height: 600 } });
    b.boards.set(boardId, { ...b.boards.get(boardId)! });
    await b.settle(DEBOUNCE);
    // Canvas view: the stage measures this window.
    b.canvases.set(boardId, { ...restored, canvasSize: { width: 1280, height: 720 } });
    b.boards.set(boardId, { ...b.boards.get(boardId)! });
    await b.settle(DEBOUNCE);
    expect(pod.puts()).toBe(puts);
    expect((await onlyDocument(pod.docs)).version).toEqual(before.version);
    expect(b.mirror!.stateOf(boardId)).toEqual({ kind: 'saved' });
    // A real edit writes, with the size of the moment.
    b.boards.set(boardId, { ...b.boards.get(boardId)!, name: 'Evening colours' });
    await b.settle(DEBOUNCE);
    expect(pod.puts()).toBe(puts + 1);
    expect((await onlyDocument(pod.docs)).content).toMatchObject({ canvas: { canvasSize: { width: 1280, height: 720 } } });
  });
});

describe('pairing (restore design 2.2)', () => {
  it('on the same computer reuses the row’s board id and copy id', async () => {
    const pod = await memoryPod();
    const a = computer(pod, { m_1: saved('a') });
    a.boards.set('b1', boardWith());
    await a.run();
    await a.mirror!.stop();
    a.boards.delete('b1');
    const [row] = await listed(a);
    expect(row!.state).toBe('can-restore');
    const result = await restorePodBoard(a.deps(), row!.handle);
    expect(result).toMatchObject({ ok: true, outcome: 'restored', boardId: 'b1' });
    expect(a.journal.rows()).toHaveLength(1);
    expect(pod.gets()).not.toContain('string');
  });

  it('on a fresh journal uses the JSON’s copy id only after the store proves it', async () => {
    const pod = await memoryPod();
    const a = computer(pod, {});
    a.boards.set('b1', boardWith());
    await a.run();
    const copyId = a.journal.rows()[0]!.copyId;
    const b = computer(pod, {});
    const [row] = await listed(b);
    const result = await restorePodBoard(b.deps(), row!.handle);
    expect(result.ok).toBe(true);
    expect(pod.gets()).toContain('string');
    expect(b.journal.rows().map((r) => r.copyId)).toEqual([copyId]);
    // Final review at a881cf5, finding 5: the board it adds records that copy id, so a later journal
    // loss pairs it with the same document instead of minting a second one.
    if (!result.ok) throw new Error('restore');
    expect(b.boards.get(result.boardId!)?.podCopyId).toBe(copyId);
  });

  it('refuses a forged copy id (another document’s, or a random one) and one written before copy ids', async () => {
    const pod = await memoryPod();
    const a = computer(pod, {});
    a.boards.set('b1', boardWith({ name: 'First' }));
    a.boards.set('b2', boardWith({ id: 'b2', name: 'Second' }));
    await a.run();
    const [first, second] = ['b1', 'b2'].map((id) => a.journal.rows().find((r) => r.boardId === id)!);
    // The first document's JSON claims the second document's copy id.
    await rewriteJson(pod.docs, first!.copyId, (json) => ({ ...json, copyId: second!.copyId }));
    const b = computer(pod, {});
    const target = (await listed(b)).find((r) => r.name === 'First')!;
    expect(await restorePodBoard(b.deps(), target.handle)).toEqual({ ok: false, reason: 'invalid' });
    await rewriteJson(pod.docs, first!.copyId, (json) => ({ ...json, copyId: 'random-copy-id-123' }));
    expect(await restorePodBoard(b.deps(), (await listed(b)).find((r) => r.name === 'First')!.handle)).toEqual({ ok: false, reason: 'invalid' });
    await rewriteJson(pod.docs, first!.copyId, ({ copyId: _, ...json }) => json);
    expect(await restorePodBoard(b.deps(), (await listed(b)).find((r) => r.name === 'First')!.handle)).toEqual({ ok: false, reason: 'no-copy-id' });
    expect(b.journal.rows()).toEqual([]);
    expect(b.boards.size).toBe(0);
    expect((await pod.docs.list()).ok && (await pod.docs.list())).toMatchObject({ value: { length: 2 } });
  });
});

describe('a lost board journal with a board still here (webview round 10, R10-4)', () => {
  it('the round-10 scenario: no second document, the old copy reads as already here, restoring it adds nothing', async () => {
    const pod = await memoryPod();
    const a = computer(pod, {});
    a.boards.set('kept', boardWith({ id: 'kept', name: 'Untitled board', itemOrder: [], items: {} }));
    a.boards.set('lost', boardWith({ id: 'lost', name: 'Lost board' }));
    await a.run();
    await a.mirror!.stop();
    const keptCopy = a.journal.rows().find((r) => r.boardId === 'kept')!.copyId;
    // The journal is lost, and so is one board; the other is still in the library.
    a.journal = createMemoryBoardJournal();
    a.boards.delete('lost');
    const before = await listed(a);
    const kept = before.find((r) => r.name === 'Untitled board')!;
    // Before the copier has paired it again, bringing it back answers "already here".
    expect(await restorePodBoard(a.deps(), kept.handle)).toMatchObject({ ok: true, outcome: 'here', boardId: 'kept' });
    const lost = before.find((r) => r.name === 'Lost board')!;
    expect(await restorePodBoard(a.deps(), lost.handle)).toMatchObject({ ok: true, outcome: 'restored' });
    await a.run();
    const docs = await pod.docs.list();
    expect(docs.ok && docs.value.length).toBe(2);
    expect(a.journal.rows().find((r) => r.boardId === 'kept')?.copyId).toBe(keptCopy);
    // Once paired, the list says so.
    const after = await listed(a);
    expect(after.find((r) => r.name === 'Untitled board')).toMatchObject({ state: 'here', boardId: 'kept' });
    // The restored board records the copy it is paired with.
    const restoredId = a.journal.rows().find((r) => r.boardId !== 'kept')!.boardId;
    expect(a.boards.get(restoredId)?.podCopyId).toBe(a.journal.rows().find((r) => r.boardId === restoredId)!.copyId);
  });
});

describe('the pod’s version over the board here (takePodVersion)', () => {
  it('after a yes, puts it under the same board and record, and the copier has nothing left to ask or write', async () => {
    const { pod, a } = await inConflict();
    const before = a.here('b1');
    const puts = pod.puts();
    const first = await takePodVersion(a.takeDeps(), { boardId: 'b1' });
    expect(first).toMatchObject({ ok: true, outcome: 'confirm', name: 'Edited here' });
    expect(a.here('b1')).toEqual(before);
    if (!first.ok || first.outcome !== 'confirm') throw new Error('question');
    const done = await takePodVersion(a.takeDeps(), { boardId: 'b1' }, first.edits);
    expect(done).toMatchObject({ ok: true, outcome: 'replaced', boardId: 'b1', name: 'From the other computer' });
    expect(a.boards.size).toBe(1);
    expect(a.boards.get('b1')).toMatchObject({ name: 'From the other computer', ownerId: OWNER, podCopyId: before.row!.copyId });
    expect(a.canvases.get('b1')!.nodes).toHaveProperty('n1');
    const [row] = a.journal.rows();
    expect(a.journal.rows()).toHaveLength(1);
    expect(row).toMatchObject({ copyId: before.row!.copyId, version: (await onlyDocument(pod.docs)).version });
    expect(row!.lastError).toBeUndefined();
    expect(row!.conflictVersion).toBeUndefined();
    await a.settle(DEBOUNCE);
    expect(a.mirror!.stateOf('b1')).toEqual({ kind: 'saved' });
    // The next edit is an ordinary conditional write.
    const { version } = await onlyDocument(pod.docs);
    a.boards.set('b1', { ...a.boards.get('b1')!, name: 'Edited after' });
    await a.settle(DEBOUNCE);
    expect(a.mirror!.stateOf('b1')).toEqual({ kind: 'saved' });
    expect(pod.lastPut()?.ifMatch).toEqual(version);
    expect(pod.puts()).toBeLessThanOrEqual(puts + 2);
    expect((await onlyDocument(pod.docs)).description.name).toBe('Edited after');
  });

  it('the conflict line goes away at once, also while copying is paused', async () => {
    const { a } = await inConflict();
    a.network.set(false);
    expect(await takePodVersion(a.takeDeps(), { boardId: 'b1' }, await confirmation(a))).toMatchObject({ outcome: 'replaced' });
    await a.settle(0);
    expect(a.mirror!.stateOf('b1')).not.toMatchObject({ kind: 'failed' });
    a.network.set(true);
    await a.settle(DEBOUNCE);
    expect(a.mirror!.stateOf('b1')).toEqual({ kind: 'saved' });
  });

  it('does not ask when the board here holds nothing that is not on the pod', async () => {
    const { a } = await changedElsewhere();
    // Looking around on the canvas is no edit.
    a.canvases.set('b1', { ...a.canvases.get('b1')!, viewport: { zoom: 4, pan: { x: 9, y: 9 } } });
    expect(await takePodVersion(a.takeDeps(), { boardId: 'b1' })).toMatchObject({ ok: true, outcome: 'replaced' });
    expect(a.boards.get('b1')!.name).toBe('From the other computer');
  });

  it('asks when a picture that never reached the pod would go, though nothing was edited here', async () => {
    const { a } = await changedElsewhere((b) => {
      const { i2: _emptyThere, ...items } = b.items;
      return { ...b, items, itemOrder: b.itemOrder.filter((id) => id !== 'i2') };
    });
    expect(await takePodVersion(a.takeDeps(), { boardId: 'b1' })).toMatchObject({ outcome: 'confirm' });
    expect(a.boards.get('b1')!.items).toHaveProperty('i2');
    expect(await takePodVersion(a.takeDeps(), { boardId: 'b1' }, await confirmation(a))).toMatchObject({ outcome: 'replaced' });
    expect(a.boards.get('b1')!.items).not.toHaveProperty('i2');
  });

  it('says "here" and changes nothing when the pod copy is the one last saved', async () => {
    const pod = await memoryPod();
    const a = computer(pod, {});
    a.boards.set('b1', boardWith());
    await a.run();
    a.boards.set('b1', { ...a.boards.get('b1')!, name: 'Not saved yet' });
    const before = a.here('b1');
    expect(await takePodVersion(a.takeDeps(), { boardId: 'b1' })).toEqual({ ok: true, outcome: 'here', boardId: 'b1', name: 'Not saved yet' });
    expect(a.here('b1')).toEqual(before);
  });

  it('asks again about an edit made after the question', async () => {
    const { a } = await inConflict();
    const edits = await confirmation(a);
    a.boards.set('b1', { ...a.boards.get('b1')!, name: 'One more edit' });
    const again = await takePodVersion(a.takeDeps(), { boardId: 'b1' }, edits);
    expect(again).toMatchObject({ outcome: 'confirm', name: 'One more edit' });
    expect(a.boards.get('b1')!.name).toBe('One more edit');
    if (!again.ok || again.outcome !== 'confirm') throw new Error('question');
    expect(await takePodVersion(a.takeDeps(), { boardId: 'b1' }, again.edits)).toMatchObject({ outcome: 'replaced' });
  });

  it('keeps an edit made while the swap was being recorded, puts the record back and asks again', async () => {
    const { a } = await inConflict();
    const edits = await confirmation(a);
    const { row } = a.here('b1');
    const deps = a.takeDeps();
    const patch = a.journal.patch.bind(a.journal);
    vi.spyOn(a.journal, 'patch').mockImplementationOnce(async (...args) => {
      const patched = await patch(...args);
      a.canvases.set('b1', { ...a.canvases.get('b1')!, nodes: {}, rootOrder: [] });
      return patched;
    });
    expect(await takePodVersion(deps, { boardId: 'b1' }, edits)).toMatchObject({ outcome: 'confirm' });
    expect(a.boards.get('b1')!.name).toBe('Edited here');
    expect(a.canvases.get('b1')!.nodes).toEqual({});
    expect(withoutTimes(a.here('b1').row)).toEqual(withoutTimes(row));
  });

  it.each(['refuse', 'throw'] as const)('leaves the board, its record and the conflict as they were when this computer cannot store it (%s)', async (how) => {
    const { pod, a } = await inConflict();
    const edits = await confirmation(a);
    const before = a.here('b1');
    const podBefore = await onlyDocument(pod.docs);
    a.failReplace = how;
    expect(await takePodVersion(a.takeDeps(), { boardId: 'b1' }, edits)).toEqual({ ok: false, reason: 'local' });
    const after = a.here('b1');
    expect([after.board, after.canvas]).toEqual([before.board, before.canvas]);
    expect(withoutTimes(after.row)).toEqual(withoutTimes(before.row));
    await a.settle(DEBOUNCE);
    expect(a.mirror!.stateOf('b1')).toEqual({ kind: 'failed', reason: 'conflict' });
    expect((await onlyDocument(pod.docs)).version).toEqual(podBefore.version);
  });

  it('changes nothing when the record cannot be written', async () => {
    const { a } = await inConflict();
    const edits = await confirmation(a);
    const before = a.here('b1');
    vi.spyOn(a.journal, 'patch').mockRejectedValue(new Error('blocked'));
    expect(await takePodVersion(a.takeDeps(), { boardId: 'b1' }, edits)).toEqual({ ok: false, reason: 'journal' });
    expect(a.here('b1')).toEqual(before);
  });

  it('a crash before the swap leaves the board here and the question open; nothing is written over the pod', async () => {
    const { pod, a } = await inConflict();
    const edits = await confirmation(a);
    const podBefore = await onlyDocument(pod.docs);
    const deps = a.takeDeps();
    // The page goes away inside the synchronous step: nothing after the first journal write runs.
    const patch = a.journal.patch.bind(a.journal);
    vi.spyOn(a.journal, 'patch').mockImplementationOnce(patch).mockImplementation(() => Promise.reject(new Error('gone')));
    deps.replace = () => {
      throw new Error('gone');
    };
    await takePodVersion(deps, { boardId: 'b1' }, edits);
    vi.mocked(a.journal.patch).mockRestore();
    await a.mirror!.stop();
    await a.run();
    expect(a.boards.get('b1')!.name).toBe('Edited here');
    expect(a.mirror!.stateOf('b1')).toEqual({ kind: 'failed', reason: 'conflict' });
    a.boards.set('b1', { ...a.boards.get('b1')!, name: 'Edited again' });
    await a.settle(DEBOUNCE);
    expect((await onlyDocument(pod.docs)).version).toEqual(podBefore.version);
    expect(await takePodVersion(a.takeDeps(), { boardId: 'b1' }, await confirmation(a))).toMatchObject({ outcome: 'replaced' });
  });

  it('a crash after the swap ends as saved on the next start, with nothing to ask', async () => {
    const { pod, a } = await inConflict();
    const edits = await confirmation(a);
    const patch = a.journal.patch.bind(a.journal);
    vi.spyOn(a.journal, 'patch').mockImplementationOnce(patch).mockImplementation(() => Promise.reject(new Error('gone')));
    await a.mirror!.stop();
    expect(await takePodVersion(a.takeDeps(), { boardId: 'b1' }, edits)).toMatchObject({ outcome: 'replaced' });
    vi.mocked(a.journal.patch).mockRestore();
    expect(a.journal.rows()[0]).toMatchObject({ lastError: 'conflict' });
    const { version } = await onlyDocument(pod.docs);
    await a.run();
    expect(a.boards.get('b1')!.name).toBe('From the other computer');
    expect(a.mirror!.stateOf('b1')).toEqual({ kind: 'saved' });
    expect(a.journal.rows()[0]!.lastError).toBeUndefined();
    expect((await onlyDocument(pod.docs)).version).toEqual(version);
  });

  it('refuses pod content that does not pass the checks, before asking, and leaves the board alone', async () => {
    const { pod, a } = await inConflict();
    await rewriteJson(pod.docs, a.journal.rows()[0]!.copyId, (json) => ({ ...json, board: { items: 'nope' } }));
    const before = a.here('b1');
    expect(await takePodVersion(a.takeDeps(), { boardId: 'b1' })).toMatchObject({ ok: false, reason: 'invalid' });
    expect(a.here('b1')).toEqual(before);
  });

  it('refuses a board being deleted, one of another account, and an unknown one', async () => {
    const { a } = await inConflict();
    expect(await takePodVersion(a.takeDeps(), { boardId: 'other' })).toEqual({ ok: false, reason: 'changed' });
    const { ownerId } = a.boards.get('b1')!;
    a.boards.set('b1', { ...a.boards.get('b1')!, ownerId: 'user_bob' });
    expect(await takePodVersion(a.takeDeps(), { boardId: 'b1' })).toEqual({ ok: false, reason: 'other-account' });
    a.boards.set('b1', { ...a.boards.get('b1')!, ownerId });
    await a.journal.markDeleting('b1', OWNER, Date.now());
    expect(await takePodVersion(a.takeDeps(), { boardId: 'b1' })).toEqual({ ok: false, reason: 'deleting' });
  });

  it('stops without a change when it is cancelled', async () => {
    const { a } = await inConflict();
    const edits = await confirmation(a);
    const before = a.here('b1');
    const stop = new AbortController();
    a.hosted = async () => {
      stop.abort();
      return new Map();
    };
    expect(await takePodVersion(a.takeDeps(), { boardId: 'b1' }, edits, stop.signal)).toEqual({ ok: false, reason: 'cancelled' });
    expect(a.here('b1')).toEqual(before);
  });

  it('a save that read the board before the swap does not put it over the version just taken', async () => {
    const { pod, a } = await changedElsewhere();
    a.boards.set('b1', { ...a.boards.get('b1')!, name: 'Edited here' });
    const edits = await confirmation(a);
    // The copier reads the edited board and waits for its turn while the pod's version comes in.
    a.hosted = async () => {
      await vi.advanceTimersByTimeAsync(DEBOUNCE);
      // Hashing is real work that fake timers do not wait for.
      for (let i = 0; i < 50; i++) await crypto.subtle.digest('SHA-256', new Uint8Array(1));
      return new Map();
    };
    const put = vi.spyOn(pod.store, 'put');
    expect(await takePodVersion(a.takeDeps(), { boardId: 'b1' }, edits)).toMatchObject({ outcome: 'replaced' });
    await a.settle(DEBOUNCE);
    expect(a.mirror!.stateOf('b1')).toEqual({ kind: 'saved' });
    expect((await onlyDocument(pod.docs)).description.name).toBe('From the other computer');
    // The old board never reached the pod, not even until the next save.
    expect(put.mock.calls.map(([input]) => input.name)).not.toContain('Edited here');
  });

  it('keeps this computer’s own picture where the pod copy has no file for it', async () => {
    const { a } = await changedElsewhere();
    expect(await takePodVersion(a.takeDeps(), { boardId: 'b1' })).toMatchObject({ outcome: 'replaced' });
    // i2 was never saved to the pod, so the copy has only an empty place for it.
    expect(a.boards.get('b1')!.items['i2']).toMatchObject({ mediaId: 'm_2', src: 'https://cdn-2.fakeyou.com/x.png' });
  });
});

describe('a board that comes on screen is checked against its pod copy (checkPodVersion)', () => {
  it('takes the newer version from the pod when nothing was edited here, and writes nothing back', async () => {
    const { pod, a } = await changedElsewhere();
    const puts = pod.puts();
    expect(a.mirror!.stateOf('b1')).toEqual({ kind: 'saved' });
    const { board, canvas } = a.here('b1');
    expect(await checkPodVersion(a.takeDeps(), 'b1')).toEqual({
      ok: true,
      outcome: 'updated',
      name: 'From the other computer',
      // What was here, so that the person can still keep it.
      replaced: { board, canvas, copyName: `${board!.name} (from this computer)` },
    });
    expect(a.boards.get('b1')!.name).toBe('From the other computer');
    await a.settle(DEBOUNCE);
    expect(a.mirror!.stateOf('b1')).toEqual({ kind: 'saved' });
    expect(pod.puts()).toBe(puts);
  });

  it('delays the swap while a picture depends on an upload that cannot survive a reload', async () => {
    const { a } = await changedElsewhere();
    const before = a.boards.get('b1');
    assert.exists(before);
    assert.exists(before.items['i2']);
    const uploading = { ...before.items['i2'], src: 'blob:pending-upload' };
    a.boards.set('b1', { ...before, items: { ...before.items, i2: uploading } });
    expect(await checkPodVersion(a.takeDeps(), 'b1')).toEqual({ ok: true, outcome: 'later' });
    expect(a.boards.get('b1')?.items['i2']).toEqual(uploading);
  });

  it('lets this computer save the grid and canvas before an automatic replacement, or refuse the swap', async () => {
    const { a } = await changedElsewhere();
    const deps = a.takeDeps();
    const { board, canvas } = a.here('b1');
    const before = { board, canvas };
    const seen: unknown[] = [];
    const check = () => checkPodVersion({
      ...deps,
      replace(parts, was) {
        seen.push({ name: parts.board.name, was, here: deps.local('b1') });
        return seen.length > 1 && deps.replace(parts);
      },
    }, 'b1');
    expect(await check()).toEqual({ ok: false, reason: 'local' });
    expect(a.here('b1')).toMatchObject(before);
    expect(seen).toMatchObject([{ name: 'From the other computer', here: before, was: before }]);
    expect(await check()).toMatchObject({ outcome: 'updated', replaced: before });
  });

  it('costs one read of the pod when nothing changed there, and none when there is something to save or ask first', async () => {
    const pod = await memoryPod();
    const a = computer(pod, { m_1: saved('a') });
    a.boards.set('b1', boardWith());
    await a.run();
    const gets = pod.gets().length;
    const before = a.here('b1');
    expect(await checkPodVersion(a.takeDeps(), 'b1')).toEqual({ ok: true, outcome: 'same' });
    expect(pod.gets()).toHaveLength(gets + 1);
    // Edited: the copier's own write finds out, conditionally.
    a.boards.set('b1', { ...a.boards.get('b1')!, name: 'Edited here' });
    expect(await checkPodVersion(a.takeDeps(), 'b1')).toEqual({ ok: true, outcome: 'later' });
    expect(pod.gets()).toHaveLength(gets + 1);
    expect(a.here('b1').row).toEqual(before.row);
  });

  it('never drops an edit made while the pod is being read: the board stays, and the question comes', async () => {
    const { pod, a } = await changedElsewhere();
    const deps = a.takeDeps();
    const podBefore = await onlyDocument(pod.docs);
    let reads = 0;
    deps.store = {
      ...pod.store,
      async get(id, signal) {
        const got = await pod.store.get(id, signal);
        if (++reads === 2) a.boards.set('b1', { ...a.boards.get('b1')!, name: 'Typed meanwhile' });
        return got;
      },
    };
    expect(await checkPodVersion(deps, 'b1')).toMatchObject({ ok: true });
    expect(a.boards.get('b1')!.name).toBe('Typed meanwhile');
    await a.mirror!.noteConflict('b1');
    await a.settle(DEBOUNCE);
    expect(a.mirror!.stateOf('b1')).toEqual({ kind: 'failed', reason: 'conflict' });
    expect((await onlyDocument(pod.docs)).version).toEqual(podBefore.version);
  });

  it('never drops an edit made in the last moment, while the swap is being recorded', async () => {
    const { pod, a } = await changedElsewhere();
    const { row } = a.here('b1');
    const podBefore = await onlyDocument(pod.docs);
    const patch = a.journal.patch.bind(a.journal);
    vi.spyOn(a.journal, 'patch').mockImplementationOnce(async (...args) => {
      const patched = await patch(...args);
      a.boards.set('b1', { ...a.boards.get('b1')!, name: 'One stroke more' });
      return patched;
    });
    expect(await checkPodVersion(a.takeDeps(), 'b1')).toEqual({ ok: true, outcome: 'later' });
    expect(a.boards.get('b1')!.name).toBe('One stroke more');
    expect(withoutTimes(a.here('b1').row)).toEqual(withoutTimes(row));
    await a.settle(DEBOUNCE);
    expect(a.mirror!.stateOf('b1')).toEqual({ kind: 'failed', reason: 'conflict' });
    expect((await onlyDocument(pod.docs)).version).toEqual(podBefore.version);
  });

  it('waits while the person is in the middle of something the library does not hold yet', async () => {
    const { a } = await changedElsewhere();
    const before = a.here('b1');
    expect(await checkPodVersion({ ...a.takeDeps(), busy: () => true }, 'b1')).toEqual({ ok: true, outcome: 'later' });
    expect(a.here('b1')).toEqual(before);
    // It starts in the last moment.
    let asked = 0;
    expect(await checkPodVersion({ ...a.takeDeps(), busy: () => ++asked > 1 }, 'b1')).toEqual({ ok: true, outcome: 'later' });
    expect(withoutTimes(a.here('b1').row)).toEqual(withoutTimes(before.row));
    expect(a.here('b1').board).toEqual(before.board);
    expect(await checkPodVersion(a.takeDeps(), 'b1')).toMatchObject({ outcome: 'updated' });
  });

  // Both used to take the place of a good board without a word that it could be got back.
  it('asks, and changes nothing here, when the pod version is empty and the board here is not', async () => {
    const { a } = await changedElsewhere((b) => ({ ...b, items: {}, itemOrder: [] }), {
      emptyCanvas: true,
      // Everything on it is safely in the pod, so it is the emptiness alone that makes it ask.
      states: { m_1: saved('a'), m_2: saved('b'), m_3: saved('c'), m_4: saved('d') },
    });
    const before = a.here('b1');
    expect(await checkPodVersion(a.takeDeps(), 'b1')).toEqual({ ok: true, outcome: 'differs' });
    expect(a.here('b1').board).toEqual(before.board);
    expect(a.here('b1').canvas).toEqual(before.canvas);
  });

  it('asks when most of the board here is missing from the pod version, and not for one thing less', async () => {
    const states = { m_1: saved('a'), m_2: saved('b'), m_3: saved('c'), m_4: saved('d') };
    const without = (...gone: string[]) => (b: BoardSnapshot) => ({ ...b, items: Object.fromEntries(Object.entries(b.items).filter(([id]) => !gone.includes(id))), itemOrder: b.itemOrder.filter((id) => !gone.includes(id)) });
    const cut = await changedElsewhere(without('i1', 'i2', 'i3', 't'), { states });
    expect(await checkPodVersion(cut.a.takeDeps(), 'b1')).toEqual({ ok: true, outcome: 'differs' });
    const less = await changedElsewhere(without('i1'), { states });
    expect(await checkPodVersion(less.a.takeDeps(), 'b1')).toMatchObject({ outcome: 'updated' });
  });

  describe('asks when the pod version is older than the one known here', () => {
    /** The pod answers with a copy that says it is years old: a backup put back. */
    const withBackup = <T extends { store: ProjectDocumentStore | Pick<ProjectDocumentStore, 'list' | 'get'> }>(deps: T, pod: { store: ProjectDocumentStore }): T => ({
      ...deps,
      store: {
        ...pod.store,
        async get(id: Parameters<ProjectDocumentStore['get']>[0], signal?: AbortSignal) {
          const got = await pod.store.get(id, signal);
          return got.ok ? { ...got, value: { ...got.value, description: { ...got.value.description, dateModified: new Date('2021-01-01') } } } : got;
        },
      },
    });

    it('because this computer saved it', async () => {
      const { pod, a } = await changedElsewhere();
      const before = a.here('b1');
      expect(await checkPodVersion(withBackup(a.takeDeps(), pod), 'b1')).toEqual({ ok: true, outcome: 'differs' });
      expect(a.here('b1').board).toEqual(before.board);
    });

    it('because it was opened from the pod here', async () => {
      const pod = await memoryPod();
      const a = computer(pod, { m_1: saved('a') });
      a.boards.set('b1', boardWith());
      await a.run();
      const b = computer(pod, {});
      expect(await restorePodBoard(b.deps(), (await listed(b))[0]!.handle)).toMatchObject({ outcome: 'restored' });
      await b.run();
      const id = b.journal.rows()[0]!.boardId;
      a.boards.set('b1', { ...a.boards.get('b1')!, name: 'Put back' });
      await a.settle(DEBOUNCE);
      expect(await checkPodVersion(withBackup(b.takeDeps(), pod), id)).toEqual({ ok: true, outcome: 'differs' });
      expect(b.boards.get(id)!.name).toBe('Colour studies');
    });

    it('because it took this board’s place before', async () => {
      const { pod, a, b } = await changedElsewhere();
      expect(await checkPodVersion(a.takeDeps(), 'b1')).toMatchObject({ outcome: 'updated' });
      await a.settle(DEBOUNCE);
      const id = b.journal.rows()[0]!.boardId;
      b.boards.set(id, { ...b.boards.get(id)!, name: 'Put back' });
      await b.settle(DEBOUNCE);
      expect(await checkPodVersion(withBackup(a.takeDeps(), pod), 'b1')).toEqual({ ok: true, outcome: 'differs' });
      expect(a.boards.get('b1')!.name).toBe('From the other computer');
    });
  });

  it('asks, and changes nothing here, when a picture that never reached the pod would go', async () => {
    const { a } = await changedElsewhere((b) => {
      const { i2: _emptyThere, ...items } = b.items;
      return { ...b, items, itemOrder: b.itemOrder.filter((id) => id !== 'i2') };
    });
    const before = a.here('b1');
    expect(await checkPodVersion(a.takeDeps(), 'b1')).toEqual({ ok: true, outcome: 'differs' });
    expect(a.here('b1').board).toEqual(before.board);
    await a.mirror!.noteConflict('b1');
    expect(a.mirror!.stateOf('b1')).toEqual({ kind: 'failed', reason: 'conflict' });
    // Both answers work from here.
    expect(await takePodVersion(a.takeDeps(), { boardId: 'b1' })).toMatchObject({ outcome: 'confirm' });
    await a.mirror!.retry('b1', 'replace');
    await a.settle(0);
    expect(a.mirror!.stateOf('b1')).toEqual({ kind: 'saved' });
  });

  it('asks when the pod holds something that does not pass the checks', async () => {
    const { pod, a } = await changedElsewhere();
    await rewriteJson(pod.docs, a.journal.rows()[0]!.copyId, (json) => ({ ...json, items: 'nonsense' }));
    const before = a.here('b1');
    expect(await checkPodVersion(a.takeDeps(), 'b1')).toEqual({ ok: true, outcome: 'differs' });
    expect(a.here('b1').board).toEqual(before.board);
  });

  it('takes note, without a swap, of a pod copy that says the same with other validators', async () => {
    const pod = await memoryPod();
    const a = computer(pod, { m_1: saved('a') });
    a.boards.set('b1', boardWith());
    await a.run();
    await rewriteJson(pod.docs, a.journal.rows()[0]!.copyId, (json) => ({ ...json }));
    const doc = await onlyDocument(pod.docs);
    const deps = a.takeDeps();
    deps.replace = () => {
      throw new Error('swapped');
    };
    expect(await checkPodVersion(deps, 'b1')).toEqual({ ok: true, outcome: 'same' });
    expect(a.journal.rows()[0]).toMatchObject({ version: doc.version });
    expect(a.journal.rows()[0]!.conflictVersion).toBeUndefined();
  });

  it('leaves alone a "Keep this one" that is still on its way, and a write that was cut short', async () => {
    const { pod, a } = await inConflict();
    a.network.set(false);
    await a.mirror!.retry('b1', 'replace');
    const before = a.here('b1');
    expect(await checkPodVersion(a.takeDeps(), 'b1')).toEqual({ ok: true, outcome: 'later' });
    expect(a.here('b1')).toEqual(before);
    a.network.set(true);
    await a.settle(DEBOUNCE);
    expect((await onlyDocument(pod.docs)).description.name).toBe('Edited here');

    const other = await changedElsewhere();
    await other.a.journal.patch(WEB_ID, ROOT, 'b1', { writing: Date.now() });
    expect(await checkPodVersion(other.a.takeDeps(), 'b1')).toEqual({ ok: true, outcome: 'later' });
    expect(other.a.boards.get('b1')!.name).toBe('Colour studies');
  });

  it('changes nothing when the pod is down, or the copy is gone from it', async () => {
    const { pod, a } = await changedElsewhere();
    const before = a.here('b1');
    const deps = a.takeDeps();
    deps.store = { ...pod.store, get: async () => ({ ok: false, error: { kind: 'offline', reason: 'network', retryable: true } }) as never };
    expect(await checkPodVersion(deps, 'b1')).toEqual({ ok: false, reason: 'offline' });
    await pod.docs.delete(a.journal.rows()[0]!.copyId, {});
    expect(await checkPodVersion(a.takeDeps(), 'b1')).toEqual({ ok: true, outcome: 'gone' });
    expect(a.here('b1')).toEqual(before);
    // Only the person's word puts it there again.
    await a.settle(DEBOUNCE);
    expect((await pod.docs.list())).toMatchObject({ value: [] });
    await a.mirror!.saveAgain('b1');
    await a.settle(0);
    expect((await onlyDocument(pod.docs)).description.name).toBe('Colour studies');
  });

  it('does not mistake a save of this computer that lands meanwhile for a change made elsewhere', async () => {
    const pod = await memoryPod();
    const a = computer(pod, { m_1: saved('a') });
    a.boards.set('b1', boardWith());
    await a.run();
    const deps = a.takeDeps();
    let first = true;
    deps.store = {
      ...pod.store,
      async get(id, signal) {
        if (first) {
          first = false;
          a.boards.set('b1', { ...a.boards.get('b1')!, name: 'Saved meanwhile' });
          await a.settle(DEBOUNCE);
        }
        return pod.store.get(id, signal);
      },
    };
    expect(await checkPodVersion(deps, 'b1')).toEqual({ ok: true, outcome: 'same' });
    expect(a.boards.get('b1')!.name).toBe('Saved meanwhile');
  });

  it('two computers that take turns never ask each other anything', async () => {
    const { pod, a, b } = await changedElsewhere();
    const id = b.journal.rows()[0]!.boardId;
    for (const name of ['one', 'two', 'three']) {
      expect(await checkPodVersion(a.takeDeps(), 'b1')).toMatchObject({ outcome: 'updated' });
      a.boards.set('b1', { ...a.boards.get('b1')!, name: `A ${name}` });
      await a.settle(DEBOUNCE);
      expect(a.mirror!.stateOf('b1')).toEqual({ kind: 'saved' });
      expect(await checkPodVersion(b.takeDeps(), id)).toMatchObject({ ok: true, outcome: 'updated', name: `A ${name}` });
      b.boards.set(id, { ...b.boards.get(id)!, name: `B ${name}` });
      await b.settle(DEBOUNCE);
      expect(b.mirror!.stateOf(id)).toEqual({ kind: 'saved' });
    }
    expect((await onlyDocument(pod.docs)).description.name).toBe('B three');
  });
});

describe('keeping both versions (keepBothVersions)', () => {
  it('puts the version here in a board of its own and the pod’s version in this one, and both end up on the pod', async () => {
    const { pod, a } = await inConflict();
    const mine = a.here('b1');
    expect(await keepBothVersions(a.keepDeps(), 'b1')).toMatchObject({ ok: true, outcome: 'replaced', name: 'From the other computer', copyName: 'Edited here (from this computer)' });
    expect(a.boards.size).toBe(2);
    const copy = [...a.boards.values()].find((b) => b.id !== 'b1')!;
    expect(copy).toMatchObject({ name: 'Edited here (from this computer)', ownerId: OWNER, items: mine.board!.items, itemOrder: mine.board!.itemOrder });
    expect(copy.podCopyId).toBeUndefined();
    expect(a.canvases.get(copy.id)).toEqual(mine.canvas);
    await a.settle(DEBOUNCE);
    expect(a.mirror!.stateOf('b1')).toEqual({ kind: 'saved' });
    expect(a.mirror!.stateOf(copy.id)).toEqual({ kind: 'saved' });
    const docs = await pod.docs.list();
    expect(docs.ok && docs.value.map((d) => (d.state === 'ok' ? d.description.name : d.state)).sort()).toEqual(['Edited here (from this computer)', 'From the other computer']);
  });

  it('keeps the latest edit too, made while the pod was being read', async () => {
    const { a } = await inConflict();
    const deps = a.keepDeps();
    const { store } = deps;
    deps.store = {
      ...store,
      async get(id, signal) {
        const got = await store.get(id, signal);
        a.boards.set('b1', { ...a.boards.get('b1')!, name: 'Last stroke' });
        return got;
      },
    };
    expect(await keepBothVersions(deps, 'b1')).toMatchObject({ ok: true, copyName: 'Last stroke (from this computer)' });
  });

  it.each(['the copy', 'the pod’s version'])('changes nothing and leaves no stray board when this computer cannot store %s', async (what) => {
    const { a } = await inConflict();
    const before = a.here('b1');
    if (what === 'the copy') a.failInsert = true;
    else a.failReplace = 'refuse';
    expect(await keepBothVersions(a.keepDeps(), 'b1')).toEqual({ ok: false, reason: 'local' });
    expect(a.boards.size).toBe(1);
    expect([a.here('b1').board, withoutTimes(a.here('b1').row)]).toEqual([before.board, withoutTimes(before.row)]);
  });

  it('makes no copy when the pod cannot be read, and leaves the question open', async () => {
    const { pod, a } = await inConflict();
    await rewriteJson(pod.docs, a.journal.rows()[0]!.copyId, (json) => ({ ...json, items: 'nonsense' }));
    expect(await keepBothVersions(a.keepDeps(), 'b1')).toMatchObject({ ok: false });
    expect(a.boards.size).toBe(1);
    await a.settle(DEBOUNCE);
    expect(a.mirror!.stateOf('b1')).toEqual({ kind: 'failed', reason: 'conflict' });
  });
});

describe('a board changed on the pod, in the list (finding 2)', () => {
  it('is marked, also with edits here, and is no longer marked once the pod’s version is taken from the row', async () => {
    const { a } = await changedElsewhere();
    const [row] = await listed(a);
    expect(row).toMatchObject({ state: 'here', boardId: 'b1', changed: true });
    expect(await takePodVersion(a.takeDeps(), { handle: row!.handle })).toMatchObject({ outcome: 'replaced', boardId: 'b1' });
    await a.settle(DEBOUNCE);
    expect((await listed(a))[0]!.changed).toBeUndefined();
  });

  it('is marked while a conflict waits', async () => {
    const { a } = await inConflict();
    expect((await listed(a))[0]).toMatchObject({ changed: true });
  });

  it('is not marked for this computer’s own save, also one that lands while the pod is listed', async () => {
    const pod = await memoryPod();
    const a = computer(pod, {});
    a.boards.set('b1', boardWith());
    await a.run();
    expect((await listed(a))[0]).toMatchObject({ state: 'here' });
    expect((await listed(a))[0]!.changed).toBeUndefined();
    const list = pod.store.list.bind(pod.store);
    const save = async (name: string) => {
      a.boards.set('b1', { ...a.boards.get('b1')!, name });
      await a.settle(DEBOUNCE);
    };
    vi.spyOn(pod.store, 'list').mockImplementationOnce(async (signal) => {
      const answer = await list(signal);
      await save('After the listing');
      return answer;
    });
    expect((await listed(a))[0]!.changed).toBeUndefined();
    vi.mocked(pod.store.list).mockImplementationOnce(async (signal) => {
      await save('Before the listing');
      return list(signal);
    });
    expect((await listed(a))[0]!.changed).toBeUndefined();
  });
});

describe('restore cases', () => {
  it('answers "already here" for a board in the library, and restoring twice adds it once', async () => {
    const { b, row } = await restoredSetup();
    const first = await restorePodBoard(b.deps(), row.handle);
    const second = await restorePodBoard(b.deps(), row.handle);
    expect(first).toMatchObject({ ok: true, outcome: 'restored' });
    expect(second).toMatchObject({ ok: true, outcome: 'here', boardId: first.ok ? first.boardId : '' });
    expect(b.boards.size).toBe(1);
    expect((await listed(b))[0]!.state).toBe('here');
  });

  it('runs two restores of one board one after the other: one board, one row', async () => {
    const { b, row } = await restoredSetup();
    const results = await Promise.all([restorePodBoard(b.deps(), row.handle), restorePodBoard(b.deps(), row.handle)]);
    expect(results.map((r) => r.ok && r.outcome).sort()).toEqual(['here', 'restored']);
    expect(b.boards.size).toBe(1);
    expect(b.journal.rows()).toHaveLength(1);
  });

  it('after a crash between journal and insert, the next restore reuses the row and id', async () => {
    const { b, row } = await restoredSetup();
    b.failInsert = true;
    expect(await restorePodBoard(b.deps(), row.handle)).toEqual({ ok: false, reason: 'local' });
    const recorded = b.journal.rows();
    expect(recorded).toHaveLength(1);
    expect(b.boards.size).toBe(0);
    b.failInsert = false;
    const again = await restorePodBoard(b.deps(), row.handle);
    expect(again).toMatchObject({ ok: true, outcome: 'restored', boardId: recorded[0]!.boardId });
    expect(b.journal.rows().map((r) => r.copyId)).toEqual([recorded[0]!.copyId]);
  });

  it('refuses a board deleted in ArtCraft, one of another account, and a blocked journal', async () => {
    const pod = await memoryPod();
    const a = computer(pod, {});
    a.boards.set('b1', boardWith());
    await a.run();
    await a.mirror!.stop();
    await a.journal.markDeleting('b1', OWNER, Date.now(), 'Colour studies');
    a.boards.delete('b1');
    const [deleting] = await listed(a);
    expect(deleting!.state).toBe('deleting');
    expect(await restorePodBoard(a.deps(), deleting!.handle)).toEqual({ ok: false, reason: 'deleting' });

    const other = computer(pod, {});
    await other.journal.create({ ...a.journal.rows()[0]!, state: 'active', ownerId: 'user_bob' });
    const [theirs] = await listed(other);
    expect(theirs!.state).toBe('other-account');
    expect(await restorePodBoard(other.deps(), theirs!.handle)).toEqual({ ok: false, reason: 'other-account' });

    const blocked = computer(pod, {});
    blocked.journal.create = async () => ({ blocked: 'damaged' });
    expect(await restorePodBoard(blocked.deps(), (await listed(blocked))[0]!.handle)).toEqual({ ok: false, reason: 'journal' });
    expect(blocked.boards.size).toBe(0);
  });

  it('records the first copy time from the pod only when it is a plausible date', async () => {
    const { b, row, pod } = await restoredSetup();
    const doc = await onlyDocument(pod.docs);
    const put = await pod.docs.put({
      localId: (doc.content as { copyId: string }).copyId, name: doc.description.name ?? '', hasPart: doc.description.hasPart ?? [],
      schemaVersion: doc.description.schemaVersion, dateCreated: new Date(8.64e15), dateModified: new Date(), json: JSON.stringify(doc.content), ifMatch: doc.version,
    });
    expect(put.ok).toBe(true);
    expect(await restorePodBoard(b.deps(), row.handle)).toMatchObject({ ok: true });
    expect(b.journal.rows()[0]!.firstCopiedAt).toBeLessThanOrEqual(Date.now());
  });

  it('refuses a board whose JSON holds a node keyed __proto__, and leaves that node on the pod', async () => {
    const { b, row, pod } = await restoredSetup();
    const record = (await onlyDocument(pod.docs)).content as { copyId: string };
    // Another writer adds a text node under the key __proto__ (an own key, as JSON.parse makes it),
    // named by nothing else: a validator that dropped it would see a consistent board.
    await rewriteJson(pod.docs, record.copyId, (json) => {
      const canvas = (json['canvas'] ?? { nodes: {}, rootOrder: [] }) as { nodes: Record<string, unknown>; rootOrder: string[] };
      const nodes = JSON.parse(`{"__proto__":${JSON.stringify({ id: '__proto__', kind: 'text', parentId: null, x: 0, y: 0, width: 10, height: 10, rotation: 0, zIndex: 0, text: 'kept', fontSize: 24, color: '#FFFFFF' })}}`) as Record<string, unknown>;
      return { ...json, canvas: { ...canvas, nodes: Object.assign(nodes, canvas.nodes), rootOrder: canvas.rootOrder } };
    });
    const puts = pod.puts();
    expect(await restorePodBoard(b.deps(), row.handle)).toEqual({ ok: false, reason: 'invalid' });
    expect(b.boards.size).toBe(0);
    expect(b.journal.rows()).toEqual([]);
    expect(pod.puts()).toBe(puts);
    expect(JSON.stringify((await onlyDocument(pod.docs)).content)).toContain('"kept"');
  });

  it('needs a signed-in ArtCraft account', async () => {
    const { b, row } = await restoredSetup();
    expect(await restorePodBoard({ ...b.deps(), account: { webId: WEB_ID, ownerId: null } }, row.handle)).toEqual({ ok: false, reason: 'no-account' });
  });
});

describe('a restore that is stopped (review finding 4)', () => {
  it('before the journal write: stops with "cancelled" and changes nothing', async () => {
    const { b, row } = await restoredSetup();
    const controller = new AbortController();
    // The dialog closes while the hosted twins are looked up, the last step before the journal write.
    b.hosted = async () => {
      controller.abort();
      return new Map();
    };
    expect(await restorePodBoard(b.deps(), row.handle, controller.signal)).toEqual({ ok: false, reason: 'cancelled' });
    expect(b.boards.size).toBe(0);
    expect(b.journal.rows()).toEqual([]);
    // Aborted before it starts: no request at all.
    expect(await restorePodBoard(b.deps(), row.handle, AbortSignal.abort())).toEqual({ ok: false, reason: 'cancelled' });
    expect(b.boards.size).toBe(0);
  });

  it('after the journal write: completes and reports the board, so the caller can tell the person', async () => {
    const { b, row } = await restoredSetup();
    const controller = new AbortController();
    const create = b.journal.create.bind(b.journal);
    b.journal.create = async (record) => {
      const made = await create(record);
      controller.abort();
      return made;
    };
    const result = await restorePodBoard(b.deps(), row.handle, controller.signal);
    expect(result).toMatchObject({ ok: true, outcome: 'restored' });
    expect(b.boards.size).toBe(1);
    expect(b.journal.rows()).toHaveLength(1);
  });
});

describe('checks that guard the pairing (review finding 9)', () => {
  it('a restored board that does not project to the pod copy is rewritten once, conditionally, with its members', async () => {
    const pod = await memoryPod();
    const a = computer(pod, { m_1: saved('a') });
    a.boards.set('b1', boardWith());
    await a.run();
    await a.mirror!.stop();
    const before = await onlyDocument(pod.docs);
    // A copy written before copy ids: the restored board projects to a JSON with one, so not exactly.
    await rewriteJson(pod.docs, a.journal.rows()[0]!.copyId, ({ copyId: _, ...json }) => json);
    const read = await onlyDocument(pod.docs);
    a.boards.delete('b1');
    const result = await restorePodBoard(a.deps(), (await listed(a))[0]!.handle);
    expect(result).toMatchObject({ ok: true, outcome: 'restored', rewrite: true });
    expect(a.journal.rows()[0]!.writtenHash).toBeUndefined();
    const puts = pod.puts();
    await a.run();
    expect(pod.puts()).toBe(puts + 1);
    expect(pod.lastPut()?.ifMatch).toEqual(read.version);
    const after = await onlyDocument(pod.docs);
    expect(after.description.hasPart).toEqual(before.description.hasPart);
    expect(podRefs(after.content)).toEqual(podRefs(before.content));
    expect(after.content['copyId']).toBe(a.journal.rows()[0]!.copyId);
  });

  it('refuses when the copy id proof reads another version than the first read', async () => {
    const { b, row, pod } = await restoredSetup();
    const store: Pick<ProjectDocumentStore, 'list' | 'get'> = {
      list: pod.store.list,
      async get(id, signal) {
        const got = await pod.store.get(id, signal);
        // The proof (a get by copy id) answers a newer version than the listing's get by key.
        return typeof id === 'string' && got.ok ? { ...got, value: { ...got.value, version: { ...got.value.version, contentEtag: '"newer"' } } } : got;
      },
    };
    expect(await restorePodBoard({ ...b.deps(), store }, row.handle)).toEqual({ ok: false, reason: 'changed' });
    expect(b.boards.size).toBe(0);
    expect(b.journal.rows()).toEqual([]);
  });

  it('refuses when the board changes on the pod between the first read and the read under the lock', async () => {
    const { b, row, pod } = await restoredSetup();
    const copyId = ((await onlyDocument(pod.docs)).content as { copyId: string }).copyId;
    let byKey = 0;
    const store: Pick<ProjectDocumentStore, 'list' | 'get'> = {
      list: pod.store.list,
      async get(id, signal) {
        if (typeof id !== 'string' && ++byKey === 2) {
          // Another computer renames a section just before the read under the lock.
          await rewriteJson(pod.docs, copyId, (json) => ({ ...json, board: { ...(json.board as object), sections: [{ id: 'z', name: 'Added elsewhere' }] } }));
        }
        return pod.store.get(id, signal);
      },
    };
    expect(await restorePodBoard({ ...b.deps(), store }, row.handle)).toEqual({ ok: false, reason: 'changed' });
    expect(byKey).toBe(2);
    expect(b.boards.size).toBe(0);
    expect(b.journal.rows()).toEqual([]);
  });
});

describe('authorship (rule 3)', () => {
  it('after a restore on a fresh journal, a pod change and a local edit end in a conflict, not an overwrite', async () => {
    const { b, row, pod } = await restoredSetup();
    await restorePodBoard(b.deps(), row.handle);
    expect(b.journal.rows()[0]!.writtenJsonHash).toBeUndefined();
    await b.run();
    const record = b.journal.rows()[0]!;
    await rewriteJson(pod.docs, record.copyId, (json) => ({ ...json, board: { ...(json.board as object), sections: [{ id: 'z', name: 'Added elsewhere' }] } }));
    b.boards.set(record.boardId, { ...b.boards.get(record.boardId)!, name: 'Local edit' });
    await b.settle(DEBOUNCE);
    expect(b.mirror!.stateOf(record.boardId)).toEqual({ kind: 'failed', reason: 'conflict' });
    const doc = await onlyDocument(pod.docs);
    expect(doc.description.name).toBe('Colour studies');
  });

  it('keeps the written JSON hash when this computer’s row already held the pod’s JSON', async () => {
    const pod = await memoryPod();
    const a = computer(pod, {});
    a.boards.set('b1', boardWith());
    await a.run();
    await a.mirror!.stop();
    const held = a.journal.rows()[0]!.writtenJsonHash;
    a.boards.delete('b1');
    await restorePodBoard(a.deps(), (await listed(a))[0]!.handle);
    expect(a.journal.rows()[0]!.writtenJsonHash).toBe(held);
  });
});

describe('listing', () => {
  it('offers only ArtCraft boards; counts other documents, pending and damaged ones', async () => {
    const pod = await memoryPod();
    const a = computer(pod, {});
    a.boards.set('b1', boardWith());
    await a.run();
    await pod.docs.put({ localId: 'other-app', name: 'Scene', hasPart: [], json: '{}', schemaVersion: 'other/1', dateCreated: new Date(), dateModified: new Date() });
    const store: Pick<ProjectDocumentStore, 'list' | 'get'> = {
      get: pod.docs.get,
      async list(signal) {
        const real = await pod.docs.list(signal);
        if (!real.ok) return real;
        return { ok: true, value: [...real.value, { state: 'pending', key: 'p' }, { state: 'damaged', key: 'd' }] as ProjectListItem[] };
      },
    };
    const result = await listPodBoards({ ...a.deps(), store });
    expect(result).toMatchObject({ ok: true, notBoards: 1, pending: 1, unreadable: 1, more: 0 });
    expect(result.ok && result.rows.map((r) => [r.name, r.state])).toEqual([['Colour studies', 'here']]);
  });

  it('lists at most 200 boards, newest first, and counts the rest', async () => {
    const items = Array.from({ length: 205 }, (_, i): ProjectListItem => ({
      state: 'ok', key: `k${i}`, descriptionUrl: `${ROOT}d${i}`, contentUrl: `${ROOT}d${i}.json`, version: { descriptionEtag: 'a', contentEtag: 'b' },
      description: { schemaVersion: 'artcraft-mood-board/1', name: `Board ${i}`, dateModified: new Date(Date.UTC(2026, 0, 1) + i * 1000), hasPart: [] },
    }));
    const deps = computer(await memoryPod(), {}).deps();
    const result = await listPodBoards({ ...deps, store: { list: async () => ({ ok: true, value: items }), get: deps.store.get } });
    if (!result.ok) throw new Error(result.reason);
    expect(result.rows).toHaveLength(200);
    expect(result.more).toBe(5);
    expect(result.rows[0]!.name).toBe('Board 204');
  });

  it('shows no saved date from the far future, before 2020 or that is not a date', async () => {
    const at = (key: string, dateModified: unknown): ProjectListItem => ({
      state: 'ok', key, descriptionUrl: `${ROOT}${key}`, contentUrl: `${ROOT}${key}.json`, version: { descriptionEtag: 'a', contentEtag: 'b' },
      description: { schemaVersion: 'artcraft-mood-board/1', name: key, dateModified: dateModified as Date, hasPart: [] },
    });
    const deps = computer(await memoryPod(), {}).deps();
    const items = [at('future', new Date(8.64e15)), at('old', new Date(Date.UTC(1999, 0, 1))), at('nan', new Date(Number.NaN)), at('ok', new Date())];
    const result = await listPodBoards({ ...deps, store: { list: async () => ({ ok: true, value: items }), get: deps.store.get } });
    if (!result.ok) throw new Error(result.reason);
    expect(result.rows.filter((r) => r.savedAt).map((r) => r.name)).toEqual(['ok']);
  });

  it('says why a listing failed', async () => {
    const deps = computer(await memoryPod(), {}).deps();
    const list = async () => ({ ok: false as const, error: { kind: 'offline' as const, reason: 'aborted' as const } });
    expect(await listPodBoards({ ...deps, store: { list, get: deps.store.get } })).toEqual({ ok: false, reason: 'offline' });
  });

  it('keeps names as text and never shows an address or key', async () => {
    const pod = await memoryPod();
    const a = computer(pod, {});
    a.boards.set('b1', boardWith({ name: '<img src=x onerror=alert(1)>' }));
    await a.run();
    const [row] = await listed(a);
    expect(row!.name).toBe('<img src=x onerror=alert(1)>');
    expect(JSON.stringify(row)).not.toContain(ROOT);
  });
});

describe('hosted twins (design 2.5a)', () => {
  const account = { webId: WEB_ID, username: 'alice' };
  const records: JournalRecord[] = [
    { ...account, token: 'm_img', state: 'saved', attempts: 0, createdAt: 0, updatedAt: 0, descriptionUrl: DOC('a') },
    { ...account, token: 'm_vid', state: 'saved', attempts: 0, createdAt: 0, updatedAt: 0, descriptionUrl: DOC('b') },
    { ...account, token: 'm_pending', state: 'pending', attempts: 0, createdAt: 0, updatedAt: 0, descriptionUrl: DOC('c') },
    { webId: WEB_ID, username: 'bob', token: 'm_bob', state: 'saved', attempts: 0, createdAt: 0, updatedAt: 0, descriptionUrl: DOC('d') },
  ];
  const file = (token: string, mediaClass: string): HostedMediaFile =>
    ({ token, media_type: mediaClass === 'image' ? 'png' : 'mp4', media_class: mediaClass, media_links: { cdn_url: `https://cdn.example/${token}` } }) as HostedMediaFile;

  it('asks only for this account’s saved pairings and keeps a twin of the right kind', async () => {
    const asked: string[][] = [];
    const client = { getMediaFiles: async (tokens: readonly string[]) => { asked.push([...tokens]); return { ok: true as const, value: [file('m_img', 'image'), file('m_vid', 'image')] }; } };
    const twins = await lookupHostedTwins({ records, account, client }, ['a', 'b', 'c', 'd'].map((n) => ({ asset: `${DOC(n)}#it`, kind: n === 'b' ? 'video' as const : 'image' as const })));
    expect(asked.flat().sort()).toEqual(['m_img', 'm_vid']);
    expect([...twins.keys()]).toEqual([`${DOC('a')}#it`]);
  });

  it('gives placeholders and still restores when the hosted side is offline', async () => {
    const pod = await memoryPod();
    const a = computer(pod, { m_1: saved('a') });
    a.boards.set('b1', boardWith());
    await a.run();
    const b = computer(pod, {});
    b.hosted = () => lookupHostedTwins({ records, account, client: { getMediaFiles: async () => ({ ok: false, kind: 'unavailable' }) } }, [{ asset: `${DOC('a')}#it`, kind: 'image' }]);
    const result = await restorePodBoard(b.deps(), (await listed(b))[0]!.handle);
    expect(result).toMatchObject({ ok: true, report: { fromLibrary: 0, placeholders: 1 } });
    const board = [...b.boards.values()][0]!;
    expect(board.items['i1']).toMatchObject({ mediaId: null, src: PLACEHOLDER });
  });
});

// Compile-time guarantees.
export function compileTimeChecks(row: PodBoardRow, deps: BoardRestoreDeps) {
  // @ts-expect-error a string is not a PodBoardHandle
  void restorePodBoard(deps, 'https://pod.example/x');
  // @ts-expect-error a key is not a PodBoardHandle
  void restorePodBoard(deps, { key: 'abc' });
  // @ts-expect-error a row has no URL
  void row.descriptionUrl;
  // @ts-expect-error a row has no key
  void row.key;
  const handle: PodBoardHandle = row.handle;
  return handle;
}

// ---- helpers ---------------------------------------------------------------------------

function saved(name: string): ItemState {
  return { kind: 'saved', descriptionUrl: DOC(name), thumbnail: 'none' };
}

const item = (id: string, mediaId: string | null) => ({ id, kind: 'image', mediaId, src: 'https://cdn-2.fakeyou.com/x.png', sectionId: null, createdAt: 1, tags: [], aspect: 1, rating: 0, naturalW: 1, naturalH: 1, caption: '' });

function boardWith(overrides: Partial<BoardSnapshot> = {}): BoardSnapshot {
  const items = {
    i1: item('i1', 'm_1'),
    i2: item('i2', 'm_2'),
    i3: item('i3', 'm_3'),
    t: { id: 't', kind: 'text', text: 'warm light', sectionId: null, createdAt: 2, tags: [], aspect: 1, rating: 0 },
    l: { id: 'l', kind: 'link', url: 'https://example.org/', title: 'Ref', description: '', image: null, sectionId: null, createdAt: 3, tags: [], aspect: 1, rating: 0 },
  };
  return { id: 'b1', name: 'Colour studies', ownerId: OWNER, itemOrder: Object.keys(items), items, sections: [], ...overrides };
}

function canvasWith(): CanvasSnapshot {
  return {
    nodes: { n1: { id: 'n1', kind: 'image', mediaId: 'm_4', src: '', parentId: null, x: 0, y: 0, width: 10, height: 10, rotation: 0, zIndex: 0, naturalW: 1, naturalH: 1 } },
    rootOrder: ['n1'],
    viewport: { zoom: 1, pan: { x: 0, y: 0 } },
    canvasSize: { width: 800, height: 600 },
    gridSpacing: 32,
    snapEnabled: true,
  };
}

function withoutTimes(row: object | undefined) {
  return row && Object.fromEntries(Object.entries(row).filter(([key, value]) => key !== 'updatedAt' && value !== undefined));
}

function podRefs(content: Record<string, unknown>): unknown {
  const board = content['board'] as { items: Record<string, { pod?: unknown }> };
  const canvas = content['canvas'] as { nodes: Record<string, { pod?: unknown }> } | null;
  return {
    grid: Object.fromEntries(Object.entries(board.items).map(([id, e]) => [id, e.pod])),
    nodes: Object.fromEntries(Object.entries(canvas?.nodes ?? {}).map(([id, e]) => [id, e.pod])),
  };
}

async function onlyDocument(docs: ProjectDocumentStore) {
  const list = await docs.list();
  if (!list.ok) throw new Error('list');
  const boards = list.value.filter((d) => d.state === 'ok' && d.description.schemaVersion === 'artcraft-mood-board/1');
  expect(boards).toHaveLength(1);
  const got = await docs.get({ key: boards[0]!.key });
  if (!got.ok) throw new Error(got.error.reason);
  return got.value;
}

async function rewriteJson(docs: ProjectDocumentStore, copyId: string, change: (json: Record<string, unknown>) => Record<string, unknown>) {
  const got = await docs.get(copyId);
  if (!got.ok) throw new Error(got.error.reason);
  const { description } = got.value;
  const put = await docs.put({
    localId: copyId, name: description.name ?? '', hasPart: description.hasPart ?? [], schemaVersion: description.schemaVersion,
    dateCreated: description.dateCreated ?? new Date(), dateModified: new Date(), json: JSON.stringify(change(got.value.content)), ifMatch: got.value.version,
  });
  if (!put.ok) throw new Error(put.error.reason);
}

async function listed(c: ReturnType<typeof computer>): Promise<PodBoardRow[]> {
  const result = await listPodBoards(c.deps());
  if (!result.ok) throw new Error(result.reason);
  return result.rows;
}

/** A board saved on computer A, then changed on the pod by computer B. A has not looked since. */
async function changedElsewhere(change: (b: BoardSnapshot) => BoardSnapshot = (b) => ({ ...b, name: 'From the other computer' }), { emptyCanvas = false, states = { m_1: saved('a') } as Record<string, ItemState> } = {}) {
  const pod = await memoryPod();
  const a = computer(pod, states);
  a.boards.set('b1', boardWith());
  a.canvases.set('b1', canvasWith());
  await a.run();
  const b = computer(pod, {});
  const [row] = await listed(b);
  expect(await restorePodBoard(b.deps(), row!.handle)).toMatchObject({ ok: true, outcome: 'restored' });
  await b.run();
  const id = b.journal.rows()[0]!.boardId;
  b.boards.set(id, change(b.boards.get(id)!));
  if (emptyCanvas) b.canvases.set(id, { ...canvasWith(), nodes: {}, rootOrder: [] });
  await b.settle(DEBOUNCE);
  expect(b.mirror!.stateOf(id)).toEqual({ kind: 'saved' });
  return { pod, a, b };
}

/** The same, and A has edited its board too: the copier has stopped at the conflict. */
async function inConflict() {
  const setup = await changedElsewhere();
  const { a } = setup;
  a.boards.set('b1', { ...a.boards.get('b1')!, name: 'Edited here' });
  await a.settle(DEBOUNCE);
  expect(a.mirror!.stateOf('b1')).toEqual({ kind: 'failed', reason: 'conflict' });
  return setup;
}

async function confirmation(c: ReturnType<typeof computer>, deps = c.takeDeps()) {
  const first = await takePodVersion(deps, { boardId: 'b1' });
  if (!first.ok || first.outcome !== 'confirm') throw new Error('expected a question');
  return first.edits;
}

async function restoredSetup() {
  const pod = await memoryPod();
  const a = computer(pod, { m_1: saved('a') });
  a.boards.set('b1', boardWith());
  await a.run();
  const b = computer(pod, {});
  const [row] = await listed(b);
  return { pod, a, b, row: row! };
}

async function memoryPod(exposure: ExposureCheck = async () => 'private') {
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
  let last: Parameters<ProjectDocumentStore['put']>[0] | undefined;
  const gets: string[] = [];
  const counted: ProjectDocumentStore = {
    ...docs,
    async put(input) {
      puts++;
      last = input;
      return docs.put(input);
    },
    async get(id, signal) {
      gets.push(typeof id === 'string' ? 'string' : 'key');
      return docs.get(id, signal);
    },
  };
  return { docs, store: counted, puts: () => puts, lastPut: () => last, gets: () => [...gets] };
}

type Pod = Awaited<ReturnType<typeof memoryPod>>;

/** One computer: its own board library, board journal and asset mirror states, over the shared pod. */
function computer(pod: Pod, assetStates: Record<string, ItemState>, ownerId = OWNER) {
  const boards = new Map<string, BoardSnapshot>();
  const canvases = new Map<string, CanvasSnapshot>();
  const listeners = new Set<(ids?: readonly string[]) => void>();
  const emit = (ids?: readonly string[]) => listeners.forEach((l) => l(ids));
  const library = {
    get: (id: string) => boards.get(id),
    set(id: string, board: BoardSnapshot) {
      boards.set(id, board);
      emit([id]);
    },
    delete(id: string) {
      boards.delete(id);
      emit([id]);
    },
    values: () => boards.values(),
    get size() {
      return boards.size;
    },
  };
  const source: BoardSource = {
    list: () => [...boards.values()],
    get: (id) => boards.get(id),
    canvasFor: (id) => canvases.get(id) ?? null,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    recordCopyId(id, copyId) {
      const current = boards.get(id);
      if (current) boards.set(id, { ...current, podCopyId: copyId });
    },
  };
  let ids = 0;
  const c = {
    boards: library,
    canvases,
    journal: createMemoryBoardJournal() as BoardJournal & { rows(): ReturnType<ReturnType<typeof createMemoryBoardJournal>['rows']> },
    mirror: null as BoardMirror | null,
    failInsert: false,
    /** What `replace` answers instead of replacing: a refusal, or a throw. */
    failReplace: null as 'refuse' | 'throw' | null,
    network: fakeNetwork(),
    hosted: (async () => new Map()) as BoardRestoreDeps['hosted'],
    deps(): BoardRestoreDeps {
      return {
        account: { webId: WEB_ID, ownerId },
        journal: c.journal,
        store: pod.store,
        storageRoot: ROOT,
        boards: {
          get: (id) => boards.get(id),
          withCopyId: (copyId) => {
            const found = [...boards.values()].find((b) => b.podCopyId === copyId);
            return found && { boardId: found.id, ownerId: found.ownerId };
          },
        },
        insert(parts: LocalBoardParts) {
          if (c.failInsert) throw new Error('quota');
          if (boards.has(parts.board.id)) return false;
          if (parts.canvas) canvases.set(parts.board.id, parts.canvas as unknown as CanvasSnapshot);
          library.set(parts.board.id, parts.board as unknown as BoardSnapshot);
          return true;
        },
        stateOf: (token) => assetStates[token],
        hosted: (assets, signal) => c.hosted(assets, signal),
        placeholderSrc: PLACEHOLDER,
        randomId: () => `restored-${++ids}`,
      };
    },
    takeDeps(): TakePodVersionDeps {
      const { insert: _insert, ...deps } = c.deps();
      return {
        ...deps,
        local: (id) => {
          const board = boards.get(id);
          return board && { board, canvas: canvases.get(id) ?? null };
        },
        replace(parts) {
          if (c.failReplace === 'throw') throw new Error('quota');
          if (c.failReplace || !boards.has(parts.board.id)) return false;
          if (parts.canvas) canvases.set(parts.board.id, parts.canvas as unknown as CanvasSnapshot);
          else canvases.delete(parts.board.id);
          library.set(parts.board.id, parts.board as unknown as BoardSnapshot);
          return true;
        },
      };
    },
    keepDeps(): KeepBothDeps {
      return {
        ...c.takeDeps(),
        copy(id, as) {
          const board = boards.get(id);
          if (c.failInsert || !board || boards.has(as.id)) return false;
          const { podCopyId: _own, ...rest } = board;
          const canvas = canvases.get(id);
          if (canvas) canvases.set(as.id, structuredClone(canvas));
          library.set(as.id, { ...structuredClone(rest), ...as });
          return true;
        },
        discard(id) {
          canvases.delete(id);
          library.delete(id);
        },
      };
    },
    /** The whole local side of a board, to show that nothing of it changed. */
    here(id: string) {
      return structuredClone({ board: boards.get(id), canvas: canvases.get(id), row: c.journal.rows().find((r) => r.boardId === id) });
    },
    async settle(ms: number) {
      await vi.advanceTimersByTimeAsync(ms);
      for (let i = 0; i < 5; i++) {
        await c.mirror?.idle();
        await vi.advanceTimersByTimeAsync(0);
      }
    },
    /** Starts this computer's copier and lets it run to idle. */
    async run() {
      c.mirror = new BoardMirror({
        account: { webId: WEB_ID, ownerId },
        journal: c.journal,
        openDocuments: async () => ({ ok: true, store: pod.store, storageRoot: ROOT }),
        boards: source,
        assets: { stateOf: (token) => assetStates[token], subscribe: () => () => undefined },
        session: fakeSession(),
        network: c.network,
        debounceMs: DEBOUNCE,
        random: () => 0.5,
        randomId: () => `copy-${Math.random().toString(36).slice(2, 12)}`,
      });
      await c.mirror.start();
      await c.settle(0);
    },
  };
  return c;
}
