import type { MediaLoader } from "@jeswr/pod-media-loader";
import { type PodAsset } from "@storyteller/pod-gallery";
import { PodImage, type PodImageView } from "@storyteller/pod-gallery/media";
import { BoxIcon, ImageIcon, ImageOffIcon, RefreshCwIcon, SparklesIcon, VideoIcon } from "lucide-react";
import { type CSSProperties, useId } from "react";
import { twMerge } from "tailwind-merge";
import { describeMediaError, isFileRefusal, isRetryable, mayBeSessionEnd, SESSION_ENDED_MEDIA } from "./podMessages";

/** The fixed word for an item's kind; a 3D item says mesh or splat when its description does. */
export function kindWord(asset: PodAsset): string {
  if (asset.kind === "video") return "Video";
  if (asset.kind === "image") return "Image";
  return asset.modelForm === "mesh" ? "3D mesh" : asset.modelForm === "splat" ? "Gaussian splat" : "3D model";
}

/** Why reduced motion kept a picture off screen, worded for what its bytes said (or could not say). */
export function motionHiddenNote(hold: "animated" | "unchecked"): string {
  return hold === "animated" ? "Animated; not played because reduced motion is on" : "Not shown because reduced motion is on and it may be animated";
}

/** The text of an item's name, or a fixed word for its kind. Pod text is shown as text only. */
export function assetLabel(asset: PodAsset): string {
  return asset.name || kindWord(asset);
}

/** The icon for an item's kind: a box for a mesh (or an unknown 3D item), sparkles for a splat. */
export function kindIcon(asset: PodAsset) {
  if (asset.kind === "video") return VideoIcon;
  if (asset.kind === "image") return ImageIcon;
  return asset.modelForm === "splat" ? SparklesIcon : BoxIcon;
}

/**
 * One tile of the "My pod" grid. Its picture is the thumbnail the store returned, read through the
 * small-file tile loader. An item WITHOUT a thumbnail is a generic tile with its name: its full
 * file is never read for the grid, only in the viewer. The tile is a button that opens the viewer
 * and nothing else: no drag, no selection, no menu, nothing that hands the item to hosted code.
 * A failure is written on the tile (and read out), with "Try again" where a second attempt can help.
 */
export function PodTile({
  loader,
  sessionEnded,
  asset,
  imageFit = "contain",
  onOpen,
  style,
}: {
  loader: MediaLoader;
  /** Asked when a read failed: true when the session has ended, so the tile says to sign in. */
  sessionEnded?: () => boolean;
  asset: PodAsset;
  imageFit?: "cover" | "contain";
  onOpen: (asset: PodAsset, opener: HTMLElement) => void;
  style?: CSSProperties;
}) {
  return (
    <PodImage
      loader={loader}
      address={asset.thumbnail}
      alt=""
      reducedMotion="respect"
      className={twMerge("h-full w-full bg-black/30", imageFit === "contain" ? "object-contain" : "object-cover")}
    >
      {(media) => <TileBody media={media} sessionEnded={sessionEnded} asset={asset} onOpen={onOpen} style={style} />}
    </PodImage>
  );
}

function TileBody({
  media,
  sessionEnded,
  asset,
  onOpen,
  style,
}: {
  media: PodImageView;
  sessionEnded?: () => boolean;
  asset: PodAsset;
  onOpen: (asset: PodAsset, opener: HTMLElement) => void;
  style?: CSSProperties;
}) {
  const KindIcon = kindIcon(asset);
  const label = assetLabel(asset);
  const statusId = useId();
  const motionId = useId();
  const kindId = useId();
  const rawCode = media.errorCode;
  // A file the loader refuses (too many pixels, too large, not an image) is a generic tile with the
  // item's name, like an item with no thumbnail: it is not an error the person can act on.
  const refused = media.status === "error" && isFileRefusal(rawCode);
  const failed = (media.status === "error" && !refused) || media.status === "over-budget";
  const ended = failed && mayBeSessionEnd(rawCode) && sessionEnded?.() === true;
  const code = rawCode;
  const problem = failed ? (ended ? SESSION_ENDED_MEDIA : describeMediaError(code ?? "failed")) : null;
  const waiting = media.status === "loading";
  const generic = !(media.status === "ready" && media.media) && !failed && !waiting;
  const motionNote = generic && media.motionHidden ? motionHiddenNote(media.motionHidden) : null;
  const showKind = generic && asset.kind === "model3d" && Boolean(asset.name);
  // The name is the accessible name; what the tile says besides it is its description.
  const describedBy = [problem ? statusId : null, motionNote ? motionId : null, showKind ? kindId : null].filter(Boolean).join(" ") || undefined;

  return (
    <div className="group absolute" style={style} data-pod-tile>
      <button
        type="button"
        onClick={(event) => onOpen(asset, event.currentTarget)}
        aria-label={label}
        aria-describedby={describedBy}
        className="relative h-full w-full overflow-hidden border-2 border-transparent bg-ui-controls/30 hover:border-primary focus-visible:border-primary focus-visible:outline-none"
      >
        {media.status === "ready" && media.media ? (
          media.media
        ) : failed ? (
          <div className="flex h-full w-full flex-col items-center justify-center gap-1 bg-black/30 px-2 text-center text-white/70" data-testid="pod-failed-tile">
            <ImageOffIcon className="text-xl" aria-hidden="true" />
            <span className="text-[11px] leading-tight">{problem}</span>
          </div>
        ) : waiting ? (
          <div className="h-full w-full motion-safe:animate-pulse bg-white/[0.06]" data-testid="pod-loading-tile" />
        ) : (
          <div className="flex h-full w-full flex-col items-center justify-center gap-1 bg-black/30 px-2 text-center text-white/70" data-testid="pod-generic-tile">
            <KindIcon className="text-2xl" aria-hidden="true" />
            <span className="line-clamp-2 break-words text-[11px] leading-tight">{label}</span>
            {motionNote && (
              <span id={motionId} className="text-[10px] text-white/60">
                {motionNote}
              </span>
            )}
            {showKind && (
              <span id={kindId} className="text-[10px] uppercase tracking-wide text-white/60">
                {kindWord(asset)}
              </span>
            )}
          </div>
        )}
        {asset.kind !== "image" && media.status === "ready" && media.media && (
          <span className="pointer-events-none absolute bottom-2 left-2 flex h-6 w-6 items-center justify-center bg-black/50 text-white/80 backdrop-blur-lg">
            <KindIcon className="text-[10px]" aria-hidden="true" />
          </span>
        )}
      </button>
      {problem && (
        <span id={statusId} className="sr-only" data-testid="pod-tile-status">
          {problem}
        </span>
      )}
      {failed && isRetryable(code) && (
        <button
          type="button"
          onClick={media.retry}
          aria-label={`Try again: ${label}`}
          className="absolute right-1 top-1 flex h-7 w-7 items-center justify-center bg-black/70 text-white hover:bg-black/90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary"
        >
          <RefreshCwIcon className="text-xs" aria-hidden="true" />
        </button>
      )}
    </div>
  );
}
