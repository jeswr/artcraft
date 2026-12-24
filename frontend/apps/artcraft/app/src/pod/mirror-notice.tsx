// AUTHORED-BY Claude Opus 5.6
import type { MirrorNotice } from "@storyteller/pod-mirror";
import { mirrorNoticeText } from "@storyteller/pod-mirror-ui";
import { openPodSettings } from "@storyteller/pod-session";
import { openMyPod } from "@storyteller/ui-gallery-modal";
import { toast } from "@storyteller/ui-toaster";

/** Long enough to read it and reach the button. */
const SHOWN_MS = 12_000;

/** Shows what the copy to the pod has to say, wherever the person is, with a button that goes there. */
export function showMirrorNotice(notice: MirrorNotice): void {
  const { message, action } = mirrorNoticeText(notice);
  if (!action) {
    toast.success(message);
    return;
  }
  toast.success(
    (shown) => (
      <span className="flex items-center gap-3">
        <span>{message}</span>
        <button
          type="button"
          className="shrink-0 rounded-[3px] px-1 font-semibold text-blue-700 underline underline-offset-2"
          onClick={() => {
            toast.dismiss(shown.id);
            if (action.opens === "pod") openMyPod();
            else openPodSettings();
          }}
        >
          {action.label}
        </button>
      </span>
    ),
    { duration: SHOWN_MS },
  );
}
