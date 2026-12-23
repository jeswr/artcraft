// AUTHORED-BY Claude Opus 5.5
import { useSignals } from "@preact/signals-react/runtime";
import {
  usePodGalleryAccess,
  usePodGalleryBlocked,
  usePodGallerySignedOut,
} from "@storyteller/pod-gallery";
import {
  type BoardRestoreUnavailable,
  type BoardRestoreView,
  BoardsOnPod,
  type TakePodVersion,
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
 * Whether "Open from my pod…" is offered in the board menu: while a pod is connected, or its session
 * can be signed in to.
 */
export function useBoardsOnPodOffered(): boolean {
  const access = usePodGalleryAccess();
  const signedOut = usePodGallerySignedOut();
  return access !== null || signedOut !== null;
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
            replace: (parts) => moodboardSeamNow()?.replace?.(parts) ?? false,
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

/**
 * "Use the pod version" for a board of this computer that is in conflict with its pod copy; undefined
 * while it cannot run (no connected pod, or no signed-in ArtCraft account).
 */
export function useTakePodVersionOfBoard(): TakePodVersion<{ boardId: string }> | undefined {
  const runtime = useBoardRestoreRuntime();
  return useMemo(
    () => (runtime.webId === null || runtime.ownerId === null ? undefined : (target, confirmed, signal) => takeThrough(runtime, target, confirmed, signal)),
    [runtime],
  );
}

async function takeThrough(
  runtime: RestoreAccess,
  ...[target, confirmed, signal]: Parameters<Runtime["takePodVersion"]>
): Promise<Awaited<ReturnType<Runtime["takePodVersion"]>> | BoardRestoreUnavailable> {
  const opened = runtime.get();
  if (!opened) return { ok: false, reason: "sign-in" };
  let current: Runtime;
  try {
    current = await opened;
  } catch (error) {
    return isChunkError(error) ? { ok: false, reason: "code" } : { ok: false, reason: "journal" };
  }
  return current.takePodVersion(target, confirmed, signal);
}

/**
 * "Open from my pod" on the mood board page (design phase 3, restore): the dialog the board menu
 * opens. Renders only while it is offered.
 */
export function BoardsOnPodHost({ open, onOpenChange }: { open: boolean; onOpenChange(open: boolean): void }) {
  useSignals();
  const access = usePodGalleryAccess();
  const signedOut = usePodGallerySignedOut();
  const blocked = usePodGalleryBlocked();
  const runtime = useBoardRestoreRuntime();
  const { ownerId, accountKey } = runtime;

  const view = useMemo<BoardRestoreView>(() => {
    const { get } = runtime;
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
      takePodVersion: (target, confirmed, signal) => takeThrough(runtime, target, confirmed, signal),
      open: (boardId) => moodboardSeamNow()?.open?.(boardId),
      canRestore: ownerId !== null,
      signedOut: signedOut
        ? { signInAgain: () => signedOut.signInAgain(), problem: signedOut.problem ?? null }
        : null,
      blocked,
      storageUnknown: access?.storageUnknown ?? null,
      account: accountKey,
    };
  }, [runtime, ownerId, signedOut, blocked, access?.storageUnknown, accountKey]);

  if (!access && !signedOut) return null;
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
