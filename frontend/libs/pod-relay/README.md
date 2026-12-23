# @storyteller/pod-relay

`HostedRelay.import(asset, { confirm })` is the one place a pod item becomes a hosted ArtCraft
library item. `PodAssetRef` and `PodMediaAddress` stay opaque, so nothing else can obtain a hosted
`{ mediaToken, url }` for a pod item.

What it does, in order: reads the item's own file through the pod library's loader (inside the
library's storage, bounded by the mirror's size ceiling), sniffs the type from the bytes (the sniffed
type picks the upload endpoint; images, videos and audio, while 3D is refused as `no-hosted-path`),
looks the SHA-256 up in the journal (an existing twin whose hosted item still exists is returned
without a second upload), asks `confirm` with what will be sent, writes an INTENT to the journal,
uploads, and records the twin. The journal is the pod-mirror's; the mirror adopts a hosted item as
the twin of the pod item (never copying it back) by token, or by the bytes' hash while an intent is
open. See `libs/pod-mirror/src/lib/journal.ts` (`ImportTwin`, `recordImportTwin`).

The consent is the button: `usePodUploads` (`importPodAssets`) answers `confirm` with yes, so it is run only
from a press on a control that says it uploads, with `UPLOAD_NOTE` beside it. It takes several items one
after another, goes on past a failure, and reports which items worked, which failed and why, and how many
files were really sent. A run ends with the view that started it; its outcome then goes to `onAway`.

Ports are injected (`RelayPorts`), so the relay runs against fakes. The app wires them in
`apps/artcraft/app/src/pod/relay-runtime.ts`.

Entry points: `@storyteller/pod-relay` (types, messages, the hook and context) is what UI libraries
import. `@storyteller/pod-relay/core` (`createHostedRelay`) and `@storyteller/pod-gallery/relay` (raw
description address, whole-file read) are for the relay and the app's runtime only;
`libs/pod-gallery/src/relay-boundary.spec.ts` fails if any library other than these two names them, in any import form (static, `export … from`, bare, `import()` or `require`), by package name or by a relative path into either library's sources or build.

Limits worth knowing:
- Private visibility is REQUESTED for the upload and never verified, so the text does not
  promise it.
- The upload is given a real `AbortSignal`, but ending the request does not undo a server that already
  received it: after a cancel that came once the request had started the result is `upload-may-finish`,
  the intent stays, and the mirror still recognises the file by its bytes if it did arrive.
- Each intent carries one idempotency UUID that a retry within 24 hours of the latest attempt reuses;
  whether ArtCraft's server dedupes on it is not verified. An intent adopts, by its bytes, only a hosted
  item CREATED between its first attempt (less 5 minutes of clock skew) and 24 hours after its latest
  attempt (`IMPORT_INTENT_MAX_AGE_MS`), whose pod original exists. The window is measured on the hosted
  item's creation time, never on when the mirror looks, so an upload whose answer was lost is not copied
  back however long ArtCraft then stays closed. A retry within 24 hours of the latest attempt keeps the
  intent's first start and moves its latest attempt to now; a later retry starts a new window (and a new
  UUID), so an intent never covers more than its own attempts plus a day.
- Two imports of the same bytes share one import entry; when a hosted twin is deleted, the mirror removes
  that entry only if it still carries the deleted twin's token.
- A lock per (account, bytes) is taken around the upload (Web Locks), so two windows do not upload twice.
  A run that was cancelled, or whose account changed, while it waited for the lock stops before it
  touches the journal, and a run only ever removes an intent it created itself: an intent another
  attempt left open (its upload's answer was lost) is what lets the mirror recognise that upload.
  When a "done" answer's hosted item is gone, only the entry carrying that token is forgotten: an answer
  that came from a mirrored copy never removes an open intent for the same bytes.
- An item the mirror already copied from the hosted library (a saved, non-twin journal row, by pod
  address or by hash) counts as in the library: its existing hosted item is returned with no upload,
  unless the mirror has flagged the hosted copy as gone. A hosted copy deleted since the mirror last
  checked is only noticed at the next verification pass.
- The pod item stays the person's own original: a rename of the imported item in ArtCraft changes
  only the hosted copy and is never written back to the pod (see the pod-mirror README, write-back).
- Twins are included in the mirror's pod check as flag-only (`twinOriginalMissing`); they are never
  copied back or deleted. A flagged one is shown on the item's pod badge and status line ("Not in your
  pod any more: the pod item this was added from is gone", `ItemState.originalMissing`).
