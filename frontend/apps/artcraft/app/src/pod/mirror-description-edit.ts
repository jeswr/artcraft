import type { EditDescription } from "@storyteller/pod-mirror";

/**
 * The preserving edit of a pod description that the mirror writes a changed title with: the
 * model package's `editAssetDocument`, which changes the named fields in place and keeps every
 * other statement (other apps' included).
 *
 * THE ONE PLACE TO SWAP: the vendored `@jeswr/solid-creative-assets` has no such function yet.
 * Until it does this is `undefined`, and the mirror says so: a renamed item shows "update
 * failed" (`unsupported`) and the pod description is left exactly as it is. Once the package
 * is re-vendored, replace it with
 *
 *   import { editAssetDocument } from "@jeswr/solid-creative-assets";
 *   export const editAssetDescription: EditDescription = editAssetDocument;
 *
 * Items that already ended as "update failed" are tried again the next time the mirror starts.
 * Do not stand in for it with a parse-and-rebuild of the description: that drops what other
 * apps wrote there.
 */
export const editAssetDescription: EditDescription | undefined = undefined;
