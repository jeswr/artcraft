// AUTHORED-BY Claude Opus 5.6
/**
 * The largest file copied to a pod, viewed from it or imported from it. The store is opened with the
 * same limit. An upload holds several times the file's size in memory (see the README), so this is
 * what a laptop can spare, not what a pod can hold.
 */
export const DEFAULT_MAX_BYTES = 100 * 1024 * 1024;
