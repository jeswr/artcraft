// @vitest-environment jsdom
// AUTHORED-BY Claude Opus 5.5
import { act, cleanup, render, screen } from '@testing-library/react';
import type { ItemState, MirrorSummary } from '@storyteller/pod-mirror';
import { afterEach, describe, expect, it } from 'vitest';
import { BoardPodState, describeBoardPodState } from './BoardPodState.js';
import { planBoardPodCopy } from '@storyteller/pod-mirror';
import { type PodMirrorView, PodMirrorViewProvider } from './view.js';

afterEach(cleanup);

const ITEMS = [
  { id: 'a', kind: 'image', mediaId: 'm_1' },
  { id: 'b', kind: 'video', mediaId: 'm_2' },
  { id: 'c', kind: 'text' },
];

describe('BoardPodState', () => {
  it('renders nothing without a pod, or for a board with no pictures or videos', () => {
    const alone = render(<BoardPodState items={ITEMS} />);
    expect(alone.container.innerHTML).toBe('');
    const { view } = fakeView({});
    const textOnly = render(
      <PodMirrorViewProvider view={view}>
        <BoardPodState items={[{ id: 'c', kind: 'text' }]} />
      </PodMirrorViewProvider>,
    );
    expect(textOnly.container.innerHTML).toBe('');
  });

  it('says the board itself is not on the pod even when every item is, and follows the mirror', () => {
    const fake = fakeView({ m_1: { kind: 'pending', attempts: 0 } });
    render(
      <PodMirrorViewProvider view={fake.view}>
        <BoardPodState items={ITEMS} />
      </PodMirrorViewProvider>,
    );
    const before = screen.getByRole('status').getAttribute('aria-label') ?? '';
    expect(before).toMatch(/waiting/);
    expect(before).toMatch(/no pod copy recorded/); // m_2 has no record
    act(() => {
      fake.set('m_1', { kind: 'saved', descriptionUrl: 'https://pod.example/lib/2026/12/a', thumbnail: 'none' });
      fake.set('m_2', { kind: 'saved', descriptionUrl: 'https://pod.example/lib/2026/12/b', thumbnail: 'none' });
    });
    const after = screen.getByRole('status').getAttribute('aria-label') ?? '';
    expect(after).not.toEqual(before);
    expect(after).not.toMatch(/waiting/);
    expect(after).toMatch(/board itself is not copied/);
    // The accessible name starts with the visible text.
    expect(after.startsWith(screen.getByRole('status').textContent ?? '\u0000')).toBe(true);
  });
});

describe('describeBoardPodState', () => {
  const plan = (states: Record<string, ItemState>, items: { id: string; kind: string; mediaId?: string | null }[]) =>
    describeBoardPodState(planBoardPodCopy(items, (t) => states[t]));

  it('does not claim a cause for an item the record knows nothing about (review 2)', () => {
    const { label } = plan({}, [{ id: 'a', kind: 'image', mediaId: 'm_x' }]);
    expect(label).toMatch(/1 with no pod copy recorded on this computer/);
    expect(label).not.toMatch(/older than/);
    expect(label).toMatch(/can copy them/);
  });

  it('calls an item without a hosted token not uploaded yet (review 5)', () => {
    const { label } = plan({}, [{ id: 'a', kind: 'image', mediaId: null }]);
    expect(label).toMatch(/1 not uploaded to ArtCraft yet, so not on your pod/);
    expect(label).not.toMatch(/not in your ArtCraft library/);
  });

  it('explains skipped and deleted items, and counts a hosted-deleted skip as deleted (review 6)', () => {
    const { label } = plan(
      {
        big: { kind: 'skipped', reason: 'too-large' },
        gone: { kind: 'skipped', reason: 'hosted-deleted' },
        rm: { kind: 'removing', attempts: 0 },
      },
      [
        { id: 'a', kind: 'image', mediaId: 'big' },
        { id: 'b', kind: 'image', mediaId: 'gone' },
        { id: 'c', kind: 'image', mediaId: 'rm' },
      ],
    );
    expect(label).toMatch(/1 not copied on purpose/);
    expect(label).toMatch(/2 deleted from ArtCraft/);
  });

  it('does not call a saved item with an unusable address waiting (review 7)', () => {
    const text = plan({ bad: { kind: 'saved', descriptionUrl: 'not a url', thumbnail: 'none' } }, [{ id: 'a', kind: 'image', mediaId: 'bad' }]);
    expect(text.label).not.toMatch(/waiting/);
    expect(text.label).toMatch(/1 with a damaged record on this computer/);
    expect(text.problem).toBe(true);
  });
});

function fakeView(states: Record<string, ItemState>) {
  const listeners = new Set<() => void>();
  const summary = { paused: null } as unknown as MirrorSummary;
  const view: PodMirrorView = {
    stateOf: (token) => states[token],
    summary: () => summary,
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    retry: async () => undefined,
    retryAllFailed: async () => 0,
    recheckExposure: () => undefined,
    confirmPrivate: async () => false,
    forgetAccount: async () => undefined,
    removeGoneFromPod: async () => 0,
  };
  return { view, set: (token: string, state: ItemState) => { states[token] = state; for (const l of listeners) l(); } };
}
