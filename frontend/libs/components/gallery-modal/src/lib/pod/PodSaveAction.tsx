// AUTHORED-BY Claude Opus 5.5
import { POD_SAVE_MAX_BYTES, podAssetKey, type PodAsset, type PodDiskSaver, type PodLibrary } from "@storyteller/pod-gallery";
import { savePodOriginal, type PodSaveErrorKind } from "@storyteller/pod-gallery/media";
import { useCallback, useEffect, useRef, useState } from "react";
import { describeSaveError, SAVE_LABEL, SAVED_TEXT, SAVING_TEXT } from "./podMessages";

type SaveState = { status: "idle" } | { status: "working" } | { status: "saved" } | { status: "error"; error: PodSaveErrorKind };

/**
 * One save at a time for the open item. Closing the viewer or moving to another item aborts a read
 * still in progress (nothing is handed to the app after that). A cancelled dialog goes back to idle
 * without a message: the person chose not to save, which is not a failure.
 */
export function usePodSave(library: PodLibrary, asset: PodAsset, saver: PodDiskSaver) {
  const [state, setState] = useState<SaveState>({ status: "idle" });
  const running = useRef<AbortController | null>(null);
  // Keyed on the item, not the object: a refreshed description of the same item must not abort a save.
  const key = podAssetKey(asset.ref);

  useEffect(() => {
    setState({ status: "idle" });
    return () => {
      running.current?.abort();
      running.current = null;
    };
  }, [library, key, saver]);

  const start = useCallback(() => {
    if (running.current) return;
    const abort = new AbortController();
    running.current = abort;
    setState({ status: "working" });
    void savePodOriginal(library, asset, saver, { signal: abort.signal }).then((result) => {
      if (running.current === abort) running.current = null;
      if (abort.signal.aborted) return;
      if (result.ok) setState(result.outcome === "saved" ? { status: "saved" } : { status: "idle" });
      else if (result.error === "aborted") setState({ status: "idle" });
      else setState({ status: "error", error: result.error });
    });
  }, [library, asset, saver]);

  return { state, start };
}

/** The live-region text for a save state. Never carries pod text. */
export function saveAnnouncement(state: SaveState): string {
  switch (state.status) {
    case "working":
      return SAVING_TEXT;
    case "saved":
      return SAVED_TEXT;
    case "error":
      return describeSaveError(state.error, POD_SAVE_MAX_BYTES);
    default:
      return "";
  }
}

/**
 * "Save to your computer" for the open pod item: the page reads the file and the app asks where to
 * put it in its own save dialog. The result is a line of text next to the button and is spoken
 * through the panel's live region.
 */
export function PodSaveAction({ library, asset, saver, announce }: { library: PodLibrary; asset: PodAsset; saver: PodDiskSaver; announce: (text: string) => void }) {
  const { state, start } = usePodSave(library, asset, saver);
  const announced = useRef("");
  useEffect(() => {
    const text = saveAnnouncement(state);
    if (text && text !== announced.current) announce(text);
    announced.current = text;
  }, [state, announce]);

  const working = state.status === "working";
  const line = saveAnnouncement(state);
  return (
    <div className="flex flex-col gap-2 text-sm">
      <button
        type="button"
        onClick={start}
        aria-disabled={working ? "true" : undefined}
        aria-describedby={line ? "pod-save-status" : undefined}
        className="self-start rounded-[3px] bg-ui-controls/60 px-3 py-1.5 text-left text-sm hover:bg-ui-controls aria-disabled:cursor-wait"
      >
        {SAVE_LABEL}
      </button>
      {line && (
        <p id="pod-save-status" data-testid="pod-save-status" className="break-words text-xs text-base-fg/80">
          {working ? `${line}…` : line}
        </p>
      )}
    </div>
  );
}
