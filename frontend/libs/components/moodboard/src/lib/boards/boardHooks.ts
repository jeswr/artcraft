// AUTHORED-BY Claude Opus 5.5
// Host seams for the board copier (pod phase 3). The moodboard keeps no pod
// dependency: the app registers these, and without them boards behave as
// before (unowned, deleted at once).

export type BoardDeleteGuardResult = { ok: true } | { ok: false; message: string };

export interface BoardPodHooks {
  /** Stable id of the signed-in ArtCraft account; new boards are stamped with it. */
  ownerId?: () => string | null;
  /**
   * Runs before a board is deleted, and must durably record what has to
   * happen elsewhere (the pod copy's removal). A refusal keeps the board.
   */
  beforeDelete?: (boardId: string) => Promise<BoardDeleteGuardResult>;
  /** Describes what happens to this board's pod copies in the delete confirmation. */
  deleteNotice?: (boardId: string) => string | Promise<string>;
}

let hooks: BoardPodHooks = {};

export function setBoardPodHooks(next: BoardPodHooks): () => void {
  hooks = next;
  return () => {
    if (hooks === next) hooks = {};
  };
}

export function currentBoardOwnerId(): string | null {
  try {
    return hooks.ownerId?.() ?? null;
  } catch {
    return null;
  }
}

export async function boardDeletePrompt(boardId: string, name: string): Promise<string> {
  const prompt = `Delete "${name}"? This can't be undone.`;
  const notice = await hooks.deleteNotice?.(boardId);
  return notice ? `${prompt} ${notice}` : prompt;
}

export async function guardBoardDelete(boardId: string): Promise<BoardDeleteGuardResult> {
  if (!hooks.beforeDelete) return { ok: true };
  try {
    return await hooks.beforeDelete(boardId);
  } catch {
    return { ok: false, message: BOARD_DELETE_NOT_RECORDED };
  }
}

export const BOARD_DELETE_NOT_RECORDED =
  "ArtCraft kept this board because it could not update the local record for pod copies. Try again or restart ArtCraft.";
