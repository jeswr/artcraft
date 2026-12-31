// AUTHORED-BY Claude Opus 5.6
import type { SceneMirrorSummary } from '@storyteller/pod-mirror';
import { Modal } from '@storyteller/ui-modal';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { SCENE_VERSIONS_TEXT, sceneSavedNotice } from './scene-text.js';
import { ScenePodStatus } from './ScenePodStatus.js';

afterEach(cleanup);

const SUMMARY: SceneMirrorSummary = { version: 1, paused: null, recheckable: false, saved: 0, waiting: 0, older: 0, problems: [] };
function show(over: Partial<SceneMirrorSummary>) {
  const summary = { ...SUMMARY, ...over };
  const scenes = { summary: () => summary, subscribe: () => () => undefined, retry: vi.fn(), recheck: vi.fn() };
  return { scenes, ...render(<ScenePodStatus scenes={scenes} />) };
}

it('says nothing while there are no scenes', () => {
  expect(show({}).container.textContent).toBe('');
});

it('says how many scenes are on the pod and how many wait', () => {
  expect(show({ saved: 3, waiting: 1 }).container.textContent).toMatch(/1 3D scene is waiting.*3 3D scenes saved to your pod/);
});

it('names the scenes that only copying the library brings', () => {
  expect(show({ older: 2 }).container.textContent).toMatch(/2 3D scenes from before you connected are not on your pod/);
});

it('changes nothing about two versions of a scene until its question is answered', () => {
  const { scenes } = show({ problems: [{ token: 'm_1', name: 'Harbour', reason: 'conflict' }, { token: 'm_2', name: 'Big', reason: 'too-large' }, { token: 'm_3', name: 'Refused', reason: 'forbidden' }] });
  // A retry changes nothing for a scene that is too large.
  expect(screen.getAllByRole('button').map((button) => button.getAttribute('aria-label'))).toEqual(['Keep both: Harbour', `${SCENE_VERSIONS_TEXT.replace}: Harbour`, `${SCENE_VERSIONS_TEXT.leave}: Harbour`, 'Retry: Refused']);
  fireEvent.click(screen.getByRole('button', { name: 'Retry: Refused' }));
  expect(scenes.retry).toHaveBeenLastCalledWith('m_3', 'retry');
  scenes.retry.mockClear();
  for (const [button, title, action] of [
    [SCENE_VERSIONS_TEXT.replace, SCENE_VERSIONS_TEXT.title, 'replace'],
    [SCENE_VERSIONS_TEXT.leave, SCENE_VERSIONS_TEXT.leaveTitle, 'leave'],
  ] as const) {
    const press = () => fireEvent.click(screen.getByRole('button', { name: `${button}: Harbour`, hidden: true }));
    press();
    fireEvent.click(within(screen.getByRole('dialog', { name: title })).getByRole('button', { name: 'Cancel' }));
    expect(scenes.retry).not.toHaveBeenCalled();
    press();
    fireEvent.click(within(screen.getByRole('dialog', { name: title })).getByRole('button', { name: button }));
    expect(scenes.retry.mock.calls).toEqual([['m_1', action]]);
    scenes.retry.mockClear();
  }
});

it('offers a separate scene without asking to replace the pod version or another kind of document', () => {
  const { scenes } = show({ problems: [
    { token: 'm_1', name: 'Harbour', reason: 'conflict' },
    { token: 'm_2', name: 'Studio', reason: 'conflict', cannotReplace: true },
  ] });
  expect(screen.queryByRole('button', { name: `${SCENE_VERSIONS_TEXT.replace}: Studio` })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Keep both: Harbour' }));
  expect(scenes.retry.mock.calls).toEqual([['m_1', 'both']]);
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('keeps keyboard focus on the result when Keep both removes its button', () => {
  let summary: SceneMirrorSummary = { ...SUMMARY, problems: [{ token: 'm_1', name: 'Harbour', reason: 'conflict' }] };
  const scenes = { summary: () => summary, subscribe: () => () => undefined, retry: vi.fn(), recheck: vi.fn() };
  const panel = render(<ScenePodStatus scenes={scenes} />);
  const button = screen.getByRole('button', { name: 'Keep both: Harbour' });
  button.focus();
  fireEvent.click(button);
  summary = { ...SUMMARY, version: 2, waiting: 1 };
  panel.rerender(<ScenePodStatus scenes={scenes} />);
  expect(document.activeElement).toBe(screen.getByRole('status'));
  summary = { ...SUMMARY, version: 3, saved: 1 };
  panel.rerender(<ScenePodStatus scenes={scenes} />);
  expect(document.activeElement?.textContent).toMatch(/saved to your pod/);
});

it.each([
  ['pod-full', 'Retry: Harbour'],
  ['conflict', 'Keep both: Harbour'],
] as const)('returns focus to the next choice after Keep both ends with %s', async (reason, next) => {
  const user = userEvent.setup();
  const problem = { token: 'm_1', name: 'Harbour', reason: 'conflict' as const };
  let summary: SceneMirrorSummary = { ...SUMMARY, problems: [problem] };
  const scenes = { summary: () => summary, subscribe: () => () => undefined, retry: vi.fn(), recheck: vi.fn() };
  const panel = render(<ScenePodStatus scenes={scenes} />);
  screen.getByRole('button', { name: 'Keep both: Harbour' }).focus();
  await user.keyboard('{Enter}');
  expect(scenes.retry).toHaveBeenCalledWith('m_1', 'both');
  summary = { ...SUMMARY, version: 2, waiting: 1 };
  panel.rerender(<ScenePodStatus scenes={scenes} />);
  expect(document.activeElement).toBe(screen.getByRole('status'));
  summary = { ...SUMMARY, version: 3, problems: [{ ...problem, reason }] };
  panel.rerender(<ScenePodStatus scenes={scenes} />);
  expect(document.activeElement).toBe(screen.getByRole('button', { name: next }));
});

it('withdraws an old replacement question when a newer conflict has the same scene name', async () => {
  const problem = { token: 'm_1', name: 'Harbour', reason: 'conflict' as const };
  let summary = { ...SUMMARY, problems: [problem] };
  const scenes = { summary: () => summary, subscribe: () => () => undefined, retry: vi.fn(), recheck: vi.fn() };
  const panel = render(<ScenePodStatus scenes={scenes} />);
  fireEvent.click(screen.getByRole('button', { name: `${SCENE_VERSIONS_TEXT.replace}: Harbour` }));
  summary = { ...summary, version: 2, saved: 1 };
  panel.rerender(<ScenePodStatus scenes={scenes} />);
  expect(screen.getByRole('dialog')).toBeTruthy();
  summary = { ...summary, version: 3, problems: [{ ...problem }] };
  panel.rerender(<ScenePodStatus scenes={scenes} />);
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(scenes.retry).not.toHaveBeenCalled();
});

it('names the exact copy that a replacement would remove', () => {
  const problem = { token: 'm_1', name: 'Harbour', reason: 'conflict' as const, podName: 'Harbour (from ArtCraft)' };
  show({ problems: [problem] });
  expect(screen.getByRole('listitem').textContent).toContain(problem.podName);
  fireEvent.click(screen.getByRole('button', { name: `${SCENE_VERSIONS_TEXT.replace}: Harbour` }));
  expect(screen.getByRole('dialog').textContent).toContain(problem.podName);
});

it('offers to check again only for a pause of its own', () => {
  const { scenes } = show({ paused: 'exposed', recheckable: true, waiting: 1 });
  expect(screen.getByTestId('pod-scene-status').textContent).toMatch(/Other people may be able to see/);
  fireEvent.click(screen.getByRole('button', { name: /Check again/ }));
  expect(scenes.recheck).toHaveBeenCalled();
  cleanup();
  show({ paused: 'exposed', recheckable: false, waiting: 1 });
  expect(screen.queryByRole('button')).toBeNull();
});

it('points to the separate scene by name only after Keep both succeeds', () => {
  const saved = sceneSavedNotice({ name: 'Harbour (from ArtCraft)', keptBoth: true, problem: null });
  expect(saved).toMatchObject({ level: 'success', message: expect.stringMatching(/both.*Harbour \(from ArtCraft\).*3D Stage/i) });
  expect(sceneSavedNotice({ name: 'Harbour', problem: 'copy-changed' })).toMatchObject({ level: 'error', message: expect.stringMatching(/changed.*retry/i) });
});

it('names the list as needing attention when both copies may already be on the pod', () => {
  show({ problems: [{ token: 'm_1', name: 'Harbour', reason: 'both-unverified' }] });
  const list = screen.getByRole('list', { name: /3D scenes.*attention/i });
  expect(within(list).getByRole('listitem').textContent).toMatch(/could not verify both versions/i);
});

it('asks the artist to check an unverified pair without claiming either version was lost or saved', () => {
  const problem = { token: 'm_1', name: 'Harbour', reason: 'both-unverified' as const };
  const { scenes } = show({ problems: [problem] });
  const notice = sceneSavedNotice({ name: problem.name, problem: problem.reason });
  expect(notice.level).toBe('error');
  for (const message of [notice.message, screen.getByRole('listitem').textContent]) {
    expect(message).toMatch(/could not verify both versions/i);
    expect(message).not.toMatch(/saved|lost|both versions are/i);
  }
  fireEvent.click(screen.getByRole('button', { name: 'Retry: Harbour' }));
  expect(scenes.retry).toHaveBeenCalledWith('m_1', 'retry');
});

it('does not claim that ArtCraft saved or still lists a removed scene', () => {
  const notice = sceneSavedNotice({ name: 'Harbour', problem: 'removed' });
  expect(notice.level).toBe('error');
  expect(notice.message).toMatch(/Harbour.*no longer/i);
  expect(notice.message).not.toMatch(/saved in ArtCraft|ArtCraft lists|keeps checking/i);
});

it('identifies which ArtCraft scene would replace a shared pod title in each dialog', async () => {
  const names = ['Summer', 'Winter'];
  const { scenes } = show({ problems: names.map((name, i) => ({ token: 'm_' + i, name, podName: 'Harbour', reason: 'conflict' })) });
  for (const name of names) {
    fireEvent.click(screen.getByRole('button', { name: SCENE_VERSIONS_TEXT.replace + ': ' + name }));
    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toContain('Harbour');
    expect(dialog.textContent).toContain(name);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  }
  expect(scenes.retry).not.toHaveBeenCalled();
});

it('returns Escape to the scene choice without closing Settings underneath', async () => {
  const user = userEvent.setup();
  const closeSettings = vi.fn();
  const summary: SceneMirrorSummary = { ...SUMMARY, problems: [{ token: 'm_first', name: 'Harbour', reason: 'conflict' }] };
  const scenes = { summary: () => summary, subscribe: () => () => undefined, retry: vi.fn(), recheck: vi.fn() };
  render(<Modal title="Settings" isOpen onClose={closeSettings}><ScenePodStatus scenes={scenes} /></Modal>);
  const opener = await screen.findByRole('button', { name: /^Keep the one from ArtCraft/ });
  await user.click(opener);
  await screen.findByRole('dialog', { name: SCENE_VERSIONS_TEXT.title });
  await user.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByRole('dialog', { name: SCENE_VERSIONS_TEXT.title })).toBeNull());
  expect(closeSettings).not.toHaveBeenCalled();
  await waitFor(() => expect(document.activeElement).toBe(opener));
  expect(scenes.retry).not.toHaveBeenCalled();
  await user.keyboard('{Escape}');
  expect(closeSettings).toHaveBeenCalledTimes(1);
});

it('distinguishes identically titled scenes in the row, accessible actions and confirmation', async () => {
  const user = userEvent.setup();
  const problems = ['m_first', 'm_second'].map((token) => ({ token, name: 'Harbour', reason: 'conflict' as const }));
  const { scenes } = show({ problems });
  const rows = screen.getAllByRole('listitem');
  expect(rows[0].textContent).not.toBe(rows[1].textContent);
  for (const action of [SCENE_VERSIONS_TEXT.both, SCENE_VERSIONS_TEXT.replace, SCENE_VERSIONS_TEXT.leave]) {
    const labels = rows.map((item) => within(item).getByRole('button', { name: new RegExp('^' + action) }).getAttribute('aria-label'));
    expect(labels[0]).not.toBe(labels[1]);
  }
  const dialogs: string[] = [];
  for (const [index, row] of rows.entries()) {
    const button = within(row).getByRole('button', { name: /^Keep the one from ArtCraft/ });
    button.focus();
    await user.keyboard('{Enter}');
    const dialog = screen.getByRole('dialog');
    dialogs.push(dialog.textContent ?? '');
    expect(dialog.textContent).toContain('Harbour');
    expect(dialog.textContent).not.toMatch(/m_first|m_second/);
    if (index === 0) await user.keyboard('{Escape}');
    else await user.click(within(dialog).getByRole('button', { name: /^Keep the one from ArtCraft/ }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    if (index === 0) await waitFor(() => expect(document.activeElement).toBe(button));
  }
  expect(dialogs[0]).not.toBe(dialogs[1]);
  expect(scenes.retry.mock.calls).toEqual([['m_second', 'replace']]);
});

it('keeps a same-name decision tied to the dates shown when the list changes order', async () => {
  const user = userEvent.setup();
  const first = { token: 'm_first', name: 'Harbour', reason: 'conflict' as const, hostedSavedAt: Date.UTC(2025, 3, 10), podSavedAt: Date.UTC(2024, 3, 10) };
  const second = { ...first, token: 'm_second', hostedSavedAt: Date.UTC(2023, 3, 10), podSavedAt: Date.UTC(2022, 3, 10) };
  let summary = { ...SUMMARY, problems: [first, second] };
  const scenes = { summary: () => summary, subscribe: () => () => undefined, retry: vi.fn(), recheck: vi.fn() };
  const panel = render(<ScenePodStatus scenes={scenes} />);
  const action = () => screen.getByRole('button', { name: /^Keep the one in my pod.*Harbour.*2023.*2022/ });
  const label = action().getAttribute('aria-label');
  expect(action().closest('li')?.textContent).toMatch(/ArtCraft.*2023.*pod.*2022/i);
  summary = { ...summary, version: 2, problems: [second, first] };
  panel.rerender(<ScenePodStatus scenes={scenes} />);
  expect(action().getAttribute('aria-label')).toEqual(label);
  await user.click(action());
  const dialog = screen.getByRole('dialog');
  expect(dialog.textContent).toMatch(/2023.*2022/);
  expect(dialog.textContent).not.toMatch(/m_first|m_second|2025|2024/);
  summary = { ...summary, version: 3, problems: [second] };
  panel.rerender(<ScenePodStatus scenes={scenes} />);
  expect(dialog.textContent).toMatch(/2023.*2022/);
  await user.click(within(dialog).getByRole('button', { name: /^Keep the one in my pod/ }));
  expect(scenes.retry.mock.calls).toEqual([['m_second', 'leave']]);
});

it('disambiguates an open dialog when a second scene of that name needs a choice', () => {
  const first = { token: 'm_one', name: 'Harbour', reason: 'conflict' as const };
  let summary = { ...SUMMARY, problems: [first] };
  const scenes = { summary: () => summary, subscribe: () => () => undefined, retry: vi.fn(), recheck: vi.fn() };
  const panel = render(<ScenePodStatus scenes={scenes} />);
  fireEvent.click(screen.getByRole('button', { name: /^Keep the one from ArtCraft/ }));
  summary = { ...summary, version: 2, problems: [first, { ...first, token: 'm_two' }] };
  panel.rerender(<ScenePodStatus scenes={scenes} />);
  const dialog = screen.getByRole('dialog', { name: /scene 1 of 2/i });
  expect(dialog.textContent).toContain('Harbour');
  fireEvent.click(within(dialog).getByRole('button', { name: /^Keep the one from ArtCraft/ }));
  expect(scenes.retry.mock.calls).toEqual([['m_one', 'replace']]);
});

it('announces the incomplete scene check without hiding unrelated saves', () => {
  show({ listingIncomplete: true, checkingName: 'Harbour', waiting: 1, saved: 2 });
  expect(screen.getByRole('status').textContent).toMatch(/Harbour.*try again.*2 3D scenes saved/i);
});
