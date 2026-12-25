// AUTHORED-BY Claude Opus 5.6
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BoardChecker } from './board-check.js';
import type { BoardCopyState } from './board-mirror.js';
import type { PodVersionCheck, ReplacedBoard } from './board-restore.js';
import type { PauseReason } from './types.js';

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const same: PodVersionCheck = { ok: true, outcome: 'same' };
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

function setup() {
  const listeners = new Set<() => void>();
  const world = { copy: { kind: 'saved' } as BoardCopyState, paused: null as PauseReason | null, visible: true, answer: same as PodVersionCheck };
  const asked: { boardId: string; signal: AbortSignal; answer(result: PodVersionCheck): void }[] = [];
  const updated: string[] = [];
  const conflicts: string[] = [];
  let hold = false;
  const checker = new BoardChecker({
    check: (boardId, signal) =>
      new Promise((resolve) => {
        asked.push({ boardId, signal, answer: resolve });
        if (!hold) resolve(world.answer);
      }),
    boards: {
      stateOf: () => world.copy,
      summary: () => ({ version: 0, paused: world.paused, pendingDeletes: 0, deleteConflicts: [] }),
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      noteConflict: async (id) => void conflicts.push(id),
    },
    onUpdated: (name) => updated.push(name),
    visible: () => world.visible,
    random: () => 0.5,
  });
  return { checker, world, asked, updated, conflicts, hold: () => (hold = true), emit: () => listeners.forEach((l) => l()) };
}

it('asks once when a board comes on screen, and says nothing is known until the pod has answered', async () => {
  const s = setup();
  s.hold();
  s.checker.show('b1');
  expect(s.checker.stateOf('b1')).toBe('checking');
  s.asked[0]!.answer(same);
  await tick();
  expect(s.checker.stateOf('b1')).toBe('current');
  s.emit();
  s.checker.look();
  await tick(10 * 60_000);
  expect(s.asked).toHaveLength(1);
});

it('asks again when the person comes back after a while, and not for a quick look at another board', async () => {
  const s = setup();
  s.checker.show('b1');
  await tick();
  s.checker.show('b2');
  await tick();
  s.checker.show('b1');
  await tick();
  expect(s.asked.map((a) => a.boardId)).toEqual(['b1', 'b2']);
  await tick(2 * 60_000);
  s.checker.look();
  await tick();
  expect(s.asked.map((a) => a.boardId)).toEqual(['b1', 'b2', 'b1']);
});

it('does not ask about a board with something to save, and does once it is saved', async () => {
  const s = setup();
  s.world.copy = { kind: 'waiting', attempts: 0 };
  s.checker.show('b1');
  await tick(60_000);
  expect(s.asked).toHaveLength(0);
  s.world.copy = { kind: 'saved' };
  s.emit();
  await tick();
  expect(s.asked).toHaveLength(1);
});

it('does not call a board current while the pod cannot be asked, and asks when it can', async () => {
  const s = setup();
  s.world.paused = 'store-unavailable';
  s.checker.show('b1');
  await tick(60_000);
  expect(s.asked).toHaveLength(0);
  expect(s.checker.stateOf('b1')).toBe('unreached');
  s.world.paused = null;
  s.emit();
  await tick();
  expect(s.checker.stateOf('b1')).toBe('current');
});

it('asks a pod that is down again with growing waits, at once when the person says so, and stops when it answers', async () => {
  const s = setup();
  s.world.answer = { ok: false, reason: 'offline' };
  s.checker.show('b1');
  await tick();
  expect(s.checker.stateOf('b1')).toBe('unreached');
  await tick(10 * 60_000);
  const inTenMinutes = s.asked.length;
  expect(inTenMinutes).toBeGreaterThan(2);
  expect(inTenMinutes).toBeLessThan(12);
  s.checker.again();
  await tick();
  expect(s.asked).toHaveLength(inTenMinutes + 1);
  s.world.answer = same;
  await tick(6 * 60_000);
  expect(s.checker.stateOf('b1')).toBe('current');
});

it('nobody looking: nothing is asked until they are back', async () => {
  const s = setup();
  s.world.visible = false;
  s.checker.show('b1');
  await tick(60_000);
  expect(s.asked).toHaveLength(0);
  s.world.visible = true;
  s.checker.look();
  await tick();
  expect(s.asked).toHaveLength(1);
});

const replaced = { board: { id: 'b1', name: 'Before', items: {}, itemOrder: [] }, canvas: null, copyName: 'Before (from this computer)' } as unknown as ReplacedBoard;

it('stops asking about a board that left the screen, but still tells of one already updated', async () => {
  const s = setup();
  s.hold();
  s.checker.show('b1');
  s.checker.show('b2');
  expect(s.asked[0]!.signal.aborted).toBe(true);
  s.asked[0]!.answer({ ok: true, outcome: 'updated', name: 'Colours', replaced });
  await tick();
  expect(s.updated).toEqual(['Colours']);
  expect(s.checker.stateOf('b2')).toBe('checking');
  s.checker.stop();
  s.asked[1]!.answer({ ok: true, outcome: 'updated', name: 'Shapes', replaced });
  await tick();
  expect(s.updated).toEqual(['Colours', 'Shapes']);
});

it('hands two versions to the copier, and tells of a copy that is gone until it is put back', async () => {
  const s = setup();
  s.world.answer = { ok: true, outcome: 'differs' };
  s.checker.show('b1');
  await tick();
  expect(s.conflicts).toEqual(['b1']);
  s.world.answer = { ok: true, outcome: 'gone' };
  s.checker.show('b2');
  await tick();
  expect(s.checker.stateOf('b2')).toBe('gone');
  s.world.answer = same;
  s.checker.again();
  await tick();
  expect(s.checker.stateOf('b2')).toBe('current');
});

it('tries again soon when the person was in the middle of something', async () => {
  const s = setup();
  s.world.answer = { ok: true, outcome: 'later' };
  s.checker.show('b1');
  await tick();
  expect(s.checker.stateOf('b1')).toBe('checking');
  s.world.answer = same;
  await tick(4000);
  expect(s.checker.stateOf('b1')).toBe('current');
});

it('distinguishes a refused local replacement from an unreachable pod and lets the person retry', async () => {
  const s = setup();
  s.world.answer = { ok: false, reason: 'local' };
  s.checker.show('b1');
  await tick();
  expect(s.checker.stateOf('b1')).toBe('local');
  s.world.answer = same;
  s.checker.again();
  await tick();
  expect(s.checker.stateOf('b1')).toBe('current');
});
