import { useEffect, useMemo } from "react";
import {
  type Board,
  BOARD_DELETE_NOT_RECORDED,
  MoodboardWorkspace,
  dispatchGalleryMoodboardDrop,
  setBoardPodHooks,
} from "@storyteller/ui-moodboard";
import { BoardDeleteConflicts, BoardPodState } from "@storyteller/pod-mirror-ui";
import {
  GalleryItem,
  onImageDrop,
  removeImageDropListener,
} from "@storyteller/ui-gallery-modal";
import { desktopMoodboardAdapter } from "./desktopMoodboardAdapter";
import { authentication } from "~/signals";
import { boardDeleteNotice, guardBoardDelete, registerMoodboardSeam } from "../../pod/board-seams";
import { podSession } from "../../pod/pod-session";
import { moodboardSeam } from "./moodboardBoardSource";

// Pod board copier seams (design phase 3, D1 and D2): new boards are stamped
// with the signed-in ArtCraft account, and a delete first records that the
// board's pod copy must go. Registered when this module loads, before any
// board is created or deleted here.
setBoardPodHooks({
  ownerId: () => authentication.userInfo.peek()?.user_token ?? null,
  beforeDelete: (boardId) => guardBoardDelete(boardId, currentBoardAccount(), BOARD_DELETE_NOT_RECORDED),
  deleteNotice: (boardId) => boardDeleteNotice(boardId, currentBoardAccount()),
});
registerMoodboardSeam(moodboardSeam());

function currentBoardAccount() {
  const state = podSession.getState();
  const ownerId = authentication.userInfo.peek()?.user_token;
  return state.kind === "connected" && ownerId ? { webId: state.webId, ownerId } : null;
}

// Desktop moodboard tab. The shared workspace fills its parent; MainApp's
// TabBody wraps this in a sized container.
export const PageMoodboard = () => {
  useGalleryDropBridge();
  return (
    <MoodboardWorkspace
      adapter={desktopMoodboardAdapter}
      topBarEndSlot={<BoardDeleteConflicts />}
      boardStatusSlot={renderBoardPodState}
    />
  );
};

// Whether the active board itself is on the person's pod (the board copier,
// design phase 3 step 2), and how much of its grid is. Renders nothing without
// a connected pod. The workspace shows it in Grid view only: the picture and
// video count is of grid items (the pod copy carries canvas nodes too).
const renderBoardPodState = (board: Board) => <ActiveBoardPodState board={board} />;

const ActiveBoardPodState = ({ board }: { board: Board }) => {
  const items = useMemo(
    () => board.itemOrder.map((id) => board.items[id]).filter((item) => Boolean(item)),
    [board.itemOrder, board.items],
  );
  return <BoardPodState items={items} boardId={board.id} />;
};

// Bridges gallery-modal's onImageDrop into the moodboard's board-drop event, so
// dragging a library image onto the grid/canvas adds it. Mounted only while the
// moodboard tab is active, so it doesn't race the 2D/3D tab drop handlers.
const useGalleryDropBridge = () => {
  useEffect(() => {
    const handler = onImageDrop(
      (item: GalleryItem, position: { x: number; y: number }) => {
        dispatchGalleryMoodboardDrop(item, position);
      },
    );
    return () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      if (handler) removeImageDropListener(handler as any);
    };
  }, []);
};
