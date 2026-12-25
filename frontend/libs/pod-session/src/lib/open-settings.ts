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

/** A request to copy the library is answered by the Settings it opens, not by one opened later. */
const ASKED_FOR_MS = 5_000;
let askedToCopyAt: number | null = null;

/** Opens Settings at the pod with the question about copying the library already open: the person has just asked for it. */
export function openPodSettingsToCopyLibrary(): void {
  askedToCopyAt = Date.now();
  openPodSettings();
}

/** For the offer to copy the library: whether Settings was opened for it. Answers yes once. */
export function takeCopyLibraryRequest(): boolean {
  const asked = askedToCopyAt !== null && Math.abs(Date.now() - askedToCopyAt) < ASKED_FOR_MS;
  askedToCopyAt = null;
  return asked;
}
