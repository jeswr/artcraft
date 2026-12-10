import { useEffect, useMemo } from "react";
import {
  type Board,
  MoodboardWorkspace,
  dispatchGalleryMoodboardDrop,
} from "@storyteller/ui-moodboard";
import { BoardPodState } from "@storyteller/pod-mirror-ui";
import {
  GalleryItem,
  onImageDrop,
  removeImageDropListener,
} from "@storyteller/ui-gallery-modal";
import { desktopMoodboardAdapter } from "./desktopMoodboardAdapter";

// Desktop moodboard tab. The shared workspace fills its parent; MainApp's
// TabBody wraps this in a sized container.
export const PageMoodboard = () => {
  useGalleryDropBridge();
  return (
    <MoodboardWorkspace
      adapter={desktopMoodboardAdapter}
      boardStatusSlot={renderBoardPodState}
    />
  );
};

// How much of the active board's grid is on the person's pod. Renders nothing
// without a connected pod (design phase 3, first step: the board itself is
// not copied yet, and the line says so). The workspace shows it in Grid view
// only: canvas nodes are not board items and are not counted yet.
const renderBoardPodState = (board: Board) => <ActiveBoardPodState board={board} />;

const ActiveBoardPodState = ({ board }: { board: Board }) => {
  const items = useMemo(
    () => board.itemOrder.map((id) => board.items[id]).filter((item) => Boolean(item)),
    [board.itemOrder, board.items],
  );
  return <BoardPodState items={items} />;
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
