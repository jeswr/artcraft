import { ConfirmAction } from "./ConfirmAction";

/**
 * Items ArtCraft no longer lists. Their copies stay on the pod until the person decides: nothing
 * is removed because of a lookup, only because of an explicit, confirmed choice here.
 */
export const PodGoneBlock = ({ count, kept = 0, remove }: { count: number; /** How many ArtCraft leaves on the pod because it may not have made them. */ kept?: number; remove: () => Promise<number> }) => {
  const removed = Math.max(0, count - kept);
  const one = removed === 1;
  const left = kept === 0 ? "" : ` ${kept === 1 ? "One file" : `${kept} files`} may have been on your pod before ArtCraft, so ${kept === 1 ? "it stays" : "they stay"} there.`;
  return (
    <div className="flex flex-col gap-2" data-testid="pod-gone">
      <p role="status" aria-live="polite" className="text-sm text-base-fg/80">
        {count} {count === 1 ? "item is" : "items are"} no longer in ArtCraft but still in your pod.{removed === 0 && left}
      </p>
      {removed === 0 ? (
        <button type="button" className="self-start text-sm text-status-link underline" onClick={() => void remove()}>
          Got it
        </button>
      ) : <ConfirmAction
        label="Remove from my pod"
        confirm={`Remove ${removed} ${one ? "copy" : "copies"}`}
        cancel={one ? "Keep it" : "Keep them"}
        title="Confirm removing copies from your pod"
        danger
        run={remove}
      >
        This deletes {one ? "the copy" : `${removed} copies`} from your pod and cannot be undone.{left} Any 3D scene copies stay in your pod. Nothing changes in ArtCraft.
      </ConfirmAction>}
    </div>
  );
};
