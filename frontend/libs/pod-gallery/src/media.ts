/**
 * The only way to turn a pod item's media address into something on screen: components that
 * acquire through a media loader and draw the element themselves. No export here returns the
 * `blob:` URL (`media.spec.tsx` checks), so the compile-time guarantee that a pod item cannot reach
 * hosted code holds up to the screen. This entry point is separate from the package index so that
 * the loader's React hook is only imported by the gallery's lazy chunk.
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
export { detectAnimation, type Animation } from './lib/animation.js';
