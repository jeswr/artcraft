// AUTHORED-BY Claude Opus 5.5
import type { BoardSource, LocalBoard, LocalBoardParts } from "@storyteller/pod-mirror";
import type { BoardDeleteGuardResult } from "@storyteller/ui-moodboard";

/**
 * The seams between the mood board page and the board copier (design phase 3, step 2). Only types
 * are imported here: the copier's code stays in the lazy pod runtime, and the moodboard's (with its
 * canvas engine) in the lazy mood board page, which registers itself when it loads.
 */
export interface MoodboardSeam {
  source: BoardSource;
  /** Assigns an unowned board to an account (D1). */
  assign(boardId: string, ownerId: string): void;
  /** Adds a board brought back from the pod, with its canvas; false when it was not added. */
  restore?(parts: LocalBoardParts): boolean;
  /** Puts the pod's version over the board with the same id, all or nothing; false when it was not replaced. */
  replace?(parts: LocalBoardParts): boolean;
  /** Adds a copy of a board as it is now, without a pod copy; false when it could not. `discard` takes it back. */
  copy?(boardId: string, as: { id: string; name: string }): boolean;
  discard?(boardId: string): void;
  /** Adds a board from what one was before the pod's version took its place; false when it could not. */
  keep?(was: LocalBoard, as: { id: string; name: string }): boolean;
  /** Shows a board of the library. */
  open?(boardId: string): void;
}

/** The moodboard's seam, once the mood board page has loaded in this session. */
export function moodboardSeamNow(): MoodboardSeam | null {
  return seam;
}

let seam: MoodboardSeam | null = null;
const registered = new Set<() => void>();

export function registerMoodboardSeam(next: MoodboardSeam): void {
  seam = next;
  for (const listener of [...registered]) listener();
}

/**
 * The board library as the copier sees it. Until the mood board page has loaded in this session it
 * lists no boards: nothing is written, and nothing is deleted (a missing board never deletes a pod
 * copy). When the page registers, the copier is told and walks every board.
 */
export const lateBoardSource: BoardSource = {
  list: () => seam?.source.list() ?? [],
  get: (boardId) => seam?.source.get(boardId),
  canvasFor: (boardId) => seam?.source.canvasFor(boardId) ?? null,
  recordCopyId: (boardId, copyId) => seam?.source.recordCopyId?.(boardId, copyId),
  subscribe(listener) {
    let inner = seam?.source.subscribe(listener);
    const onRegister = () => {
      inner?.();
      inner = seam?.source.subscribe(listener);
      listener();
    };
    registered.add(onRegister);
    return () => {
      registered.delete(onRegister);
      inner?.();
    };
  },
};

export function assignBoardToAccount(boardId: string, ownerId: string): void {
  seam?.assign(boardId, ownerId);
}

/** The running board copier, if any; registered by `PodMirrorHost`. */
export interface BoardDeleteRecorder {
  ownerId: string;
  recordDelete(boardId: string): Promise<void>;
}

let running: BoardDeleteRecorder | null = null;

export function setRunningBoardCopier(copier: BoardDeleteRecorder | null): void {
  running = copier;
}

export async function boardDeleteNotice(boardId: string, podConnected: boolean): Promise<string> {
  const ownerId = lateBoardSource.get(boardId)?.ownerId;
  if (!ownerId) return "";
  const notice = "Its pod copy is deleted too, the next time ArtCraft can reach that pod. If the copy was changed elsewhere, ArtCraft asks first.";
  try {
    const { boardCopyStatus } = await import("./pod-runtimes");
    const status = await boardCopyStatus(boardId, ownerId);
    if (status === "none" && !podConnected) return "";
    if (status === "damaged") return `${notice} One local record is damaged, so a copy may remain on your pod.`;
    return notice;
  } catch {
    return `ArtCraft could not check whether this board has a pod copy. If it does: ${notice.charAt(0).toLowerCase()}${notice.slice(1)}`;
  }
}

/**
 * The moodboard's delete guard (D2): records durably that the board's pod copy must be removed,
 * before the board leaves `localStorage`. Through the running copier when there is one, else
 * straight into its journal (the pod runtime chunk is loaded for that), so a delete made while
 * copying is paused, offline or not started is kept. A failure keeps the board, with the reason.
 */
export async function guardBoardDelete(boardId: string, notRecorded: string): Promise<BoardDeleteGuardResult> {
  const board = lateBoardSource.get(boardId);
  if (!board?.ownerId) return { ok: true };
  try {
    if (running?.ownerId === board.ownerId) await running.recordDelete(boardId);
    else {
      const { recordBoardDeletion } = await import("./pod-runtimes");
      await recordBoardDeletion(boardId, board.ownerId, board.name);
    }
    return { ok: true };
  } catch {
    return { ok: false, message: notRecorded };
  }
}
