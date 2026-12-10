// AUTHORED-BY Claude Opus 5.5
import { CloudAlertIcon, CloudIcon, CloudOffIcon, type LucideIcon } from 'lucide-react';
import { type BoardItemNotCopied, type BoardItemRef, type BoardPodPlan, type PauseReason, planBoardPodCopy } from '@storyteller/pod-mirror';
import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { pauseReasonText } from './messages.js';
import { usePodMirrorSummary, usePodMirrorView } from './view.js';

const none = () => () => undefined;

/** What the line says when copying to the pod cannot run on this computer. */
export const BOARD_POD_UNAVAILABLE = {
  short: 'Pod copying not running',
  label:
    "Copying to your pod is not running on this computer, so ArtCraft cannot say which of this board's pictures and videos are on your pod. Settings says why.",
};

/**
 * The words for a board's pod state. The board itself is not copied to the pod yet (design phase
 * 3 starts with its items), so the line says how many of its pictures and videos are, and says
 * plainly that the board is not. `paused` is the mirror's pause reason: while paused, nothing is
 * being saved, so pending items say why instead of "waiting".
 */
export function describeBoardPodState(
  plan: BoardPodPlan,
  paused: PauseReason | null = null,
): { short: string; label: string; problem: boolean } {
  const { mediaSaved, mediaTotal } = plan;
  const parts = [`${mediaSaved} of ${mediaTotal} ${mediaTotal === 1 ? 'picture or video' : 'pictures and videos'} in this board's grid ${mediaSaved === 1 ? 'is' : 'are'} saved to your pod`];
  if (plan.pending.length > 0) {
    parts.push(paused ? `${plan.pending.length} paused, not yet saved: ${pauseReasonText(paused)}` : `${plan.pending.length} waiting to be saved`);
  }
  if (plan.failed.length > 0) parts.push(`${plan.failed.length} could not be saved (retry from the library)`);
  if (plan.notQueued.length > 0) parts.push(`${plan.notQueued.length} with no pod copy recorded on this computer (if they are in your ArtCraft library, "Copy my existing library" in Settings can copy them)`);
  const count = (reason: BoardItemNotCopied) => plan.notCopied.filter((n) => n.reason === reason).length;
  const notUploaded = count('not-uploaded');
  if (notUploaded > 0) parts.push(`${notUploaded} not uploaded to ArtCraft yet, so not on your pod`);
  const skipped = count('skipped');
  if (skipped > 0) parts.push(`${skipped} not copied (the item in your library says why)`);
  const deleted = count('deleted');
  if (deleted > 0) parts.push(`${deleted} deleted from ArtCraft`);
  const unusable = count('unusable-record');
  if (unusable > 0) parts.push(`${unusable} with a damaged record on this computer, so not counted as on your pod`);
  const label = `${parts.join('; ')}. The board itself is not copied to your pod yet.`;
  return { short: `Pictures and videos on pod: ${mediaSaved}/${mediaTotal}`, label, problem: plan.failed.length > 0 || unusable > 0 };
}

/**
 * A small pod line for a mood board: a button whose visible text is the count and whose
 * explanation shows on hover, focus or press (and is its accessible description). Renders nothing
 * without a connected pod or when the board holds no pictures or videos; says "not running" when
 * copying cannot run here. It is not a live region: counts change on every item saved, and a
 * screen reader user reads the line when they reach it.
 */
export function BoardPodState({ items }: { items: readonly BoardItemRef[] }) {
  const view = usePodMirrorView();
  const summary = usePodMirrorSummary();
  // A value snapshot of the states these items have, so the line follows the mirror without
  // re-planning on unrelated changes.
  const key = useSyncExternalStore(
    view ? view.subscribe : none,
    () => (view && !view.unavailable ? items.map((i) => (i.mediaId ? stateKey(view.stateOf(i.mediaId)) : '')).join('|') : ''),
    () => '',
  );
  const plan = useMemo(
    () => (view && !view.unavailable ? planBoardPodCopy(items, (token) => view.stateOf(token)) : null),
    [view, items, key],
  );
  if (!view) return null;
  if (view.unavailable) {
    if (!items.some((i) => MEDIA_KINDS.has(i.kind))) return null;
    return <Explained short={BOARD_POD_UNAVAILABLE.short} label={BOARD_POD_UNAVAILABLE.label} Icon={CloudOffIcon} />;
  }
  if (!plan || plan.mediaTotal === 0) return null;
  const text = describeBoardPodState(plan, summary?.paused ?? null);
  // No check mark: the board itself is not on the pod even when every item is.
  return <Explained short={text.short} label={text.label} Icon={text.problem ? CloudAlertIcon : CloudIcon} />;
}

const MEDIA_KINDS = new Set(['image', 'video']);

function Explained({ short, label, Icon }: { short: string; label: string; Icon: LucideIcon }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const wrapper = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!open) return;
    // With focus here, dismiss before board shortcuts run. Hover leaves Escape available to the focused control.
    const dismissOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (wrapper.current?.contains(document.activeElement)) event.stopPropagation();
      setOpen(false);
    };
    document.addEventListener('keydown', dismissOnEscape, true);
    return () => document.removeEventListener('keydown', dismissOnEscape, true);
  }, [open]);

  return (
    <span
      ref={wrapper}
      className="relative flex"
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={(event) => {
        if (!event.currentTarget.contains(document.activeElement)) setOpen(false);
      }}
    >
      <button
        type="button"
        data-testid="board-pod-state"
        aria-describedby={id}
        onClick={() => setOpen(true)}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        className="flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium text-base-fg/70 hover:text-base-fg focus-visible:outline focus-visible:outline-2"
      >
        <Icon className="h-3.5 w-3.5" aria-hidden="true" />
        {short}
      </button>
      <span
        id={id}
        role="tooltip"
        data-testid="board-pod-state-explanation"
        data-open={open}
        className={open ? 'absolute right-0 top-full z-50 w-72 pt-2' : 'sr-only'}
      >
        <span className="block rounded-lg border border-ui-divider bg-ui-panel p-2.5 text-xs text-base-fg shadow-lg">
          {label}
        </span>
      </span>
    </span>
  );
}

function stateKey(state: ReturnType<NonNullable<ReturnType<typeof usePodMirrorView>>['stateOf']>): string {
  if (!state) return '-';
  return state.kind === 'saved' ? `s:${state.descriptionUrl}` : state.kind;
}
