// @vitest-environment jsdom
// AUTHORED-BY Claude Opus 5.5
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { BoardCopyState, ItemState, MirrorSummary, PauseReason } from '@storyteller/pod-mirror';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BoardDeleteConflicts, BoardPodState, describeBoardCopy, describeBoardPodState } from './BoardPodState.js';
import { partitionBoardMedia, planBoardPodCopy } from '@storyteller/pod-mirror';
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
    const explanation = () => screen.getByTestId('board-pod-state-explanation').textContent ?? '';
    const before = explanation();
    expect(before).toMatch(/waiting/);
    expect(before).toMatch(/no pod copy recorded/); // m_2 has no record
    act(() => {
      fake.set('m_1', { kind: 'saved', descriptionUrl: 'https://pod.example/lib/2026/12/a', thumbnail: 'none' });
      fake.set('m_2', { kind: 'saved', descriptionUrl: 'https://pod.example/lib/2026/12/b', thumbnail: 'none' });
    });
    const after = explanation();
    expect(after).not.toEqual(before);
    expect(after).not.toMatch(/waiting/);
    expect(after).toMatch(/board itself is not copied/);
  });

  it('says copying is not running when the mirror is unavailable, never a count (review 1)', () => {
    const fake = fakeView({});
    fake.view.unavailable = true;
    render(
      <PodMirrorViewProvider view={fake.view}>
        <BoardPodState items={ITEMS} />
      </PodMirrorViewProvider>,
    );
    const button = screen.getByRole('button');
    expect(button.textContent).toBe('Pod copying not running');
    const text = screen.getByTestId('board-pod-state-explanation').textContent ?? '';
    expect(text).toMatch(/not running on this computer/);
    expect(text).not.toMatch(/Copy my existing library|not copied yet|0 of/);
  });

  it('shows no check mark when every item is saved, says what it counts, and explains on focus (review 3)', () => {
    const saved = (n: string): ItemState => ({ kind: 'saved', descriptionUrl: `https://pod.example/lib/2026/12/${n}`, thumbnail: 'none' });
    const fake = fakeView({ m_1: saved('a'), m_2: saved('b') });
    render(
      <PodMirrorViewProvider view={fake.view}>
        <BoardPodState items={ITEMS} />
      </PodMirrorViewProvider>,
    );
    const button = screen.getByRole('button', { name: 'Pictures and videos on pod: 2/2' });
    expect(button.querySelector('.lucide-cloud-check')).toBeNull();
    expect(button.querySelector('.lucide-cloud')).not.toBeNull();
    // The explanation is the button's description, and is shown when the button gets focus.
    const explanation = screen.getByTestId('board-pod-state-explanation');
    expect(button.getAttribute('aria-describedby')).toBe(explanation.id);
    expect(explanation.textContent).toMatch(/board itself is not copied to your pod yet/);
    expect(explanation.dataset.open).toBe('false');
    act(() => button.focus());
    expect(explanation.dataset.open).toBe('true');
    act(() => button.blur());
    expect(explanation.dataset.open).toBe('false');
    fireEvent.click(button);
    expect(explanation.dataset.open).toBe('true');
    fireEvent.keyDown(button, { key: 'Escape' });
    expect(explanation.dataset.open).toBe('false');
  });

  it('keeps the explanation open after a pointer enters, focuses and clicks the button', () => {
    const { view } = fakeView({});
    render(
      <PodMirrorViewProvider view={view}>
        <BoardPodState items={ITEMS} />
      </PodMirrorViewProvider>,
    );
    const button = screen.getByRole('button');
    fireEvent.mouseEnter(button);
    act(() => button.focus());
    fireEvent.click(button);
    expect(screen.getByRole('tooltip').dataset.open).toBe('true');
  });

  it('uses Escape to dismiss the focused explanation before board shortcuts run', () => {
    const { view } = fakeView({});
    render(
      <PodMirrorViewProvider view={view}>
        <BoardPodState items={ITEMS} />
      </PodMirrorViewProvider>,
    );
    const focused = screen.getByRole('button');
    act(() => focused.focus());
    const tooltip = screen.getByRole('tooltip');
    expect(tooltip.dataset.open).toBe('true');

    const onDocumentKey = vi.fn();
    const onWindowKey = vi.fn();
    const listeners = new AbortController();
    const options = { signal: listeners.signal };
    document.addEventListener('keydown', onDocumentKey, options);
    window.addEventListener('keydown', onWindowKey, options);
    try {
      fireEvent.keyDown(focused, { key: 'Escape' });
      expect([tooltip.dataset.open, onDocumentKey.mock.calls.length, onWindowKey.mock.calls.length]).toEqual(['false', 0, 0]);

      fireEvent.keyDown(focused, { key: 'Escape' });
      expect(onDocumentKey).toHaveBeenCalledTimes(1);
      expect(onWindowKey).toHaveBeenCalledTimes(1);
    } finally {
      listeners.abort();
    }
  });

  it('dismisses a hovered explanation while letting Escape reach the focused input', () => {
    const { view } = fakeView({});
    const onEscape = vi.fn();
    render(
      <PodMirrorViewProvider view={view}>
        <input
          aria-label="Board text"
          onKeyDown={(event) => {
            if (event.key === 'Escape') onEscape();
          }}
        />
        <BoardPodState items={ITEMS} />
      </PodMirrorViewProvider>,
    );
    const input = screen.getByRole('textbox', { name: 'Board text' });
    act(() => input.focus());
    fireEvent.mouseEnter(screen.getByRole('button'));
    const tooltip = screen.getByRole('tooltip');
    expect(tooltip.dataset.open).toBe('true');

    fireEvent.keyDown(input, { key: 'Escape' });
    expect(tooltip.dataset.open).toBe('false');
    expect(onEscape).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(input);
  });

  it('keeps the explanation open over the tooltip and when the pointer leaves a focused button', () => {
    const { view } = fakeView({});
    render(
      <PodMirrorViewProvider view={view}>
        <BoardPodState items={ITEMS} />
      </PodMirrorViewProvider>,
    );
    const button = screen.getByRole('button');
    fireEvent.mouseEnter(button);
    const tooltip = screen.getByRole('tooltip');
    fireEvent.mouseLeave(button, { relatedTarget: tooltip });
    expect(tooltip.dataset.open).toBe('true');
    fireEvent.mouseLeave(tooltip);
    expect(tooltip.dataset.open).toBe('false');

    act(() => button.focus());
    fireEvent.mouseLeave(button);
    expect(tooltip.dataset.open).toBe('true');
    act(() => button.blur());
    expect(tooltip.dataset.open).toBe('false');
  });

  it('describes the button with a tooltip without announcing an expanded state', () => {
    const { view } = fakeView({});
    render(
      <PodMirrorViewProvider view={view}>
        <BoardPodState items={ITEMS} />
      </PodMirrorViewProvider>,
    );
    const button = screen.getByRole('button');
    expect(button.getAttribute('aria-describedby')).toBe(screen.getByRole('tooltip').id);
    expect(button.hasAttribute('aria-expanded')).toBe(false);
    act(() => button.focus());
    expect(button.hasAttribute('aria-expanded')).toBe(false);
  });

  it('says why waiting items are not being saved while the mirror is paused (review 8)', () => {
    const fake = fakeView({ m_1: { kind: 'pending', attempts: 0 } });
    fake.paused('offline');
    render(
      <PodMirrorViewProvider view={fake.view}>
        <BoardPodState items={ITEMS} />
      </PodMirrorViewProvider>,
    );
    const text = screen.getByTestId('board-pod-state-explanation').textContent ?? '';
    expect(text).toMatch(/1 paused, not yet saved: waiting for a connection/);
    expect(text).not.toMatch(/waiting to be saved/);
  });

  it('is not a live region (review 9)', () => {
    const fake = fakeView({ m_1: { kind: 'pending', attempts: 0 } });
    render(
      <PodMirrorViewProvider view={fake.view}>
        <BoardPodState items={ITEMS} />
      </PodMirrorViewProvider>,
    );
    expect(screen.queryByRole('status')).toBeNull();
    expect(document.querySelector('[aria-live]')).toBeNull();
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
        podLimit: { kind: 'skipped', reason: 'too-large-for-pod' },
        badDate: { kind: 'skipped', reason: 'bad-date' },
        gone: { kind: 'skipped', reason: 'hosted-deleted' },
        rm: { kind: 'removing', attempts: 0 },
      },
      [
        { id: 'a', kind: 'image', mediaId: 'big' },
        { id: 'b', kind: 'image', mediaId: 'gone' },
        { id: 'c', kind: 'image', mediaId: 'rm' },
        { id: 'd', kind: 'video', mediaId: 'podLimit' },
        { id: 'e', kind: 'image', mediaId: 'badDate' },
      ],
    );
    expect(label).toContain('3 not copied (the item in your library says why)');
    expect(label).toMatch(/2 deleted from ArtCraft/);
  });

  it('does not call a saved item with an unusable address waiting (review 7)', () => {
    const text = plan({ bad: { kind: 'saved', descriptionUrl: 'not a url', thumbnail: 'none' } }, [{ id: 'a', kind: 'image', mediaId: 'bad' }]);
    expect(text.label).not.toMatch(/waiting/);
    expect(text.label).toMatch(/1 with a damaged record on this computer/);
    expect(text.problem).toBe(true);
  });
});

describe('BoardPodState with the board copier', () => {
  const saved = (n: string): ItemState => ({ kind: 'saved', descriptionUrl: `https://pod.example/lib/2026/12/${n}`, thumbnail: 'none' });

  it('says the board is on the pod only when the copier says so, and never that the pod restores it (D3)', () => {
    const fake = fakeView({ m_1: saved('a'), m_2: saved('b') });
    const boards = fakeBoards({ kind: 'saving' });
    fake.view.boards = boards.view;
    render(
      <PodMirrorViewProvider view={fake.view}>
        <BoardPodState items={ITEMS} boardId="b1" />
      </PodMirrorViewProvider>,
    );
    const button = () => screen.getByTestId('board-pod-state');
    expect(button().textContent).toMatch(/Saving board to pod/);
    expect(button().querySelector('.lucide-cloud-check')).toBeNull();
    act(() => boards.set({ kind: 'saved' }));
    expect(button().textContent).toMatch(/Board on pod/);
    expect(button().querySelector('.lucide-cloud-check')).not.toBeNull();
    const text = screen.getByTestId('board-pod-state-explanation').textContent ?? '';
    expect(text).toMatch(/This board is copied to your pod/);
    expect(text).not.toMatch(/not copied to your pod yet/);
    expect(text).toMatch(/Boards on my pod can bring back its layout, text, links and colours/);
    // Review finding 7: an ordinary delete also deletes the pod copy, so the promise names its case.
    expect(text).toMatch(/If this computer loses the board/);
    expect(text).toMatch(/Deleting the board in ArtCraft also deletes this pod copy/);
  });

  it('promises a bring-back only while the pod copy is saved', () => {
    const states: BoardCopyState[] = [
      { kind: 'saving' },
      { kind: 'waiting', attempts: 0 },
      { kind: 'failed', reason: 'conflict' },
      { kind: 'refused', reason: 'hosted-url' },
      { kind: 'refused', reason: 'unrestorable' },
      { kind: 'not-owned', owner: 'none' },
    ];
    for (const state of states) expect(describeBoardCopy(state, null).sentence).not.toMatch(/bring back/);
  });

  it('shows the board line for a board without pictures, with the copier', () => {
    const fake = fakeView({});
    fake.view.boards = fakeBoards({ kind: 'saved' }).view;
    render(
      <PodMirrorViewProvider view={fake.view}>
        <BoardPodState items={[{ id: 'c', kind: 'text' }]} boardId="b1" />
      </PodMirrorViewProvider>,
    );
    expect(screen.getByTestId('board-pod-state').textContent).toBe('Board on pod');
  });

  it('offers the person the step each state needs', () => {
    const fake = fakeView({});
    const boards = fakeBoards({ kind: 'not-owned', owner: 'none' });
    fake.view.boards = boards.view;
    render(
      <PodMirrorViewProvider view={fake.view}>
        <BoardPodState items={ITEMS} boardId="b1" />
      </PodMirrorViewProvider>,
    );
    expect(screen.getByRole('tooltip').textContent).toContain('No ArtCraft account is recorded for this board');
    fireEvent.click(screen.getByRole('button', { name: 'Copy to my pod' }));
    expect(boards.assigned).toEqual(['b1']);
    act(() => boards.set({ kind: 'failed', reason: 'conflict' }));
    fireEvent.click(screen.getByRole('button', { name: 'Replace pod copy' }));
    expect(boards.retried).toEqual(['b1']);
    act(() => boards.set({ kind: 'not-owned', owner: 'other' }));
    expect(screen.queryByTestId('board-pod-action')).toBeNull();
  });

  it.each([['store', 'Retry'], ['conflict', 'Replace pod copy']] as const)('reports a local record failure for %s and clears it on retry', async (reason, name) => {
    const fake = fakeView({});
    const retry = vi.fn().mockRejectedValueOnce(new Error('journal closed')).mockResolvedValue(undefined);
    fake.view.boards = { ...fakeBoards({ kind: 'failed', reason }).view, retry };
    render(<PodMirrorViewProvider view={fake.view}><BoardPodState items={ITEMS} boardId="b1" /></PodMirrorViewProvider>);
    const action = screen.getByRole('button', { name });
    await act(async () => { fireEvent.click(action); });
    expect(retry).toHaveBeenCalledWith('b1', reason === 'conflict' ? 'replace' : 'retry');
    expect(screen.getByRole('alert').textContent).toBe('ArtCraft could not update the local record. Try again.');
    await act(async () => { fireEvent.click(action); });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each([
    ['a conflict', { kind: 'failed', reason: 'conflict' }],
    ['another failure', { kind: 'failed', reason: 'forbidden' }],
    ['a new pass of the copier', { kind: 'saving' }],
  ] as const)('drops a record error once the board moves on to %s, so a later Retry does not show it', async (_, next) => {
    const fake = fakeView({});
    const boards = fakeBoards({ kind: 'failed', reason: 'store' });
    const retry = vi.fn().mockRejectedValueOnce(new Error('journal closed'));
    fake.view.boards = { ...boards.view, retry };
    render(<PodMirrorViewProvider view={fake.view}><BoardPodState items={ITEMS} boardId="b1" /></PodMirrorViewProvider>);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
    expect(screen.getByRole('alert').textContent).toBe('ArtCraft could not update the local record. Try again.');
    act(() => boards.set(next));
    act(() => boards.set({ kind: 'failed', reason: 'store' }));
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('announces a stale Replace and clears the message on the next choice', async () => {
    const fake = fakeView({});
    const retry = vi.fn().mockResolvedValueOnce('conflict-changed').mockResolvedValue(undefined);
    const boards = fakeBoards({ kind: 'failed', reason: 'conflict' });
    fake.view.boards = { ...boards.view, retry };
    render(<PodMirrorViewProvider view={fake.view}><BoardPodState items={ITEMS} boardId="b1" /></PodMirrorViewProvider>);
    const replace = screen.getByRole('button', { name: 'Replace pod copy' });
    await act(async () => { fireEvent.click(replace); });
    act(() => boards.set({ kind: 'saving' }));
    act(() => boards.set({ kind: 'failed', reason: 'conflict' }));
    expect(screen.getByRole('alert').textContent).toBe('The pod copy changed again. Check it, then choose Replace again.');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Replace pod copy' })); });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('announces the requested recheck while Replace is unavailable and when it returns', async () => {
    const fake = fakeView({});
    const boards = fakeBoards({ kind: 'failed', reason: 'conflict' });
    const retry = vi.fn().mockImplementation(async () => {
      boards.set({ kind: 'waiting', attempts: 0 });
      return 'rechecking';
    });
    fake.view.boards = { ...boards.view, retry };
    render(<PodMirrorViewProvider view={fake.view}><BoardPodState items={ITEMS} boardId="b1" /></PodMirrorViewProvider>);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Replace pod copy' })); });
    expect(screen.getByRole('status').textContent).toBe('ArtCraft requested another check of the pod copy.');
    act(() => boards.set({ kind: 'failed', reason: 'conflict' }));
    // The finished check says what it found (review 4e7af3d finding 2).
    expect(screen.getByRole('status').textContent).not.toContain('requested');
    expect(screen.getByRole('status').textContent).toMatch(/differs.*Replace pod copy/);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each([
    ['saved', { kind: 'saved' }, /saved this board to your pod/],
    ['another failure', { kind: 'failed', reason: 'forbidden' }, /could not be saved to your pod \(your pod refused the write\)/],
  ] as const)('announces a recheck that ends %s in a region mounted before it, and clears it when the board moves on', async (_, outcome, words) => {
    const fake = fakeView({});
    const boards = fakeBoards({ kind: 'failed', reason: 'conflict' });
    const retry = vi.fn().mockImplementation(async () => {
      boards.set({ kind: 'waiting', attempts: 0 });
      return 'rechecking';
    });
    fake.view.boards = { ...boards.view, retry };
    render(<PodMirrorViewProvider view={fake.view}><BoardPodState items={ITEMS} boardId="b1" /></PodMirrorViewProvider>);
    const region = screen.getByRole('status');
    expect(region.textContent).toBe('');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Replace pod copy' })); });
    act(() => boards.set({ kind: 'saving' }));
    expect(screen.getByRole('status').textContent).toBe('ArtCraft requested another check of the pod copy.');
    act(() => boards.set(outcome));
    expect(screen.getByRole('status')).toBe(region);
    expect(region.textContent).toMatch(words);
    act(() => boards.set({ kind: 'waiting', attempts: 0 }));
    expect(region.textContent).toBe('');
  });

  it.each([['conflict', 'Replace pod copy'], ['store', 'Retry']] as const)(
    'moves focus to the line when %s action goes away while it has focus (webview R9-4)',
    async (reason, name) => {
      const fake = fakeView({});
      const boards = fakeBoards({ kind: 'failed', reason });
      const retry = vi.fn().mockImplementation(async () => {
        boards.set({ kind: 'waiting', attempts: 0 });
        return 'rechecking';
      });
      fake.view.boards = { ...boards.view, retry };
      render(<PodMirrorViewProvider view={fake.view}><BoardPodState items={ITEMS} boardId="b1" /></PodMirrorViewProvider>);
      const action = screen.getByRole('button', { name });
      action.focus();
      await act(async () => { fireEvent.click(action); });
      expect(screen.queryByTestId('board-pod-action')).toBeNull();
      expect(document.activeElement).toBe(screen.getByTestId('board-pod-state'));
    },
  );

  it('leaves focus where it is when the action goes away without having it', () => {
    const fake = fakeView({});
    const boards = fakeBoards({ kind: 'failed', reason: 'conflict' });
    fake.view.boards = boards.view;
    render(
      <>
        <input aria-label="elsewhere" />
        <PodMirrorViewProvider view={fake.view}><BoardPodState items={ITEMS} boardId="b1" /></PodMirrorViewProvider>
      </>,
    );
    const elsewhere = screen.getByRole('textbox', { name: 'elsewhere' });
    elsewhere.focus();
    act(() => boards.set({ kind: 'saving' }));
    expect(screen.queryByTestId('board-pod-action')).toBeNull();
    expect(document.activeElement).toBe(elsewhere);
  });

  it('keeps focus on the action when it only changes from Replace to Retry', () => {
    const fake = fakeView({});
    const boards = fakeBoards({ kind: 'failed', reason: 'conflict' });
    fake.view.boards = boards.view;
    render(<PodMirrorViewProvider view={fake.view}><BoardPodState items={ITEMS} boardId="b1" /></PodMirrorViewProvider>);
    screen.getByRole('button', { name: 'Replace pod copy' }).focus();
    act(() => boards.set({ kind: 'failed', reason: 'store' }));
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Retry' }));
  });

  it.each([
    ['saved', { kind: 'saved' }],
    ['a conflict', { kind: 'failed', reason: 'conflict' }],
    ['refused', { kind: 'refused', reason: 'hosted-url' }],
  ] as const)('does not say the pod was checked when a recheck settles %s, which the copier can reach without a pod request (review finding 3)', async (_, outcome) => {
    const fake = fakeView({});
    const boards = fakeBoards({ kind: 'failed', reason: 'conflict' });
    // As in the two-window case: the copier settles at once from its record, reading nothing from the pod.
    const retry = vi.fn().mockImplementation(async () => {
      boards.set({ kind: 'waiting', attempts: 0 });
      return 'rechecking';
    });
    fake.view.boards = { ...boards.view, retry };
    render(<PodMirrorViewProvider view={fake.view}><BoardPodState items={ITEMS} boardId="b1" /></PodMirrorViewProvider>);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Replace pod copy' })); });
    act(() => boards.set(outcome as BoardCopyState));
    const text = screen.getByRole('status').textContent ?? '';
    expect(text).not.toBe('');
    expect(text).not.toMatch(/checked/i);
  });

  it('explains and offers deletion of the specific changed copy after the local board is gone', () => {
    const fake = fakeView({});
    const confirmDelete = vi.fn();
    fake.view.boards = {
      ...fakeBoards({ kind: 'waiting', attempts: 0 }).view, confirmDelete,
      summary: () => ({ version: 1, paused: null, pendingDeletes: 1, deleteConflicts: [{ boardId: 'b1', copyId: 'copy', name: 'Study' }] }),
    };
    render(<PodMirrorViewProvider view={fake.view}><BoardDeleteConflicts /></PodMirrorViewProvider>);
    expect(screen.getByRole('status').textContent).toMatch(/changed since ArtCraft last wrote it/);
    fireEvent.click(screen.getByRole('button', { name: /Delete changed pod copy of “Study”/ }));
    expect(confirmDelete).toHaveBeenCalledWith('b1', 'copy');
  });

  it('explains a paused delete, offers Keep and uses a readable fallback for an unnamed board', async () => {
    const fake = fakeView({});
    const keepPodCopy = vi.fn().mockRejectedValue(new Error('journal closed'));
    const confirmDelete = vi.fn();
    fake.view.boards = {
      ...fakeBoards({ kind: 'waiting', attempts: 0 }).view, keepPodCopy, confirmDelete,
      summary: () => ({ version: 1, paused: 'offline', pendingDeletes: 1, deleteConflicts: [{ boardId: 'uuid', copyId: 'copy' }] }),
    };
    render(<PodMirrorViewProvider view={fake.view}><BoardDeleteConflicts /></PodMirrorViewProvider>);
    const remove = screen.getByRole('button', { name: /Delete changed pod copy of a deleted board/ });
    expect(remove.getAttribute('aria-disabled')).toBe('true');
    remove.focus();
    expect(document.activeElement).toBe(remove);
    expect(document.getElementById(remove.getAttribute('aria-describedby')!)?.textContent).toContain('waiting for a connection');
    expect(screen.getByRole('status').textContent).not.toContain('uuid');
    expect(screen.getByRole('status').querySelector('button')).toBeNull();
    fireEvent.click(remove);
    expect(confirmDelete).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Keep pod copy/ })); });
    expect(keepPodCopy).toHaveBeenCalledWith('uuid', 'copy');
    expect(screen.getByRole('status').textContent).toContain('ArtCraft could not update the local record.');
  });

  it('explains that a damaged pairing can leave a copy on the pod and offers no Retry', () => {
    const fake = fakeView({});
    fake.view.boards = fakeBoards({ kind: 'failed', reason: 'damaged-record' }).view;
    render(<PodMirrorViewProvider view={fake.view}><BoardPodState items={ITEMS} boardId="b1" /></PodMirrorViewProvider>);
    expect(screen.getByRole('tooltip').textContent).toMatch(/copy may remain on the pod/);
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('gives the reason for a refused board and a pause, never success (D5)', () => {
    expect(describeBoardCopy({ kind: 'refused', reason: 'hosted-url' }, null)).toMatchObject({ problem: true, saved: false });
    expect(describeBoardCopy({ kind: 'refused', reason: 'hosted-url' }, null).sentence).toMatch(/ArtCraft media address/);
    // Delta review finding 1: a copy the restore would refuse is not written and the line says why.
    expect(describeBoardCopy({ kind: 'refused', reason: 'unrestorable' }, null)).toMatchObject({ problem: true, saved: false, action: null });
    expect(describeBoardCopy({ kind: 'refused', reason: 'unrestorable' }, null).sentence).toMatch(/not copied to your pod\. It stays on this computer/);
    const paused = describeBoardCopy({ kind: 'waiting', attempts: 0 }, 'offline');
    expect(paused.sentence).toMatch(/paused: waiting for a connection/);
    expect(paused.saved).toBe(false);
  });

  it('offers Retry for the copier\'s own privacy pause, not for a pause it only follows (webview round 10, R10-5)', async () => {
    const fake = fakeView({});
    const boards = fakeBoards({ kind: 'waiting', attempts: 0 });
    let summary = { version: 0, paused: 'exposure-unknown' as PauseReason, recheckable: true, pendingDeletes: 0, deleteConflicts: [] };
    fake.view.boards = { ...boards.view, summary: () => summary };
    render(
      <PodMirrorViewProvider view={fake.view}>
        <BoardPodState items={ITEMS} boardId="b1" />
      </PodMirrorViewProvider>,
    );
    const text = screen.getByRole('tooltip').textContent ?? '';
    expect(text).toMatch(/could not confirm that your pod library is private\. Nothing is saved until it can\./);
    expect(text).toMatch(/checks again by itself/);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
    expect(boards.retried).toEqual(['b1']);
    // The asset mirror's pause: Settings has its Check again; the line has no action of its own.
    summary = { ...summary, recheckable: false };
    act(() => boards.set({ kind: 'waiting', attempts: 0 }));
    expect(screen.queryByTestId('board-pod-action')).toBeNull();
    expect(screen.getByRole('tooltip').textContent).toMatch(/is private\./);
  });
});

function fakeBoards(initial: BoardCopyState) {
  let state = initial;
  const listeners = new Set<() => void>();
  const assigned: string[] = [];
  const retried: string[] = [];
  return {
    assigned,
    retried,
    set(next: BoardCopyState) {
      state = next;
      for (const l of listeners) l();
    },
    view: {
      stateOf: () => state,
      summary: () => ({ version: 0, paused: null, pendingDeletes: 0, deleteConflicts: [] }),
      confirmDelete: async () => undefined,
      keepPodCopy: async () => undefined,
      subscribe: (l: () => void) => {
        listeners.add(l);
        return () => listeners.delete(l);
      },
      retry: async (id: string) => {
        retried.push(id);
      },
      assign: (id: string) => {
        assigned.push(id);
      },
    },
  };
}

function fakeView(states: Record<string, ItemState>) {
  const listeners = new Set<() => void>();
  let summary = { paused: null } as unknown as MirrorSummary;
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
  return {
    view,
    paused: (reason: PauseReason | null) => {
      summary = { paused: reason } as unknown as MirrorSummary;
    },
    set: (token: string, state: ItemState) => { states[token] = state; for (const l of listeners) l(); },
  };
}

describe('BoardPodState over the grid and the canvas (D4)', () => {
  const saved = (n: string, root = 'https://pod.example/'): ItemState => ({ kind: 'saved', descriptionUrl: `${root}lib/2026/12/${n}`, thumbnail: 'none' });
  const node = (id: string, kind: string, mediaId?: string | null) => ({ id, kind, mediaId, x: 0, y: 0 });
  const GRID = [{ id: 'a', kind: 'image', mediaId: 'm_1' }, { id: 't', kind: 'text' }];

  it('counts canvas pictures and videos too, a picture on both the grid and the canvas once', () => {
    const fake = fakeView({ m_1: saved('a'), m_3: { kind: 'pending', attempts: 0 } });
    const canvas = { nodes: { n1: node('n1', 'image', 'm_1'), n2: node('n2', 'video', 'm_3'), n3: node('n3', 'text') } };
    render(
      <PodMirrorViewProvider view={fake.view}>
        <BoardPodState items={GRID} canvas={canvas} />
      </PodMirrorViewProvider>,
    );
    const button = screen.getByRole('button', { name: 'Pictures and videos on pod: 1/2' });
    expect(button.textContent).toBe('Pictures and videos on pod: 1/2');
    const text = screen.getByTestId('board-pod-state-explanation').textContent ?? '';
    expect(text).toMatch(/1 of 2 pictures and videos on this board's grid and canvas is saved to your pod/);
    expect(text).toMatch(/placed more than once counts once/);
    expect(text).toMatch(/1 waiting to be saved/);
    // The explanation no longer says it counts the grid only.
    expect(text).not.toMatch(/board's grid (is|are)|in this board's grid/);
  });

  it('shows the line for a board whose only pictures are on the canvas, also when copying is not running', () => {
    const fake = fakeView({ m_9: saved('z') });
    const canvas = { nodes: { n1: node('n1', 'image', 'm_9') } };
    const { unmount } = render(
      <PodMirrorViewProvider view={fake.view}>
        <BoardPodState items={[{ id: 't', kind: 'text' }]} canvas={canvas} />
      </PodMirrorViewProvider>,
    );
    expect(screen.getByRole('button').textContent).toBe('Pictures and videos on pod: 1/1');
    unmount();
    fake.view.unavailable = true;
    render(
      <PodMirrorViewProvider view={fake.view}>
        <BoardPodState items={[{ id: 't', kind: 'text' }]} canvas={canvas} />
      </PodMirrorViewProvider>,
    );
    expect(screen.getByRole('button').textContent).toBe('Pod copying not running');
  });

  it('follows canvas nodes being added, removed or uploaded, and their mirror state', () => {
    const fake = fakeView({ m_1: saved('a') });
    const tree = (canvas: { nodes: Record<string, ReturnType<typeof node>> } | null) => (
      <PodMirrorViewProvider view={fake.view}>
        <BoardPodState items={GRID} canvas={canvas} />
      </PodMirrorViewProvider>
    );
    const shown = () => screen.getByTestId('board-pod-state').textContent;
    const { rerender } = render(tree(null));
    expect(shown()).toBe('Pictures and videos on pod: 1/1');
    rerender(tree({ nodes: { n1: node('n1', 'image', null) } }));
    expect(shown()).toBe('Pictures and videos on pod: 1/2');
    expect(screen.getByTestId('board-pod-state-explanation').textContent).toMatch(/1 not uploaded to ArtCraft yet/);
    rerender(tree({ nodes: { n1: node('n1', 'image', 'm_2') } }));
    expect(shown()).toBe('Pictures and videos on pod: 1/2');
    act(() => fake.set('m_2', saved('b')));
    expect(shown()).toBe('Pictures and videos on pod: 2/2');
    rerender(tree({ nodes: {} }));
    expect(shown()).toBe('Pictures and videos on pod: 1/1');
  });

  it("counts a saved address outside the copier's pod as the copy writes it, not as saved", () => {
    const fake = fakeView({ m_1: saved('a'), m_far: saved('f', 'https://other.example/') });
    const boards = fakeBoards({ kind: 'saved' });
    fake.view.boards = { ...boards.view, summary: () => ({ version: 0, paused: null, pendingDeletes: 0, deleteConflicts: [], storageRoot: 'https://pod.example/' }) };
    render(
      <PodMirrorViewProvider view={fake.view}>
        <BoardPodState items={GRID} canvas={{ nodes: { n1: node('n1', 'image', 'm_far') } }} boardId="b1" />
      </PodMirrorViewProvider>,
    );
    const button = screen.getByTestId('board-pod-state');
    expect(button.textContent).toMatch(/pictures and videos 1\/2$/);
    expect(button.querySelector('.lucide-cloud-check')).toBeNull();
    expect(screen.getByTestId('board-pod-state-explanation').textContent).toMatch(/1 with a damaged record on this computer/);
  });

  it('stays out of live regions when canvas counts change', () => {
    const fake = fakeView({ m_1: { kind: 'pending', attempts: 0 } });
    const { rerender } = render(
      <PodMirrorViewProvider view={fake.view}>
        <BoardPodState items={GRID} canvas={{ nodes: { n1: node('n1', 'image', 'm_1') } }} />
      </PodMirrorViewProvider>,
    );
    rerender(
      <PodMirrorViewProvider view={fake.view}>
        <BoardPodState items={GRID} canvas={{ nodes: { n2: node('n2', 'video', 'm_2') } }} />
      </PodMirrorViewProvider>,
    );
    expect(screen.queryByRole('status')).toBeNull();
    expect(document.querySelector('[aria-live]')).toBeNull();
  });
});

describe('a board brought back from the pod', () => {
  it('says how many of its pictures came from the pod copy without a picture on this computer', () => {
    const asset = 'https://pod.example/alice/creative-assets/2026/12/a#it';
    const { plan } = partitionBoardMedia({
      grid: [
        { id: 'p', kind: 'image', mediaId: null, podRef: { asset } },
        { id: 's', kind: 'image', mediaId: null, podRef: { status: 'pending' } },
        { id: 'm', kind: 'image', mediaId: null },
      ],
      nodes: [],
    }, () => undefined, 'https://pod.example/alice/');
    const { label } = describeBoardPodState(plan);
    expect(label).toMatch(/^1 of 3 /);
    expect(label).toMatch(/2 came from the pod copy without a picture on this computer/);
    expect(label).toMatch(/1 not uploaded to ArtCraft yet/);
  });
});
