// AUTHORED-BY Claude Opus 5.5
import { BoardMirror, openBoardJournal, type PodMirror, recordBoardDeletion as recordInJournal } from "@storyteller/pod-mirror";
import type { PodSession } from "@storyteller/pod-session";
import { assignBoardToAccount, lateBoardSource } from "./board-seams";
import { browserNetworkPort, sessionPortFor } from "./mirror-ports";
import { createDocumentsOpener } from "./mirror-store";

export interface BoardMirrorDeps {
  session: PodSession;
  webId: string;
  /** The signed-in ArtCraft account's stable id: boards it owns are copied (D1). */
  ownerId: string;
  /** The running asset mirror: item states, pause and exposure confirmations come from it. */
  mirror: PodMirror;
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
export async function startBoardMirror({ session, webId, ownerId, mirror }: BoardMirrorDeps): Promise<RunningBoardMirror> {
  const journal = await openBoardJournal();
  const boards = new BoardMirror({
    account: { webId, ownerId },
    journal,
    openDocuments: createDocumentsOpener({
      podFetch: () => session.getBackgroundFetch("mirror"),
      webId,
      allowUnknownExposureFor: (url) => mirror.isExposureConfirmed(url),
    }),
    boards: lateBoardSource,
    assets: { stateOf: (token) => mirror.stateOf(token), subscribe: (listener) => mirror.subscribe(listener) },
    gate: { paused: () => mirror.summary().paused, subscribe: (listener) => mirror.subscribe(listener) },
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

/**
 * Records the person's delete of a board when no copier is running (D2): every journal row of the
 * board becomes a tombstone, carried out the next time copying runs for that pod. Throws when the
 * journal cannot be opened or written, so the board is kept.
 */
export async function recordBoardDeletion(boardId: string): Promise<void> {
  const journal = await openBoardJournal();
  try {
    await recordInJournal(journal, boardId);
  } finally {
    journal.close();
  }
}
