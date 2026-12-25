// AUTHORED-BY Claude Opus 5.5
import { invoke } from "@tauri-apps/api/core";
import { POD_SAVE_MAX_BYTES, type PodDiskSaveAnswer, type PodDiskSaver, type PodSaveFile } from "@storyteller/pod-gallery";

type Invoke = (command: string, body: Uint8Array, options: { headers: Record<string, string> }) => Promise<unknown>;

type FolderInvoke = (command: string, args: { count: number } | { id: string }) => Promise<unknown>;

/** The command that shows the native save dialog and writes the bytes it was sent. */
export const SAVE_COMMAND = "pod_save_file_command";
/** The request header carrying the suggested name, percent-encoded. */
export const NAME_HEADER = "x-pod-name";
const FOLDER_HEADER = "x-pod-folder";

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
export function createTauriPodDiskSaver(
  call: Invoke = (command, body, options) => invoke(command, body, options),
  control: FolderInvoke = (command, args) => invoke(command, args),
): Required<PodDiskSaver> {
  const write = async ({ bytes, suggestedName }: PodSaveFile, folder?: string): Promise<PodDiskSaveAnswer> => {
    if (bytes.byteLength > POD_SAVE_MAX_BYTES) return "too-large";
    let encodedName: string;
    try {
      encodedName = encodeURIComponent(suggestedName);
    } catch {
      return "refused";
    }
    let answer: unknown;
    try {
      answer = await call(SAVE_COMMAND, bytes, { headers: { [NAME_HEADER]: encodedName, ...(folder ? { [FOLDER_HEADER]: folder } : {}) } });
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
  };

  return {
    save: (file) => write(file),
    async chooseFolder(count) {
      let id: unknown;
      try {
        id = await control("pod_choose_save_folder_command", { count });
      } catch {
        return "failed";
      }
      if (id === null) return "cancelled";
      if (typeof id !== "string" || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)) return "failed";
      let closed = false;
      return {
        save: (file) => closed ? Promise.resolve("refused") : write(file, id),
        async close() {
          if (closed) return;
          closed = true;
          // Native access also ends after the selection's last file or a period of inactivity.
          await control("pod_close_save_folder_command", { id }).catch(() => undefined);
        },
      };
    },
  };
}
