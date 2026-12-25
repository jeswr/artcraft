// Public API for @storyteller/ui-moodboard

// Components — each platform supplies a MoodboardAdapter.
// MoodboardWorkspace is the full surface (Grid + freeform Konva Canvas + Present);
// the individual views are also exported for apps that want to compose their own.
export { MoodboardWorkspace } from "./lib/MoodboardWorkspace";
export { BoardGridView as MoodboardGrid } from "./lib/grid/BoardGridView";
export { PresentationView as MoodboardPresentation } from "./lib/grid/PresentationView";

// Stores + selectors. useMoodboardStore is the Konva canvas runtime state
// (separate from the durable board model in useBoardLibraryStore).
export { MAX_MEDIA_ASPECT, MAX_NAME_LENGTH, MAX_NATURAL_SIZE, MAX_TAG_LENGTH, useBoardLibraryStore } from "./lib/boards/BoardLibraryStore";
export { MAX_CANVAS_NESTING, useMoodboardStore } from "./lib/canvas/MoodboardStore";
export {
  useActiveBoard,
  filterItems,
  collectTags,
} from "./lib/boards/boardSelectors";

// Adapter (platform seams)
export type {
  MoodboardAdapter,
  MoodboardReference,
  MoodboardPickedItem,
  MoodboardLibraryPickerProps,
  MoodboardPersistenceAdapter,
  RemoteBoardMeta,
} from "./lib/adapter";

// Server persistence — document shape + sync status, for hosts that
// implement MoodboardPersistenceAdapter or build tooling around the
// persisted mood_board documents.
export {
  serializeMoodboardDocument,
  deserializeMoodboardDocument,
} from "./lib/persistence/documents";
export type {
  MoodboardDocument,
  MoodboardCanvasDocument,
} from "./lib/persistence/documents";
export { useMoodboardSyncStore } from "./lib/persistence/moodboardSync";
export type { MoodboardSaveStatus } from "./lib/persistence/moodboardSync";

// Gallery → board drop bridge. Host apps wire their gallery's drop callback to
// this; the grid + canvas views listen for the event it dispatches.
export {
  dispatchGalleryMoodboardDrop,
  GALLERY_MOODBOARD_DROP_EVENT,
} from "./lib/galleryDrop";
export type { DroppedGalleryItem } from "./lib/galleryDrop";

// Board model types
export type {
  Board,
  BoardItem,
  BoardImageItem,
  BoardVideoItem,
  BoardTextItem,
  BoardLinkItem,
  BoardColorItem,
  BoardSection,
  BoardItemKind,
  ViewMode,
  GridDensity,
} from "./lib/boards/boardTypes";

// Host seams for the pod board copier (the lib has no pod dependency).
export { setBoardPodHooks, BOARD_DELETE_NOT_RECORDED } from "./lib/boards/boardHooks";
export type { BoardPodHooks, BoardDeleteGuardResult } from "./lib/boards/boardHooks";
export { addBoardCopy, copyBoard, dropBoardCopy, getCanvasSnapshotForBoard, importBoard, recordBoardPodCopyId, replaceBoard, switchActiveBoard } from "./lib/persistence/canvasBridge";

// "Open from my pod": a picture or video brought back from the pod keeps its
// pod reference (opaque here) and, without a copy in the library, shows this.
export { EMPTY_CANVAS_DOCUMENT, EXTERNAL_MEDIA_SRC } from "./lib/persistence/documents";
export { toBoardPodRef } from "./lib/boards/boardTypes";
export type { BoardPodRef } from "./lib/boards/boardTypes";

// Pictures and videos that are only on the person's pod: the host draws them,
// and adds them to the ArtCraft library when the person asks.
export { useExternalPicture, ExternalPictureView } from "./lib/externalMedia";
export type { ExternalMediaHost, ExternalMediaKind, ExternalMediaTarget, ExternalPicture } from "./lib/externalMedia";
export { applyLibraryTwins, externalTargetsOf } from "./lib/persistence/externalTwins";
export type { LibraryTwin } from "./lib/persistence/externalTwins";
