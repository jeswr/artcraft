// AUTHORED-BY Claude Opus 5.5
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { PodBoardHandle, PodBoardList, PodBoardRow, RestoreResult } from '@storyteller/pod-mirror';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BOARDS_ON_POD_TEXT, BoardsOnPod, type BoardRestoreView, restoredText } from './BoardsOnPod.js';

const handle = () => Object.freeze({}) as PodBoardHandle;
const row = (over: Partial<PodBoardRow> = {}): PodBoardRow => ({ handle: handle(), name: 'Colour studies', savedAt: new Date('2026-12-10T10:00:00Z'), media: 3, state: 'can-restore', ...over });
const listed = (rows: PodBoardRow[], counts: Partial<Extract<PodBoardList, { ok: true }>> = {}): PodBoardList => ({ ok: true, rows, notBoards: 0, pending: 0, unreadable: 0, more: 0, ...counts });
const restored: RestoreResult = {
  ok: true, outcome: 'restored', boardId: 'local-1', name: 'Colour studies', rewrite: true,
  report: { texts: 2, links: 1, colours: 1, media: 3, fromLibrary: 1, placeholders: 1, neverSaved: 1 },
};

function viewWith(over: Partial<BoardRestoreView> = {}): BoardRestoreView & { load: ReturnType<typeof vi.fn>; restore: ReturnType<typeof vi.fn>; open: ReturnType<typeof vi.fn> } {
  return {
    load: vi.fn(async () => listed([row()])),
    restore: vi.fn(async () => restored),
    open: vi.fn(),
    canRestore: true,
    signedOut: null,
    blocked: null,
    storageUnknown: null,
    ...over,
  } as never;
}

async function openDialog(view: BoardRestoreView) {
  render(<BoardsOnPod view={view} />);
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: BOARDS_ON_POD_TEXT.button }));
  });
  return screen.getByRole('dialog');
}

const log = { error: vi.spyOn(console, 'error'), warn: vi.spyOn(console, 'warn'), log: vi.spyOn(console, 'log'), info: vi.spyOn(console, 'info') };
beforeEach(() => Object.values(log).forEach((spy) => spy.mockClear()));
afterEach(() => {
  cleanup();
  for (const spy of Object.values(log)) expect(spy).not.toHaveBeenCalled();
});

describe('Boards on my pod', () => {
  it('reads nothing until the dialog opens, then lists the boards', async () => {
    const view = viewWith();
    render(<BoardsOnPod view={view} />);
    expect(view.load).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: BOARDS_ON_POD_TEXT.button }));
    });
    expect(view.load).toHaveBeenCalledTimes(1);
    const dialog = screen.getByRole('dialog');
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(dialog.textContent).toContain(BOARDS_ON_POD_TEXT.intro);
    expect(screen.getByRole('list').textContent).toContain('3 pictures and videos on your pod');
    expect(screen.getByRole('button', { name: 'Bring back Colour studies' })).toBeTruthy();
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
      const buttons = Array.from(dialog.querySelectorAll('button'));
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
      expect(document.activeElement).toBe(screen.getByRole('button', { name: BOARDS_ON_POD_TEXT.button }));
    } finally {
      document.removeEventListener('keydown', onKey);
    }
  });

  it('brings a board back and announces what came back, once, until the dialog closes', async () => {
    const view = viewWith();
    await openDialog(view);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Bring back Colour studies' }));
    });
    const live = document.querySelector('[aria-live="polite"]')!;
    expect(live.textContent).toContain('“Colour studies” is back on this computer.');
    expect(live.textContent).toContain(BOARDS_ON_POD_TEXT.localOnly);
    expect(live.textContent).toContain('2 text notes, 1 link and 1 colour came back.');
    expect(live.textContent).toContain('1 of 3 pictures and videos came back from your ArtCraft library.');
    expect(live.textContent).toContain('1 picture or video is on your pod but not in your ArtCraft library on this computer.');
    expect(live.textContent).toContain('1 picture or video was never saved to your pod.');
    expect(live.textContent).toContain(BOARDS_ON_POD_TEXT.linksInert);
    expect(live.textContent).toContain(BOARDS_ON_POD_TEXT.rewrite);
    expect(live.textContent?.match(/is back on this computer/g)).toHaveLength(1);
    expect(screen.getByRole('list').textContent).toContain(BOARDS_ON_POD_TEXT.here);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: BOARDS_ON_POD_TEXT.openBoard }));
    });
    expect(view.open).toHaveBeenCalledWith('local-1');
    expect(screen.queryByRole('dialog')).toBeNull();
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
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Bring back Colour studies' }));
      });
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
      expect(document.body.textContent).not.toMatch(/is back on this computer|stopped/);
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it('past the point of no return: says what came back beside the button, and again when the dialog reopens', async () => {
      const p = pending();
      const view = viewWith({ restore: p.restore });
      await startThenEscape(view);
      await act(async () => p.settle(restored));
      const live = Array.from(document.querySelectorAll('[aria-live="polite"]')).find((n) => !n.closest('[role="dialog"]'))!;
      expect(live.textContent).toContain('“Colour studies” is back on this computer.');
      expect(live.textContent).toContain(BOARDS_ON_POD_TEXT.localOnly);
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: BOARDS_ON_POD_TEXT.button }));
      });
      expect(screen.getByRole('dialog').textContent).toContain('“Colour studies” is back on this computer.');
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: BOARDS_ON_POD_TEXT.openBoard }));
      });
      expect(view.open).toHaveBeenCalledWith('local-1');
      expect(document.body.textContent).not.toContain('is back on this computer');
    });

    it('after the page has gone: no update to the old view, and the next view says what came back', async () => {
      const p = pending();
      const view = viewWith({ restore: p.restore });
      await openDialog(view);
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Bring back Colour studies' }));
      });
      cleanup();
      expect(p.signals[0]?.aborted).toBe(true);
      await act(async () => p.settle(restored));
      render(<BoardsOnPod view={view} />);
      await act(async () => undefined);
      expect(document.body.textContent).toContain('“Colour studies” is back on this computer.');
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: BOARDS_ON_POD_TEXT.dismiss }));
      });
      expect(document.body.textContent).not.toContain('is back on this computer');
    });

    it('a restore that completed after its view had gone is not shown to another account (delta review 4)', async () => {
      const p = pending();
      const view = viewWith({ restore: p.restore, account: 'alice' });
      await openDialog(view);
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Bring back Colour studies' }));
      });
      cleanup();
      await act(async () => p.settle(restored));
      const other = viewWith({ account: 'bob' });
      render(<BoardsOnPod view={other} />);
      await act(async () => undefined);
      expect(document.body.textContent).not.toContain('is back on this computer');
      expect(screen.queryByRole('button', { name: BOARDS_ON_POD_TEXT.openBoard })).toBeNull();
      // Dropped, not kept for later: Alice's next view does not show it either.
      cleanup();
      render(<BoardsOnPod view={viewWith({ account: 'alice' })} />);
      await act(async () => undefined);
      expect(document.body.textContent).not.toContain('is back on this computer');
    });

    it('Dismiss moves focus to the Boards on my pod button, and the sentences are a status (delta review 6)', async () => {
      const p = pending();
      await startThenEscape(viewWith({ restore: p.restore }));
      await act(async () => p.settle(restored));
      const status = Array.from(document.querySelectorAll('[role="status"]')).find((n) => !n.closest('[role="dialog"]'))!;
      expect(status.textContent).toContain('“Colour studies” is back on this computer.');
      expect(status.querySelector('button')).toBeNull();
      const dismiss = screen.getByRole('button', { name: BOARDS_ON_POD_TEXT.dismiss });
      dismiss.focus();
      await act(async () => {
        fireEvent.click(dismiss);
        await Promise.resolve();
      });
      expect(document.activeElement).toBe(screen.getByRole('button', { name: BOARDS_ON_POD_TEXT.button }));
    });
  });

  it.each([
    ['gone', BOARDS_ON_POD_TEXT.restore.gone],
    ['mismatch', BOARDS_ON_POD_TEXT.restore.mismatch],
    ['no-copy-id', BOARDS_ON_POD_TEXT.restore['no-copy-id']],
    ['local', BOARDS_ON_POD_TEXT.restore.local],
  ] as const)('says why a board was not brought back (%s)', async (reason, text) => {
    await openDialog(viewWith({ restore: vi.fn(async () => ({ ok: false as const, reason })) }));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Bring back Colour studies' }));
    });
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
    for (const sentence of [BOARDS_ON_POD_TEXT.here, BOARDS_ON_POD_TEXT.deleting, BOARDS_ON_POD_TEXT.otherAccount, '1 picture or video on your pod', 'No pictures or videos',
      '2 other documents in the same folder are not ArtCraft mood boards and are not shown.', '1 board is still being saved to your pod. Refresh in a minute.',
      '3 boards on your pod could not be read.', 'Showing the 200 most recently saved boards; 4 more are not shown.']) {
      expect(text).toContain(sentence);
    }
    expect(screen.getByRole('button', { name: 'Open Here' })).toBeTruthy();
  });

  it('says when there are no boards, and why a listing failed, with Try again', async () => {
    await openDialog(viewWith({ load: vi.fn(async () => listed([])) }));
    expect(screen.getByRole('dialog').textContent).toContain(BOARDS_ON_POD_TEXT.empty);
    cleanup();
    const failing = viewWith({ load: vi.fn(async () => ({ ok: false as const, reason: 'offline' as const })) });
    await openDialog(failing);
    expect(screen.getByRole('alert').textContent).toBe(BOARDS_ON_POD_TEXT.list.offline);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: BOARDS_ON_POD_TEXT.tryAgain }));
    });
    expect(failing.load).toHaveBeenCalledTimes(2);
    cleanup();
    await openDialog(viewWith({ load: vi.fn(async () => ({ ok: false as const, reason: 'code' as const })) }));
    expect(screen.getByRole('alert').textContent).toBe(BOARDS_ON_POD_TEXT.list.code);
    expect(screen.queryByRole('button', { name: BOARDS_ON_POD_TEXT.tryAgain })).toBeNull();
  });

  describe('focus, signing in again and counts (review finding 8)', () => {
    it('moves focus to "Open board" when a board comes back, and to the reason when it does not', async () => {
      await openDialog(viewWith());
      const pressed = screen.getByRole('button', { name: 'Bring back Colour studies' });
      pressed.focus();
      await act(async () => {
        fireEvent.click(pressed);
      });
      expect(document.activeElement).toBe(screen.getByRole('button', { name: BOARDS_ON_POD_TEXT.openBoard }));
      cleanup();
      await openDialog(viewWith({ restore: vi.fn(async () => ({ ok: false as const, reason: 'gone' as const })) }));
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Bring back Colour studies' }));
      });
      expect(document.activeElement).toBe(screen.getByRole('alert'));
    });

    it('keeps focus on the pressed button while the restore runs, and ignores a second press', async () => {
      let settle: (result: RestoreResult) => void = () => undefined;
      const view = viewWith({ restore: vi.fn(() => new Promise<RestoreResult>((r) => { settle = r; })) });
      await openDialog(view);
      const pressed = screen.getByRole('button', { name: 'Bring back Colour studies' });
      pressed.focus();
      await act(async () => {
        fireEvent.click(pressed);
      });
      expect(document.activeElement).toBe(pressed);
      expect(pressed.getAttribute('aria-disabled')).toBe('true');
      fireEvent.click(pressed);
      expect(view.restore).toHaveBeenCalledTimes(1);
      await act(async () => settle(restored));
      expect(document.activeElement).toBe(screen.getByRole('button', { name: BOARDS_ON_POD_TEXT.openBoard }));
    });

    it('reads the list when the person signs in again while the dialog is open', async () => {
      const signedOut = viewWith({ signedOut: { signInAgain: vi.fn() } });
      const { rerender } = render(<BoardsOnPod view={signedOut} />);
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: BOARDS_ON_POD_TEXT.button }));
      });
      expect(signedOut.load).not.toHaveBeenCalled();
      const back = viewWith();
      await act(async () => {
        rerender(<BoardsOnPod view={back} />);
      });
      expect(back.load).toHaveBeenCalledTimes(1);
      expect(screen.getByRole('button', { name: 'Bring back Colour studies' })).toBeTruthy();
    });

    it('reads counts of one in the singular and leaves out zero counts', () => {
      const lines = restoredText({ ...restored, rewrite: false, report: { texts: 1, links: 0, colours: 0, media: 1, fromLibrary: 0, placeholders: 1, neverSaved: 0 } }).join(' ');
      expect(lines).toContain('1 text note came back.');
      expect(lines).toContain('1 picture or video is on your pod but not in your ArtCraft library on this computer. It is shown as a grey placeholder');
      expect(lines).not.toMatch(/\b0 |1 text notes|1 are|1 were/);
      const one = restoredText({ ...restored, rewrite: false, report: { texts: 0, links: 1, colours: 2, media: 1, fromLibrary: 1, placeholders: 0, neverSaved: 0 } }).join(' ');
      expect(one).toContain('1 link and 2 colours came back.');
      expect(one).toContain('Its picture or video came back from your ArtCraft library.');
    });

    it('says nothing about kinds a board did not have (delta review 8)', () => {
      const none = restoredText({ ...restored, rewrite: false, report: { texts: 0, links: 0, colours: 0, media: 0, fromLibrary: 0, placeholders: 0, neverSaved: 0 } });
      expect(none).toEqual(['“Colour studies” is back on this computer.', BOARDS_ON_POD_TEXT.localOnly]);
      const some = restoredText({ ...restored, rewrite: false, report: { texts: 0, links: 0, colours: 3, media: 0, fromLibrary: 0, placeholders: 0, neverSaved: 0 } });
      expect(some).toContain('3 colours came back.');
      expect(some.slice(2)).toEqual(['3 colours came back.']);
    });

    it('reads the list counts of one in the singular', async () => {
      await openDialog(viewWith({ load: vi.fn(async () => listed([row()], { notBoards: 1, pending: 1, unreadable: 1, more: 1 })) }));
      const text = screen.getByRole('dialog').textContent ?? '';
      for (const sentence of ['1 other document in the same folder is not an ArtCraft mood board and is not shown.', '1 board is still being saved',
        '1 board on your pod could not be read.', '1 more is not shown.']) {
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
    const button = screen.getByRole('button', { name: /^Bring back / });
    expect(button.getAttribute('aria-label')).toBe('Bring back gnp.tac “x” is back on this computer.');
    await act(async () => {
      fireEvent.click(button);
    });
    const text = screen.getByRole('dialog').textContent ?? '';
    expect(text).not.toMatch(/[\u0000-\u001F\u202A-\u202E\u2066-\u2069]/);
    expect(text).toContain('gnp.tac');
  });

  it('signed out: says so, reads nothing, and signs in again only on a click', async () => {
    const signInAgain = vi.fn();
    const view = viewWith({ signedOut: { signInAgain, ended: true } });
    await openDialog(view);
    expect(view.load).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog').textContent).toContain(BOARDS_ON_POD_TEXT.signedOut);
    expect(signInAgain).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: BOARDS_ON_POD_TEXT.signInAgain }));
    expect(signInAgain).toHaveBeenCalledTimes(1);
  });

  // Webview round 11, R11-2: at launch with the provider unreachable the session is only not
  // connected and supplies no sentence; the dialog must not say it ended.
  it('says only that ArtCraft is not connected when the session did not end and gives no reason', async () => {
    await openDialog(viewWith({ signedOut: { signInAgain: vi.fn() } }));
    const text = screen.getByRole('dialog').textContent ?? '';
    expect(text).toContain(BOARDS_ON_POD_TEXT.notConnected);
    expect(text).not.toContain(BOARDS_ON_POD_TEXT.signedOut);
    expect(screen.getByRole('button', { name: BOARDS_ON_POD_TEXT.signInAgain })).toBeTruthy();
  });

  it('does not say the session has ended when the session says why it is not connected (C8)', async () => {
    const problem = 'ArtCraft could not restore your previous sign-in.';
    await openDialog(viewWith({ signedOut: { signInAgain: vi.fn(), problem } }));
    const text = screen.getByRole('dialog').textContent ?? '';
    expect(text).toContain(`${BOARDS_ON_POD_TEXT.notConnected} ${problem}`);
    expect(text).not.toContain(BOARDS_ON_POD_TEXT.signedOut);
    expect(screen.getByRole('button', { name: BOARDS_ON_POD_TEXT.signInAgain })).toBeTruthy();
  });

  it('without an ArtCraft account lists the boards but offers no Bring back', async () => {
    await openDialog(viewWith({ canRestore: false }));
    expect(screen.getByRole('dialog').textContent).toContain(BOARDS_ON_POD_TEXT.noAccount);
    expect(screen.queryByRole('button', { name: /Bring back/ })).toBeNull();
  });

  it('shows the gallery sentence for an address that is not allowed yet', async () => {
    await openDialog(viewWith({ blocked: 'ArtCraft may not contact pod.example yet.' }));
    expect(screen.getAllByRole('alert').some((a) => a.textContent === 'ArtCraft may not contact pod.example yet.')).toBe(true);
  });
});
