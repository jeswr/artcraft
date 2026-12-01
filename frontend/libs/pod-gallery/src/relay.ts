/**
 * The entry point for the import step ONLY (`@storyteller/pod-relay/core` and the app's relay runtime).
 * It can turn an item into the address of its description and read a whole file; UI libraries must
 * not import it (`relay-boundary.spec.ts` fails if one does).
 */
export { readPodOriginal, type PodReadErrorKind, type PodReadResult } from './lib/read.js';
export { podAssetDescriptionUrl } from './lib/ref.js';
