import { editAssetDocument } from "@jeswr/solid-creative-assets";
import type { EditDescription } from "@storyteller/pod-mirror";

/**
 * The preserving edit of a pod description that the mirror writes a changed title with: the
 * model package's `editAssetDocument`, which changes the named fields in place and keeps every
 * other statement (other apps' included). It refuses, by throwing, a description it cannot edit
 * safely; the mirror shows that on the item and leaves the pod as it is.
 *
 * Do not stand in for it with a parse-and-rebuild of the description: that drops what other
 * apps wrote there.
 */
export const editAssetDescription: EditDescription | undefined = editAssetDocument;
