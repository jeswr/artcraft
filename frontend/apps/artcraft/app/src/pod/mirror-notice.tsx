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
  toastWithButton(message, action.label, { duration: SHOWN_MS }, () => {
    if (action.opens === "pod") openMyPod();
    else openPodSettings();
    return true;
  });
}

/** Longer: once it is gone, so is the old version. So it is out of the way of the board's own buttons, and can be closed. */
const UPDATED_SHOWN_MS = 60_000;

/**
 * Says that a board got the pod's newer version, which came unasked, and offers to keep the one that
 * was here as a board of its own.
 */
export function showBoardUpdated(name: string, replaced: ReplacedBoard): void {
  const text = boardUpdatedNotice(name);
  const id = crypto.randomUUID();
  let done = false;
  toastWithButton(text.message, text.keep, { duration: UPDATED_SHOWN_MS, position: "bottom-left", style: { maxWidth: 480 } }, () => {
    if (done) return true;
    const { copyName, ...was } = replaced;
    done = moodboardSeamNow()?.keep?.(was, { id, name: copyName }) ?? false;
    if (done) toast.success(text.kept(copyName), { duration: 7_000 });
    else toast.error(text.notKept, { duration: 7_000 });
    return done;
  });
}

type ToastOptions = NonNullable<Parameters<typeof toast.success>[1]>;

/** `onPress` says whether it worked. Once it has not, the notice stays until it does or is closed. */
function toastWithButton(message: string, label: string, options: ToastOptions, onPress: () => boolean): void {
  toast.success(
    (shown) => (
      <span className="flex items-center gap-3">
        <span>{message}</span>
        <button
          type="button"
          className="shrink-0 rounded-[3px] px-1 font-semibold text-blue-700 underline underline-offset-2"
          onClick={() => {
            if (onPress()) toast.dismiss(shown.id);
            else toastWithButton(message, label, { ...options, id: shown.id, duration: Infinity }, onPress);
          }}
        >
          {label}
        </button>
        <button type="button" aria-label="Close" className="shrink-0 rounded-[3px] px-1.5 text-lg leading-none text-gray-600 hover:text-black" onClick={() => toast.dismiss(shown.id)}>
          <span aria-hidden="true">×</span>
        </button>
      </span>
    ),
    options,
  );
}
