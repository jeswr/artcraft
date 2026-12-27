import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ItemState } from '@storyteller/pod-mirror';
import { PodMirrorViewProvider, type PodMirrorView } from '@storyteller/pod-mirror-ui';
import { ActionReminderModal, actionReminderProps, isActionReminderOpen } from '@storyteller/ui-action-reminder-modal';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GalleryDraggableItem } from './GalleryDraggableItem';
import type { GalleryItem } from './gallery-modal';

afterEach(cleanup);

const item: GalleryItem = { id: 'm_1', label: 'Fox', thumbnail: 'https://cdn.example/t.png', createdAt: '2026-06-01T00:00:00Z', mediaClass: 'image' };

const SUMMARY = { version: 1, running: true, paused: null, exposureTarget: null, counts: { saved: 0, pending: 0, failed: 0, skipped: 0, removing: 0, updating: 0, updateFailed: 0, updateNotCopied: 0 }, goneFromArtcraft: 0, mediaHostBlocked: false, import: { state: "idle", pausedBy: null, walked: 0, total: null, queued: 0, saved: 0, skipped: 0, failed: 0, pending: 0, startedAt: null, finishedAt: null } } as const;

function renderTile(state: ItemState | undefined, tile: GalleryItem = item) {
  const retry = vi.fn(async () => undefined);
  const view: PodMirrorView = {
    stateOf: (token) => (token === tile.id ? state : undefined),
    summary: () => SUMMARY,
    subscribe: () => () => undefined,
    retry,
    retryAllFailed: async () => 0,
    recheckExposure: () => undefined,
    confirmPrivate: async () => false,
    forgetAccount: async () => undefined,
    removeGoneFromPod: async () => 0,
  };
  const tree = (
    <GalleryDraggableItem item={tile} mode="view" activeFilter="all" selected={false} onClick={() => undefined} onImageError={() => undefined} />
  );
  render(<PodMirrorViewProvider view={view}>{tree}</PodMirrorViewProvider>);
  return { retry };
}

describe('the pod state on a gallery tile', () => {
  it('shows nothing when no pod is connected', () => {
    render(<GalleryDraggableItem item={item} mode="view" activeFilter="all" selected={false} onClick={() => undefined} onImageError={() => undefined} />);
    expect(screen.queryByLabelText(/pod/i)).toBeNull();
  });

  it('names the state of an item and keeps the tile itself unchanged', () => {
    renderTile({ kind: 'saved', descriptionUrl: 'https://pod/d', thumbnail: 'none' });
    expect(screen.getByRole('img', { name: 'Saved to pod' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Fox' })).toBeTruthy();
  });

  it('keeps the indicator and its retry outside the tile button, so each has its own role and name', () => {
    renderTile({ kind: 'saved', descriptionUrl: 'https://pod/d', thumbnail: 'none' });
    expect(screen.getByRole('img', { name: 'Saved to pod' }).closest('button')).toBeNull();
    cleanup();
    renderTile({ kind: 'failed', reason: 'offline', attempts: 1 });
    const retry = screen.getByRole('button', { name: /Retry$/ });
    expect(retry.parentElement?.closest('button')).toBeNull();
    expect(retry.querySelector('button')).toBeNull();
    expect(screen.getByRole('button', { name: 'Fox' }).contains(retry)).toBe(false);
    expect(retry.tabIndex).not.toBe(-1);
  });

  it('retries a failed item from the tile without opening it', () => {
    const onClick = vi.fn();
    const { retry } = renderTile({ kind: 'failed', reason: 'bytes-unavailable', attempts: 6 });
    const button = screen.getByRole('button', { name: /Not saved to pod: the file could not be downloaded\. Retry/ });
    fireEvent.click(button);
    expect(retry).toHaveBeenCalledWith('m_1');
    expect(onClick).not.toHaveBeenCalled();
  });

  it('says why audio is not saved', () => {
    renderTile({ kind: 'skipped', reason: 'audio-unsupported' }, { ...item, mediaClass: 'audio' });
    expect(screen.getByRole('img', { name: 'Not saved to pod: audio is not supported yet' })).toBeTruthy();
  });
});

describe('deleting from the ArtCraft library', () => {
  it('says that the copy in the pod is deleted too', async () => {
    const view = { stateOf: () => undefined, summary: () => SUMMARY, subscribe: () => () => undefined, copiesDeletedWith: (tokens: readonly string[]) => tokens.length } as unknown as PodMirrorView;
    const tile = <GalleryDraggableItem item={item} mode="view" activeFilter="all" selected={false} onClick={() => undefined} onImageError={() => undefined} onDelete={async () => undefined} />;
    render(<PodMirrorViewProvider view={view}>{tile}</PodMirrorViewProvider>);
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Fox' }));
    fireEvent.click(await screen.findByRole('button', { name: /^delete/i }));
    // The app's root draws the question, inside the same provider.
    render(<PodMirrorViewProvider view={view}><ActionReminderModal isOpen {...actionReminderProps.value!} /></PodMirrorViewProvider>);
    expect(screen.getByRole('dialog').textContent).toMatch(/copy in your pod stays if it has changed or ArtCraft can’t verify it.*deleted too/);
    isActionReminderOpen.value = false;
  });
});
