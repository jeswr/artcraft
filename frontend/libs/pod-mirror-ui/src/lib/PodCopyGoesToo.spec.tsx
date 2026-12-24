// @vitest-environment jsdom
// AUTHORED-BY Claude Opus 5.6
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { PodCopyGoesToo } from './PodCopyGoesToo.js';
import { type PodMirrorView, PodMirrorViewProvider } from './view.js';

afterEach(cleanup);

function show(tokens: string[], onPod: string[] | null) {
  const listeners = new Set<() => void>();
  const view = {
    copiesDeletedWith: (asked: readonly string[]) => asked.filter((token) => onPod?.includes(token)).length,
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
  it('says that the copy goes too, and says nothing when there is none to go', () => {
    expect(show(['a'], ['a']).text()).toMatch(/copy in your pod is deleted too/);
    expect(show(['a'], []).text()).toBe('');
    expect(show(['a'], null).text()).toBe('');
  });

  it('says how many when only some of several have a copy', () => {
    expect(show(['a', 'b', 'c'], ['a', 'b']).text()).toMatch(/^2 of them/);
    expect(show(['a', 'b'], ['a', 'b']).text()).toMatch(/^Their copies/);
  });

  it('follows a copy that is finished while the question is open', () => {
    const onPod: string[] = [];
    const { text, changed } = show(['a'], onPod);
    onPod.push('a');
    changed();
    expect(text()).toMatch(/deleted too/);
  });
});
