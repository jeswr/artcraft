// AUTHORED-BY Claude Opus 5.6
import { POD_SAVE_MAX_BYTES, podAssetKey, type PodAsset, type PodLibrary, usePodDeleter, usePodDiskSaver } from "@storyteller/pod-gallery";
import { savePodOriginal } from "@storyteller/pod-gallery/media";
import { ADD_LABEL, ALREADY_TEXT, describeAway, describeFailures, describeProgress, type HostedItem, SUCCESS_TEXT, usePodUploads } from "@storyteller/pod-relay";
import { isActionReminderOpen, showActionReminder } from "@storyteller/ui-action-reminder-modal";
import { ArrowDownToLineIcon, BoxIcon, GlobeIcon, ImagePlusIcon, type LucideIcon, PencilIcon, PlusIcon, Trash2Icon, VideoIcon, WandSparklesIcon } from "lucide-react";
import { createElement, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { speakOutside } from "./podAnnounce";
import { USABLE_KINDS } from "./podHosted";
import { assetLabel } from "./podKinds";
import { BOARDS_UNKNOWN, DELETE_DETAIL, DELETE_LABEL, DELETE_TITLE, DELETING_TEXT, describeBoardsLosing, describeDelete, describeSaveError, SAVE_LABEL, SAVE_STOPPED, SAVED_TEXT, SAVING_TEXT } from "./podMessages";

/** Why a save was stopped when nobody cancelled it: the gallery shows another account's pod now. */
const ANOTHER_LIBRARY = "another library";

type HostedHandler = (url: string, mediaId?: string) => Promise<void> | void;

/** What the ArtCraft library offers for an item, as the app passes it to the gallery. A missing one is not offered here either. */
export interface PodHostedHandlers {
  onEditClicked?: HostedHandler;
  onTurnIntoVideoClicked?: HostedHandler;
  onRemoveBackgroundClicked?: HostedHandler;
  onMake3DObjectClicked?: HostedHandler;
  onMake3DWorldClicked?: HostedHandler;
  onAddToSceneClicked?: HostedHandler;
}

export interface PodAction {
  readonly id: string;
  readonly label: string;
  readonly icon: LucideIcon;
  /** `use`: uploads, then goes on in ArtCraft. `keep`: about the file itself. `delete`: apart from the rest. */
  readonly group: "use" | "keep" | "delete";
  /** True when it uploads the item: whatever shows it also shows the upload note. */
  readonly uploads: boolean;
  /** The first action of a kind is drawn as the main one. */
  readonly primary?: boolean;
  run(): void;
}

/** The one thing being done to an item, and what came of the last one. */
export interface PodJob {
  readonly key: string;
  readonly status: "working" | "done" | "error";
  readonly text: string;
  /** False for a deletion: once asked for, it is not taken back half-way. */
  readonly cancellable: boolean;
}

/**
 * What can be done with a pod item, for the viewer and the tiles alike: only what works for its kind
 * and in this window is listed. One thing runs at a time; it belongs to the gallery, not to the viewer,
 * so closing the viewer does not stop it, and its progress and result stay readable.
 *
 * Everything that hands an item to ArtCraft goes through the relay's upload first (`usePodUploads`); the
 * hosted handlers then get the hosted item's address and token, as they do from the ArtCraft library.
 */
export function usePodActions({
  library,
  handlers,
  onImported,
  onDeleted,
  announce,
}: {
  library: PodLibrary | null;
  handlers: PodHostedHandlers;
  onImported?: () => void;
  /** The item is gone from the pod (or is going): it leaves the list. */
  onDeleted: (asset: PodAsset) => void;
  announce: (text: string) => void;
}) {
  const [job, setJob] = useState<PodJob | null>(null);
  const busy = useRef(false);
  const saver = usePodDiskSaver();
  const deleter = usePodDeleter();
  const saving = useRef<AbortController | null>(null);
  // A save belongs to its library. `library` is null while the list is read again, which stops nothing.
  const savingFrom = useRef<PodLibrary | null>(null);
  useEffect(() => {
    if (library && savingFrom.current && savingFrom.current !== library) saving.current?.abort(ANOTHER_LIBRARY);
  }, [library]);
  useEffect(() => () => saving.current?.abort(), []);
  const uploads = usePodUploads((outcome) => {
    busy.current = false;
    setJob(null);
    const text = describeAway(outcome);
    if (text) speakOutside(text);
    if (outcome.sent > 0) onImported?.();
  });
  const { progress } = uploads;
  const shown = useMemo<PodJob | null>(() => (job?.status === "working" && progress ? { ...job, text: describeProgress(progress) } : job), [job, progress]);
  const spoken = shown?.text ?? "";
  // Also when there is nothing left to say: what the list says is heard again then.
  useEffect(() => announce(spoken), [spoken, announce]);

  const begin = (asset: PodAsset, text: string, cancellable = true): string | null => {
    if (busy.current) return null;
    busy.current = true;
    const key = podAssetKey(asset.ref);
    setJob({ key, status: "working", text, cancellable });
    return key;
  };
  const end = (key: string, status: "done" | "error", text: string) => {
    busy.current = false;
    setJob(text ? { key, status, text, cancellable: false } : null);
  };

  const upload = async (asset: PodAsset, then?: HostedHandler) => {
    const key = begin(asset, describeProgress({ done: 0, total: 1, stage: null }));
    if (key === null) return;
    const outcome = await uploads.run([asset]);
    if (!outcome) return;
    if (outcome.sent > 0) onImported?.();
    const item: HostedItem | undefined = outcome.items[0]?.item;
    if (!item) return end(key, "error", describeFailures(outcome));
    if (!then) return end(key, "done", outcome.sent > 0 ? SUCCESS_TEXT : ALREADY_TEXT);
    // These take a picture; what the bytes are decides, not what the pod called them.
    if (item.kind !== asset.kind) return end(key, "error", "This file is not what its pod entry says, so it can't be used for that.");
    end(key, "done", "");
    await then(item.url, item.mediaToken);
  };

  const save = async (asset: PodAsset) => {
    if (!library || !saver) return;
    const key = begin(asset, SAVING_TEXT);
    if (key === null) return;
    const abort = new AbortController();
    saving.current = abort;
    savingFrom.current = library;
    const result = await savePodOriginal(library, asset, saver, { signal: abort.signal });
    if (saving.current === abort) saving.current = null;
    // Closing the save dialog, or cancelling here, is not a failure.
    if (result.ok) return end(key, "done", result.outcome === "saved" ? SAVED_TEXT : "");
    end(key, "error", result.error === "aborted" ? (abort.signal.reason === ANOTHER_LIBRARY ? SAVE_STOPPED : "") : describeSaveError(result.error, POD_SAVE_MAX_BYTES));
  };

  const remove = async (asset: PodAsset) => {
    if (!deleter) return;
    const key = begin(asset, DELETING_TEXT, false);
    if (key === null) return;
    const outcome = await deleter(asset).catch(() => "failed" as const);
    const gone = outcome === "deleted" || outcome === "finishing";
    if (gone) onDeleted(asset);
    end(key, gone ? "done" : "error", describeDelete(outcome, assetLabel(asset)));
  };

  const askToDelete = async (asset: PodAsset) => {
    if (busy.current || !deleter) return;
    const boards = await (deleter.boardsShowing?.(asset) ?? Promise.resolve([])).then(describeBoardsLosing, () => BOARDS_UNKNOWN);
    if (busy.current) return;
    showActionReminder({
      reminderType: "default",
      title: DELETE_TITLE,
      // The name is pod text: a text node, never markup.
      message: createElement("p", { className: "break-words text-sm text-white/70" }, [`${assetLabel(asset)}.`, boards, DELETE_DETAIL].filter(Boolean).join(" ")),
      primaryActionText: "Delete",
      primaryActionIcon: Trash2Icon,
      secondaryActionText: "Cancel",
      primaryActionBtnClassName: "bg-red text-white hover:bg-red/90",
      onPrimaryAction: () => {
        isActionReminderOpen.value = false;
        void remove(asset);
      },
    });
  };

  const actionsFor = (asset: PodAsset): PodAction[] => {
    const actions: PodAction[] = [];
    const usable = uploads.available && USABLE_KINDS.includes(asset.kind);
    if (usable) {
      const use = (id: string, label: string, icon: LucideIcon, handler: HostedHandler | undefined, primary = false) => {
        if (handler) actions.push({ id, label, icon, group: "use", uploads: true, primary, run: () => void upload(asset, handler) });
      };
      if (asset.kind === "image") {
        use("edit", "Edit image", PencilIcon, handlers.onEditClicked, true);
        use("video", "Make video", VideoIcon, handlers.onTurnIntoVideoClicked, true);
        use("background", "Remove background", WandSparklesIcon, handlers.onRemoveBackgroundClicked);
        use("3d", "Make 3D object", BoxIcon, handlers.onMake3DObjectClicked);
        use("world", "Make 3D world", GlobeIcon, handlers.onMake3DWorldClicked);
      }
      use("scene", "Add to scene", PlusIcon, handlers.onAddToSceneClicked);
      actions.push({ id: "add", label: ADD_LABEL, icon: ImagePlusIcon, group: "use", uploads: true, run: () => void upload(asset) });
    }
    if (saver && library?.saveLoader) actions.push({ id: "save", label: SAVE_LABEL, icon: ArrowDownToLineIcon, group: "keep", uploads: false, run: () => void save(asset) });
    if (deleter) actions.push({ id: "delete", label: DELETE_LABEL, icon: Trash2Icon, group: "delete", uploads: false, run: () => void askToDelete(asset) });
    return actions;
  };

  const cancelUploads = uploads.cancel;
  const cancel = useCallback(() => {
    cancelUploads();
    saving.current?.abort();
  }, [cancelUploads]);
  const dismiss = useCallback(() => setJob((current) => (current?.status === "working" ? current : null)), []);
  return { actionsFor, job: shown, cancel, dismiss };
}

export type PodActions = ReturnType<typeof usePodActions>;
