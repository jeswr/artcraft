/**
 * Media components acquire through the library's trusted loader and return views with sealed
 * elements. Their props and render output carry no blob URL. The loader and the mounted DOM
 * element have access to it. This entry point keeps the loader hook in the gallery's lazy chunk.
 */
export { mintPodMediaAddress, type PodMediaAddress } from './lib/address.js';
export {
  PodImage,
  PodOriginal,
  usePrefersReducedMotion,
  type PodImageView,
  type PodMediaStatus,
  type PodMediaView,
  type PodMotionHold,
  type PodMotionView,
  type PodOriginalKind,
  type PodOriginalView,
} from './lib/PodMedia.js';
export { PodTilePicture } from './lib/TilePicture.js';
export { detectAnimation, type Animation } from './lib/animation.js';
export { drawPodStill, type PodStillResult } from './lib/still.js';
export { savePodOriginal, type PodSaveErrorKind, type PodSaveResult } from './lib/save.js';
