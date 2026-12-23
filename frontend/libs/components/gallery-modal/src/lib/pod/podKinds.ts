import type { PodAsset } from "@storyteller/pod-gallery";
import { BoxIcon, ImageIcon, MusicIcon, SparklesIcon, VideoIcon } from "lucide-react";

/** The fixed word for an item's kind; a 3D item says mesh or splat when its description does. */
export function kindWord(asset: PodAsset): string {
  if (asset.kind === "video") return "Video";
  if (asset.kind === "image") return "Image";
  if (asset.kind === "audio") return "Audio";
  return asset.modelForm === "mesh" ? "3D mesh" : asset.modelForm === "splat" ? "Gaussian splat" : "3D model";
}

/** The text of an item's name, or a fixed word for its kind. Pod text is shown as text only. */
export function assetLabel(asset: PodAsset): string {
  return asset.name || kindWord(asset);
}

/** The icon for an item's kind: a box for a mesh (or an unknown 3D item), sparkles for a splat. */
export function kindIcon(asset: PodAsset) {
  if (asset.kind === "video") return VideoIcon;
  if (asset.kind === "image") return ImageIcon;
  if (asset.kind === "audio") return MusicIcon;
  return asset.modelForm === "splat" ? SparklesIcon : BoxIcon;
}

/** Why reduced motion kept a picture off screen, worded for what its bytes said (or could not say). */
export function motionHiddenNote(hold: "animated" | "unchecked"): string {
  return hold === "animated" ? "Animated; not played because reduced motion is on" : "Not shown because reduced motion is on and it may be animated";
}
