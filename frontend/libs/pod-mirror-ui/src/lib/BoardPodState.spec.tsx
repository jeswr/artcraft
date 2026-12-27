// @vitest-environment jsdom
// AUTHORED-BY Claude Opus 5.5
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { BoardCopyState, ItemState, MirrorSummary, PauseReason } from '@storyteller/pod-mirror';
import { setPodSettingsOpener } from '@storyteller/pod-session';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BoardPodState, describeBoardCopy, describeBoardMedia, type KeepBoth, TWO_VERSIONS_TEXT } from './BoardPodState.js';
import { partitionBoardMedia, planBoardPodCopy } from '@storyteller/pod-mirror';
import { type TakePodVersion, USE_POD_VERSION_TEXT, usePodVersionConsequence } from './UsePodVersion.js';
import { type PodMirrorView, PodMirrorViewProvider } from './view.js';

afterEach(cleanup);

const ITEMS = [
  { id: 'a', kind: 'image', mediaId: 'm_1' },
  { id: 'b', kind: 'video', mediaId: 'm_2' },
  { id: 'c', kind: 'text' },
];

/** Presses "Keep this one" and says yes to its question. */
const replacePodCopy = async () => {
  await act(async () => { fireEvent.click(within(detail()).getByRole('button', { name: 'Keep this one', hidden: true })); });
  const question = screen.getByRole('dialog', { name: TWO_VERSIONS_TEXT.keepHereTitle });
  expect(question.textContent).toContain('cannot undo');
  await act(async () => { fireEvent.click(within(question).getByRole('button', { name: 'Keep this one' })); });
};
/** The icon button, and its popover once open. */
const icon = () => screen.getByTestId('board-pod-state');
const detail = () => screen.getByTestId('board-pod-detail');
const openDetail = () => {
  if (!screen.queryByTestId('board-pod-detail')) fireEvent.click(icon());
  return detail();
};

describe('BoardPodState', () => {
  const show = (view: PodMirrorView, items = ITEMS) =>
    render(<PodMirrorViewProvider view={view}><BoardPodState items={items} /></PodMirrorViewProvider>);

  it('renders nothing without a pod, or for a board with no pictures or videos', () => {
    const alone = render(<BoardPodState items={ITEMS} />);
    expect(alone.container.innerHTML).toBe('');
    const textOnly = show(fakeView({}).view, [{ id: 'c', kind: 'text' }] as typeof ITEMS);
    expect(textOnly.container.innerHTML).toBe('');
  });

  it('says the board itself is not on the pod even when every item is, and follows the mirror', () => {
    const fake = fakeView({ m_1: { kind: 'pending', attempts: 0 } });
    show(fake.view);
    expect(openDetail().textContent).toMatch(/on your pod: 0 of 2.*1 waiting to be saved.*1 with no pod copy recorded/);
    act(() => {
      fake.set('m_1', { kind: 'saved', descriptionUrl: 'https://pod.example/lib/2026/12/a', thumbnail: 'none' });
      fake.set('m_2', { kind: 'saved', descriptionUrl: 'https://pod.example/lib/2026/12/b', thumbnail: 'none' });
    });
    expect(detail().textContent).toMatch(/on your pod: 2 of 2/);
    expect(detail().textContent).not.toMatch(/waiting/);
    expect(detail().textContent).toMatch(/board itself is not copied/);
    // No check mark for a board that is not on the pod (review 3).
    expect(icon().querySelector('.lucide-cloud-check')).toBeNull();
  });

  it('says copying is not running when the mirror is unavailable, never a count (review 1)', () => {
    const fake = fakeView({});
    fake.view.unavailable = true;
    show(fake.view);
    expect(icon().getAttribute('aria-label')).toBe('Pod copying is off');
    expect(openDetail().textContent).toMatch(/not running on this computer/);
    expect(detail().textContent).not.toMatch(/Copy my existing library|not copied yet|0 of/);
  });

  it('is one icon whose name says the state; its detail opens and closes on a press', () => {
    show(fakeView({}).view);
    expect(icon().textContent).toBe('');
    expect(icon().getAttribute('aria-label')).toBe('Pictures on your pod');
    expect(icon().getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(icon());
    expect(icon().getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('dialog', { name: 'Pictures on your pod' })).toBe(detail());
    fireEvent.click(icon());
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(icon());
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('takes Escape before the board shortcuts while it has focus, and lets the next one through', () => {
    show(fakeView({}).view);
    act(() => icon().focus());
    openDetail();
    const onDocumentKey = vi.fn();
    const listeners = new AbortController();
    document.addEventListener('keydown', onDocumentKey, { signal: listeners.signal });
    try {
      fireEvent.keyDown(icon(), { key: 'Escape' });
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(onDocumentKey).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(icon());
      fireEvent.keyDown(icon(), { key: 'Escape' });
      expect(onDocumentKey).toHaveBeenCalledTimes(1);
    } finally {
      listeners.abort();
    }
  });

  it('closes on Escape from elsewhere while letting it reach the focused input', () => {
    const onEscape = vi.fn();
    render(
      <PodMirrorViewProvider view={fakeView({}).view}>
        <input aria-label="Board text" onKeyDown={(event) => { if (event.key === 'Escape') onEscape(); }} />
        <BoardPodState items={ITEMS} />
      </PodMirrorViewProvider>,
    );
    openDetail();
    const input = screen.getByRole('textbox', { name: 'Board text' });
    act(() => input.focus());
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(onEscape).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(input);
  });

  it('says why waiting items are not being saved while the mirror is paused (review 8)', () => {
    const fake = fakeView({ m_1: { kind: 'pending', attempts: 0 } });
    fake.paused('offline');
    show(fake.view);
    expect(openDetail().textContent).toMatch(/1 paused: waiting for a connection/);
    expect(detail().textContent).not.toMatch(/waiting to be saved/);
  });

  it('does not announce counts (review 9)', () => {
    show(fakeView({ m_1: { kind: 'pending', attempts: 0 } }).view);
    openDetail();
    expect(screen.getByRole('status').textContent).toBe('');
    expect(detail().querySelector('[aria-live], [role="status"]')).toBeNull();
  });
});

describe('describeBoardMedia', () => {
  const plan = (states: Record<string, ItemState>, items: { id: string; kind: string; mediaId?: string | null; podRef?: unknown }[]) => {
    const text = describeBoardMedia(planBoardPodCopy(items, (t) => states[t]));
    return { ...text, notes: text.notes.join('; ') };
  };

  it('does not claim a cause for an item the record knows nothing about (review 2)', () => {
    const { notes } = plan({}, [{ id: 'a', kind: 'image', mediaId: 'm_x' }]);
    expect(notes).toMatch(/1 with no pod copy recorded on this computer/);
    expect(notes).not.toMatch(/older than/);
  });

  it('calls an item without a hosted token not uploaded yet (review 5)', () => {
    expect(plan({}, [{ id: 'a', kind: 'image', mediaId: null }]).notes).toBe('1 not uploaded to ArtCraft yet');
  });

  it('tells a picture that is only on the pod from one that never was', () => {
    const { summary, notes } = plan({}, [
      { id: 'a', kind: 'image', mediaId: null, podRef: { asset: 'https://pod.example/lib/2026/12/a#it' } },
      { id: 'b', kind: 'image', mediaId: null, podRef: { status: 'failed' } },
    ]);
    expect(summary).toBe('Pictures and videos on your pod: 1 of 2');
    expect(notes).toBe('1 on your pod but not in your ArtCraft library; 1 never saved to your pod');
  });

  it('explains skipped and deleted items, and counts a hosted-deleted skip as deleted (review 6)', () => {
    const { notes } = plan(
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
    expect(notes).toMatch(/3 not copied\./);
    expect(notes).toMatch(/2 deleted from ArtCraft/);
  });

  it('does not call a saved item with an unusable address waiting (review 7)', () => {
    const text = plan({ bad: { kind: 'saved', descriptionUrl: 'not a url', thumbnail: 'none' } }, [{ id: 'a', kind: 'image', mediaId: 'bad' }]);
    expect(text.notes).toBe('1 with a damaged record on this computer');
    expect(text.problem).toBe(true);
  });
});

describe('BoardPodState with the board copier', () => {
  const saved = (n: string): ItemState => ({ kind: 'saved', descriptionUrl: `https://pod.example/lib/2026/12/${n}`, thumbnail: 'none' });

  it('says the board is saved only when the copier says so (D3)', () => {
    const fake = fakeView({ m_1: saved('a'), m_2: saved('b') });
    const boards = fakeBoards({ kind: 'saving' });
    fake.view.boards = boards.view;
    render(<PodMirrorViewProvider view={fake.view}><BoardPodState items={ITEMS} boardId="b1" /></PodMirrorViewProvider>);
    expect(icon().getAttribute('aria-label')).toBe('Saving to your pod');
    expect(icon().querySelector('.lucide-cloud-check')).toBeNull();
    act(() => boards.set({ kind: 'saved' }));
    expect(icon().getAttribute('aria-label')).toBe('Saved to your pod');
    expect(icon().querySelector('.lucide-cloud-check')).not.toBeNull();
    expect(openDetail().textContent).toMatch(/open this board from your pod on another computer/);
    // Not a full check mark while a picture is missing from the pod.
    act(() => fake.set('m_2', { kind: 'failed', reason: 'store', attempts: 1 } as unknown as ItemState));
    expect(icon().querySelector('.lucide-cloud-check')).toBeNull();
  });

  it('promises another computer only while the pod copy is saved', () => {
    const states: BoardCopyState[] = [
      { kind: 'saving' },
      { kind: 'waiting', attempts: 0 },
      { kind: 'failed', reason: 'conflict' },
      { kind: 'refused', reason: 'hosted-url' },
      { kind: 'refused', reason: 'unrestorable' },
      { kind: 'not-owned', owner: 'none' },
    ];
    for (const state of states) expect(describeBoardCopy(state, null).sentence).not.toMatch(/another computer/);
  });

  it('shows the state of a board without pictures, with the copier', () => {
    const fake = fakeView({});
    fake.view.boards = fakeBoards({ kind: 'saved' }).view;
    render(<PodMirrorViewProvider view={fake.view}><BoardPodState items={[{ id: 'c', kind: 'text' }]} boardId="b1" /></PodMirrorViewProvider>);
    expect(icon().getAttribute('aria-label')).toBe('Saved to your pod');
    expect(openDetail().textContent).not.toMatch(/pictures/);
  });

  it('offers the person the step each state needs', () => {
    const fake = fakeView({});
    const boards = fakeBoards({ kind: 'not-owned', owner: 'none' });
    fake.view.boards = boards.view;
    render(<PodMirrorViewProvider view={fake.view}><BoardPodState items={ITEMS} boardId="b1" /></PodMirrorViewProvider>);
    expect(openDetail().textContent).toContain('no ArtCraft account yet');
    fireEvent.click(screen.getByRole('button', { name: 'Save to my pod' }));
    expect(boards.assigned).toEqual(['b1']);
    act(() => boards.set({ kind: 'failed', reason: 'conflict' }));
    expect(detail().textContent).toMatch(/different\. Which do you want to keep/);
    act(() => boards.set({ kind: 'not-owned', owner: 'other' }));
    expect(screen.queryByTestId('board-pod-action')).toBeNull();
  });

  it.each([['store', 'Retry'], ['conflict', 'Keep this one']] as const)('reports a local record failure for %s and clears it on retry', async (reason, name) => {
    const fake = fakeView({});
    const retry = vi.fn().mockRejectedValueOnce(new Error('journal closed')).mockResolvedValue(undefined);
    fake.view.boards = { ...fakeBoards({ kind: 'failed', reason }).view, retry };
    render(<PodMirrorViewProvider view={fake.view}><BoardPodState items={ITEMS} boardId="b1" /></PodMirrorViewProvider>);
    openDetail();
    const press = () => (reason === 'conflict' ? replacePodCopy() : act(async () => { fireEvent.click(screen.getByRole('button', { name })); }));
    await press();
    expect(retry).toHaveBeenCalledWith('b1', reason === 'conflict' ? 'replace' : 'retry');
    expect(screen.getByRole('alert').textContent).toBe('ArtCraft could not update its local record. Try again.');
    await press();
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
    openDetail();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
    expect(screen.getByRole('alert').textContent).toBe('ArtCraft could not update its local record. Try again.');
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
    openDetail();
    await replacePodCopy();
    act(() => boards.set({ kind: 'saving' }));
    act(() => boards.set({ kind: 'failed', reason: 'conflict' }));
    expect(screen.getByRole('alert').textContent).toBe(TWO_VERSIONS_TEXT.changedAgain);
    await replacePodCopy();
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
    openDetail();
    await replacePodCopy();
    expect(within(detail()).getByRole('status').textContent).toBe('Checking your pod again.');
    act(() => boards.set({ kind: 'failed', reason: 'conflict' }));
    // The finished check says what it found (review 4e7af3d finding 2).
    expect(within(detail()).getByRole('status').textContent).not.toContain('Checking');
    expect(within(detail()).getByRole('status').textContent).toMatch(/different.*Keep this one/);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each([
    ['saved', { kind: 'saved' }, /Saved to your pod/],
    ['another failure', { kind: 'failed', reason: 'forbidden' }, /Your pod refused the write/],
  ] as const)('announces a recheck that ends %s in a region mounted before it, and clears it when the board moves on', async (_, outcome, words) => {
    const fake = fakeView({});
    const boards = fakeBoards({ kind: 'failed', reason: 'conflict' });
    const retry = vi.fn().mockImplementation(async () => {
      boards.set({ kind: 'waiting', attempts: 0 });
      return 'rechecking';
    });
    fake.view.boards = { ...boards.view, retry };
    render(<PodMirrorViewProvider view={fake.view}><BoardPodState items={ITEMS} boardId="b1" /></PodMirrorViewProvider>);
    openDetail();
    const region = within(detail()).getByRole('status');
    expect(region.textContent).toBe('');
    await replacePodCopy();
    act(() => boards.set({ kind: 'saving' }));
    expect(within(detail()).getByRole('status').textContent).toBe('Checking your pod again.');
    act(() => boards.set(outcome));
    expect(within(detail()).getByRole('status')).toBe(region);
    expect(region.textContent).toMatch(words);
    act(() => boards.set({ kind: 'waiting', attempts: 0 }));
    expect(region.textContent).toBe('');
  });

  it.each([['conflict', 'Keep this one'], ['store', 'Retry']] as const)(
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
    openDetail();
      const action = screen.getByRole('button', { name });
      action.focus();
      if (reason === 'conflict') await replacePodCopy();
      else await act(async () => { fireEvent.click(action); });
      expect(screen.queryByTestId('board-pod-action')).toBeNull();
      await vi.waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('board-pod-state')));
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
    openDetail();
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
    openDetail();
    screen.getByRole('button', { name: 'Keep this one' }).focus();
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
    openDetail();
    await replacePodCopy();
    act(() => boards.set(outcome as BoardCopyState));
    const text = within(detail()).getByRole('status').textContent ?? '';
    expect(text).not.toBe('');
    expect(text).not.toMatch(/checked/i);
  });

  it('asks about a deleted board whose pod copy may have changed, with no board on screen', async () => {
    const fake = fakeView({});
    const confirmDelete = vi.fn(async () => undefined);
    fake.view.boards = {
      ...fakeBoards({ kind: 'waiting', attempts: 0 }).view, confirmDelete,
      summary: () => ({ version: 1, paused: null, pendingDeletes: 1, deleteConflicts: [{ boardId: 'b1', copyId: 'copy', name: 'Study' }] }),
    };
    render(<PodMirrorViewProvider view={fake.view}><BoardPodState /></PodMirrorViewProvider>);
    // Announced without opening anything.
    expect(screen.getByRole('status').textContent).toBe('The pod copy of “Study” needs a choice.');
    expect(icon().getAttribute('aria-label')).toBe('Deleted board: pod copy needs a choice');
    expect(openDetail().textContent).toMatch(/You deleted “Study”, but its pod copy may have changed since/);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Delete pod copy of “Study”' })); });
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
    render(<PodMirrorViewProvider view={fake.view}><BoardPodState /></PodMirrorViewProvider>);
    openDetail();
    const remove = screen.getByRole('button', { name: 'Delete pod copy of a deleted board' });
    expect(remove.getAttribute('aria-disabled')).toBe('true');
    remove.focus();
    expect(document.activeElement).toBe(remove);
    expect(document.getElementById(remove.getAttribute('aria-describedby')!)?.textContent).toContain('Waiting for a connection');
    expect(document.body.textContent).not.toContain('uuid');
    fireEvent.click(remove);
    expect(confirmDelete).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Keep pod copy/ })); });
    expect(keepPodCopy).toHaveBeenCalledWith('uuid', 'copy');
    expect(screen.getByRole('alert').textContent).toBe('ArtCraft could not update its local record. Try again.');
  });

  it('explains that a damaged pairing can leave a copy on the pod and offers no Retry', () => {
    const fake = fakeView({});
    fake.view.boards = fakeBoards({ kind: 'failed', reason: 'damaged-record' }).view;
    render(<PodMirrorViewProvider view={fake.view}><BoardPodState items={ITEMS} boardId="b1" /></PodMirrorViewProvider>);
    openDetail();
    expect(detail().textContent).toMatch(/copy may remain on your pod/);
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('gives the reason for a refused board and a pause, never success (D5)', () => {
    expect(describeBoardCopy({ kind: 'refused', reason: 'hosted-url' }, null)).toMatchObject({ tone: 'problem' });
    expect(describeBoardCopy({ kind: 'refused', reason: 'hosted-url' }, null).sentence).toMatch(/ArtCraft media address/);
    // Delta review finding 1: a copy the restore would refuse is not written and the text says why.
    const unrestorable = describeBoardCopy({ kind: 'refused', reason: 'unrestorable' }, null);
    expect(unrestorable).toMatchObject({ tone: 'problem', action: null });
    expect(unrestorable.sentence).toMatch(/stays on this computer, and any copy already on your pod is not updated/);
    expect(unrestorable.detail).toMatch(/2,000 items, 50 tags on an item and 64 levels/);
    expect(describeBoardCopy({ kind: 'waiting', attempts: 0 }, 'offline')).toMatchObject({ short: 'Saving paused', sentence: 'Waiting for a connection.', tone: 'paused', action: null });
  });

  // Mutation kept alive until now (closing review, finding 6): the copier's pause because others can
  // read the library waits for the person, so the text says what to do first and offers Retry.
  it('tells the person to make an exposed library private before Retry', () => {
    const text = describeBoardCopy({ kind: 'waiting', attempts: 0 }, 'exposed', true);
    expect(text).toMatchObject({ tone: 'problem', action: 'retry' });
    expect(text.sentence).toBe("Other people may be able to see the folder where ArtCraft saves in your pod. Change that on your pod's website, then choose Retry.");
    expect(describeBoardCopy({ kind: 'waiting', attempts: 0 }, 'exposed', false)).toMatchObject({ action: 'settings', sentence: 'Other people may be able to see the folder where ArtCraft saves in your pod.' });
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
    openDetail();
    const text = detail().textContent ?? '';
    expect(text).toMatch(/does not say who can see the folder where ArtCraft saves\./);
    expect(text).toMatch(/keeps checking/);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
    expect(boards.retried).toEqual(['b1']);
    // The asset mirror's pause: Settings has its Check again, and the line leads there.
    summary = { ...summary, recheckable: false };
    act(() => boards.set({ kind: 'waiting', attempts: 0 }));
    expect(screen.getByTestId('board-pod-action').textContent).toBe('Open Settings');
    expect(detail().textContent).toMatch(/who can see the folder where ArtCraft saves\./);
  });
});

type Taken = Awaited<ReturnType<TakePodVersion<{ boardId: string }>>>;
const REPLACED: Taken = { ok: true, outcome: 'replaced', boardId: 'b1', name: 'Colours', report: { texts: 0, links: 0, colours: 0, media: 0, fromLibrary: 0, placeholders: 0, neverSaved: 0 } };
const question = (name = 'Colours') => ({ ok: true, outcome: 'confirm', name, edits: Object.freeze({}) }) as unknown as Extract<Taken, { outcome: 'confirm' }>;

describe('"Use the pod version" on a conflict (finding 2)', () => {
  function show(take?: TakePodVersion<{ boardId: string }>) {
    const fake = fakeView({});
    const boards = fakeBoards({ kind: 'failed', reason: 'conflict' });
    fake.view.boards = boards.view;
    render(<PodMirrorViewProvider view={fake.view}><BoardPodState items={ITEMS} boardId="b1" takePodVersion={take} /></PodMirrorViewProvider>);
    openDetail();
    return boards;
  }
  const useIt = () => within(detail()).queryByRole('button', { name: USE_POD_VERSION_TEXT.action, hidden: true });
  const press = (button: HTMLElement) => act(async () => { fireEvent.click(button); });
  const asked = () => screen.getByRole('dialog', { name: USE_POD_VERSION_TEXT.title });

  it('stands next to Replace on a conflict only, and only where the app can do it', () => {
    show();
    expect(useIt()).toBeNull();
    cleanup();
    const boards = show(vi.fn());
    expect(screen.getByRole('button', { name: 'Keep this one' })).toBeTruthy();
    expect(useIt()).toBeTruthy();
    act(() => boards.set({ kind: 'failed', reason: 'forbidden' }));
    expect(useIt()).toBeNull();
  });

  it('names what is lost before anything is replaced, then says it is done and gives focus back to the line', async () => {
    const first = question('Colours');
    const take = vi.fn<TakePodVersion<{ boardId: string }>>().mockResolvedValueOnce(first);
    const boards = show(take);
    take.mockImplementationOnce(async () => {
      boards.set({ kind: 'saved' });
      return REPLACED;
    });
    await press(useIt()!);
    expect(take.mock.calls[0]!.slice(0, 2)).toEqual([{ boardId: 'b1' }, undefined]);
    expect(asked().textContent).toContain(usePodVersionConsequence('Colours'));
    expect(asked().textContent).toMatch(/on this computer.*will be lost/);
    // Working with the question does not close what it is about.
    fireEvent.pointerDown(asked());
    expect(detail()).toBeTruthy();
    await press(within(asked()).getByRole('button', { name: USE_POD_VERSION_TEXT.action }));
    expect(take.mock.calls[1]!.slice(0, 2)).toEqual([{ boardId: 'b1' }, first.edits]);
    expect(boards.retried).toEqual([]);
    expect(within(detail()).getByRole('status', { hidden: true }).textContent).toBe(USE_POD_VERSION_TEXT.done);
    await vi.waitFor(() => expect(document.activeElement).toBe(icon()));
  });

  it('asks again, and says why, when the board was edited while the question was open', async () => {
    const [first, second] = [question(), question()];
    const take = vi.fn<TakePodVersion<{ boardId: string }>>().mockResolvedValueOnce(first).mockResolvedValueOnce(second).mockResolvedValueOnce(REPLACED);
    show(take);
    await press(useIt()!);
    await press(within(asked()).getByRole('button', { name: USE_POD_VERSION_TEXT.action }));
    expect(within(asked()).getByRole('alert').textContent).toBe(USE_POD_VERSION_TEXT.again);
    await press(within(asked()).getByRole('button', { name: USE_POD_VERSION_TEXT.action }));
    expect(take.mock.calls[2]![1]).toBe(second.edits);
  });

  it('replaces at once when no edit here would be lost', async () => {
    const take = vi.fn<TakePodVersion<{ boardId: string }>>().mockResolvedValue(REPLACED);
    show(take);
    await press(useIt()!);
    expect(take).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog', { name: USE_POD_VERSION_TEXT.title })).toBeNull();
  });

  it('Cancel changes nothing and leaves both choices', async () => {
    const take = vi.fn<TakePodVersion<{ boardId: string }>>().mockResolvedValue(question());
    show(take);
    await press(useIt()!);
    await press(within(asked()).getByRole('button', { name: USE_POD_VERSION_TEXT.cancel }));
    expect(take).toHaveBeenCalledTimes(1);
    expect(take.mock.calls[0]![2].aborted).toBe(true);
    expect(useIt()).toBeTruthy();
  });

  it('says why it could not be done, where it was pressed, and keeps both choices', async () => {
    const take = vi.fn<TakePodVersion<{ boardId: string }>>().mockResolvedValueOnce({ ok: false, reason: 'gone' }).mockResolvedValueOnce(question()).mockResolvedValueOnce({ ok: false, reason: 'local' });
    show(take);
    await press(useIt()!);
    expect(within(detail()).getByRole('alert').textContent).toBe('This board is no longer on your pod. Your version is still here.');
    await press(useIt()!);
    expect(within(detail()).queryByRole('alert', { hidden: true })).toBeNull();
    await press(within(asked()).getByRole('button', { name: USE_POD_VERSION_TEXT.action }));
    expect(within(asked()).getByRole('alert').textContent).not.toBe('');
    expect(useIt()).toBeTruthy();
  });

  it('shows the name of the board as text', async () => {
    show(vi.fn<TakePodVersion<{ boardId: string }>>().mockResolvedValue(question('<img src=x onerror=alert(1)>')));
    await press(useIt()!);
    expect(asked().textContent).toContain('<img src=x');
    expect(asked().querySelector('img')).toBeNull();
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
    expect(openDetail().textContent).toMatch(/Pictures and videos on your pod: 1 of 2.*1 waiting to be saved/);
  });

  it('shows the line for a board whose only pictures are on the canvas, also when copying is not running', () => {
    const fake = fakeView({ m_9: saved('z') });
    const canvas = { nodes: { n1: node('n1', 'image', 'm_9') } };
    const { unmount } = render(
      <PodMirrorViewProvider view={fake.view}>
        <BoardPodState items={[{ id: 't', kind: 'text' }]} canvas={canvas} />
      </PodMirrorViewProvider>,
    );
    expect(openDetail().textContent).toContain('on your pod: 1 of 1');
    unmount();
    fake.view.unavailable = true;
    render(
      <PodMirrorViewProvider view={fake.view}>
        <BoardPodState items={[{ id: 't', kind: 'text' }]} canvas={canvas} />
      </PodMirrorViewProvider>,
    );
    expect(icon().getAttribute('aria-label')).toBe('Pod copying is off');
  });

  it('follows canvas nodes being added, removed or uploaded, and their mirror state', () => {
    const fake = fakeView({ m_1: saved('a') });
    const tree = (canvas: { nodes: Record<string, ReturnType<typeof node>> } | null) => (
      <PodMirrorViewProvider view={fake.view}>
        <BoardPodState items={GRID} canvas={canvas} />
      </PodMirrorViewProvider>
    );
    const shown = () => /\d+ of \d+/.exec((openDetail(), screen.getByTestId('board-pod-media')).textContent ?? '')?.[0];
    const { rerender } = render(tree(null));
    expect(shown()).toBe('1 of 1');
    rerender(tree({ nodes: { n1: node('n1', 'image', null) } }));
    expect(shown()).toBe('1 of 2');
    expect(detail().textContent).toMatch(/1 not uploaded to ArtCraft yet/);
    rerender(tree({ nodes: { n1: node('n1', 'image', 'm_2') } }));
    expect(shown()).toBe('1 of 2');
    act(() => fake.set('m_2', saved('b')));
    expect(shown()).toBe('2 of 2');
    rerender(tree({ nodes: {} }));
    expect(shown()).toBe('1 of 1');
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
    expect(openDetail().textContent).toContain('on your pod: 1 of 2');
    expect(button.querySelector('.lucide-cloud-check')).toBeNull();
    expect(detail().textContent).toMatch(/1 with a damaged record on this computer/);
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
    expect(openDetail().querySelector('[role="status"], [aria-live]')).toBeNull();
    expect(screen.getByRole('status').textContent).toBe('');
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
    const { summary, notes } = describeBoardMedia(plan);
    expect(summary).toBe('Pictures and videos on your pod: 1 of 3');
    expect(notes).toEqual(['1 not uploaded to ArtCraft yet', '1 on your pod but not in your ArtCraft library', '1 never saved to your pod']);
  });
});

describe('the choice between two versions of a board', () => {
  function show(keepBoth?: KeepBoth) {
    const fake = fakeView({});
    const boards = fakeBoards({ kind: 'failed', reason: 'conflict' });
    fake.view.boards = boards.view;
    const at = (boardId: string) => <PodMirrorViewProvider view={fake.view}><BoardPodState items={ITEMS} boardId={boardId} keepBoth={keepBoth} /></PodMirrorViewProvider>;
    const view = render(at('b1'));
    openDetail();
    return { boards, switchTo: (id: string) => view.rerender(at(id)) };
  }
  const press = (name: string) => act(async () => { fireEvent.click(within(detail()).getByRole('button', { name, hidden: true })); });

  it('is announced without opening anything', () => {
    show();
    expect(screen.getAllByRole('status').some((s) => /Two versions of this board.*Which do you want to keep/.test(s.textContent ?? ''))).toBe(true);
  });

  it('replaces nothing on one press, on Cancel, or for another board than the one asked about', async () => {
    const { boards, switchTo } = show();
    await press('Keep this one');
    expect(boards.retried).toEqual([]);
    await act(async () => { fireEvent.click(within(screen.getByRole('dialog', { name: TWO_VERSIONS_TEXT.keepHereTitle })).getByRole('button', { name: 'Cancel' })); });
    expect(boards.retried).toEqual([]);
    await press('Keep this one');
    act(() => switchTo('b2'));
    await vi.waitFor(() => expect(screen.queryByRole('dialog', { name: TWO_VERSIONS_TEXT.keepHereTitle })).toBeNull());
    expect(boards.retried).toEqual([]);
    await replacePodCopy();
    expect(boards.retried).toEqual(['b2']);
  });

  it('drops the question when the conflict ends while it is open', async () => {
    const { boards } = show();
    await press('Keep this one');
    act(() => boards.set({ kind: 'saved' }));
    await vi.waitFor(() => expect(screen.queryByRole('dialog', { name: TWO_VERSIONS_TEXT.keepHereTitle })).toBeNull());
    expect(boards.retried).toEqual([]);
  });

  it('keeps both, says where the one from this computer went, and why when it could not', async () => {
    const keepBoth = vi.fn<KeepBoth>().mockResolvedValueOnce({ ok: false, reason: 'uploading' });
    const { boards } = show(keepBoth);
    await press('Keep both');
    expect(within(detail()).getByRole('alert').textContent).toMatch(/still being uploaded/);
    keepBoth.mockImplementationOnce(async () => {
      boards.set({ kind: 'saved' });
      return { ok: true, outcome: 'replaced', boardId: 'b1', name: 'Colours', copyId: 'b9', copyName: 'Colours (from this computer)' };
    });
    await press('Keep both');
    expect(within(detail()).getByRole('status').textContent).toContain('“Colours (from this computer)”');
    expect(within(detail()).queryByRole('alert')).toBeNull();
    expect(boards.retried).toEqual([]);
    expect(document.activeElement).toBe(icon());
  });
});

describe('a saved board and what its pod holds now (finding 3)', () => {
  function show(state: 'checking' | 'current' | 'unreached' | 'local' | 'gone', paused: PauseReason | null = null) {
    const fake = fakeView({});
    const again = vi.fn();
    const saveAgain = vi.fn(async () => undefined);
    fake.view.boards = { ...fakeBoards({ kind: 'saved' }).view, saveAgain, summary: () => ({ version: 0, paused, pendingDeletes: 0, deleteConflicts: [] }) };
    render(<PodMirrorViewProvider view={fake.view}><BoardPodState items={[]} boardId="b1" check={{ state, again }} /></PodMirrorViewProvider>);
    openDetail();
    return { again, saveAgain };
  }

  it('calls it saved only when the pod was asked', () => {
    for (const state of ['checking', 'unreached', 'local', 'gone'] as const) {
      show(state);
      expect(icon().getAttribute('aria-label')).not.toMatch(/^saved/i);
      expect(icon().querySelector('.lucide-cloud-check')).toBeNull();
      cleanup();
    }
    show('current');
    expect(icon().getAttribute('aria-label')).toBe('Saved to your pod');
  });

  it('explains a local storage failure without blaming the pod', () => {
    const { again } = show('local');
    expect(detail().textContent).toMatch(/saved on this computer.*unchanged/);
    fireEvent.click(screen.getByRole('button', { name: 'Check now' }));
    expect(again).toHaveBeenCalledTimes(1);
  });

  it('offers to ask a pod that did not answer again, and Settings when signed out', () => {
    const { again } = show('unreached');
    expect(detail().textContent).toMatch(/not answering/);
    fireEvent.click(screen.getByRole('button', { name: 'Check now' }));
    expect(again).toHaveBeenCalledTimes(1);
    cleanup();
    const opened = vi.fn();
    const undo = setPodSettingsOpener(opened);
    show('unreached', 'session');
    expect(detail().textContent).toMatch(/not signed in to your pod/);
    fireEvent.click(screen.getByRole('button', { name: 'Open Settings' }));
    expect(opened).toHaveBeenCalledTimes(1);
    undo();
  });

  it('puts a board back that is gone from the pod only when the person says so', async () => {
    const { saveAgain } = show('gone');
    expect(saveAgain).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save it to my pod again' })); });
    expect(saveAgain).toHaveBeenCalledWith('b1');
  });
});
