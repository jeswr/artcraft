// AUTHORED-BY Claude Opus 5.6
import { useBoardLibraryStore } from "../boards/BoardLibraryStore";
import type { Board, BoardItem, BoardPodRef } from "../boards/boardTypes";
import { useMoodboardHistoryStore } from "../canvas/MoodboardHistoryStore";
import { useMoodboardStore } from "../canvas/MoodboardStore";
import type { MoodboardNode, MoodboardSnapshot } from "../canvas/types";
import { externalTargetOf, type ExternalMediaTarget } from "../externalMedia";
import { mapStoredCanvases } from "./canvasBridge";

// The ArtCraft library item that holds the same picture as a pod item.
export interface LibraryTwin {
  readonly mediaId: string;
  readonly src: string;
}

// Turns every pod item `twinOf` knows into an ordinary item, on every board:
// the grid, the canvas on screen, the stored canvases and the undo history (or
// an undo would bring the pod item back). The pod reference stays, so the
// board's pod copy does not change. Returns how many entries were changed on
// the boards and canvases.
export function applyLibraryTwins(twinOf: (target: ExternalMediaTarget) => LibraryTwin | undefined): number {
  let changed = 0;
  const pair = <T extends { kind: string; mediaId?: string | null; podRef?: BoardPodRef }>(entries: Record<string, T>, counted = true): Record<string, T> => {
    let next: Record<string, T> | null = null;
    for (const [id, entry] of Object.entries(entries)) {
      const target = externalTargetOf(entry);
      const twin = target ? twinOf(target) : undefined;
      if (!twin) continue;
      next ??= { ...entries };
      next[id] = { ...entry, mediaId: twin.mediaId, src: twin.src };
      if (counted) changed++;
    }
    return next ?? entries;
  };

  const library = useBoardLibraryStore.getState();
  let boards: Record<string, Board> | null = null;
  for (const [id, board] of Object.entries(library.boards)) {
    const items = pair<BoardItem>(board.items);
    if (items !== board.items) boards = { ...(boards ?? library.boards), [id]: { ...board, items } };
  }
  if (boards) {
    try {
      useBoardLibraryStore.setState({ boards });
    } catch {
      // This computer's storage refused the write (over quota) after memory was
      // changed. The next successful save keeps it; until then a reload shows
      // the pod picture, which is paired again when the board opens.
    }
  }

  const nodes = pair<MoodboardNode>(useMoodboardStore.getState().nodes);
  if (nodes !== useMoodboardStore.getState().nodes) useMoodboardStore.setState({ nodes });
  mapStoredCanvases((stored) => pair<MoodboardNode>(stored));

  const { past, future } = useMoodboardHistoryStore.getState();
  const snapshot = (s: MoodboardSnapshot): MoodboardSnapshot => {
    const paired = pair<MoodboardNode>(s.nodes, false);
    return paired === s.nodes ? s : { ...s, nodes: paired };
  };
  if (past.length || future.length) useMoodboardHistoryStore.setState({ past: past.map(snapshot), future: future.map(snapshot) });
  return changed;
}

// The pod items of a board: its grid and its canvas as it is now.
export function externalTargetsOf(items: Record<string, BoardItem>, nodes: Record<string, MoodboardNode>): ExternalMediaTarget[] {
  return [...Object.values(items), ...Object.values(nodes)].flatMap((entry) => {
    const target = externalTargetOf(entry);
    return target ? [target] : [];
  });
}
