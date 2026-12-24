/** Opens Settings at the pod. The app sets how; a screen that names Settings offers a button that calls this. */
let opener: (() => void) | null = null;

/** Registers the app's way to open Settings at the pod. Returns the undo. */
export function setPodSettingsOpener(open: () => void): () => void {
  opener = open;
  return () => {
    if (opener === open) opener = null;
  };
}

/** Opens Settings at the pod, wherever the person is. */
export function openPodSettings(): void {
  opener?.();
}
