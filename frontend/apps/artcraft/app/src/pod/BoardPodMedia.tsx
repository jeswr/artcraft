// AUTHORED-BY Claude Opus 5.6
import { useSignals } from "@preact/signals-react/runtime";
import { PodLibraryOpenError, type PodAsset, type PodLibrary, usePodGalleryAccess } from "@storyteller/pod-gallery";
import type { PodOriginalView } from "@storyteller/pod-gallery/media";
import { readPodMediaRef } from "@storyteller/pod-mirror";
import { ADD_LABEL, usePodRelayAccess } from "@storyteller/pod-relay";
import {
  applyLibraryTwins,
  type ExternalMediaHost,
  type ExternalMediaTarget,
  externalTargetsOf,
  useActiveBoard,
  useMoodboardStore,
} from "@storyteller/ui-moodboard";
import { lazy, type ReactNode, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { authentication } from "~/signals";
import { AddPodMediaDialog } from "./AddPodMediaDialog";
import { type BoardStills, createBoardStills, STILL_TEXT, stillProblem } from "./board-stills";

const PodOriginal = lazy(() => import("./pod-runtimes").then((m) => ({ default: m.PodOriginal })));

/**
 * The pictures and videos of a board that are only on the person's pod (design step 9): what the mood
 * board needs to draw them, and "Add to ArtCraft library", which turns them into ordinary items.
 * Nothing is loaded and no request is made until a board on screen has one. Everything read is
 * forgotten when the pod account changes and when the page goes.
 */
export function useBoardPodMedia(): { host: ExternalMediaHost; dialog: ReactNode } {
  useSignals();
  const access = usePodGalleryAccess();
  const relay = usePodRelayAccess();
  const username = authentication.userInfo.value?.username ?? null;
  const webId = access?.sessionKey ?? null;
  const accessRef = useRef(access);
  accessRef.current = access;

  const stills = useStills(webId, accessRef);
  useTwinsPairedHere(webId, username);

  const [adding, setAdding] = useState<{ key: string; targets: readonly ExternalMediaTarget[] } | null>(null);
  const relayKey = relay?.sessionKey ?? null;
  const count = useRef(0);
  const host = useMemo<ExternalMediaHost>(
    () => ({
      watch: (target, onChange) => stills.watch(target, onChange),
      Detail: ({ podRef, kind, label, className }) => <PodDetail stills={stills} target={{ podRef, kind }} label={label} className={className} />,
      ...(relayKey !== null
        ? {
            add: {
              label: ADD_LABEL,
              canAdd: (target) => assetOf(target) !== undefined,
              run: (targets) => setAdding({ key: `${relayKey}\n${++count.current}`, targets }),
            },
          }
        : {}),
    }),
    [stills, relayKey],
  );
  const close = useCallback(() => setAdding(null), []);
  const added = useCallback((target: ExternalMediaTarget, item: { mediaToken: string; url: string }) => {
    const asset = assetOf(target);
    applyLibraryTwins((entry) => (entry.kind === target.kind && assetOf(entry) === asset ? { mediaId: item.mediaToken, src: item.url } : undefined));
  }, []);

  return {
    host,
    // A change of account ends it: the dialog belongs to the accounts it was opened for.
    dialog:
      adding && relay && adding.key.startsWith(`${relayKey}\n`) ? (
        <AddPodMediaDialog key={adding.key} targets={adding.targets} openRelay={relay.open} asset={stills.asset} added={added} onClose={close} />
      ) : null,
  };
}

const assetOf = (target: ExternalMediaTarget): string | undefined => {
  const ref = readPodMediaRef({ ...target.podRef });
  return ref && "asset" in ref ? ref.asset : undefined;
};

/** The reader for the signed-in pod account; a new one for each account, the old one emptied. */
function useStills(webId: string | null, access: { readonly current: ReturnType<typeof usePodGalleryAccess> }): BoardStills {
  const stills = useMemo(
    () =>
      createBoardStills({
        open: async (): Promise<PodLibrary> => {
          const current = access.current;
          if (!webId || current?.sessionKey !== webId) throw new PodLibraryOpenError("not-connected");
          return current.open();
        },
        draw: async () => (await import("./pod-runtimes")).drawPodStill,
      }),
    [webId, access],
  );
  useEffect(() => {
    const retry = () => stills.retryFailed();
    window.addEventListener("online", retry);
    return () => {
      window.removeEventListener("online", retry);
      stills.dispose();
    };
  }, [stills]);
  return stills;
}

/**
 * Pairs the board on screen with this computer's ArtCraft library: a pod picture added since (from
 * "My pod", or on another board) becomes an ordinary item. The pod is not asked anything.
 */
function useTwinsPairedHere(webId: string | null, username: string | null) {
  const board = useActiveBoard();
  const nodes = useMoodboardStore((state) => state.nodes);
  const key = useMemo(() => {
    const wanted = new Map<string, { asset: string; kind: "image" | "video" }>();
    for (const target of externalTargetsOf(board?.items ?? {}, nodes)) {
      const asset = assetOf(target);
      if (asset) wanted.set(`${target.kind} ${asset}`, { asset, kind: target.kind });
    }
    return wanted.size ? JSON.stringify([...wanted.keys()].sort().map((k) => wanted.get(k))) : null;
  }, [board?.items, nodes]);
  const boardId = board?.id;
  useEffect(() => {
    if (!webId || !username || !key) return undefined;
    const abort = new AbortController();
    void import("./pod-runtimes")
      .then(({ findLibraryTwins }) => findLibraryTwins({ webId, username }, JSON.parse(key), abort.signal))
      .then((twins) => {
        if (abort.signal.aborted || twins.size === 0) return;
        applyLibraryTwins((entry) => {
          const twin = twins.get(assetOf(entry) ?? "");
          return twin && twin.kind === entry.kind ? { mediaId: twin.token, src: twin.url } : undefined;
        });
      })
      .catch(() => undefined); // the pictures still show from the pod
    return () => abort.abort();
  }, [webId, username, key, boardId]);
}

/** The whole file, for Item details and the presentation. Its blob URL goes when this unmounts. */
function PodDetail({ stills, target, label, className }: { stills: BoardStills; target: ExternalMediaTarget; label: string; className?: string }) {
  const asset = assetOf(target);
  const latest = useRef(target);
  latest.current = target;
  const [attempt, setAttempt] = useState(0);
  const [found, setFound] = useState<{ value: PodAsset; library: PodLibrary } | { note: string; again: boolean } | null>(null);
  useEffect(() => {
    const abort = new AbortController();
    setFound(null);
    void stills
      .asset(latest.current, abort.signal)
      .catch(() => ({ ok: false as const, note: STILL_TEXT.failed, again: true }))
      .then((result) => {
        if (!abort.signal.aborted) setFound(result.ok ? { value: result.value, library: result.library } : { note: result.note, again: result.again });
      });
    return () => abort.abort();
  }, [stills, target.kind, asset, attempt]);
  const [play, setPlay] = useState(false);

  if (!found) return <DetailNote>Loading…</DetailNote>;
  if ("note" in found) return <DetailNote retry={found.again ? () => setAttempt((n) => n + 1) : undefined}>{found.note}</DetailNote>;
  const { value, library } = found;
  const shown = (view: PodOriginalView) => {
    if (view.status === "loading" || view.status === "idle") return <DetailNote>Loading…</DetailNote>;
    if (view.status !== "ready") {
      const problem = stillProblem(view.errorCode ?? "failed", library.sessionEnded?.() === true);
      return <DetailNote retry={problem.again ? view.retry : undefined}>{problem.note}</DetailNote>;
    }
    // The bytes decide what it is: a board item is a picture or a video, nothing else.
    if (view.kind !== target.kind) return <DetailNote>{STILL_TEXT.unsupported}</DetailNote>;
    if (view.motionHidden) return <DetailNote retry={() => setPlay(true)} action="Play">This picture may move, and reduced motion is on.</DetailNote>;
    return view.media;
  };
  return (
    <Suspense fallback={<DetailNote>Loading…</DetailNote>}>
      <PodOriginal loader={library.viewerLoader} address={value.content} label={label || value.name || (target.kind === "video" ? "Video" : "Picture")} className={className} reducedMotion="respect" playAnimation={play}>
        {shown}
      </PodOriginal>
    </Suspense>
  );
}

function DetailNote({ children, retry, action = "Try again" }: { children: ReactNode; retry?: () => void; action?: string }) {
  return (
    <div className="flex flex-col items-center gap-3 p-6 text-center text-sm text-white/75" role="status">
      <span>{children}</span>
      {retry && (
        <button type="button" onClick={retry} className="rounded-lg bg-white/10 px-3 py-1.5 font-medium text-white hover:bg-white/20 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary">
          {action}
        </button>
      )}
    </div>
  );
}
