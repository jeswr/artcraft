// AUTHORED-BY Claude Opus 5.5
import { CloudAlertIcon, CloudCheckIcon, CloudIcon } from 'lucide-react';
import { type BoardItemNotCopied, type BoardItemRef, type BoardPodPlan, planBoardPodCopy } from '@storyteller/pod-mirror';
import { useMemo, useSyncExternalStore } from 'react';
import { usePodMirrorView } from './view.js';

const none = () => () => undefined;

/**
 * The words for a board's pod state. The board itself is not copied to the pod yet (design phase
 * 3 starts with its items), so the line says how many of its pictures and videos are, and says
 * plainly that the board is not.
 */
export function describeBoardPodState(plan: BoardPodPlan): { short: string; label: string; problem: boolean } {
  const { mediaSaved, mediaTotal } = plan;
  const parts = [`${mediaSaved} of ${mediaTotal} ${mediaTotal === 1 ? 'picture or video' : 'pictures and videos'} on this board ${mediaSaved === 1 ? 'is' : 'are'} saved to your pod`];
  if (plan.pending.length > 0) parts.push(`${plan.pending.length} waiting to be saved`);
  if (plan.failed.length > 0) parts.push(`${plan.failed.length} could not be saved (retry from the library)`);
  if (plan.notQueued.length > 0) parts.push(`${plan.notQueued.length} with no pod copy recorded on this computer (if they are in your ArtCraft library, "Copy my existing library" in Settings can copy them)`);
  const count = (reason: BoardItemNotCopied) => plan.notCopied.filter((n) => n.reason === reason).length;
  const notUploaded = count('not-uploaded');
  if (notUploaded > 0) parts.push(`${notUploaded} not uploaded to ArtCraft yet, so not on your pod`);
  const skipped = count('skipped');
  if (skipped > 0) parts.push(`${skipped} not copied on purpose (the item in your library says why)`);
  const deleted = count('deleted');
  if (deleted > 0) parts.push(`${deleted} deleted from ArtCraft`);
  const unusable = count('unusable-record');
  if (unusable > 0) parts.push(`${unusable} with a damaged record on this computer, so not counted as on your pod`);
  const label = `${parts.join('; ')}. The board itself is not copied to your pod yet.`;
  return { short: `Pod: ${mediaSaved}/${mediaTotal}`, label, problem: plan.failed.length > 0 || unusable > 0 };
}

/**
 * A small pod line for a mood board. Renders nothing without a connected pod or when the board
 * holds no pictures or videos.
 */
export function BoardPodState({ items }: { items: readonly BoardItemRef[] }) {
  const view = usePodMirrorView();
  // A value snapshot of the states these items have, so the line follows the mirror without
  // re-planning on unrelated changes.
  const key = useSyncExternalStore(
    view ? view.subscribe : none,
    () => (view ? items.map((i) => (i.mediaId ? stateKey(view.stateOf(i.mediaId)) : '')).join('|') : ''),
    () => '',
  );
  const plan = useMemo(() => (view ? planBoardPodCopy(items, (token) => view.stateOf(token)) : null), [view, items, key]);
  if (!plan || plan.mediaTotal === 0) return null;
  const text = describeBoardPodState(plan);
  const done = plan.mediaSaved === plan.mediaTotal;
  const Icon = text.problem ? CloudAlertIcon : done ? CloudCheckIcon : CloudIcon;
  return (
    <span
      role="status"
      data-testid="board-pod-state"
      aria-label={`${text.short}. ${text.label}`}
      title={text.label}
      className="flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-base-fg/70"
    >
      <Icon className="h-3.5 w-3.5" aria-hidden="true" />
      {text.short}
    </span>
  );
}

function stateKey(state: ReturnType<NonNullable<ReturnType<typeof usePodMirrorView>>['stateOf']>): string {
  if (!state) return '-';
  return state.kind === 'saved' ? `s:${state.descriptionUrl}` : state.kind;
}
