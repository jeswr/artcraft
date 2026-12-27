// AUTHORED-BY Claude Opus 5.6
import { useEffect, useState, useSyncExternalStore } from 'react';
import { usePodMirrorView } from './view.js';

const none = () => () => undefined;

/**
 * The local record identifies candidates. Only the version check at deletion can confirm a match.
 * `kept` counts copies shared with another account, or is null when that could not be told.
 */
export function describeCopiesGoing(going: number, total: number, kept: number | null = 0): string | null {
  const parts = [goingText(going, total), kept ? keptText(kept, total) : null].filter((part) => part !== null);
  if (kept === null && going > 0) parts.push('A copy that another account on this computer uses stays.');
  return parts.length > 0 ? parts.join(' ') : null;
}

function goingText(going: number, total: number): string | null {
  if (going === 0) return null;
  if (going === 1) {
    const copy = total === 1 ? 'Its copy in your pod' : '1 of them has a copy in your pod. It';
    return `${copy} stays if it has changed or ArtCraft can’t verify it. Otherwise it’s deleted too.`;
  }
  const copies = going === total ? 'Their copies in your pod' : `${going} of them have copies in your pod. Those copies`;
  return `${copies} stay if they have changed or ArtCraft can’t verify them. The rest are deleted too.`;
}

function keptText(kept: number, total: number): string {
  if (total === 1) return 'Its copy in your pod stays: another account on this computer uses it.';
  return kept === 1 ? '1 copy in your pod stays: another account on this computer uses it.' : `${kept} copies in your pod stay: another account on this computer uses them.`;
}

/**
 * The line a delete question of the ArtCraft library adds about the pod copies of the items. It follows the
 * mirror while the question is open. Scene documents are separate from the media they use.
 */
export function PodCopyGoesToo({ tokens }: { tokens: readonly string[] }) {
  const view = usePodMirrorView();
  const going = useSyncExternalStore(
    view ? view.subscribe : none,
    () => view?.copiesDeletedWith?.(tokens) ?? 0,
    () => 0,
  );
  // The scene copier has its own records. A media lookup cannot rule out a scene,
  // especially on a computer that has only just connected.
  const scenesStay = useSyncExternalStore(
    view ? view.subscribe : none,
    () => {
      if (!view || !tokens.length) return false;
      return Boolean(view.scenes) || tokens.some((token) => {
        const state = view.stateOf(token);
        return state?.kind === 'skipped' && state.reason === 'scene';
      });
    },
    () => false,
  );
  const asked = JSON.stringify([going, ...tokens]);
  const [answer, setAnswer] = useState<{ asked: string; kept: number | null } | null>(null);
  const askOthers = going > 0 && view?.copiesKeptForOthers !== undefined;
  useEffect(() => {
    if (!askOthers) return undefined;
    let current = true;
    const settle = (kept: number | null) => current && setAnswer({ asked, kept });
    view?.copiesKeptForOthers?.(tokens).then(settle, () => settle(null));
    return () => {
      current = false;
    };
    // `asked` stands for the tokens, which are a new array at every render.
  }, [view, asked, askOthers]);
  // Wait for the local check before saying which media copies will be removed.
  const checking = askOthers && answer?.asked !== asked;
  const kept = askOthers ? (answer?.kept ?? null) : 0;
  const text = checking
    ? 'Copies in your pod stay if they have changed, ArtCraft can’t verify them or another account on this computer uses them.'
    : describeCopiesGoing(going - (kept ?? 0), tokens.length, kept);
  if (!text && !scenesStay) return null;
  return (
    <p role="status" className="text-sm font-medium text-base-fg">
      {text}
      {scenesStay && ' Any 3D scene copies stay in your pod.'}
    </p>
  );
}
