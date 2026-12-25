import type { Notice } from "@storyteller/pod-session";
import { toast } from "@storyteller/ui-toaster";

/**
 * Longer than the toaster's two seconds: a notice about connecting or disconnecting comes while the
 * window is being built again, and was gone before the page was there to read.
 */
const SHOWN_FOR_MS = 7_000;

/** Pass the returned id to replace an earlier notice about the same action. */
export function notifyPodNotice(notice: Notice, id?: string): string {
  const options = { duration: SHOWN_FOR_MS, position: "bottom-left", ...(id && { id }) } as const;
  return notice.level === "success" ? toast.success(notice.message, options) : toast.error(notice.message, options);
}
