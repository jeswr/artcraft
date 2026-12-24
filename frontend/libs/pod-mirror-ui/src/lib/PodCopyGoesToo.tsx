// AUTHORED-BY Claude Opus 5.6
import { useSyncExternalStore } from 'react';
import { usePodMirrorView } from './view.js';

const none = () => () => undefined;

/** What a delete in ArtCraft does to the pod: `going` of the `total` items have a copy there that goes too. */
export function describeCopiesGoing(going: number, total: number): string | null {
  if (going === 0) return null;
  if (total === 1) return 'Its copy in your pod is deleted too.';
  if (going === total) return 'Their copies in your pod are deleted too.';
  return going === 1 ? '1 of them has a copy in your pod. That copy is deleted too.' : `${going} of them have a copy in your pod. Those copies are deleted too.`;
}

/**
 * The line a delete question of the ArtCraft library adds when pod copies go with the items. It follows the
 * mirror while the question is open. Nothing without a connected pod, or when no copy goes.
 */
export function PodCopyGoesToo({ tokens }: { tokens: readonly string[] }) {
  const view = usePodMirrorView();
  const going = useSyncExternalStore(
    view ? view.subscribe : none,
    () => view?.copiesDeletedWith?.(tokens) ?? 0,
    () => 0,
  );
  const text = describeCopiesGoing(going, tokens.length);
  return text ? <p className="text-sm font-medium text-base-fg">{text}</p> : null;
}
