// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ItemState, MirrorSummary } from '@storyteller/pod-mirror';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { describePodState } from './messages.js';
import { PodItemBadge, PodItemStatusRow } from './PodItemBadge.js';
import { type PodMirrorView, PodMirrorViewProvider } from './view.js';

afterEach(cleanup);

function fakeView(states: Record<string, ItemState>, paused: MirrorSummary['paused'] = null) {
  const listeners = new Set<() => void>();
  const retry = vi.fn(async () => undefined);
  const summary: MirrorSummary = { version: 1, running: true, paused, exposureTarget: null, counts: { saved: 0, pending: 0, failed: 0, skipped: 0, removing: 0, updating: 0, updateFailed: 0 }, goneFromArtcraft: 0, mediaHostBlocked: false, import: { state: "idle", pausedBy: null, walked: 0, total: null, queued: 0, saved: 0, skipped: 0, failed: 0, pending: 0, startedAt: null, finishedAt: null } };
  const view: PodMirrorView = {
    stateOf: (token) => states[token],
    summary: () => summary,
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    retry,
    retryAllFailed: async () => 0,
    recheckExposure: () => undefined,
    confirmPrivate: async () => false,
    forgetAccount: async () => undefined,
    removeGoneFromPod: async () => 0,
  };
  return { view, retry, set: (token: string, state: ItemState) => { states[token] = state; for (const l of listeners) l(); } };
}

describe('PodItemBadge', () => {
  it('renders nothing without a pod, or for an item the mirror does not know', () => {
    const { container } = render(<PodItemBadge token="m_1" />);
    expect(container.innerHTML).toBe('');
    const { view } = fakeView({});
    const second = render(
      <PodMirrorViewProvider view={view}>
        <PodItemBadge token="m_1" />
      </PodMirrorViewProvider>,
    );
    expect(second.container.innerHTML).toBe('');
  });

  it('names each state, in words, and follows changes', () => {
    const fake = fakeView({ m_1: { kind: 'pending', attempts: 0 } });
    render(
      <PodMirrorViewProvider view={fake.view}>
        <PodItemBadge token="m_1" />
      </PodMirrorViewProvider>,
    );
    expect(screen.getByRole('img', { name: 'Saving to pod' })).toBeTruthy();
    act(() => fake.set('m_1', { kind: 'saved', descriptionUrl: 'https://pod/d', thumbnail: 'none' }));
    expect(screen.getByRole('img', { name: 'Saved to pod' })).toBeTruthy();
    act(() => fake.set('m_1', { kind: 'skipped', reason: 'audio-unsupported' }));
    expect(screen.getByRole('img', { name: 'Not saved to pod: audio is not supported yet' })).toBeTruthy();
  });

  it('says a saved item has a change on its way, and offers a retry only when that change failed', () => {
    const fake = fakeView({ m_1: { kind: 'saved', descriptionUrl: 'x', thumbnail: 'none', update: 'updating' } });
    render(
      <PodMirrorViewProvider view={fake.view}>
        <PodItemBadge token="m_1" />
      </PodMirrorViewProvider>,
    );
    expect(screen.getByRole('img', { name: 'Saved to pod, updating the change' })).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
    act(() => fake.set('m_1', { kind: 'saved', descriptionUrl: 'x', thumbnail: 'none', updateFailed: 'forbidden' }));
    const button = screen.getByRole('button', { name: /^Saved to pod, but the change was not: your pod refused the write\. Retry$/ });
    fireEvent.click(button);
    expect(fake.retry).toHaveBeenCalledWith('m_1');
  });

  it('says when the pod item an added item came from is gone, instead of "Saved to pod" (review N6)', () => {
    const fake = fakeView({ m_1: { kind: 'saved', descriptionUrl: 'x', thumbnail: 'none', originalMissing: true } });
    render(
      <PodMirrorViewProvider view={fake.view}>
        <PodItemBadge token="m_1" />
        <PodItemStatusRow token="m_1" />
      </PodMirrorViewProvider>,
    );
    const badge = screen.getByRole('img', { name: /^Not in your pod any more: the pod item this was added from is gone/ });
    expect(badge).toBeTruthy();
    expect(screen.getByTestId('pod-item-status').textContent).toMatch(/Not in your pod any more/);
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByText('Saved to pod')).toBeNull();
  });

  it('describes a change that was left alone as information, with no retry', () => {
    for (const reason of ['unsupported', 'shared-copy'] as const) {
      const text = describePodState({ kind: 'saved', descriptionUrl: 'x', thumbnail: 'none', updateFailed: reason });
      expect(text).toMatchObject({ tone: 'muted', retryable: false });
    }
    expect(describePodState({ kind: 'saved', descriptionUrl: 'x', thumbnail: 'none', updateFailed: 'edit-refused' }).label).toMatch(/cannot be changed safely/);
  });

  it('does not call a waiting change "updating" while the mirror is paused', () => {
    const state: ItemState = { kind: 'saved', descriptionUrl: 'x', thumbnail: 'none', update: 'updating' };
    expect(describePodState(state, 'offline')).toMatchObject({ tone: 'muted', retryable: false, label: expect.stringContaining('waiting for a connection') });
    expect(describePodState(state).label).not.toBe(describePodState(state, 'offline').label);
  });

  it('offers a retry button for a failed item, and only for those', () => {
    const fake = fakeView({ m_1: { kind: 'failed', reason: 'offline', attempts: 3 }, m_2: { kind: 'saved', descriptionUrl: 'x', thumbnail: 'none' } });
    render(
      <PodMirrorViewProvider view={fake.view}>
        <PodItemBadge token="m_1" />
        <PodItemBadge token="m_2" />
      </PodMirrorViewProvider>,
    );
    const button = screen.getByRole('button', { name: 'Not saved to pod: your pod is not answering. Retry' });
    fireEvent.click(button);
    expect(fake.retry).toHaveBeenCalledWith('m_1');
    expect(screen.getAllByRole('button')).toHaveLength(1);
  });

  it('shows the status row with a visible retry', () => {
    const fake = fakeView({ m_1: { kind: 'failed', reason: 'conflict', attempts: 1 } });
    render(
      <PodMirrorViewProvider view={fake.view}>
        <PodItemStatusRow token="m_1" />
      </PodMirrorViewProvider>,
    );
    expect(screen.getByText(/Not saved to pod: a different file/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(fake.retry).toHaveBeenCalledWith('m_1');
  });

  it('says "Paused", not "Saving", while the mirror is paused, with no spinner', () => {
    const fake = fakeView({ m_1: { kind: 'pending', attempts: 0 }, m_2: { kind: 'removing', attempts: 0 } }, 'exposed');
    const { container } = render(
      <PodMirrorViewProvider view={fake.view}>
        <PodItemBadge token="m_1" />
        <PodItemBadge token="m_2" />
      </PodMirrorViewProvider>,
    );
    expect(screen.getByRole('img', { name: /^Paused, not yet saved to pod: other people may be able to see the folder where ArtCraft saves in your pod$/ })).toBeTruthy();
    expect(screen.getByRole('img', { name: /^Paused, not yet removed from pod/ })).toBeTruthy();
    expect(screen.queryByRole('img', { name: /^Saving/ })).toBeNull();
    expect(container.querySelector('.animate-spin')).toBeNull();
  });

  it('says an item that is backing off will be tried again, and why', () => {
    const fake = fakeView({ m_1: { kind: 'pending', attempts: 3, lastError: 'offline' } });
    render(
      <PodMirrorViewProvider view={fake.view}>
        <PodItemBadge token="m_1" />
      </PodMirrorViewProvider>,
    );
    expect(screen.getByRole('img', { name: 'Will try again to save to pod: your pod is not answering' })).toBeTruthy();
  });

  it('offers a retry for an item skipped over its date, and for no other skip', () => {
    const fake = fakeView({ m_1: { kind: 'skipped', reason: 'bad-date' }, m_2: { kind: 'skipped', reason: 'too-large' } });
    render(
      <PodMirrorViewProvider view={fake.view}>
        <PodItemBadge token="m_1" />
        <PodItemBadge token="m_2" />
      </PodMirrorViewProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: /could not read when it was made\. Retry$/ }));
    expect(fake.retry).toHaveBeenCalledWith('m_1');
    expect(screen.getAllByRole('button')).toHaveLength(1);
    expect(screen.getByRole('img', { name: /larger than 100 MB/ })).toBeTruthy();
  });

  it('every text starts with what it says and never leaks internals', () => {
    for (const reason of ['conflict', 'forbidden', 'unsupported', 'exposed', 'invalid-description', 'bytes-unavailable', 'cdn-blocked', 'hosted-unavailable', 'offline', 'store', 'unexpected'] as const) {
      const { label } = describePodState({ kind: 'failed', reason, attempts: 1 });
      expect(label.startsWith('Not saved to pod: ')).toBe(true);
      expect(label).not.toMatch(/https?:|m_/);
    }
  });
});
