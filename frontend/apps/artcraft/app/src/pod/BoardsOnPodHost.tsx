// AUTHORED-BY Claude Opus 5.5
import { useSignals } from "@preact/signals-react/runtime";
import {
  usePodGalleryAccess,
  usePodGalleryBlocked,
  usePodGallerySignedOut,
} from "@storyteller/pod-gallery";
import {
  type BoardRestoreView,
  BoardsOnPod,
  usePodMirrorView,
} from "@storyteller/pod-mirror-ui";
import { EXTERNAL_MEDIA_SRC } from "@storyteller/ui-moodboard";
import { useEffect, useMemo, useRef } from "react";
import { authentication } from "~/signals";
import { lateBoardSource, moodboardSeamNow } from "./board-seams";
import { podSession } from "./pod-session";

type Runtime = Awaited<
  ReturnType<typeof import("./pod-runtimes").openBoardRestore>
>;

/**
 * "Boards on my pod" on the mood board page (design phase 3, restore). Renders only while a pod is
 * connected or its session can be signed in to again. The reading code is one dynamic import, made
 * the first time the dialog reads; it is opened again when the account changes and closed when the
 * page goes.
 */
export function BoardsOnPodHost() {
  useSignals();
  const access = usePodGalleryAccess();
  const signedOut = usePodGallerySignedOut();
  const blocked = usePodGalleryBlocked();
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

  const view = useMemo<BoardRestoreView>(() => {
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
    return {
      async load(signal) {
        const opened = get();
        if (!opened) return { ok: false, reason: "sign-in" };
        let current: Runtime;
        try {
          current = await opened;
        } catch (error) {
          return isChunkError(error)
            ? { ok: false, reason: "code" }
            : { ok: false, reason: "failed" };
        }
        return current.list(signal);
      },
      async restore(handle, signal) {
        const opened = get();
        if (!opened) return { ok: false, reason: "sign-in" };
        let current: Runtime;
        try {
          current = await opened;
        } catch (error) {
          return isChunkError(error)
            ? { ok: false, reason: "code" }
            : { ok: false, reason: "journal" };
        }
        return current.restore(handle, signal);
      },
      open: (boardId) => moodboardSeamNow()?.open?.(boardId),
      canRestore: ownerId !== null,
      // The session's own sentence when it is not connected for another reason than an ended
      // session (C8: a provider that cannot be reached is not an ended session), and whether it
      // really ended (R11-2: at launch with the provider unreachable it supplies no sentence).
      signedOut: signedOut
        ? { signInAgain: () => signedOut.signInAgain(), problem: signedOut.problem ?? null, ended: signedOut.ended === true }
        : null,
      blocked,
      storageUnknown: access?.storageUnknown ?? null,
      account: accountKey,
    };
  }, [webId, ownerId, username, signedOut, blocked, access?.storageUnknown, accountKey]);

  if (!access && !signedOut) return null;
  // Keyed by account: a switch of WebID or ArtCraft user starts the button, its dialog and any
  // result it holds afresh (delta review 4).
  return <BoardsOnPod key={accountKey} view={view} />;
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
