import type { ReplacedBoard } from "@storyteller/pod-mirror";

const PREFIX = "artcraft_moodboard_offer_v1_";

export interface BoardOffer {
  /** Also the id of the new board if the person keeps this version. */
  id: string;
  name: string;
  replaced: ReplacedBoard;
  order: number;
}

let lastOrder = 0;

/**
 * An automatic update must leave a way back before it writes either the grid or the canvas.
 * Keep the snapshot here, outside the board library: neither copier sees an extra board until
 * the person asks for one. A window can close before the result reaches the notice.
 */
export function withBoardOffer(name: string, replaced: ReplacedBoard, swap: () => boolean): boolean {
  if (!replaced.board.ownerId) return false;
  const id = crypto.randomUUID();
  lastOrder = Math.max(lastOrder + 1, Date.now());
  const offer: BoardOffer = { id, name, replaced, order: lastOrder };
  try {
    localStorage.setItem(PREFIX + id, JSON.stringify(offer));
  } catch {
    return false;
  }
  if (swap()) return true;
  // The board is still in place.
  answerBoardOffer(offer, null);
  return false;
}

/** Oldest unanswered offer for the signed-in ArtCraft account, even when the pod is offline. */
export function nextBoardOffer(ownerId: string): BoardOffer | null {
  let first: BoardOffer | null = null;
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith(PREFIX)) continue;
      try {
        const offer: BoardOffer = JSON.parse(localStorage.getItem(key) ?? "null");
        if (!offer || typeof offer.id !== "string" || key !== PREFIX + offer.id || !Number.isFinite(offer.order)) continue;
        if (offer.replaced?.board?.ownerId !== ownerId || typeof offer.name !== "string" || typeof offer.replaced.copyName !== "string") continue;
        if (!first || offer.order < first.order) first = offer;
      } catch {
        // One damaged snapshot must not hide another.
      }
    }
  } catch {
    // Storage is unavailable. No new automatic update can pass withBoardOffer either.
  }
  return first;
}

/** Only an explicit decline (null) or a successful local save releases the old board. */
export function answerBoardOffer(offer: BoardOffer, keep: (() => boolean) | null): boolean {
  const { id } = offer;
  try {
    if (!localStorage.getItem(PREFIX + id)) return false;
    if (keep && !keep()) return false;
    localStorage.removeItem(PREFIX + id);
    return true;
  } catch {
    return false;
  }
}
