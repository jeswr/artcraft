// AUTHORED-BY Claude Opus 5.6
import type { PodSceneHandle, PodSceneList, PodSceneRow } from '@storyteller/pod-mirror';
import { openPodSettings, setPodSettingsOpener } from '@storyteller/pod-session';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { SCENES_ON_POD_TEXT as TEXT } from './scene-text.js';
import { type PodSceneToOpen, ScenesOnPod, type ScenesOnPodView } from './ScenesOnPod.js';

afterEach(cleanup);

const row = (name: string): PodSceneRow => ({ handle: Object.freeze({}) as PodSceneHandle, name, savedAt: new Date('2026-12-20T10:00:00Z') });
const list = (rows: PodSceneRow[]): PodSceneList => ({ ok: true, rows, pending: 0, unreadable: 0, more: 0 });
const whole: PodSceneToOpen = { ok: true, name: 'Harbour', json: '{"scene":[]}', tokens: [], leftOut: { elsewhere: 0, invalid: 0, settings: 0 }, missing: 0 };

async function show(over: Partial<ScenesOnPodView> = {}) {
  const view = { load: vi.fn(async () => list([row('Harbour')])), open: vi.fn(async () => whole), apply: vi.fn(async () => true), signedOut: null, blocked: null, storageUnknown: null, ...over };
  const onClose = vi.fn();
  await act(async () => void render(<ScenesOnPod view={view as ScenesOnPodView} onClose={onClose} />));
  return { view, onClose };
}
const press = (name: string | RegExp) => act(async () => void fireEvent.click(screen.getByRole('button', { name })));

it('opens a whole scene at once and closes', async () => {
  const { view, onClose } = await show();
  expect(screen.getByText(TEXT.replaces)).toBeTruthy();
  await press('Open Harbour');
  expect(view.apply).toHaveBeenCalledWith({ title: 'Harbour', json: whole.json });
  expect(onClose).toHaveBeenCalled();
});

it('says what will be missing and leaves the stage alone until the person agrees', async () => {
  const { view, onClose } = await show({ open: async () => ({ ...whole, missing: 2, leftOut: { elsewhere: 1, invalid: 0, settings: 1 } }) });
  await press('Open Harbour');
  expect(screen.getByRole('group').textContent).toMatch(/2 models, pictures or animations are not available.*1 picture is from another website.*animation, cameras or poses/);
  expect(view.apply).not.toHaveBeenCalled();
  await press(TEXT.back);
  expect(view.apply).not.toHaveBeenCalled();
  await press('Open Harbour');
  await press(TEXT.openAnyway);
  expect(view.apply).toHaveBeenCalledTimes(1);
  expect(onClose).toHaveBeenCalled();
});

it('builds a scene once, however often the button is pressed', async () => {
  let built: (applied: boolean) => void = () => undefined;
  const apply = vi.fn(() => new Promise<boolean>((resolve) => (built = resolve)));
  await show({ open: async () => ({ ...whole, missing: 1 }), apply });
  await press('Open Harbour');
  await press(TEXT.openAnyway);
  await press(TEXT.openAnyway);
  await press(TEXT.back);
  expect(apply).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('status').textContent).toBe(TEXT.opening);
  await act(async () => built(false));
  expect(screen.getByRole('alert').textContent).toBe(TEXT.notApplied);
});

it('does not pretend to know what is missing when ArtCraft could not be asked', async () => {
  const { view } = await show({ open: async () => ({ ...whole, missing: null }) });
  await press('Open Harbour');
  expect(screen.getByRole('group').textContent).toMatch(/could not check/);
  expect(view.apply).not.toHaveBeenCalled();
});

it('says why a scene was not opened, and stays open', async () => {
  const { view, onClose } = await show({ open: async () => ({ ok: false, reason: 'invalid' }) });
  await press('Open Harbour');
  expect(screen.getByRole('alert').textContent).toBe(TEXT.failures.invalid);
  expect(view.apply).not.toHaveBeenCalled();
  cleanup();
  const second = await show({ apply: async () => false });
  await press('Open Harbour');
  expect(screen.getByRole('alert').textContent).toBe(TEXT.notApplied);
  expect(onClose).not.toHaveBeenCalled();
  expect(second.onClose).not.toHaveBeenCalled();
});

it('closing while a scene is being read leaves the stage alone', async () => {
  let answer: (scene: PodSceneToOpen) => void = () => undefined;
  const { view } = await show({ open: () => new Promise((resolve) => (answer = resolve)) });
  await press('Open Harbour');
  cleanup();
  await act(async () => answer(whole));
  expect(view.apply).not.toHaveBeenCalled();
});

it('reads nothing without a session, and signs in only on the person’s click', async () => {
  const signInAgain = vi.fn();
  const { view } = await show({ signedOut: { signInAgain } });
  expect(view.load).not.toHaveBeenCalled();
  expect(signInAgain).not.toHaveBeenCalled();
  await press(TEXT.signIn);
  expect(signInAgain).toHaveBeenCalled();
});

it('keeps key presses from the shortcuts of the stage behind it', async () => {
  const shortcut = vi.fn();
  document.addEventListener('keydown', shortcut);
  await show();
  fireEvent.keyDown(screen.getByRole('button', { name: 'Open Harbour' }), { key: 'w' });
  document.removeEventListener('keydown', shortcut);
  expect(shortcut).not.toHaveBeenCalled();
});

it('shows a name from the pod as text', async () => {
  await show({ load: async () => list([row('<img src=x onerror=alert(1)>')]) });
  expect(document.querySelector('img')).toBeNull();
});

it('without a pod says what opens here and leads to connecting one, reading nothing', async () => {
  const connect = vi.fn();
  const { view, onClose } = await show({ notConnected: { connect } });
  expect(screen.getByText(TEXT.connect.text)).toBeTruthy();
  await press(TEXT.connect.action);
  expect(connect).toHaveBeenCalledTimes(1);
  expect(onClose).toHaveBeenCalled();
  expect(view.load).not.toHaveBeenCalled();
});

// It stayed open underneath, so one Escape closed both this dialog and Settings.
it.each([
  ['an address that is not allowed yet', { blocked: 'ArtCraft may not contact pod.example yet.' }, TEXT.openSettings],
  ['storage that is not known', { storageUnknown: 'ArtCraft cannot find your storage.' }, TEXT.openSettings],
  ['an address that may be wrong', { signedOut: { signInAgain: vi.fn(), anotherAddress: () => openPodSettings() } }, TEXT.anotherAddress],
])('closes before it opens Settings: %s', async (_, over: Partial<ScenesOnPodView>, button) => {
  const order: string[] = [];
  const stop = setPodSettingsOpener(() => order.push('settings'));
  const { onClose } = await show(over);
  onClose.mockImplementation(() => order.push('closed'));
  await press(button);
  stop();
  expect(order).toEqual(['closed', 'settings']);
});

// It said "Sign in", which did nothing while a sign-in was already part-way.
it('shows the step a sign-in is at, closing only for one that opens Settings', async () => {
  const pressed = vi.fn();
  const { view, onClose } = await show({ notConnected: { status: 'Your account signs in at idp.example.', action: { label: 'Sign in at idp.example', press: pressed } } });
  await press('Sign in at idp.example');
  expect(pressed).toHaveBeenCalledTimes(1);
  expect(onClose).not.toHaveBeenCalled();
  expect(document.activeElement?.textContent).toBe('Your account signs in at idp.example.');
  expect(screen.queryByRole('button', { name: TEXT.connect.action })).toBeNull();
  expect(view.load).not.toHaveBeenCalled();
  cleanup();
  const second = await show({ notConnected: { status: 'Needs your permission.', action: { label: 'Open Settings', press: pressed, leaves: true } } });
  await press('Open Settings');
  expect(second.onClose).toHaveBeenCalledTimes(1);
  expect(pressed).toHaveBeenCalledTimes(2);
});
