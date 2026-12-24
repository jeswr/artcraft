// AUTHORED-BY Claude Opus 5.6
import type { SceneCopyFailure } from '@storyteller/pod-mirror';
import { Button } from '@storyteller/ui-button';
import { useSyncExternalStore } from 'react';
import { describeScenes, sceneProblemText } from './scene-text.js';
import type { SceneCopyView } from './view.js';

/** A retry cannot help these: only another save of the scene can. */
const FINAL: ReadonlySet<SceneCopyFailure> = new Set(['too-large', 'unreadable-scene']);

/** How copying 3D scenes to the pod is going, and which scenes are not there and why. */
export function ScenePodStatus({ scenes }: { scenes: SceneCopyView | 'failed' }) {
  if (scenes === 'failed') {
    return (
      <p role="status" className="text-sm text-amber-300" data-testid="pod-scene-status">
        3D scenes are not being saved to your pod: that part could not start. Reopen ArtCraft to try again.
      </p>
    );
  }
  return <Running scenes={scenes} />;
}

function Running({ scenes }: { scenes: SceneCopyView }) {
  const summary = useSyncExternalStore((listener) => scenes.subscribe(listener), () => scenes.summary());
  const line = describeScenes(summary);
  if (line === null && summary.problems.length === 0) return null;
  return (
    <div className="flex flex-col gap-2 text-sm" data-testid="pod-scene-status">
      {line !== null && <p>{line}</p>}
      {summary.recheckable && (
        <Button variant="secondary" className="w-fit" onClick={() => scenes.recheck()}>
          Check again for 3D scenes
        </Button>
      )}
      {summary.problems.length > 0 && (
        <ul className="flex flex-col gap-2" aria-label="3D scenes that are not saved to your pod">
          {summary.problems.map(({ token, name, reason }) => (
            <li key={token} className="flex items-center justify-between gap-3">
              <p className="min-w-0 text-amber-300">
                “{name}” is not saved to your pod: {sceneProblemText(reason)}.
              </p>
              {!FINAL.has(reason) && (
                <Button
                  variant="secondary"
                  className="shrink-0"
                  aria-label={`${reason === 'conflict' ? 'Replace pod copy' : 'Retry'}: ${name}`}
                  onClick={() => scenes.retry(token, reason === 'conflict' ? 'replace' : 'retry')}
                >
                  {reason === 'conflict' ? 'Replace pod copy' : 'Retry'}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
