// AUTHORED-BY Claude Opus 5.6
import type { MirrorNotice, ReplacedBoard } from "@storyteller/pod-mirror";
import { boardUpdatedNotice, mirrorNoticeText } from "@storyteller/pod-mirror-ui";
import { openPodSettings } from "@storyteller/pod-session";
import { openMyPod } from "@storyteller/ui-gallery-modal";
import { toast } from "@storyteller/ui-toaster";
import { moodboardSeamNow } from "./board-seams";

/** Long enough to read it and reach the button. */
const SHOWN_MS = 12_000;

/** Shows what the copy to the pod has to say, wherever the person is, with a button that goes there. */
export function showMirrorNotice(notice: MirrorNotice): void {
  const { message, action } = mirrorNoticeText(notice);
  if (!action) {
    toast.success(message);
    return;
  }
  toastWithButton(message, action.label, SHOWN_MS, () => {
    if (action.opens === "pod") openMyPod();
    else openPodSettings();
  });
}

/** Longer: once it is gone, so is the old version. */
const UPDATED_SHOWN_MS = 30_000;

/**
 * Says that a board got the pod's newer version, which came unasked, and offers to keep the one that
 * was here as a board of its own.
 */
export function showBoardUpdated(name: string, replaced: ReplacedBoard): void {
  const text = boardUpdatedNotice(name);
  toastWithButton(text.message, text.keep, UPDATED_SHOWN_MS, () => {
    const { copyName, ...was } = replaced;
    const kept = moodboardSeamNow()?.keep?.(was, { id: crypto.randomUUID(), name: copyName }) ?? false;
    if (kept) toast.success(text.kept(copyName), { duration: 7_000 });
    else toast.error(text.notKept, { duration: 7_000 });
  });
}

function toastWithButton(message: string, label: string, duration: number, onPress: () => void): void {
  toast.success(
    (shown) => (
      <span className="flex items-center gap-3">
        <span>{message}</span>
        <button
          type="button"
          className="shrink-0 rounded-[3px] px-1 font-semibold text-blue-700 underline underline-offset-2"
          onClick={() => {
            toast.dismiss(shown.id);
            onPress();
          }}
        >
          {label}
        </button>
      </span>
    ),
    { duration },
  );
}
