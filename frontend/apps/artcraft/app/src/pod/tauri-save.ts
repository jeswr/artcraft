// AUTHORED-BY Claude Opus 5.5
import { invoke } from "@tauri-apps/api/core";
import { POD_SAVE_MAX_BYTES, type PodDiskSaveAnswer, type PodDiskSaver } from "@storyteller/pod-gallery";

type Invoke = (command: string, body: Uint8Array, options: { headers: Record<string, string> }) => Promise<unknown>;

/** The command that shows the native save dialog and writes the bytes it was sent. */
export const SAVE_COMMAND = "pod_save_file_command";
/** The request header carrying the suggested name, percent-encoded. */
export const NAME_HEADER = "x-pod-name";

/**
 * Saves a pod item's bytes through the app. The request body is the file itself, unframed (no
 * extra copy of it is made), and the suggested name travels in the `x-pod-name` header,
 * percent-encoded. No URL and no path is sent: Rust never fetches anything (it has no pod
 * credentials) and the place to save is chosen in its own dialog. Over the cap nothing is sent.
 *
 * The app's refusals are words: `too_large`, `write_failed` (nothing left behind), `not_allowed` and
 * `malformed` (the request was refused before anything was written). A name that cannot be encoded
 * is refused locally. An unrecognized IPC error or answer is `unknown`: the app may already have
 * written the file.
 */
export function createTauriPodDiskSaver(call: Invoke = (command, body, options) => invoke(command, body, options)): PodDiskSaver {
  return {
    async save({ bytes, suggestedName }): Promise<PodDiskSaveAnswer> {
      if (bytes.byteLength > POD_SAVE_MAX_BYTES) return "too-large";
      let encodedName: string;
      try {
        encodedName = encodeURIComponent(suggestedName);
      } catch {
        return "refused";
      }
      let answer: unknown;
      try {
        answer = await call(SAVE_COMMAND, bytes, { headers: { [NAME_HEADER]: encodedName } });
      } catch (error) {
        switch (error) {
          case "too_large":
            return "too-large";
          case "write_failed":
            return "failed";
          case "not_allowed":
          case "malformed":
            return "refused";
          default:
            return "unknown";
        }
      }
      if (answer === "saved") return "saved";
      if (answer === "cancelled") return "cancelled";
      return "unknown";
    },
  };
}
