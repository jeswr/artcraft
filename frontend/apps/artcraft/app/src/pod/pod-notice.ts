import type { Notice } from "@storyteller/pod-session";
import { toast } from "@storyteller/ui-toaster";

/**
 * Longer than the toaster's two seconds: a notice about connecting or disconnecting comes while the
 * window is being built again, and was gone before the page was there to read.
 */
const SHOWN_FOR_MS = 7_000;

/** Shows a session notice as a toast, wherever the person is in the app. */
export function notifyPodNotice(notice: Notice): void {
  if (notice.level === "success") toast.success(notice.message, { duration: SHOWN_FOR_MS });
  else toast.error(notice.message, { duration: SHOWN_FOR_MS });
}
