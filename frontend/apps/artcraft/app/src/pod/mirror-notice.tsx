// AUTHORED-BY Claude Opus 5.6
import type { MirrorNotice, ReplacedBoard } from "@storyteller/pod-mirror";
import { boardUpdatedNotice, mirrorNoticeText, OPEN_MY_POD_NOTICE_ID } from "@storyteller/pod-mirror-ui";
import { openPodSettings } from "@storyteller/pod-session";
import { openMyPod } from "@storyteller/ui-gallery-modal";
import { toast } from "@storyteller/ui-toaster";
import { answerBoardOffer, type BoardOffer, nextBoardOffer } from "./board-offers";
import { moodboardSeamNow } from "./board-seams";

/** Long enough to read it and reach the button. */
const SHOWN_MS = 12_000;
const BOARD_NOTICE = "artcraft-board-update";
const BOARD_OPTIONS = { id: BOARD_NOTICE, duration: Infinity, position: "bottom-left", style: { maxWidth: "min(480px, calc(100vw - 24px))" } } as const;
const RESULT = { duration: 7_000, position: "bottom-left" } as const;

/** Shows what the copy to the pod has to say, wherever the person is, with a button that goes there. */
export function showMirrorNotice(notice: MirrorNotice): void {
  const { message, action } = mirrorNoticeText(notice);
  if (!action) {
    toast.success(message);
    return;
  }
  const id = action.opens === "pod" ? OPEN_MY_POD_NOTICE_ID : undefined;
  toastWithButton(message, action.label, () => {
    if (action.opens === "pod") openMyPod();
    else openPodSettings();
  }, id);
}

/** Show one offer at a time. The previous board stays in local storage while the notice is away. */
export function resumeBoardOffers(ownerId: string | null): () => void {
  const first = ownerId ? nextBoardOffer(ownerId) : null;
  if (first) showOffer(first);
  return () => toast.remove(BOARD_NOTICE);
}

export function showBoardUpdated(name: string, replaced: ReplacedBoard): void {
  const owner = replaced.board.ownerId;
  const first = owner ? nextBoardOffer(owner) : null;
  if (first) showOffer(first);
  // Still let the person keep it if storage became unavailable after the swap.
  else showOffer({ name, replaced, id: crypto.randomUUID(), order: 0 }, false);
}

function showOffer(offer: BoardOffer, stored = true): void {
  const { id, name, replaced: { copyName, board, canvas } } = offer;
  const text = boardUpdatedNotice(name);
  let done = false;
  const answer = (keep: boolean) => {
    if (done) return;
    const seam = moodboardSeamNow();
    // Saving the new board may have succeeded just before a reload or a failed storage removal.
    const save = () => Boolean(seam?.source?.get(id)) || (seam?.keep?.({ board, canvas }, { id, name: copyName }) ?? false);
    done = stored ? answerBoardOffer(offer, keep ? save : null) : !keep || save();
    if (!done) {
      toast.error(keep ? text.notKept : text.notDiscarded, RESULT);
      return;
    }
    toast.remove(BOARD_NOTICE);
    if (keep) toast.success(text.kept(copyName), RESULT);
    const next = board.ownerId && nextBoardOffer(board.ownerId);
    // Never put another destructive action under a second click on the same spot.
    if (next) toast.success(
      () => (
        <button type="button" className="rounded-[3px] font-semibold text-blue-700 underline underline-offset-2" onClick={() => showOffer(next)}>
          {text.reviewNext}
        </button>
      ),
      BOARD_OPTIONS,
    );
  };
  toast.success(
    () => (
      <span className="flex min-w-0 flex-col gap-2">
        <span className="[overflow-wrap:anywhere]">{text.message}</span>
        <span className="flex flex-wrap gap-x-4 gap-y-2">
          <button type="button" className="rounded-[3px] font-semibold text-blue-700 underline underline-offset-2" onClick={() => answer(true)}>
            {text.keep}
          </button>
          <button type="button" className="rounded-[3px] text-gray-700 underline underline-offset-2" onClick={() => answer(false)}>
            {text.decline}
          </button>
        </span>
        {/* The bottom line occupies the previous “Review next version” hit area, even when the buttons wrap. */}
        <span>{text.reminder}</span>
      </span>
    ),
    BOARD_OPTIONS,
  );
}

function toastWithButton(message: string, label: string, onPress: () => void, id?: string): void {
  toast.success(
    (shown) => (
      <span className="flex items-center gap-3">
        <span>{message}</span>
        <button
          type="button"
          className="shrink-0 rounded-[3px] px-1 font-semibold text-blue-700 underline underline-offset-2"
          onClick={() => {
            onPress();
            toast.dismiss(shown.id);
          }}
        >
          {label}
        </button>
        <button type="button" aria-label="Close" className="shrink-0 rounded-[3px] px-1.5 text-lg leading-none text-gray-600 hover:text-black" onClick={() => toast.dismiss(shown.id)}>
          <span aria-hidden="true">×</span>
        </button>
      </span>
    ),
    { duration: SHOWN_MS, position: "bottom-left", ...(id && { id }) },
  );
}
