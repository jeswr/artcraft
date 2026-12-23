import { ConfirmAction } from "./ConfirmAction";

/**
 * Items ArtCraft no longer lists. Their copies stay on the pod until the person decides: nothing
 * is removed because of a lookup, only because of an explicit, confirmed choice here.
 */
export const PodGoneBlock = ({ count, remove }: { count: number; remove: () => Promise<number> }) => {
  const one = count === 1;
  return (
    <div className="flex flex-col gap-2" data-testid="pod-gone">
      <p role="status" aria-live="polite" className="text-sm text-base-fg/80">
        {count} {one ? "item is" : "items are"} no longer in ArtCraft but still in your pod.
      </p>
      <ConfirmAction
        label="Remove from my pod"
        confirm={`Remove ${count} ${one ? "copy" : "copies"}`}
        cancel={one ? "Keep it" : "Keep them"}
        title="Confirm removing copies from your pod"
        danger
        run={remove}
      >
        This deletes {one ? "the copy" : `${count} copies`} from your pod and cannot be undone. Nothing changes in ArtCraft.
      </ConfirmAction>
    </div>
  );
};
