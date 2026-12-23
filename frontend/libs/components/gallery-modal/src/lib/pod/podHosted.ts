// AUTHORED-BY Claude Opus 5.6
import { getThumbnailUrl, THUMBNAIL_SIZES } from "@storyteller/common";
import type { PodAsset, PodAssetKind } from "@storyteller/pod-gallery";
import type { HostedItem } from "@storyteller/pod-relay";
import type { GalleryItem } from "../gallery-modal";
import { assetLabel } from "./podKinds";

/** The item a picker's callback gets for a pod item once the relay has made it a hosted one: the shape the ArtCraft library gives. */
export function toGalleryItem(asset: PodAsset, hosted: HostedItem): GalleryItem {
  return {
    id: hosted.mediaToken,
    label: assetLabel(asset),
    thumbnail: hosted.kind === "image" ? (getThumbnailUrl(hosted.thumbnailTemplate, { width: THUMBNAIL_SIZES.MEDIUM }) ?? hosted.url) : null,
    ...(hosted.thumbnailTemplate ? { thumbnailUrlTemplate: hosted.thumbnailTemplate } : {}),
    fullImage: hosted.url,
    createdAt: asset.createdAt ?? new Date().toISOString(),
    mediaClass: hosted.kind,
    isUpload: true,
  };
}

/** What ArtCraft can take from a pod. A 3D file has no upload, so it is never offered to a picker. */
export const USABLE_KINDS: readonly PodAssetKind[] = ["image", "video", "audio"];

/** The pod kinds a picker with this filter can take; none for the 3D pickers. */
export function kindsForPicker(filter: string | undefined): readonly PodAssetKind[] {
  if (filter === "image" || filter === "video" || filter === "audio") return [filter];
  if (filter === "mesh" || filter === "splat") return [];
  return USABLE_KINDS;
}
