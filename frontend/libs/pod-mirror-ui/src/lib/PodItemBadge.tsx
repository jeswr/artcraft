import { CloudAlertIcon, CloudCheckIcon, CloudOffIcon, CloudUploadIcon, LoaderCircleIcon, PauseIcon } from 'lucide-react';
import { type ItemState, UPDATE_LEFT_ALONE } from '@storyteller/pod-mirror';
import type { ReactNode } from 'react';
import { describePodState, type Tone } from './messages.js';
import { usePodItemState, usePodMirrorSummary, usePodMirrorView } from './view.js';

const TONE_CLASS: Record<Tone, string> = {
  ok: 'text-green-300',
  busy: 'text-white',
  problem: 'text-amber-300',
  muted: 'text-white/70',
};

/** The same on a panel of the current theme; a badge lies on a picture and stays light on dark. */
const ROW_TONE_CLASS: Record<Tone, string> = {
  ok: 'text-base-fg/80',
  busy: 'text-base-fg/80',
  problem: 'text-status-warning',
  muted: 'text-base-fg/70',
};

/**
 * A small per-item indicator for a gallery tile: saved, saving, not saved (with a retry button
 * when retrying can help). Renders nothing without a connected pod or for an item the mirror
 * has no record of. The meaning is in the icon shape and the accessible name, not in colour.
 */
export function PodItemBadge({ token, className }: { token: string; className?: string }) {
  const view = usePodMirrorView();
  const state = usePodItemState(token);
  const summary = usePodMirrorSummary();
  if (!view || !state) return null;
  const text = describePodState(state, summary?.paused ?? null);
  const icon = iconFor(state, text.tone);
  const box = `flex h-6 w-6 items-center justify-center bg-black/50 backdrop-blur-lg ${TONE_CLASS[text.tone]} ${className ?? ''}`;
  if (text.retryable) {
    return (
      <button
        type="button"
        className={`${box} cursor-pointer pointer-events-auto`}
        aria-label={`${text.label}. Retry`}
        title={`${text.label}. Retry`}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          void view.retry(token);
        }}
      >
        {icon}
      </button>
    );
  }
  return (
    <span role="img" className={`${box} pointer-events-auto`} aria-label={text.label} title={text.label}>
      {icon}
    </span>
  );
}

function iconFor(state: ItemState, tone: Tone): ReactNode {
  const cls = 'text-[10px]';
  if (state.kind === 'saved' && state.originalMissing) return <CloudOffIcon className={cls} aria-hidden="true" />;
  // A saved item with a change on its way, or one that could not be written, shows that instead of the plain tick.
  if (state.kind === 'saved' && state.updateFailed && !UPDATE_LEFT_ALONE.has(state.updateFailed)) return <CloudAlertIcon className={cls} aria-hidden="true" />;
  if (state.kind === 'saved' && state.update) {
    return tone === 'muted' ? <PauseIcon className={cls} aria-hidden="true" /> : <LoaderCircleIcon className={`${cls} motion-safe:animate-spin`} aria-hidden="true" />;
  }
  const kind = state.kind;
  if (kind === 'saved') return <CloudCheckIcon className={cls} aria-hidden="true" />;
  // A waiting item is not in progress: a still icon, not a spinner.
  if ((kind === 'pending' || kind === 'removing') && tone === 'muted') return <PauseIcon className={cls} aria-hidden="true" />;
  if (kind === 'pending' || kind === 'removing') {
    return <LoaderCircleIcon className={`${cls} motion-safe:animate-spin`} aria-hidden="true" />;
  }
  if (kind === 'skipped') return <CloudOffIcon className={cls} aria-hidden="true" />;
  if (kind === 'failed' || kind === 'remove-failed') return <CloudAlertIcon className={cls} aria-hidden="true" />;
  return <CloudUploadIcon className={cls} aria-hidden="true" />;
}

/** The same state as a line of text for a detail view, with a retry button when it can help. */
export function PodItemStatusRow({ token }: { token: string | undefined }) {
  const view = usePodMirrorView();
  const state = usePodItemState(token);
  const summary = usePodMirrorSummary();
  if (!view || !token || !state) return null;
  const text = describePodState(state, summary?.paused ?? null);
  return (
    <div className="mt-3 flex items-center gap-2 text-sm text-base-fg/80" data-testid="pod-item-status">
      <span className={ROW_TONE_CLASS[text.tone]}>{iconFor(state, text.tone)}</span>
      <span>{text.label}</span>
      {text.retryable && (
        <button
          type="button"
          className="ml-auto underline underline-offset-2 hover:text-base-fg"
          onClick={() => void view.retry(token)}
        >
          Retry
        </button>
      )}
    </div>
  );
}
