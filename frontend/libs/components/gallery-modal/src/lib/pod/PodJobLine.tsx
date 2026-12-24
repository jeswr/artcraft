// AUTHORED-BY Claude Opus 5.6
import type { PodJob } from "./usePodActions";

/** Where the running action stands, or what came of the last one. Spoken by the panel's live region, not here. */
export function PodJobLine({ job, onCancel, onDismiss }: { job: PodJob | null; onCancel: () => void; onDismiss?: () => void }) {
  if (!job) return null;
  return (
    <div className="flex items-start justify-between gap-3 text-xs" data-testid="pod-job">
      <p className={job.status === "error" ? "min-w-0 break-words text-status-warning" : "min-w-0 break-words text-base-fg/80"}>{job.status === "working" ? `${job.text}…` : job.text}</p>
      {job.status === "working" ? (
        job.cancellable && <button type="button" onClick={onCancel} className="shrink-0 underline hover:text-base-fg">
          Cancel
        </button>
      ) : (
        onDismiss && (
          <button type="button" onClick={onDismiss} className="shrink-0 underline hover:text-base-fg">
            Dismiss
          </button>
        )
      )}
    </div>
  );
}
