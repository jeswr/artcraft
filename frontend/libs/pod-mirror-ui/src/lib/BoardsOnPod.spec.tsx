// AUTHORED-BY Claude Opus 5.5
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { PodBoardHandle, PodBoardList, PodBoardRow, RestoreResult } from '@storyteller/pod-mirror';
import { openPodSettings, setPodSettingsOpener } from '@storyteller/pod-session';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { USE_POD_VERSION_TEXT, usePodVersionConsequence } from './UsePodVersion.js';
import { sceneFailureText } from './scene-text.js';
import { BOARDS_ON_POD_TEXT, BoardsOnPod, type BoardRestoreView, restoredNotes, restoreFailureText } from './BoardsOnPod.js';

const handle = () => Object.freeze({}) as PodBoardHandle;
const row = (over: Partial<PodBoardRow> = {}): PodBoardRow => ({ handle: handle(), name: 'Colour studies', savedAt: new Date('2026-12-10T10:00:00Z'), media: 3, state: 'can-restore', ...over });
const listed = (rows: PodBoardRow[], counts: Partial<Extract<PodBoardList, { ok: true }>> = {}): PodBoardList => ({ ok: true, rows, notBoards: 0, pending: 0, unreadable: 0, more: 0, ...counts });
const restored: Extract<RestoreResult, { outcome: 'restored' }> = {
  ok: true, outcome: 'restored', boardId: 'local-1', name: 'Colour studies', rewrite: true,
  report: { texts: 2, links: 1, colours: 1, media: 3, fromLibrary: 1, placeholders: 1, neverSaved: 1 },
};

function viewWith(over: Partial<BoardRestoreView> = {}): BoardRestoreView & { load: ReturnType<typeof vi.fn>; restore: ReturnType<typeof vi.fn>; open: ReturnType<typeof vi.fn>; takePodVersion: ReturnType<typeof vi.fn> } {
  return {
    load: vi.fn(async () => listed([row()])),
    restore: vi.fn(async () => restored),
    takePodVersion: vi.fn(async () => ({ ...restored, outcome: 'replaced' })),
    open: vi.fn(),
    canRestore: true,
    signedOut: null,
    blocked: null,
    storageUnknown: null,
    ...over,
  } as never;
}

/** The page as the app has it: a control that opens the dialog, and the dialog. */
function Page({ view }: { view: BoardRestoreView }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>{BOARDS_ON_POD_TEXT.menu}</button>
      <BoardsOnPod view={view} open={open} onOpenChange={setOpen} />
    </>
  );
}
const opener = () => screen.getByRole('button', { name: BOARDS_ON_POD_TEXT.menu });
const press = (name: string | RegExp) =>
  act(async () => {
    fireEvent.click(screen.getByRole('button', { name }));
  });

async function openDialog(view: BoardRestoreView) {
  render(<Page view={view} />);
  opener().focus();
  await press(BOARDS_ON_POD_TEXT.menu);
  return screen.getByRole('dialog');
}
/** The notice's status region, outside the dialog. */
const notice = () => Array.from(document.querySelectorAll('[role="status"]')).find((n) => !n.closest('[role="dialog"]'))!;

const log = { error: vi.spyOn(console, 'error'), warn: vi.spyOn(console, 'warn'), log: vi.spyOn(console, 'log'), info: vi.spyOn(console, 'info') };
beforeEach(() => Object.values(log).forEach((spy) => spy.mockClear()));
afterEach(() => {
  cleanup();
  for (const spy of Object.values(log)) expect(spy).not.toHaveBeenCalled();
});

describe('a board of this computer that was changed on the pod (finding 2)', () => {
  const changed = () => row({ state: 'here', boardId: 'local-1', changed: true });
  const useIt = `${USE_POD_VERSION_TEXT.openPod}: Colour studies`;
  const question = { ok: true, outcome: 'confirm', name: 'Colour studies', edits: Object.freeze({}) };
  const asked = () => screen.getByRole('dialog', { name: USE_POD_VERSION_TEXT.title });
  const answer = (name: string) => act(async () => { fireEvent.click(within(asked()).getByRole('button', { name })); });

  it('says so, and does not present the board here as the one on the pod', async () => {
    const view = viewWith({ load: vi.fn(async () => listed([changed(), row({ name: 'Same', state: 'here', boardId: 'local-2' })])) as never });
    await openDialog(view);
    const [first, second] = screen.getAllByRole('listitem');
    expect(first!.textContent).toContain(USE_POD_VERSION_TEXT.changed);
    expect(second!.textContent).not.toContain(USE_POD_VERSION_TEXT.changed);
    expect(within(second!).getAllByRole('button')).toHaveLength(1);
    await press(`${USE_POD_VERSION_TEXT.openLocal}: Colour studies`);
    expect(view.open).toHaveBeenCalledWith('local-1');
    expect(view.takePodVersion).not.toHaveBeenCalled();
  });

  it('opens the pod version at once when no edit here would be lost', async () => {
    const changedRow = changed();
    const view = viewWith({ load: vi.fn(async () => listed([changedRow])) as never });
    await openDialog(view);
    await press(useIt);
    expect(view.takePodVersion.mock.calls.map((c) => c.slice(0, 2))).toEqual([[{ handle: changedRow.handle }, undefined]]);
    expect(view.restore).not.toHaveBeenCalled();
    expect(view.open).toHaveBeenCalledWith('local-1');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(notice().textContent).toContain('“Colour studies” is open.');
  });

  it('asks before edits here are lost; Escape and Cancel only close the question', async () => {
    const takePodVersion = vi.fn().mockResolvedValue(question);
    const view = viewWith({ load: vi.fn(async () => listed([changed()])) as never, takePodVersion });
    await openDialog(view);
    await press(useIt);
    expect(asked().textContent).toContain(usePodVersionConsequence('Colour studies'));
    await act(async () => { fireEvent.keyDown(asked(), { key: 'Escape' }); });
    await vi.waitFor(() => expect(screen.queryByRole('dialog', { name: USE_POD_VERSION_TEXT.title })).toBeNull());
    expect(screen.getByRole('dialog', { name: BOARDS_ON_POD_TEXT.heading })).toBeTruthy();
    await press(useIt);
    await answer(USE_POD_VERSION_TEXT.cancel);
    expect(view.open).not.toHaveBeenCalled();
    takePodVersion.mockResolvedValueOnce(question).mockResolvedValueOnce({ ...restored, outcome: 'replaced' });
    await vi.waitFor(() => screen.getByRole('button', { name: useIt }));
    await press(useIt);
    await answer(USE_POD_VERSION_TEXT.action);
    expect(takePodVersion.mock.lastCall![1]).toBe(question.edits);
    expect(view.open).toHaveBeenCalledWith('local-1');
  });

  it('says why it was not replaced, and offers nothing without an ArtCraft account', async () => {
    await openDialog(viewWith({ load: vi.fn(async () => listed([changed()])) as never, takePodVersion: vi.fn(async () => ({ ok: false, reason: 'invalid' })) as never }));
    await press(useIt);
    expect(document.activeElement).toBe(screen.getByRole('alert'));
    cleanup();
    await openDialog(viewWith({ load: vi.fn(async () => listed([changed()])) as never, canRestore: false }));
    expect(screen.getByRole('listitem').textContent).toContain(USE_POD_VERSION_TEXT.changed);
    expect(screen.queryByRole('button', { name: useIt })).toBeNull();
  });
});

describe('Open from my pod', () => {
  it('reads nothing until the dialog opens, then lists the boards', async () => {
    const view = viewWith();
    render(<Page view={view} />);
    expect(view.load).not.toHaveBeenCalled();
    await press(BOARDS_ON_POD_TEXT.menu);
    expect(view.load).toHaveBeenCalledTimes(1);
    const dialog = screen.getByRole('dialog');
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(dialog.querySelector('details')?.textContent).toContain(BOARDS_ON_POD_TEXT.howDetail);
    expect(screen.getByRole('list').textContent).toContain('3 pictures and videos');
    expect(screen.getByRole('button', { name: 'Open Colour studies' })).toBeTruthy();
  });

  it('moves focus to the heading, keeps Tab inside, and returns focus on Escape before board shortcuts', async () => {
    const shortcut = vi.fn();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') shortcut();
    };
    document.addEventListener('keydown', onKey);
    try {
      const dialog = await openDialog(viewWith());
      expect(document.activeElement).toBe(screen.getByRole('heading', { name: BOARDS_ON_POD_TEXT.heading }));
      const buttons = Array.from(dialog.querySelectorAll<HTMLElement>('button, summary'));
      buttons[buttons.length - 1]!.focus();
      fireEvent.keyDown(document.activeElement!, { key: 'Tab' });
      expect(dialog.contains(document.activeElement)).toBe(true);
      expect(document.activeElement).toBe(buttons[0]);
      fireEvent.keyDown(document.activeElement!, { key: 'Tab', shiftKey: true });
      expect(document.activeElement).toBe(buttons[buttons.length - 1]);
      await act(async () => {
        fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
      });
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(shortcut).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(screen.getByRole('button', { name: BOARDS_ON_POD_TEXT.menu }));
    } finally {
      document.removeEventListener('keydown', onKey);
    }
  });

  it('opens a board: it goes on screen, the dialog closes, and what differs is said once', async () => {
    const view = viewWith();
    await openDialog(view);
    await press('Open Colour studies');
    expect(view.open).toHaveBeenCalledWith('local-1');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(notice().textContent).toBe(
      '“Colour studies” is open.1 picture or video is shown from your pod. Add it to your ArtCraft library to use it in ArtCraft.1 picture or video was never saved to your pod, so only its place is left.Its links are shown as text.',
    );
    expect(document.activeElement).toBe(opener());
    // It is already open, so the notice offers nothing but to go away.
    expect(screen.queryByRole('button', { name: BOARDS_ON_POD_TEXT.openBoard })).toBeNull();
    await press(BOARDS_ON_POD_TEXT.dismiss);
    expect(notice().textContent).toBe('');
  });

  it('shows no card for a board that came back whole, but tells a screen reader', async () => {
    const whole = { ...restored, report: { texts: 1, links: 0, colours: 0, media: 2, fromLibrary: 2, placeholders: 0, neverSaved: 0 } } as RestoreResult;
    await openDialog(viewWith({ restore: vi.fn(async () => whole) }));
    await press('Open Colour studies');
    expect(notice().textContent).toBe('“Colour studies” is open.');
    expect(notice().parentElement!.className).toBe('sr-only');
    expect(screen.queryByRole('button', { name: BOARDS_ON_POD_TEXT.dismiss })).toBeNull();
  });

  describe('a restore under way when the dialog closes (review finding 4)', () => {
    function pending() {
      let settle: (result: RestoreResult) => void = () => undefined;
      const signals: AbortSignal[] = [];
      const restore = vi.fn((_: PodBoardHandle, signal?: AbortSignal) => {
        if (signal) signals.push(signal);
        return new Promise<RestoreResult>((r) => { settle = r; });
      });
      return { restore, signals, settle: (result: RestoreResult) => settle(result) };
    }
    async function startThenEscape(view: BoardRestoreView) {
      await openDialog(view);
      await press('Open Colour studies');
      await act(async () => {
        fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
      });
      expect(screen.queryByRole('dialog')).toBeNull();
    }

    it('stops it: the restore is told, and a stop before the point of no return shows nothing', async () => {
      const p = pending();
      await startThenEscape(viewWith({ restore: p.restore }));
      expect(p.signals[0]?.aborted).toBe(true);
      await act(async () => p.settle({ ok: false, reason: 'cancelled' }));
      expect(document.body.textContent).not.toMatch(/is on this computer|is open|stopped/);
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it('past the point of no return: does not take over the screen, and offers to open the board', async () => {
      const p = pending();
      const view = viewWith({ restore: p.restore });
      await startThenEscape(view);
      await act(async () => p.settle(restored));
      expect(view.open).not.toHaveBeenCalled();
      expect(notice().textContent).toContain('“Colour studies” is on this computer.');
      await press(BOARDS_ON_POD_TEXT.openBoard);
      expect(view.open).toHaveBeenCalledWith('local-1');
      expect(notice().textContent).toBe('');
    });

    it('after the page has gone: no update to the old view, and the next view says what came back', async () => {
      const p = pending();
      const view = viewWith({ restore: p.restore });
      await openDialog(view);
      await press('Open Colour studies');
      cleanup();
      expect(p.signals[0]?.aborted).toBe(true);
      await act(async () => p.settle(restored));
      render(<Page view={view} />);
      await act(async () => undefined);
      expect(document.body.textContent).toContain('“Colour studies” is on this computer.');
      await press(BOARDS_ON_POD_TEXT.dismiss);
      expect(document.body.textContent).not.toContain('is on this computer');
    });

    it('a restore that completed after its view had gone is not shown to another account (delta review 4)', async () => {
      const p = pending();
      const view = viewWith({ restore: p.restore, account: 'alice' });
      await openDialog(view);
      await press('Open Colour studies');
      cleanup();
      await act(async () => p.settle(restored));
      const other = viewWith({ account: 'bob' });
      render(<Page view={other} />);
      await act(async () => undefined);
      expect(document.body.textContent).not.toContain('is on this computer');
      expect(screen.queryByRole('button', { name: BOARDS_ON_POD_TEXT.openBoard })).toBeNull();
      // Dropped, not kept for later: Alice's next view does not show it either.
      cleanup();
      render(<Page view={viewWith({ account: 'alice' })} />);
      await act(async () => undefined);
      expect(document.body.textContent).not.toContain('is on this computer');
    });

    it('Dismiss moves focus back, and the sentences are a status (delta review 6)', async () => {
      const p = pending();
      await startThenEscape(viewWith({ restore: p.restore }));
      await act(async () => p.settle(restored));
      const status = notice();
      expect(status.textContent).toContain('“Colour studies” is on this computer.');
      expect(status.querySelector('button')).toBeNull();
      const dismiss = screen.getByRole('button', { name: BOARDS_ON_POD_TEXT.dismiss });
      dismiss.focus();
      await act(async () => {
        fireEvent.click(dismiss);
        await Promise.resolve();
      });
      expect(document.activeElement).toBe(screen.getByRole('button', { name: BOARDS_ON_POD_TEXT.menu }));
    });
  });

  it.each([
    ['gone', BOARDS_ON_POD_TEXT.restore.gone],
    ['mismatch', BOARDS_ON_POD_TEXT.restore.mismatch],
    ['no-copy-id', BOARDS_ON_POD_TEXT.restore['no-copy-id']],
    ['local', BOARDS_ON_POD_TEXT.restore.local],
  ] as const)('says why a board was not brought back (%s)', async (reason, text) => {
    await openDialog(viewWith({ restore: vi.fn(async () => ({ ok: false as const, reason })) }));
    await press('Open Colour studies');
    expect(screen.getByRole('alert').textContent).toBe(text);
  });

  it('shows each row state and the counts under the list', async () => {
    await openDialog(viewWith({
      load: vi.fn(async () => listed([
        row({ name: 'Here', state: 'here', boardId: 'b' }),
        row({ name: 'Deleted', state: 'deleting' }),
        row({ name: 'Theirs', state: 'other-account' }),
        row({ name: 'One', media: 1 }),
        row({ name: 'None', media: 0 }),
      ], { notBoards: 2, pending: 1, unreadable: 3, more: 4 })),
    }));
    const text = screen.getByRole('dialog').textContent ?? '';
    for (const sentence of [BOARDS_ON_POD_TEXT.here, BOARDS_ON_POD_TEXT.deleting, BOARDS_ON_POD_TEXT.otherAccount, '1 picture or video', 'No pictures or videos',
      '1 board is still being saved. Refresh in a minute.', '3 boards could not be read.', 'Showing the 200 most recent boards; 4 more are not shown.']) {
      expect(text).toContain(sentence);
    }
    expect(screen.getAllByRole('button', { name: /^Open (Here|One|None)/ }).map((b) => b.getAttribute('aria-label'))).toEqual(['Open Here', 'Open One', 'Open None']);
  });

  it('says when there are no boards, and why a listing failed, with Try again', async () => {
    await openDialog(viewWith({ load: vi.fn(async () => listed([])) }));
    expect(screen.getByRole('dialog').textContent).toContain(BOARDS_ON_POD_TEXT.empty);
    cleanup();
    const failing = viewWith({ load: vi.fn(async () => ({ ok: false as const, reason: 'offline' as const })) });
    await openDialog(failing);
    expect(screen.getByRole('alert').textContent).toMatch(/^Your pod is not answering\./);
    await press(BOARDS_ON_POD_TEXT.tryAgain);
    expect(failing.load).toHaveBeenCalledTimes(2);
    cleanup();
    await openDialog(viewWith({ load: vi.fn(async () => ({ ok: false as const, reason: 'code' as const })) }));
    expect(screen.getByRole('alert').textContent).toBe(BOARDS_ON_POD_TEXT.list.code);
    expect(screen.queryByRole('button', { name: BOARDS_ON_POD_TEXT.tryAgain })).toBeNull();
  });

  describe('focus, signing in again and counts (review finding 8)', () => {
    it('moves focus to the reason when a board does not open', async () => {
      await openDialog(viewWith({ restore: vi.fn(async () => ({ ok: false as const, reason: 'gone' as const })) }));
      await press('Open Colour studies');
      expect(document.activeElement).toBe(screen.getByRole('alert'));
    });

    it('keeps focus on the pressed button while the restore runs, and ignores a second press', async () => {
      let settle: (result: RestoreResult) => void = () => undefined;
      const view = viewWith({ restore: vi.fn(() => new Promise<RestoreResult>((r) => { settle = r; })) });
      await openDialog(view);
      const pressed = screen.getByRole('button', { name: 'Open Colour studies' });
      pressed.focus();
      await act(async () => {
        fireEvent.click(pressed);
      });
      expect(document.activeElement).toBe(pressed);
      expect(pressed.getAttribute('aria-disabled')).toBe('true');
      fireEvent.click(pressed);
      expect(view.restore).toHaveBeenCalledTimes(1);
      expect(pressed.textContent).toBe(BOARDS_ON_POD_TEXT.opening);
      await act(async () => settle(restored));
    });

    it('reads the list when the person signs in again while the dialog is open', async () => {
      const signedOut = viewWith({ signedOut: { signInAgain: vi.fn() } });
      const { rerender } = render(<Page view={signedOut} />);
      await press(BOARDS_ON_POD_TEXT.menu);
      expect(signedOut.load).not.toHaveBeenCalled();
      const back = viewWith();
      await act(async () => {
        rerender(<Page view={back} />);
      });
      expect(back.load).toHaveBeenCalledTimes(1);
      expect(screen.getByRole('button', { name: 'Open Colour studies' })).toBeTruthy();
    });

    it('says only what differs from the saved board, with counts in the singular and plural', () => {
      const notes = (report: Partial<typeof restored.report>) =>
        restoredNotes({ ...restored, report: { texts: 0, links: 0, colours: 0, media: 0, fromLibrary: 0, placeholders: 0, neverSaved: 0, ...report } });
      expect(notes({ texts: 3, colours: 2, media: 4, fromLibrary: 4 })).toEqual([]);
      expect(notes({ placeholders: 2, neverSaved: 3 })).toEqual([
        '2 pictures and videos are shown from your pod. Add them to your ArtCraft library to use them in ArtCraft.',
        '3 pictures and videos were never saved to your pod, so only their places are left.',
      ]);
    });

    it('reads the list counts of one in the singular', async () => {
      await openDialog(viewWith({ load: vi.fn(async () => listed([row()], { notBoards: 1, pending: 1, unreadable: 1, more: 1 })) }));
      const text = screen.getByRole('dialog').textContent ?? '';
      for (const sentence of ['1 board is still being saved', '1 board could not be read.', '1 more is not shown.']) {
        expect(text).toContain(sentence);
      }
    });
  });

  it('shows a loading status while the list is read', async () => {
    let resolve: (list: PodBoardList) => void = () => undefined;
    await openDialog(viewWith({ load: vi.fn(() => new Promise<PodBoardList>((r) => { resolve = r; })) }));
    // In the dialog: the notice beside the button keeps its own, empty, status region mounted.
    expect(within(screen.getByRole('dialog')).getByRole('status').textContent).toBe(BOARDS_ON_POD_TEXT.loading);
    await act(async () => resolve(listed([])));
    expect(within(screen.getByRole('dialog')).queryByRole('status')).toBeNull();
  });

  it('renders a pod name with markup as text', async () => {
    await openDialog(viewWith({ load: vi.fn(async () => listed([row({ name: '<img src=x onerror=alert(1)>' })])) }));
    expect(screen.getByRole('dialog').querySelector('img')).toBeNull();
    expect(screen.getByRole('list').textContent).toContain('<img src=x onerror=alert(1)>');
  });

  it('shows a pod name without controls that could reorder the dialog’s own words', async () => {
    const spoof = '\u202Egnp.tac\u202C “x” is back on this computer.\u0007';
    await openDialog(viewWith({
      load: vi.fn(async () => listed([row({ name: spoof })])),
      restore: vi.fn(async () => ({ ...restored, name: spoof })),
    }));
    const button = screen.getByRole('button', { name: /^Open gnp/ });
    expect(button.getAttribute('aria-label')).toBe('Open gnp.tac “x” is back on this computer.');
    await act(async () => {
      fireEvent.click(button);
    });
    const text = notice().textContent ?? '';
    expect(text).not.toMatch(/[\u0000-\u001F\u202A-\u202E\u2066-\u2069]/);
    expect(text).toContain('gnp.tac');
  });

  it('signed out: says so, reads nothing, and signs in again only on a click', async () => {
    const signInAgain = vi.fn();
    const view = viewWith({ signedOut: { signInAgain } });
    await openDialog(view);
    expect(view.load).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog').textContent).toContain(BOARDS_ON_POD_TEXT.notConnected);
    expect(signInAgain).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: BOARDS_ON_POD_TEXT.signIn }));
    expect(signInAgain).toHaveBeenCalledTimes(1);
  });

  // Webview round 11, R11-2: at launch with the provider unreachable the session is only not
  // connected and supplies no sentence; the dialog must not say it ended.
  it('says only that ArtCraft is not connected when the session did not end and gives no reason', async () => {
    await openDialog(viewWith({ signedOut: { signInAgain: vi.fn() } }));
    const text = screen.getByRole('dialog').textContent ?? '';
    expect(text).toContain(BOARDS_ON_POD_TEXT.notConnected);
    expect(text).not.toMatch(/session|ended/);
    expect(screen.getByRole('button', { name: BOARDS_ON_POD_TEXT.signIn })).toBeTruthy();
  });

  it('does not say the session has ended when the session says why it is not connected (C8)', async () => {
    const problem = 'ArtCraft could not restore your previous sign-in.';
    await openDialog(viewWith({ signedOut: { signInAgain: vi.fn(), problem } }));
    const text = screen.getByRole('dialog').textContent ?? '';
    expect(text).toContain(`${problem} ${BOARDS_ON_POD_TEXT.notConnected}`);
    expect(text).not.toMatch(/session|ended/);
    expect(screen.getByRole('button', { name: BOARDS_ON_POD_TEXT.signIn })).toBeTruthy();
  });

  it('without an ArtCraft account lists the boards but offers no Open', async () => {
    await openDialog(viewWith({ canRestore: false }));
    expect(screen.getByRole('dialog').textContent).toContain(BOARDS_ON_POD_TEXT.noAccount);
    expect(screen.queryByRole('button', { name: /^Open C/ })).toBeNull();
  });

  it('shows the gallery sentence for an address that is not allowed yet', async () => {
    await openDialog(viewWith({ blocked: 'ArtCraft may not contact pod.example yet.' }));
    expect(screen.getAllByRole('alert').some((a) => a.textContent === 'ArtCraft may not contact pod.example yet.')).toBe(true);
  });
});

describe('what leads to Settings', () => {
  // The dialog stayed open underneath, and kept Tab and the first Escape from Settings.
  it.each([
    ['an address that is not allowed yet', { blocked: 'ArtCraft may not contact pod.example yet.' }, BOARDS_ON_POD_TEXT.openSettings],
    ['storage that is not known', { storageUnknown: 'ArtCraft cannot find your storage.' }, BOARDS_ON_POD_TEXT.openSettings],
    ['an address that may be wrong', { signedOut: { signInAgain: vi.fn(), anotherAddress: () => openPodSettings() } }, BOARDS_ON_POD_TEXT.anotherAddress],
  ])('closes first and leaves the keyboard to it: %s', async (_, over: Partial<BoardRestoreView>, button) => {
    const opened = vi.fn();
    const stop = setPodSettingsOpener(opened);
    await openDialog(viewWith(over));
    await press(button);
    stop();
    expect(opened).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).toBeNull();
    for (const key of ['Tab', 'Escape']) expect(fireEvent.keyDown(document.body, { key })).toBe(true);
  });

  it('offers no other address where the pod was connected before', async () => {
    await openDialog(viewWith({ signedOut: { signInAgain: vi.fn(), anotherAddress: null } }));
    expect(screen.queryByRole('button', { name: BOARDS_ON_POD_TEXT.anotherAddress })).toBeNull();
  });
});

describe('a pod that gives no answer', () => {
  afterEach(() => vi.restoreAllMocks());
  it('is blamed on the connection only when this computer is offline', () => {
    expect(restoreFailureText('offline')).not.toMatch(/connection|offline/i);
    expect(sceneFailureText('offline')).not.toMatch(/connection|offline/i);
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    expect(restoreFailureText('offline')).toMatch(/you are offline/i);
    expect(sceneFailureText('offline')).toMatch(/you are offline/i);
  });
});

describe('without a pod (finding 8)', () => {
  it('says what opens here and leads to connecting one, reading nothing', async () => {
    const connect = vi.fn();
    const view = viewWith({ notConnected: { connect } });
    const dialog = await openDialog(view);
    expect(dialog.textContent).toContain(BOARDS_ON_POD_TEXT.connect.text);
    expect(screen.queryByRole('button', { name: BOARDS_ON_POD_TEXT.refresh })).toBeNull();
    await press(BOARDS_ON_POD_TEXT.connect.action);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(view.load).not.toHaveBeenCalled();
  });

  // It said "Sign in", which did nothing while a sign-in was already part-way.
  it('shows the step a sign-in is at, with its own button, and keeps the keyboard in the dialog', async () => {
    const pressed = vi.fn();
    const view = viewWith({ notConnected: { status: 'Your account signs in at idp.example.', action: { label: 'Sign in at idp.example', press: pressed } } });
    const at = (v: BoardRestoreView) => <BoardsOnPod view={v} open onOpenChange={() => undefined} />;
    const page = render(at(view));
    const status = screen.getByText('Your account signs in at idp.example.');
    expect(status.getAttribute('role')).toBe('status');
    expect(screen.queryByRole('button', { name: BOARDS_ON_POD_TEXT.connect.action })).toBeNull();
    await press('Sign in at idp.example');
    expect(pressed).toHaveBeenCalledTimes(1);
    await act(async () => page.rerender(at({ ...view, notConnected: { status: 'Finish in your browser.', action: null } })));
    expect(document.activeElement).toBe(status);
    expect(status.textContent).toBe('Finish in your browser.');
    expect(screen.queryByRole('button', { name: /Sign in/ })).toBeNull();
    expect(view.load).not.toHaveBeenCalled();
  });

  it('closes before a step that opens Settings', async () => {
    const pressed = vi.fn();
    await openDialog(viewWith({ notConnected: { status: 'Needs your permission.', action: { label: 'Open Settings', press: pressed, leaves: true } } }));
    await press('Open Settings');
    expect(pressed).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('lists the boards by itself once the pod has connected', async () => {
    const view = viewWith({ notConnected: 'connecting' });
    const at = (v: BoardRestoreView) => <BoardsOnPod view={v} open onOpenChange={() => undefined} />;
    const page = render(at(view));
    expect(screen.getByRole('dialog').textContent).toContain(BOARDS_ON_POD_TEXT.connect.waiting);
    expect(screen.queryByRole('button', { name: BOARDS_ON_POD_TEXT.connect.action })).toBeNull();
    await act(async () => page.rerender(at({ ...view, notConnected: null })));
    expect(screen.getByText('Colour studies')).toBeTruthy();
  });
});

describe('the pictures of an opened board that are only on the pod (finding 22)', () => {
  const add = BOARDS_ON_POD_TEXT.addToLibrary;
  it('can be added from the notice, for the board it is about', async () => {
    const addToLibrary = vi.fn();
    await openDialog(viewWith({ addToLibrary }));
    await press('Open Colour studies');
    await press(add);
    expect(addToLibrary).toHaveBeenCalledWith('local-1');
    expect(screen.queryByRole('button', { name: add })).toBeNull();
  });

  it('offers it only where it can be done and there is something to add', async () => {
    await openDialog(viewWith());
    await press('Open Colour studies');
    expect(screen.queryByRole('button', { name: add })).toBeNull();
    cleanup();
    await openDialog(viewWith({ addToLibrary: vi.fn(), restore: vi.fn(async () => ({ ...restored, report: { ...restored.report, placeholders: 0 } })) as never }));
    await press('Open Colour studies');
    expect(screen.getByRole('button', { name: BOARDS_ON_POD_TEXT.dismiss })).toBeTruthy();
    expect(screen.queryByRole('button', { name: add })).toBeNull();
  });
});
