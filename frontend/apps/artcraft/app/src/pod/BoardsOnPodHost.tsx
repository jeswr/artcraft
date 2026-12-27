// AUTHORED-BY Claude Opus 5.5
import { useSignals } from "@preact/signals-react/runtime";
import {
  usePodGalleryAccess,
  usePodGalleryBlocked,
  usePodGallerySignedOut,
} from "@storyteller/pod-gallery";
import {
  type BoardCheckView,
  type BoardRestoreUnavailable,
  type BoardRestoreView,
  BoardsOnPod,
  type KeepBoth,
  type TakePodVersion,
  usePodMirrorView,
} from "@storyteller/pod-mirror-ui";
import { EXTERNAL_MEDIA_SRC } from "@storyteller/ui-moodboard";
import type { BoardChecker } from "@storyteller/pod-mirror";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { authentication } from "~/signals";
import { withBoardOffer } from "./board-offers";
import { lateBoardSource, moodboardSeamNow } from "./board-seams";
import { personIsBusy } from "./person-busy";
import { resumeBoardOffers, showBoardUpdated } from "./mirror-notice";
import { podSession } from "./pod-session";
import { usePodToConnect } from "./pod-to-connect";

type Runtime = Awaited<
  ReturnType<typeof import("./pod-runtimes").openBoardRestore>
>;

/** Whether "Open from my pod…" is offered in the board menu: wherever ArtCraft can use pods; without one it leads to connecting one. */
export function useBoardsOnPodOffered(): boolean {
  const access = usePodGalleryAccess();
  const signedOut = usePodGallerySignedOut();
  const toConnect = usePodToConnect();
  return access !== null || signedOut !== null || toConnect !== null;
}

/** The account the pod reading code serves, and the code itself, loaded the first time it is asked for. */
interface RestoreAccess {
  webId: string | null;
  ownerId: string | null;
  /** The WebID and the ArtCraft user, as one key. */
  accountKey: string;
  /** Null without a connected pod. Rejects with a `ChunkLoadError` when the code did not load. */
  get(): Promise<Runtime> | null;
}

/**
 * The reading code is one dynamic import, made the first time it is needed; it is opened again when
 * the account changes and closed when the component goes.
 */
function useBoardRestoreRuntime(): RestoreAccess {
  useSignals();
  const access = usePodGalleryAccess();
  const mirror = usePodMirrorView();
  const ownerId = authentication.userInfo.value?.user_token ?? null;
  const username = authentication.userInfo.value?.username ?? null;
  const webId = access?.sessionKey ?? null;
  // Who the dialog reads and restores for: the WebID and the ArtCraft user.
  const accountKey = JSON.stringify([webId, ownerId]);

  // The asset mirror's states, read when a board is projected: the same the copier uses.
  const mirrorRef = useRef(mirror);
  mirrorRef.current = mirror;

  const runtime = useRef<{ key: string; opened: Promise<Runtime> } | null>(
    null,
  );
  useEffect(
    () => () => {
      const current = runtime.current;
      runtime.current = null;
      void current?.opened
        .then((opened) => opened.close())
        .catch(() => undefined);
    },
    [webId, ownerId, username],
  );

  return useMemo<RestoreAccess>(() => {
    const get = (): Promise<Runtime> | null => {
      if (!webId) return null;
      const key = JSON.stringify([webId, ownerId, username]);
      if (runtime.current?.key === key) return runtime.current.opened;
      const opened = import("./pod-runtimes").then(
        ({ openBoardRestore }) =>
          openBoardRestore({
            session: podSession,
            webId,
            ownerId,
            username,
            stateOf: (token) => {
              const current = mirrorRef.current;
              return current && !current.unavailable
                ? current.stateOf(token)
                : undefined;
            },
            boards: {
              get: (boardId) => lateBoardSource.get(boardId),
              withCopyId: (copyId) => {
                const board = lateBoardSource.list().find((b) => b.podCopyId === copyId);
                return board ? { boardId: board.id, ownerId: board.ownerId } : undefined;
              },
            },
            insert: (parts) => moodboardSeamNow()?.restore?.(parts) ?? false,
            local: (boardId) => {
              const board = lateBoardSource.get(boardId);
              return board && { board, canvas: lateBoardSource.canvasFor(boardId) };
            },
            replace: (parts, previous) => {
              const swap = () => moodboardSeamNow()?.replace?.(parts) ?? false;
              return previous ? withBoardOffer(parts.board.name, previous, swap) : swap();
            },
            copy: (boardId, as) => moodboardSeamNow()?.copy?.(boardId, as) ?? false,
            discard: (boardId) => moodboardSeamNow()?.discard?.(boardId),
            busy: personIsBusy,
            placeholderSrc: EXTERNAL_MEDIA_SRC,
          }),
        (error: unknown) => {
          throw new ChunkLoadError(error);
        },
      );
      runtime.current = { key, opened };
      // A failed load or open is not remembered: the next read tries again.
      opened.catch(() => {
        if (runtime.current?.opened === opened) runtime.current = null;
      });
      return opened;
    };
    return { webId, ownerId, accountKey, get };
  }, [webId, ownerId, username, accountKey]);
}

/** What the pod icon of the board on screen can do; nothing without a connected pod and a signed-in ArtCraft account. */
export interface BoardOnScreen {
  /** The two other answers to a conflict than "Keep this one". */
  takePodVersion?: TakePodVersion<{ boardId: string }>;
  keepBoth?: KeepBoth;
  check?: BoardCheckView;
}

/**
 * Looks after the pod side of the board on screen: when it comes on screen its pod copy is asked
 * about once, a newer one takes the place of a board that was not edited here, and a different one
 * is asked about (`BoardChecker`, `checkPodVersion`).
 */
export function useBoardOnScreen(boardId: string | null): BoardOnScreen {
  const runtime = useBoardRestoreRuntime();
  const view = usePodMirrorView();
  const ready = runtime.webId !== null && runtime.ownerId !== null;
  const boards = ready && view && !view.unavailable ? view.boards : undefined;
  const [checker, setChecker] = useState<BoardChecker | null>(null);

  useEffect(() => resumeBoardOffers(runtime.ownerId), [runtime.ownerId]);

  useEffect(() => {
    if (!boards) return undefined;
    let gone = false;
    let made: BoardChecker | null = null;
    const look = () => made?.look();
    // The copier runs, so its code is already here: this loads nothing new.
    void import("./pod-runtimes").then(
      (runtimes) => {
        if (gone) return;
        made = new runtimes.BoardChecker({
          check: (id, signal) => through(runtime, (current) => current.checkPodVersion(id, signal)),
          boards: {
            stateOf: (id) => boards.stateOf(id),
            summary: () => boards.summary(),
            subscribe: (listener) => boards.subscribe(listener),
            noteConflict: async (id) => boards.noteConflict?.(id),
          },
          onUpdated: (name, previous) => {
            // If the account changed, the offer waits for its owner to return.
            if (!gone) showBoardUpdated(name, previous);
          },
          visible: () => document.visibilityState !== "hidden",
        });
        setChecker(made);
      },
      () => undefined,
    );
    window.addEventListener("focus", look);
    window.addEventListener("online", look);
    document.addEventListener("visibilitychange", look);
    return () => {
      gone = true;
      window.removeEventListener("focus", look);
      window.removeEventListener("online", look);
      document.removeEventListener("visibilitychange", look);
      setChecker(null);
      made?.stop();
    };
  }, [runtime, boards]);
  useEffect(() => checker?.show(boardId), [checker, boardId]);

  const state = useSyncExternalStore(
    useMemo(() => (listener: () => void) => checker?.subscribe(listener) ?? (() => undefined), [checker]),
    () => (checker && boardId ? checker.stateOf(boardId) : "checking"),
  );
  return useMemo<BoardOnScreen>(
    () =>
      ready
        ? {
            takePodVersion: (target, confirmed, signal) => through(runtime, (current) => current.takePodVersion(target, confirmed, signal)),
            keepBoth: (id, signal) => through(runtime, (current) => current.keepBoth(id, signal)),
            check: { state, again: () => checker?.again() },
          }
        : {},
    [ready, runtime, state, checker],
  );
}

/** Runs one read through the reading code, loading it when it is the first; says why when it cannot. */
async function through<T>(runtime: RestoreAccess, run: (current: Runtime) => Promise<T>): Promise<T | BoardRestoreUnavailable | { ok: false; reason: "journal" }> {
  const opened = runtime.get();
  if (!opened) return { ok: false, reason: "sign-in" };
  let current: Runtime;
  try {
    current = await opened;
  } catch (error) {
    return isChunkError(error) ? { ok: false, reason: "code" } : { ok: false, reason: "journal" };
  }
  return run(current);
}

/**
 * "Open from my pod" on the mood board page (design phase 3, restore): the dialog the board menu
 * opens. Renders only while it is offered.
 */
export function BoardsOnPodHost({ open, onOpenChange, addToLibrary }: {
  open: boolean;
  onOpenChange(open: boolean): void;
  /** Offers to add the pictures of the board on screen that are only on the pod; absent where that cannot be done. */
  addToLibrary?: (boardId: string) => void;
}) {
  useSignals();
  const access = usePodGalleryAccess();
  const signedOut = usePodGallerySignedOut();
  const blocked = usePodGalleryBlocked();
  const runtime = useBoardRestoreRuntime();
  const notConnected = usePodToConnect();
  const { ownerId, accountKey } = runtime;

  const view = useMemo<BoardRestoreView>(() => {
    return {
      load: async (signal) => {
        const result = await through(runtime, (current) => current.list(signal));
        return !result.ok && result.reason === "journal" ? { ok: false, reason: "failed" } : result;
      },
      restore: (handle, signal) => through(runtime, (current) => current.restore(handle, signal)),
      takePodVersion: (target, confirmed, signal) => through(runtime, (current) => current.takePodVersion(target, confirmed, signal)),
      open: (boardId) => moodboardSeamNow()?.open?.(boardId),
      canRestore: ownerId !== null,
      signedOut: signedOut && !notConnected
        ? { signInAgain: () => signedOut.signInAgain(), problem: signedOut.problem ?? null, anotherAddress: signedOut.anotherAddress }
        : null,
      blocked,
      storageUnknown: access?.storageUnknown ?? null,
      account: accountKey,
      notConnected,
      addToLibrary: addToLibrary ?? null,
    };
  }, [runtime, ownerId, signedOut, blocked, access?.storageUnknown, accountKey, notConnected, addToLibrary]);

  if (!access && !signedOut && !notConnected) return null;
  // Keyed by account: a switch of WebID or ArtCraft user starts the dialog and any result it
  // holds afresh (delta review 4).
  return <BoardsOnPod key={accountKey} view={view} open={open} onOpenChange={onOpenChange} />;
}

/** A dynamic import that failed (the chunk did not load), told apart from a journal that would not open. */
class ChunkLoadError extends Error {
  constructor(cause: unknown) {
    super("The pod reading code did not load", { cause });
  }
}
function isChunkError(error: unknown): boolean {
  return error instanceof ChunkLoadError;
}
