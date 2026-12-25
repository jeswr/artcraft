import { useSignals } from "@preact/signals-react/runtime";
import type { BoardMirror, MirrorNotice, PodMirror, SceneMirror } from "@storyteller/pod-mirror";
import { PodDeleterProvider, type PodDeleter } from "@storyteller/pod-gallery";
import { type MirrorUnavailableReason, PodMirrorViewProvider, type PodMirrorView } from "@storyteller/pod-mirror-ui";
import { usePodSessionState, type PodSession } from "@storyteller/pod-session";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { authentication } from "~/signals";
import { moodboardSeamNow, setRunningBoardCopier } from "./board-seams";
import { setSceneSink } from "./scene-seams";

/**
 * Copies the hosted library to the pod while a pod is connected and its storage is known. Everything under it can read
 * item states through `@storyteller/pod-mirror-ui`. Without a connected pod, or without a
 * hosted username, nothing is built, nothing is loaded and nothing renders: the mirror's code
 * is one dynamic import made only when both exist.
 */
export function PodMirrorHost({ session, children }: { session: PodSession; children: ReactNode }) {
  useSignals();
  const state = usePodSessionState(session);
  // While pod-auth knows no storage for the WebID, every pod request would go out anonymous and be
  // refused, so the mirror does not start; Settings says why. Reopening ArtCraft after the profile
  // is fixed connects with storage known, and the mirror starts then.
  const webId = state.kind === "connected" && !state.storageUnknown ? state.webId : null;
  const username = authentication.userInfo.value?.username ?? null;
  // The ArtCraft account's stable id: the board copier copies the boards it owns (design phase 3, D1).
  const ownerId = authentication.userInfo.value?.user_token ?? null;
  const [mirror, setMirror] = useState<PodMirror | null>(null);
  // How "My pod" deletes an item; offered only while the mirror runs.
  const [deleter, setDeleter] = useState<PodDeleter | null>(null);
  const [boardCopier, setBoardCopier] = useState<{ boards: BoardMirror; assign(boardId: string): void } | null>(null);
  // The scene copier; "failed" when it could not start, null until that is known.
  const [sceneCopier, setSceneCopier] = useState<SceneMirror | "failed" | null>(null);
  // Why copying cannot run here, once a start failed; null while it runs or has not been tried.
  const [unavailable, setUnavailable] = useState<MirrorUnavailableReason | null>(null);
  // Bumped after "forget this account" so a fresh mirror (with a new baseline) takes over.
  const [generation, setGeneration] = useState(0);
  // Settles once the mirror of the previous effect run has stopped. The next one starts only
  // then, so two mirrors never run over the same journal at once.
  const stopped = useRef<Promise<unknown>>(Promise.resolve());

  useEffect(() => {
    if (!webId || !username) {
      setUnavailable(null);
      return;
    }
    let cancelled = false;
    let running: { dispose(): Promise<void> } | null = null;
    // Stops the scene copier at once, before anything else is waited for: a save after this belongs to
    // whoever comes next.
    let stopScenes: () => Promise<void> = async () => undefined;
    setUnavailable(null);
    const previous = stopped.current;
    const run = (async () => {
      await previous;
      if (cancelled) return;
      // The two steps fail for different reasons, and Settings says which (not "the record could not be
      // opened" for a chunk that failed to load).
      let startPodMirror: typeof import("./pod-runtimes").startPodMirror;
      try {
        ({ startPodMirror } = await import("./pod-runtimes"));
      } catch (error) {
        throw new MirrorStartError("load", error);
      }
      let started: Awaited<ReturnType<typeof startPodMirror>>;
      try {
        started = await startPodMirror({ session, webId, username, currentUsername: () => authentication.userInfo.peek()?.username ?? null, boards: moodBoards, onNotice: showNotice });
      } catch (error) {
        // The journal's own error type, by name: importing the class would load the mirror's code here.
        throw new MirrorStartError(error instanceof Error && error.name === "JournalError" ? "journal" : "start", error);
      }
      if (cancelled) {
        await started.dispose();
        return;
      }
      running = started;
      setMirror(started.mirror);
      const { deleteItem } = started;
      setDeleter(() => deleteItem);
      if (!ownerId) return;
      // The copiers of scenes and of boards run next to the mirror, from the same chunk. Each can fail
      // to start alone: Settings says that scenes are not copied, and the others run on.
      let scenes: Awaited<ReturnType<typeof import("./pod-runtimes").startSceneMirror>> | null = null;
      try {
        const { startSceneMirror } = await import("./pod-runtimes");
        scenes = await startSceneMirror({ session, webId, ownerId, username, currentUsername: () => authentication.userInfo.peek()?.username ?? null, mirror: started.mirror, documentsOpener: started.documentsOpener });
      } catch {
        if (!cancelled) setSceneCopier("failed");
      }
      if (scenes) {
        const { scenes: copier, dispose } = scenes;
        if (cancelled) {
          await dispose();
          return;
        }
        let stopping: Promise<void> | null = null;
        stopScenes = () => {
          if (!stopping) {
            setSceneSink(null);
            stopping = dispose();
          }
          return stopping;
        };
        running = {
          async dispose() {
            await stopScenes();
            await started.dispose();
          },
        };
        setSceneSink((scene) => copier.sceneSaved(scene));
        setSceneCopier(copier);
      }
      // If the board copier cannot start, boards are not copied and the board line says so.
      let boards: Awaited<ReturnType<typeof import("./pod-runtimes").startBoardMirror>> | null = null;
      try {
        const { startBoardMirror } = await import("./pod-runtimes");
        boards = await startBoardMirror({ session, webId, ownerId, mirror: started.mirror, documentsOpener: started.documentsOpener });
      } catch {
        return;
      }
      if (cancelled) {
        await boards.dispose();
        return;
      }
      const others = running;
      running = {
        async dispose() {
          setRunningBoardCopier(null);
          await boards?.dispose();
          await others.dispose();
        },
      };
      setRunningBoardCopier({ ownerId, recordDelete: (id) => boards.boards.recordDelete(id) });
      setBoardCopier({ boards: boards.boards, assign: boards.assign });
    })().catch((error: unknown) => {
      if (!cancelled) setUnavailable(error instanceof MirrorStartError ? error.reason : "start");
    });
    return () => {
      cancelled = true;
      void stopScenes().catch(() => undefined);
      setMirror(null);
      setDeleter(null);
      setBoardCopier(null);
      setSceneCopier(null);
      // A start still in flight disposes its own mirror when it finishes (above); either way this
      // run counts as stopped only after its mirror's dispose has settled.
      stopped.current = run.then(() => running?.dispose()).catch(() => undefined);
    };
  }, [session, webId, username, ownerId, generation]);

  const forgetAccount = useCallback(async () => {
    try {
      if (sceneCopier && sceneCopier !== "failed") await sceneCopier.forget();
      else if (webId && ownerId) await (await import("./pod-runtimes")).forgetSceneRecords({ webId, ownerId });
    } finally {
      // Also when the scenes' own database does not open.
      await mirror?.forgetAccount();
      // The old mirror has stopped for good, whatever became of the scenes.
      setGeneration((value) => value + 1);
    }
  }, [mirror, sceneCopier, webId, ownerId]);

  const view = useMemo<PodMirrorView | null>(() => {
    if (mirror) {
      return {
        stateOf: (token) => mirror.stateOf(token),
        summary: () => mirror.summary(),
        subscribe: (listener) => mirror.subscribe(listener),
        retry: (token) => mirror.retry(token),
        retryAllFailed: () => mirror.retryAllFailed(),
        recheckExposure: () => mirror.recheckExposure(),
        notCopied: () => mirror.notCopied(),
        removeGoneFromPod: () => mirror.removeGoneFromPod(),
        copyAgain: () => mirror.copyAgain(),
        onSaved: (listener) => mirror.onSaved(listener),
        copiesDeletedWith: (tokens) => mirror.copiesDeletedWith(tokens),
        copiesKeptForOthers: (tokens) => mirror.copiesKeptForOthers(tokens),
        confirmPrivate: () => mirror.confirmPrivate(),
        import: {
          estimate: () => mirror.estimateImport(),
          start: (total) => mirror.startImport(total),
          pause: () => mirror.pauseImport(),
          resume: () => mirror.resumeImport(),
          cancel: () => mirror.cancelImport(),
        },
        forgetAccount,
        ...(sceneCopier ? { scenes: sceneCopier } : {}),
        ...(boardCopier
          ? {
              boards: {
                stateOf: (boardId: string) => boardCopier.boards.stateOf(boardId),
                summary: () => boardCopier.boards.summary(),
                subscribe: (listener: () => void) => boardCopier.boards.subscribe(listener),
                retry: (boardId: string, action: "retry" | "replace") => boardCopier.boards.retry(boardId, action),
                confirmDelete: (boardId, copyId) => boardCopier.boards.confirmDelete(boardId, copyId),
                keepPodCopy: (boardId, copyId) => boardCopier.boards.keepPodCopy(boardId, copyId),
                noteConflict: (boardId: string) => boardCopier.boards.noteConflict(boardId),
                saveAgain: (boardId: string) => boardCopier.boards.saveAgain(boardId),
                assign: (boardId: string) => boardCopier.assign(boardId),
              },
            }
          : {}),
      };
    }
    return unavailable ? { ...UNAVAILABLE_VIEW, unavailableReason: unavailable } : null;
  }, [mirror, boardCopier, sceneCopier, unavailable, forgetAccount]);

  return (
    <PodMirrorViewProvider view={view}>
      <PodDeleterProvider deleter={deleter}>{children}</PodDeleterProvider>
    </PodMirrorViewProvider>
  );
}

/** Loaded when there is something to show, so a window without a pod loads none of it. */
const showNotice = (notice: MirrorNotice) => void import("./mirror-notice").then((module) => module.showMirrorNotice(notice)).catch(() => undefined);

/** The boards of this computer, also when the mood board page has not been opened yet. */
const moodBoards = async () => moodboardSeamNow()?.source ?? (await import("../pages/PageMoodboard/moodboardBoardSource")).moodboardSource();

/** A failed start, with which step failed. */
class MirrorStartError extends Error {
  constructor(
    readonly reason: MirrorUnavailableReason,
    cause: unknown,
  ) {
    super(reason, { cause });
    this.name = "MirrorStartError";
  }
}

const NOTHING = () => undefined;
const UNAVAILABLE_SUMMARY = {
  version: 0,
  running: false,
  paused: "stopped",
  exposureTarget: null,
  counts: { saved: 0, pending: 0, failed: 0, skipped: 0, removing: 0, updating: 0, updateFailed: 0, updateNotCopied: 0 },
  goneFromArtcraft: 0,
  mediaHostBlocked: false,
  import: { state: "idle", pausedBy: null, walked: 0, total: null, queued: 0, saved: 0, skipped: 0, failed: 0, pending: 0, startedAt: null, finishedAt: null },
} as const;

/** What the person sees when copying cannot run: no mirror, and a line saying why (`unavailableReason`). */
const UNAVAILABLE_VIEW: PodMirrorView = {
  stateOf: () => undefined,
  summary: () => UNAVAILABLE_SUMMARY,
  subscribe: () => NOTHING,
  retry: async () => undefined,
  retryAllFailed: async () => 0,
  recheckExposure: NOTHING,
  removeGoneFromPod: async () => 0,
  confirmPrivate: async () => false,
  forgetAccount: async () => undefined,
  unavailable: true,
};
