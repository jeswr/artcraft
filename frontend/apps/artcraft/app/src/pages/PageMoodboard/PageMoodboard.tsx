import { useCallback, useEffect, useMemo, useState } from "react";
import { CloudDownloadIcon } from "lucide-react";
import {
  type Board,
  BOARD_DELETE_NOT_RECORDED,
  MoodboardWorkspace,
  dispatchGalleryMoodboardDrop,
  externalTargetsOf,
  getCanvasSnapshotForBoard,
  setBoardPodHooks,
  useActiveBoard,
  useBoardLibraryStore,
} from "@storyteller/ui-moodboard";
import { BOARDS_ON_POD_TEXT } from "@storyteller/pod-mirror-ui";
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
import { ActiveBoardPodState } from "./ActiveBoardPodState";
import { useBoardPodMedia } from "../../pod/BoardPodMedia";
import { BoardsOnPodHost, useBoardsOnPodOffered, useBoardOnScreen } from "../../pod/BoardsOnPodHost";

// Pod board copier seams (design phase 3, D1 and D2): new boards are stamped
// with the signed-in ArtCraft account, and a delete first records that the
// board's pod copy must go. Registered when this module loads, before any
// board is created or deleted here.
setBoardPodHooks({
  ownerId: () => authentication.userInfo.peek()?.user_token ?? null,
  beforeDelete: (boardId) => guardBoardDelete(boardId, BOARD_DELETE_NOT_RECORDED),
  deleteNotice: (boardId) => boardDeleteNotice(boardId, podSession.getState().kind === "connected"),
});
registerMoodboardSeam(moodboardSeam());

// Desktop moodboard tab. The shared workspace fills its parent; MainApp's
// TabBody wraps this in a sized container.
export const PageMoodboard = () => {
  useGalleryDropBridge();
  const [podBoardsOpen, setPodBoardsOpen] = useState(false);
  const offered = useBoardsOnPodOffered();
  const openPodBoards = useCallback(() => setPodBoardsOpen(true), []);
  const openFrom = useMemo(
    () => (offered ? { label: BOARDS_ON_POD_TEXT.menu, icon: CloudDownloadIcon, onSelect: openPodBoards } : undefined),
    [offered, openPodBoards],
  );
  const podMedia = useBoardPodMedia();
  const { add } = podMedia.host;
  const addToLibrary = useMemo(
    () =>
      add &&
      ((boardId: string) => {
        const targets = externalTargetsOf(
          useBoardLibraryStore.getState().boards[boardId]?.items ?? {},
          getCanvasSnapshotForBoard(boardId)?.nodes ?? {},
        ).filter((target) => add.canAdd(target));
        if (targets.length > 0) add.run(targets);
      }),
    [add],
  );
  const onScreen = useBoardOnScreen(useActiveBoard()?.id ?? null);
  // The pod state of the active board, its pictures and videos included, in Grid
  // and Canvas view (D4), and any question about a changed or deleted board's pod copy.
  const renderBoardPodState = useCallback(
    (board: Board | null) => <ActiveBoardPodState board={board} {...onScreen} />,
    [onScreen],
  );
  return (
    <>
      <MoodboardWorkspace
        adapter={desktopMoodboardAdapter}
        boardSource={openFrom}
        boardStatusSlot={renderBoardPodState}
        externalMedia={podMedia.host}
      />
      <BoardsOnPodHost
        open={podBoardsOpen}
        onOpenChange={setPodBoardsOpen}
        addToLibrary={addToLibrary}
      />
      {podMedia.dialog}
    </>
  );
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
