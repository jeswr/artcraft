// AUTHORED-BY Claude Opus 5.6
import { type ComponentType, createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ImageOffIcon, LoaderCircleIcon } from "lucide-react";
import type { BoardPodRef } from "./boards/boardTypes";

// Pictures and videos that came back from the person's pod and are not in the
// ArtCraft library. This library has no pod code: the host draws them. What it
// hands over carries no address: a canvas already painted, or words that say
// why there is no picture.

export type ExternalMediaKind = "image" | "video";

export interface ExternalPicture {
  // Painted by the host, for drawing only. Null while loading or on failure.
  readonly drawable: HTMLCanvasElement | null;
  // Why there is no picture, in words. Null while loading or once painted.
  readonly note: string | null;
  // Set when another try can help.
  readonly retry?: () => void;
}

export interface ExternalMediaTarget {
  readonly podRef: BoardPodRef;
  readonly kind: ExternalMediaKind;
}

export interface ExternalMediaHost {
  // Reports the picture now and whenever it changes, until released.
  watch(target: ExternalMediaTarget, onChange: (picture: ExternalPicture) => void): () => void;
  // The whole file, for Item details and the presentation.
  Detail: ComponentType<ExternalMediaTarget & { label: string; className?: string }>;
  // The one way such an item becomes an ordinary one (the person confirms).
  add?: {
    readonly label: string;
    canAdd(target: ExternalMediaTarget): boolean;
    run(targets: readonly ExternalMediaTarget[]): void;
  };
}

const LOADING: ExternalPicture = { drawable: null, note: null };

const ExternalMediaContext = createContext<ExternalMediaHost | null>(null);
export const ExternalMediaProvider = ExternalMediaContext.Provider;
export const useExternalMediaHost = (): ExternalMediaHost | null => useContext(ExternalMediaContext);

// The entry as a pod target when it is a picture or video with no copy in the
// ArtCraft library; null for every ordinary item. Works for grid items and
// canvas nodes.
export function externalTargetOf(entry: {
  kind: string;
  mediaId?: string | null;
  podRef?: BoardPodRef;
}): ExternalMediaTarget | null {
  if ((entry.kind !== "image" && entry.kind !== "video") || entry.mediaId || !entry.podRef) return null;
  return { podRef: entry.podRef, kind: entry.kind };
}

// The entries the person can add to their ArtCraft library, each file once.
export function addableTargets(
  host: ExternalMediaHost | null,
  entries: Iterable<Parameters<typeof externalTargetOf>[0]>,
): ExternalMediaTarget[] {
  const found = new Map<string, ExternalMediaTarget>();
  if (!host?.add) return [];
  for (const entry of entries) {
    const target = externalTargetOf(entry);
    if (target && host.add.canAdd(target)) found.set(targetKey(target), target);
  }
  return [...found.values()];
}

const targetKey = (target: ExternalMediaTarget): string => JSON.stringify([target.kind, target.podRef]);

// The picture to draw for a pod item. Null for an ordinary item, and without a
// host (the item's own placeholder is drawn then).
export function useExternalPicture(entry: Parameters<typeof externalTargetOf>[0]): ExternalPicture | null {
  const host = useExternalMediaHost();
  const target = host ? externalTargetOf(entry) : null;
  const key = target ? targetKey(target) : null;
  const latest = useRef(target);
  latest.current = target;
  const [shown, setShown] = useState<{ host: ExternalMediaHost; key: string; picture: ExternalPicture } | null>(null);
  useEffect(() => {
    if (!host || key === null || !latest.current) return undefined;
    const release = host.watch(latest.current, (picture) => setShown({ host, key, picture }));
    return () => {
      release();
      setShown(null);
    };
  }, [host, key]);
  if (key === null) return null;
  return shown && shown.host === host && shown.key === key ? shown.picture : LOADING;
}

// A pod picture filling its box: on a grid card.
export const ExternalPictureView = ({ picture, label, className }: { picture: ExternalPicture; label: string; className?: string }) => {
  const ref = useRef<HTMLCanvasElement | null>(null);
  const { drawable, note, retry } = picture;
  useLayoutEffect(() => {
    const canvas = ref.current;
    if (!canvas || !drawable) return;
    canvas.width = drawable.width;
    canvas.height = drawable.height;
    canvas.getContext("2d")?.drawImage(drawable, 0, 0);
  }, [drawable]);
  if (drawable) {
    return <canvas ref={ref} role={label ? "img" : undefined} aria-label={label || undefined} aria-hidden={label ? undefined : true} className={className} />;
  }
  return (
    <div className="flex h-full w-full flex-col items-center justify-center gap-1.5 bg-base-fg/5 px-3 text-center text-xs leading-snug text-base-fg/60">
      {note === null ? (
        <LoaderCircleIcon className="h-4 w-4 motion-safe:animate-spin" aria-label="Loading" />
      ) : (
        <>
          <ImageOffIcon className="h-4 w-4" aria-hidden />
          <span>{note}</span>
          {retry && (
            <button
              type="button"
              className="rounded-md bg-base-fg/10 px-2 py-0.5 font-medium text-base-fg/80 hover:bg-base-fg/20 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
              onPointerDown={(e) => e.stopPropagation()}
              onDoubleClick={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                retry();
              }}
            >
              Try again
            </button>
          )}
        </>
      )}
    </div>
  );
};
