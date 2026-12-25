// AUTHORED-BY Claude Opus 5.5
/**
 * The one lazy entry to the pod runtimes: the mirror, the board and scene copiers, "Open from my pod", the pictures of a board that are only on the pod, the "My pod" library and the import relay. The hosts
 * reach them only through `import("./pod-runtimes")`, never through the three modules one by one.
 *
 * Why: the SDK loads `@jeswr/fetch-rdf` with `import()`, and vite-plugin-top-level-await rewrites every chunk
 * that makes a dynamic import, so that chunk's exports are set only after its `__tla` promise settles. The
 * plugin makes a chunk's static importers wait for that only when the chunk has a real top-level await. With
 * three dynamic entries Rollup put their shared code in one chunk that the three runtime chunks (and a
 * `mirror-store` chunk) imported statically, and those read its exports while they were still `undefined`:
 * the mirror and "My pod" failed to load in every production build. With one entry their code is one chunk,
 * reached only through `import()`, which the plugin does make wait. `scripts/check-tla-chunks.mjs` (run after
 * every build) fails if any chunk imports a waiting chunk without waiting for it.
 */
export { boardCopyStatus, recordBoardDeletion, startBoardMirror } from "./board-runtime";
export { BoardChecker } from "@storyteller/pod-mirror";
export { findLibraryTwins, openBoardRestore } from "./board-restore-runtime";
export { buildPodLibrary } from "./gallery-runtime";
export { startPodMirror } from "./mirror-runtime";
export { startRelay } from "./relay-runtime";
export { forgetSceneRecords, startSceneMirror } from "./scene-runtime";
export { openSceneLibrary } from "./scene-open-runtime";
export { drawPodStill, PodOriginal } from "@storyteller/pod-gallery/media";
