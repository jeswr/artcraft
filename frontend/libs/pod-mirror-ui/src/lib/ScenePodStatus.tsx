// AUTHORED-BY Claude Opus 5.6
import type { SceneCopyFailure, SceneProblem } from '@storyteller/pod-mirror';
import { Button } from '@storyteller/ui-button';
import { ActionReminderModal } from '@storyteller/ui-action-reminder-modal';
import { CloudIcon, CloudUploadIcon } from 'lucide-react';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { describeScenes, sceneDistinctions, SCENE_VERSIONS_TEXT as VERSIONS, sceneProblemText } from './scene-text.js';
import type { SceneCopyView } from './view.js';

/** A retry cannot help these: only another save of the scene can. */
const FINAL: ReadonlySet<SceneCopyFailure> = new Set(['too-large', 'unreadable-scene']);

/** How copying 3D scenes to the pod is going, and which scenes are not there and why. */
export function ScenePodStatus({ scenes }: { scenes: SceneCopyView | 'failed' }) {
  if (scenes === 'failed') {
    return (
      <p role="status" className="text-sm text-status-warning" data-testid="pod-scene-status">
        3D scenes are not being saved to your pod: that part could not start. Reopen ArtCraft to try again.
      </p>
    );
  }
  return <Running scenes={scenes} />;
}

function Running({ scenes }: { scenes: SceneCopyView }) {
  const summary = useSyncExternalStore((listener) => scenes.subscribe(listener), () => scenes.summary());
  const line = describeScenes(summary);
  const distinctions = sceneDistinctions(summary.problems);
  const status = useRef<HTMLParagraphElement>(null);
  const problems = useRef<HTMLUListElement>(null);
  const keepingBoth = useRef<string | null>(null);
  useEffect(() => {
    const token = keepingBoth.current;
    if (token === null) return;
    // Follow this scene through the waiting message unless the person moved on.
    if (document.activeElement === document.body || document.activeElement === status.current) {
      const index = summary.problems.findIndex((problem) => problem.token === token);
      if (index >= 0) {
        const item = problems.current?.querySelectorAll('li')[index];
        (item?.querySelector('button') ?? item)?.focus();
      } else {
        status.current?.focus();
        if (summary.waiting > 0) return;
      }
    }
    keepingBoth.current = null;
  }, [summary]);
  const [question, setAsking] = useState<{ problem: SceneProblem; action: 'replace' | 'leave'; distinction?: { ordinal: string; dates: string } } | null>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  // A newer save can have the same name and token. Only the original question is valid.
  const asking = question && summary.problems.includes(question.problem) ? question : null;
  useEffect(() => {
    if (asking || !opener.current) return;
    // The buttons live outside the dialog. Return to the exact choice, even
    // when two rows have the same title or moved while the dialog was open.
    const button = opener.current;
    opener.current = null;
    (button.isConnected ? button : status.current)?.focus();
  }, [asking]);
  // The words stay while the dialog fades out.
  const said = useRef(asking);
  if (asking) said.current = asking;
  const leaving = said.current?.action === 'leave';
  const title = leaving ? VERSIONS.leaveTitle : VERSIONS.title;
  const selected = said.current && (distinctions.get(said.current.problem) ?? said.current.distinction);
  const { name = '', podName } = said.current?.problem ?? {};
  if (line === null && summary.problems.length === 0) return null;
  return (
    <div className="flex flex-col gap-2 text-sm" data-testid="pod-scene-status">
      {line !== null && <p ref={status} role="status" tabIndex={-1} className="[overflow-wrap:anywhere]">{line}</p>}
      {summary.recheckable && (
        <Button variant="secondary" className="w-fit" onClick={() => scenes.recheck()}>
          Check again for 3D scenes
        </Button>
      )}
      {summary.problems.length > 0 && (
        <ul ref={problems} className="flex flex-col gap-2" aria-label="3D scenes that need attention">
          {summary.problems.map((problem) => {
            const { token, name, reason, cannotReplace, podName } = problem;
            const distinction = distinctions.get(problem);
            const about = distinction && [distinction.ordinal, distinction.dates].filter(Boolean).join(' · ');
            const label = about ? `${name}, ${about}` : name;
            return (
              <li key={token} tabIndex={-1} className={reason === 'conflict' ? 'flex flex-col gap-2' : 'flex items-center justify-between gap-3'}>
                <p className="min-w-0 text-status-warning [overflow-wrap:anywhere]">
                  {about && <span className="block font-semibold">{about}</span>}
                  {reason === 'conflict'
                    ? (cannotReplace ? VERSIONS.occupied(name) : VERSIONS.question(name, podName))
                    : `“${name}” — ${sceneProblemText(reason)}.`}
                </p>
                {reason === 'conflict' ? (
                  <div className="flex flex-wrap gap-2">
                    <Button aria-label={`${VERSIONS.both}: ${label}`} onClick={() => {
                      keepingBoth.current = token;
                      scenes.retry(token, 'both');
                    }}>
                      {VERSIONS.both}
                    </Button>
                    {!cannotReplace && (['replace', 'leave'] as const).map((action) => (
                      <Button key={action} variant="secondary" aria-label={`${VERSIONS[action]}: ${label}`} onClick={(event) => {
                        opener.current = event.currentTarget;
                        setAsking({ problem, action, distinction });
                      }}>
                        {VERSIONS[action]}
                      </Button>
                    ))}
                  </div>
                ) : !FINAL.has(reason) && (
                  <Button variant="secondary" className="shrink-0" aria-label={`Retry: ${label}`} onClick={() => scenes.retry(token, 'retry')}>
                    Retry
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <ActionReminderModal
        isOpen={asking !== null}
        onClose={() => setAsking(null)}
        title={selected ? `${title} · ${selected.ordinal}` : title}
        message={
          <p className="text-sm text-base-fg/70">
            {selected?.dates && <span className="mb-2 block font-semibold">{selected.dates}</span>}
            {leaving ? VERSIONS.leaveConsequence(name, podName) : VERSIONS.consequence(name, podName)}
          </p>
        }
        primaryActionText={leaving ? VERSIONS.leave : VERSIONS.replace}
        primaryActionIcon={leaving ? CloudIcon : CloudUploadIcon}
        primaryActionBtnClassName={leaving ? undefined : 'bg-red text-white hover:bg-red/90'}
        onPrimaryAction={() => {
          if (asking && scenes.summary().problems.includes(asking.problem)) scenes.retry(asking.problem.token, asking.action);
          setAsking(null);
        }}
        secondaryActionText={VERSIONS.cancel}
        onSecondaryAction={() => setAsking(null)}
      />
    </div>
  );
}
