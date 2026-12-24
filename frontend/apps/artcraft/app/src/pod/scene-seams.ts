// AUTHORED-BY Claude Opus 5.6
import type { SavedScene } from "@storyteller/pod-mirror";

/**
 * The seam between the 3D Stage's save and the scene copier. Only a type is imported: without a
 * connected pod there is no sink, and a save does nothing here.
 */
let sink: ((scene: SavedScene) => void) | null = null;

/** The running scene copier's intake; registered by `PodMirrorHost`. */
export function setSceneSink(next: ((scene: SavedScene) => void) | null): void {
  sink = next;
}

/** ArtCraft accepted this save. Never throws and never waits: the hosted save must not feel the pod. */
export function sceneSaved(scene: SavedScene): void {
  try {
    sink?.(scene);
  } catch {
    // The library check finds the scene later.
  }
}
