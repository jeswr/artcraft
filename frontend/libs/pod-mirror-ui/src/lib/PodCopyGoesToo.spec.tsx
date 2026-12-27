// @vitest-environment jsdom
// AUTHORED-BY Claude Opus 5.6
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { PodCopyGoesToo } from './PodCopyGoesToo.js';
import { type PodMirrorView, PodMirrorViewProvider } from './view.js';

afterEach(cleanup);

function show(tokens: string[], onPod: string[] | null, copiesKeptForOthers?: PodMirrorView['copiesKeptForOthers'], scenes: string[] = []) {
  const listeners = new Set<() => void>();
  const view = {
    stateOf: (token: string) => (scenes.includes(token) ? { kind: 'skipped', reason: 'scene' } : undefined),
    scenes: scenes.length ? { summary: () => ({ saved: scenes.length }) } : undefined,
    copiesDeletedWith: (asked: readonly string[]) => asked.filter((token) => onPod?.includes(token)).length,
    copiesKeptForOthers,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as PodMirrorView;
  const { container } = render(
    <PodMirrorViewProvider view={onPod ? view : null}>
      <PodCopyGoesToo tokens={tokens} />
    </PodMirrorViewProvider>,
  );
  return { text: () => container.textContent, changed: () => act(() => listeners.forEach((listener) => listener())) };
}

describe('what a delete in ArtCraft says about the pod', () => {
  it('explains that an older copy without version evidence stays, even while checking other accounts', async () => {
    const copy = show(['old'], ['old'], async () => 0);
    expect(copy.text()).toMatch(/stay.*can’t verify/);
    await act(async () => undefined);
    expect(copy.text()).toMatch(/copy in your pod stays if it has changed or ArtCraft can’t verify it/);
    expect(copy.text()).toMatch(/otherwise.*deleted too/i);
  });

  it('does not promise all three copies will go when one changed and another cannot be verified', async () => {
    const files = ['edited', 'old', 'verified'];
    const batch = show(files, files, async () => 0);
    await act(async () => undefined);
    expect(batch.text()).toMatch(/copies in your pod stay if they have changed or ArtCraft can’t verify them/);
    expect(batch.text()).toMatch(/the rest are deleted too/i);
    expect(batch.text()).not.toContain('Their copies in your pod are deleted too.');
  });

  it('distinguishes a scene that stays from an image that will go, even when only the scene is selected', () => {
    const mixed = show(['image', 'scene'], ['image'], undefined, ['scene']);
    expect(mixed.text()).toMatch(/1 of them .*deleted too.*3D scene copies stay in your pod/);
    const scene = show(['scene'], [], undefined, ['scene']);
    expect(scene.text()).toMatch(/3D scene copies stay in your pod/);
    expect(scene.text()).not.toMatch(/deleted too/);
  });

  it('explains that scenes stay even before the local record can identify the selection', async () => {
    const unknown = show(['new-here'], [], undefined, ['other-scene']);
    expect(unknown.text()).toMatch(/3D scene copies stay in your pod/);
    expect(unknown.text()).not.toMatch(/deleted too/);
    const checking = show(['image'], ['image'], async () => 0, ['other-scene']);
    expect(checking.text()).toMatch(/3D scene copies stay in your pod/);
    expect(checking.text()).not.toMatch(/deleted too/);
    await act(async () => undefined);
    expect(checking.text()).toMatch(/deleted too.*3D scene copies stay in your pod/);
  });

  it('says that the copy goes too, and says nothing when there is none to go', () => {
    expect(show(['a'], ['a']).text()).toMatch(/copy in your pod stays if .*Otherwise it’s deleted too/);
    expect(show(['a'], []).text()).toBe('');
    expect(show(['a'], null).text()).toBe('');
  });

  it('says how many when only some of several have a copy', () => {
    expect(show(['a', 'b', 'c'], ['a', 'b']).text()).toMatch(/^2 of them/);
    expect(show(['a', 'b'], ['a', 'b']).text()).toMatch(/^Their copies/);
  });

  // The copy stayed for the other account, after ArtCraft had said that it goes.
  it('does not promise the end of a copy that another account on this computer uses', async () => {
    const one = show(['a'], ['a'], async () => 1);
    expect(one.text()).toMatch(/stay if .*another account on this computer uses them/);
    expect(one.text()).not.toMatch(/deleted/);
    await act(async () => undefined);
    expect(one.text()).toMatch(/stays: another account/);
    expect(one.text()).not.toMatch(/deleted/);
    const some = show(['a', 'b', 'c'], ['a', 'b', 'c'], async () => 1);
    await act(async () => undefined);
    expect(some.text()).toMatch(/^2 of them .*deleted too\. 1 copy in your pod stays/);
    const none = show(['a'], ['a'], async () => 0);
    await act(async () => undefined);
    expect(none.text()).toBe('Its copy in your pod stays if it has changed or ArtCraft can’t verify it. Otherwise it’s deleted too.');
  });

  it('says that a copy may stay when it cannot tell', async () => {
    const { text } = show(['a'], ['a'], () => Promise.reject(new Error('journal')));
    await act(async () => undefined);
    expect(text()).toMatch(/deleted too\. A copy that another account on this computer uses stays/);
  });

  it('follows a copy that is finished while the question is open', () => {
    const onPod: string[] = [];
    const { text, changed } = show(['a'], onPod);
    onPod.push('a');
    changed();
    expect(text()).toMatch(/deleted too/);
  });
});
