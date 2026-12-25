// AUTHORED-BY Claude Opus 5.5
import { type BoardCopyRecordStatus, BoardMirror, openBoardJournal, type PodMirror, recordBoardDeletion as recordInJournal } from "@storyteller/pod-mirror";
import type { PodSession } from "@storyteller/pod-session";
import { assignBoardToAccount, lateBoardSource } from "./board-seams";
import { browserNetworkPort, sessionPortFor } from "./mirror-ports";
import type { PodStores } from "./mirror-store";

export interface BoardMirrorDeps {
  session: PodSession;
  webId: string;
  /** The signed-in ArtCraft account's stable id: boards it owns are copied (D1). */
  ownerId: string;
  /** The running asset mirror: item states, pause and exposure confirmations come from it. */
  mirror: PodMirror;
  /** The running asset mirror's own (`RunningMirror`), so that the pod is set up once for both. */
  documentsOpener: PodStores["documentsOpener"];
}

export interface RunningBoardMirror {
  boards: BoardMirror;
  /** The person assigns a board made without an account to the signed-in one, so it is copied (D1). */
  assign(boardId: string): void;
  dispose(): Promise<void>;
}

/**
 * Builds and starts the board copier next to a running asset mirror. Throws when its journal cannot
 * be opened: a copier that cannot remember its copies is not started.
 */
export async function startBoardMirror({ session, webId, ownerId, mirror, documentsOpener }: BoardMirrorDeps): Promise<RunningBoardMirror> {
  const journal = await openBoardJournal();
  const boards = new BoardMirror({
    account: { webId, ownerId },
    journal,
    openDocuments: documentsOpener(),
    boards: lateBoardSource,
    assets: { stateOf: (token) => mirror.stateOf(token), subscribe: (listener) => mirror.subscribe(listener) },
    // The assets' wait for a failing pod is theirs: boards back off by themselves.
    gate: { paused: () => (mirror.summary().waitsForPod ? null : mirror.summary().paused), subscribe: (listener) => mirror.subscribe(listener) },
    session: sessionPortFor(session, webId),
    network: browserNetworkPort(),
  });
  try {
    await boards.start();
  } catch (error) {
    journal.close();
    throw error;
  }
  return {
    boards,
    assign: (boardId) => assignBoardToAccount(boardId, ownerId),
    async dispose() {
      await boards.stop().catch(() => undefined);
      journal.close();
    },
  };
}

export async function boardCopyStatus(boardId: string, ownerId: string): Promise<BoardCopyRecordStatus> {
  const journal = await openBoardJournal({ existingOnly: true });
  if (!journal) return "none";
  try {
    return await journal.copyStatus(boardId, ownerId);
  } finally {
    journal.close();
  }
}

/** Without a running copier, only an existing journal can have copies to queue. */
export async function recordBoardDeletion(boardId: string, ownerId: string, boardName: string): Promise<void> {
  const journal = await openBoardJournal({ existingOnly: true });
  if (!journal) return;
  try {
    await recordInJournal(journal, boardId, ownerId, boardName);
  } finally {
    journal.close();
  }
}
