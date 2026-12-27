// AUTHORED-BY Claude Opus 5.6
import { POD_SAVE_MAX_BYTES, podAssetKey, type PodAsset, type PodDeleteOutcome, type PodLibrary, usePodDeleter, usePodDiskSaver } from "@storyteller/pod-gallery";
import { type PodSaveErrorKind, savePodOriginal } from "@storyteller/pod-gallery/media";
import { ADD_LABEL, ALREADY_TEXT, describeAway, describeFailures, describeProgress, type HostedItem, SUCCESS_TEXT, usePodUploads } from "@storyteller/pod-relay";
import { isActionReminderOpen, showActionReminder } from "@storyteller/ui-action-reminder-modal";
import { toast } from "@storyteller/ui-toaster";
import { ArrowDownToLineIcon, BoxIcon, GlobeIcon, ImagePlusIcon, type LucideIcon, PencilIcon, PlusIcon, Trash2Icon, VideoIcon, WandSparklesIcon } from "lucide-react";
import { createElement, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { speakOutside } from "./podAnnounce";
import { USABLE_KINDS } from "./podHosted";
import { assetLabel } from "./podKinds";
import { boardsUnknown, CHOOSING_FOLDER, FOLDER_FAILED, DELETE_LABEL, deleteDetail, deleteTitle, DELETING_TEXT, describeBoardsLosing, describeDelete, describeDeleteMany, describeDeletingMany, describeSaveError, describeSaveMany, describeSavingMany, OTHER_COMPUTER_TITLE, otherComputerDetail, SAVE_LABEL, SAVE_STOPPED, SAVED_TEXT, SAVING_TEXT } from "./podMessages";

/** The job of several items at once: it belongs to none of them. */
const SEVERAL = "several";

/** Why a save was stopped when nobody cancelled it: the gallery shows another account's pod now. */
const ANOTHER_LIBRARY = "another library";
const CLOSED = "gallery closed";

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

/** A batch result can still be on screen after its selection changes. */
type JobState = Omit<PodJob, "text"> & { text: string | ((selected: readonly PodAsset[]) => string) };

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
  onSaved,
  ticked,
  announce,
}: {
  library: PodLibrary | null;
  handlers: PodHostedHandlers;
  onImported?: () => void;
  /** The item is gone from the pod (or is going): it leaves the list. */
  onDeleted: (asset: PodAsset) => void;
  /** One of several items is on the computer now. */
  onSaved: (asset: PodAsset) => void;
  ticked: readonly PodAsset[];
  announce: (text: string) => void;
}) {
  const [job, setJob] = useState<JobState | null>(null);
  const busy = useRef(false);
  const saver = usePodDiskSaver();
  const deleter = usePodDeleter();
  const saving = useRef<AbortController | null>(null);
  // A save belongs to its library. `library` is null while the list is read again, which stops nothing.
  const savingFrom = useRef<PodLibrary | null>(null);
  useEffect(() => {
    if (library && savingFrom.current && savingFrom.current !== library) saving.current?.abort(ANOTHER_LIBRARY);
  }, [library]);
  const deleting = useRef<AbortController | null>(null);
  useEffect(() => () => saving.current?.abort(CLOSED), []);
  const uploads = usePodUploads((outcome) => {
    busy.current = false;
    setJob(null);
    const text = describeAway(outcome);
    if (text) speakOutside(text);
    if (outcome.sent > 0) onImported?.();
  });
  const { progress } = uploads;
  const shown = useMemo<PodJob | null>(() => {
    if (!job) return null;
    if (job.status === "working" && progress) return { ...job, text: describeProgress(progress) };
    return { ...job, text: typeof job.text === "function" ? job.text(ticked) : job.text };
  }, [job, progress, ticked]);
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
  const end = (key: string, status: "done" | "error", text: JobState["text"]) => {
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

  const save = async (asset: PodAsset, selected = false) => {
    if (!library || !saver) return;
    const key = begin(asset, SAVING_TEXT);
    if (key === null) return;
    const abort = new AbortController();
    saving.current = abort;
    savingFrom.current = library;
    const result = await savePodOriginal(library, asset, saver, { signal: abort.signal });
    if (saving.current === abort) {
      saving.current = null;
      savingFrom.current = null;
    }
    if (selected && result.ok && result.outcome === "saved") onSaved(asset);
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

  /** Ask before reading any originals. Each file is read and released before the next one. */
  const saveMany = async (assets: readonly PodAsset[]) => {
    if (assets.length === 1) return save(assets[0], true);
    if (!library || !saver?.chooseFolder || assets.length === 0 || busy.current) return;
    busy.current = true;
    const abort = new AbortController();
    saving.current = abort;
    savingFrom.current = library;
    const { signal } = abort;
    const errors: PodSaveErrorKind[] = [];
    const remaining = new Set(assets);
    let stopped = false;
    setJob({ key: SEVERAL, status: "working", text: CHOOSING_FOLDER, cancellable: false });
    try {
      const folder = await saver.chooseFolder(assets.length).catch(() => "failed" as const);
      if (folder === "cancelled") return end(SEVERAL, "done", "");
      if (folder === "failed") return end(SEVERAL, "error", FOLDER_FAILED);
      try {
        for (const [index, asset] of assets.entries()) {
          if (signal.aborted) break;
          setJob({ key: SEVERAL, status: "working", text: describeSavingMany(index + 1, assets.length), cancellable: true });
          const result = await savePodOriginal(library, asset, folder, { signal });
          if (result.ok && result.outcome === "saved") {
            remaining.delete(asset);
            onSaved(asset);
          } else if (!result.ok && result.error !== "aborted") errors.push(result.error);
          stopped = signal.aborted || (result.ok ? result.outcome === "cancelled" : result.error === "aborted");
          // A lost session, unreachable pod or expired folder affects every remaining file.
          if (stopped || (!result.ok && ["sign-in", "offline", "unavailable"].includes(result.error))) break;
        }
      } finally {
        await folder.close().catch(() => undefined);
      }
    } finally {
      saving.current = null;
      savingFrom.current = null;
    }
    const saved = assets.length - remaining.size;
    const report = (selected: readonly PodAsset[]) => describeSaveMany({
      total: assets.length, saved, stopped, errors,
      stillSelected: selected.filter((asset) => remaining.has(asset)).length === remaining.size,
    });
    const empty = saved === 0 && errors.length === 0;
    if (signal.reason === CLOSED) {
      if (!empty) {
        const notify = saved === assets.length ? toast.success : toast.error;
        notify(report([]), { duration: 12_000, position: "bottom-left" });
      }
      return;
    }
    if (signal.reason === ANOTHER_LIBRARY) return end(SEVERAL, "error", empty ? SAVE_STOPPED : `${SAVE_STOPPED} ${report([])}`);
    end(SEVERAL, errors.length > 0 ? "error" : "done", empty ? "" : report);
  };

  /** One after another; Cancel lets the one under way finish and leaves the rest. */
  const removeMany = async (assets: readonly PodAsset[]) => {
    if (!deleter || busy.current) return;
    busy.current = true;
    const abort = new AbortController();
    deleting.current = abort;
    const outcomes: PodDeleteOutcome[] = [];
    for (const asset of assets) {
      if (abort.signal.aborted) break;
      setJob({ key: SEVERAL, status: "working", text: describeDeletingMany(outcomes.length + 1, assets.length), cancellable: true });
      const outcome = await deleter(asset).catch(() => "failed" as const);
      outcomes.push(outcome);
      if (outcome === "deleted" || outcome === "finishing") onDeleted(asset);
    }
    if (deleting.current === abort) deleting.current = null;
    const clean = outcomes.every((one) => one === "deleted" || one === "finishing");
    const text = describeDeleteMany({ total: assets.length, outcomes, stopped: outcomes.length < assets.length });
    end(SEVERAL, clean ? "done" : "error", text);
    // The person asked for all of them, so closing the gallery did not stop it: this is still heard then.
    announce(text);
  };

  const askToDelete = async (assets: readonly PodAsset[]) => {
    if (busy.current || !deleter || assets.length === 0) return;
    const count = assets.length;
    const boards = await Promise.all(assets.map((asset) => deleter.boardsShowing?.(asset) ?? Promise.resolve([]))).then(
      (names) => describeBoardsLosing([...new Set(names.flat())], count),
      () => boardsUnknown(count),
    );
    if (busy.current) return;
    showActionReminder({
      reminderType: "default",
      // The name is pod text: a text node, never markup.
      title: deleteTitle(assets.map(assetLabel)),
      message: createElement(
        "div",
        { className: "space-y-3 break-words text-sm text-base-fg/80" },
        boards ? createElement("p", null, boards) : null,
        createElement("p", null, deleteDetail(count)),
        createElement(
          "details",
          { className: "text-base-fg/70" },
          createElement("summary", { className: "cursor-pointer" }, OTHER_COMPUTER_TITLE),
          createElement("p", { className: "mt-1" }, otherComputerDetail(count)),
        ),
      ),
      primaryActionText: "Delete",
      primaryActionIcon: Trash2Icon,
      secondaryActionText: "Cancel",
      primaryActionBtnClassName: "bg-red text-white hover:bg-red/90",
      onPrimaryAction: () => {
        isActionReminderOpen.value = false;
        void (count === 1 ? remove(assets[0]!) : removeMany(assets));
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
    if (deleter) actions.push({ id: "delete", label: DELETE_LABEL, icon: Trash2Icon, group: "delete", uploads: false, run: () => void askToDelete([asset]) });
    return actions;
  };

  const cancelUploads = uploads.cancel;
  const cancel = useCallback(() => {
    cancelUploads();
    saving.current?.abort();
    deleting.current?.abort();
  }, [cancelUploads]);
  const dismiss = useCallback(() => setJob((current) => (current?.status === "working" ? current : null)), []);
  return {
    actionsFor,
    /** For several items; absent when this window cannot do it. */
    saveMany: saver?.chooseFolder && library?.saveLoader ? (assets: readonly PodAsset[]) => void saveMany(assets) : undefined,
    deleteMany: deleter ? (assets: readonly PodAsset[]) => void askToDelete(assets) : undefined,
    job: shown,
    cancel,
    dismiss,
  };
}

export type PodActions = ReturnType<typeof usePodActions>;
