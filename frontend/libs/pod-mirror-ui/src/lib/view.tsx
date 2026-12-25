import type { BoardCopyState, BoardMirrorSummary, BoardRetryResult, ItemState, MirrorSummary, NotCopiedItem, SceneMirrorSummary, SceneRetryAction } from '@storyteller/pod-mirror';
import { createContext, type ReactNode, useContext, useSyncExternalStore } from 'react';

/** Why copying to the pod cannot run on this computer. */
export type MirrorUnavailableReason = 'load' | 'journal' | 'start';

/** Controls for "copy my existing library to my pod". */
export interface PodImportControls {
  /** How many items the hosted library holds, when that is cheaply known. */
  estimate(): Promise<{ total: number | null }>;
  start(total: number | null): Promise<boolean>;
  pause(): Promise<void>;
  resume(): Promise<boolean>;
  cancel(): Promise<void>;
}

/** What the board line needs from the board copier (`BoardMirror` satisfies the first four). */
export interface BoardCopyView {
  stateOf(boardId: string): BoardCopyState | undefined;
  summary(): BoardMirrorSummary;
  subscribe(listener: () => void): () => void;
  /** Only the Replace action authorizes overwriting the version that prompted it. */
  retry(boardId: string, action: 'retry' | 'replace'): Promise<BoardRetryResult>;
  keepPodCopy(boardId: string, copyId: string): Promise<void>;
  confirmDelete(boardId: string, copyId: string): Promise<void>;
  /** Shows the question at once when a check of the pod found another version (`checkPodVersion`). */
  noteConflict?(boardId: string): Promise<void>;
  /** Saves a board again whose copy is gone from the pod; only the person decides that. */
  saveAgain?(boardId: string): Promise<void>;
  /** Assigns a board made without an account to the signed-in account, so it is copied (D1). */
  assign?(boardId: string): void;
}

/** What Settings needs from the scene copier (`SceneMirror` satisfies it). */
export interface SceneCopyView {
  summary(): SceneMirrorSummary;
  subscribe(listener: () => void): () => void;
  /** Only `replace` authorizes overwriting a pod copy that something else changed; `leave` keeps that copy. */
  retry(token: string, action: SceneRetryAction): void;
  /** Asks the pod again whether the library is private. */
  recheck(): void;
}

/** What the gallery and settings need from a mirror. `PodMirror` satisfies it. */
export interface PodMirrorView {
  stateOf(token: string): ItemState | undefined;
  summary(): MirrorSummary;
  subscribe(listener: () => void): () => void;
  retry(token: string): Promise<void>;
  /** Puts every failed item back in the queue; resolves with how many. */
  retryAllFailed(): Promise<number>;
  /** Removes the pod copies of items ArtCraft no longer lists, after the person confirmed; resolves with how many. */
  removeGoneFromPod(): Promise<number>;
  /** Calls the listener with the description's address of each item that was just saved to the pod. */
  onSaved?(listener: (descriptionUrl: string) => void): () => void;
  /** How many of these items take their pod copy with them when they are deleted in ArtCraft. */
  copiesDeletedWith?(tokens: readonly string[]): number;
  /** How many of those stay after all, because another account on this computer uses the same copy. */
  copiesKeptForOthers?(tokens: readonly string[]): Promise<number>;
  /**
   * After the pod check found much of the library missing from the pod (`summary.libraryMissing`):
   * copies those items again, on the person's say-so; resolves with how many were queued.
   */
  copyAgain?(): Promise<number>;
  /** The items that are not in the pod, or not up to date there, with their names and why. */
  notCopied?(): Promise<readonly NotCopiedItem[]>;
  /** Asks the pod again now, and lifts an exposure pause. */
  recheckExposure(): void;
  /** The person says the container is private, for a pod that cannot say; resolves false if nothing was waiting. */
  confirmPrivate(): Promise<boolean>;
  /** Present when the mirror can copy the existing library. */
  import?: PodImportControls;
  /** True when copying cannot run here; `unavailableReason` says why. */
  unavailable?: boolean;
  /**
   * Why copying cannot run: its code could not be loaded (`load`), the local record could not be opened
   * (`journal`), or it failed to start for another reason (`start`). Absent means `journal`.
   */
  unavailableReason?: MirrorUnavailableReason;
  /** Purges this account's journal after the person confirms. */
  forgetAccount(): Promise<void>;
  /** Present while the board copier runs. Without it, boards themselves are not copied. */
  boards?: BoardCopyView;
  /** The copier of 3D scenes; `failed` when it could not start, so scenes are not copied. Absent until it is known. */
  scenes?: SceneCopyView | 'failed';
}

const PodMirrorViewContext = createContext<PodMirrorView | null>(null);

/** Makes a mirror's item states available below it. Without one, nothing pod-related renders. */
export function PodMirrorViewProvider({ view, children }: { view: PodMirrorView | null; children: ReactNode }) {
  return <PodMirrorViewContext.Provider value={view}>{children}</PodMirrorViewContext.Provider>;
}

export function usePodMirrorView(): PodMirrorView | null {
  return useContext(PodMirrorViewContext);
}

const none = () => () => undefined;
const nothing = () => undefined;

/** The state of one hosted item, or undefined when no pod is connected or it is not journalled. */
export function usePodItemState(token: string | undefined): ItemState | undefined {
  const view = usePodMirrorView();
  return useSyncExternalStore(
    view ? view.subscribe : none,
    () => (view && token ? view.stateOf(token) : undefined),
    nothing,
  );
}

/** Counts and pause reason, or null when no pod is connected. */
export function usePodMirrorSummary(): MirrorSummary | null {
  const view = usePodMirrorView();
  return useSyncExternalStore(
    view ? view.subscribe : none,
    () => (view ? view.summary() : null),
    () => null,
  );
}
