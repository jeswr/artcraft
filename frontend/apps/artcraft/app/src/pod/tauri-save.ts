// AUTHORED-BY Claude Opus 5.5
import { invoke } from "@tauri-apps/api/core";
import { POD_SAVE_MAX_BYTES, type PodDiskSaveAnswer, type PodDiskSaver } from "@storyteller/pod-gallery";

type Invoke = (command: string, args?: Uint8Array) => Promise<unknown>;

/** The command that shows the native save dialog and writes the bytes it was sent. */
export const SAVE_COMMAND = "pod_save_file_command";

/**
 * Saves a pod item's bytes through the app. The request body is raw bytes: the suggested name's
 * UTF-8 length (4 bytes, big-endian), the name, then the file. No URL and no path is sent: Rust never
 * fetches anything (it has no pod credentials) and the place to save is chosen in its own dialog.
 * Over the cap nothing is sent. Any answer it does not know is a failed write.
 */
export function createTauriPodDiskSaver(call: Invoke = (command, body) => invoke(command, body)): PodDiskSaver {
  return {
    async save({ bytes, suggestedName }): Promise<PodDiskSaveAnswer> {
      if (bytes.byteLength > POD_SAVE_MAX_BYTES) return "too-large";
      const name = new TextEncoder().encode(suggestedName);
      const body = new Uint8Array(4 + name.byteLength + bytes.byteLength);
      new DataView(body.buffer).setUint32(0, name.byteLength);
      body.set(name, 4);
      body.set(bytes, 4 + name.byteLength);
      let answer: unknown;
      try {
        answer = await call(SAVE_COMMAND, body);
      } catch (error) {
        return error === "too_large" ? "too-large" : "failed";
      }
      if (answer === "saved") return "saved";
      if (answer === "cancelled") return "cancelled";
      return "failed";
    },
  };
}
