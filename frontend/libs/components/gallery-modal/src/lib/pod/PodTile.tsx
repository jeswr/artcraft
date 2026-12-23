import { podAssetKey, type PodAsset, type PodLibrary } from "@storyteller/pod-gallery";
import { type PodImageView, PodTilePicture } from "@storyteller/pod-gallery/media";
import { CheckIcon, EllipsisIcon, ImageOffIcon, RefreshCwIcon } from "lucide-react";
import { type CSSProperties, useId } from "react";
import { twMerge } from "tailwind-merge";
import { assetLabel, kindIcon, kindWord, motionHiddenNote } from "./podKinds";
import { describeMediaError, isFileRefusal, isRetryable, mayBeSessionEnd, SESSION_ENDED_MEDIA } from "./podMessages";

export interface PodTileProps {
  library: Pick<PodLibrary, "tileLoader" | "originalTileLoader">;
  /** The tile's side in CSS pixels. */
  size: number;
  /** Asked when a read failed: true when the session has ended, so the tile says to sign in. */
  sessionEnded?: () => boolean;
  asset: PodAsset;
  imageFit?: "cover" | "contain";
  /** The press on the tile: opens the viewer, or picks the item in a picker. */
  onOpen: (asset: PodAsset) => void;
  /** Opens the item's menu at a point of the window. Absent where there is nothing to offer. */
  onMenu?: (asset: PodAsset, at: { x: number; y: number }, opener: HTMLElement) => void;
  /** In a picker: whether this item is picked. */
  selected?: boolean;
  /** In a picker: every slot is taken by other items. */
  unavailable?: boolean;
  style?: CSSProperties;
}

/**
 * One tile of the "My pod" grid. The tile is a button that opens the viewer, or picks the item in a
 * picker; its menu (the button in its corner, or a right click) holds the item's actions. It cannot be
 * dragged, and nothing here hands the item to hosted code: an action does, through the relay.
 * A failure is written on the tile (and read out), with "Try again" where a second attempt can help.
 */
export function PodTile(props: PodTileProps) {
  const { library, size, asset, imageFit = "contain" } = props;
  return (
    <PodTilePicture
      library={library}
      asset={asset}
      size={size}
      className={twMerge("h-full w-full bg-black/30", imageFit === "contain" ? "object-contain" : "object-cover")}
    >
      {(media) => <TileBody {...props} media={media} />}
    </PodTilePicture>
  );
}

function TileBody({ media, sessionEnded, asset, onOpen, onMenu, selected, unavailable, style }: PodTileProps & { media: PodImageView }) {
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
  const showKind = generic && asset.kind !== "image" && Boolean(asset.name);
  // The name is the accessible name; what the tile says besides it is its description.
  const describedBy = [problem ? statusId : null, motionNote ? motionId : null, showKind ? kindId : null].filter(Boolean).join(" ") || undefined;

  return (
    <div
      className="group absolute"
      style={style}
      data-pod-tile={podAssetKey(asset.ref)}
      onContextMenu={
        onMenu
          ? (event) => {
              event.preventDefault();
              event.stopPropagation();
              onMenu(asset, { x: event.clientX, y: event.clientY }, event.currentTarget.querySelector("button") ?? event.currentTarget);
            }
          : undefined
      }
    >
      <button
        type="button"
        onClick={() => onOpen(asset)}
        aria-label={label}
        aria-describedby={describedBy}
        aria-pressed={selected}
        aria-disabled={unavailable ? "true" : undefined}
        className={twMerge(
          "relative h-full w-full overflow-hidden border-2 border-transparent bg-ui-controls/30 hover:border-primary focus-visible:border-primary focus-visible:outline-none",
          selected && "border-primary",
          unavailable && "cursor-not-allowed opacity-40 hover:border-transparent",
        )}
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
        {selected && (
          <span className="absolute left-2 top-2 flex h-6 w-6 items-center justify-center rounded-[3px] bg-primary text-white">
            <CheckIcon className="text-sm" aria-hidden="true" />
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
          className="absolute bottom-1 right-1 flex h-7 w-7 items-center justify-center bg-black/70 text-white hover:bg-black/90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary"
        >
          <RefreshCwIcon className="text-xs" aria-hidden="true" />
        </button>
      )}
      {onMenu && (
        <button
          type="button"
          aria-label={`More actions: ${label}`}
          aria-haspopup="menu"
          onClick={(event) => {
            const box = event.currentTarget.getBoundingClientRect();
            onMenu(asset, { x: box.left, y: box.bottom + 4 }, event.currentTarget);
          }}
          className="absolute right-2 top-2 flex h-7 w-7 items-center justify-center rounded-[3px] border border-ui-controls-border bg-ui-controls/60 text-base-fg opacity-0 transition-opacity hover:bg-ui-controls/90 focus-visible:opacity-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary group-hover:opacity-100 [@media(pointer:coarse)]:opacity-100"
        >
          <EllipsisIcon aria-hidden="true" />
        </button>
      )}
    </div>
  );
}
