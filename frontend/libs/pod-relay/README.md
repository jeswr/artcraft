# @storyteller/pod-relay

`HostedRelay.import(asset, { confirm })` is the one place a pod item becomes a hosted ArtCraft
library item. `PodAssetRef` and `PodMediaAddress` stay opaque, so nothing else can obtain a hosted
`{ mediaToken, url }` for a pod item.

What it does, in order: reads the item's own file through the pod library's loader (inside the
library's storage, bounded by the mirror's size ceiling), sniffs the type from the bytes (the sniffed
type picks the upload endpoint; images and videos only, 3D and audio are refused as `no-hosted-path`),
looks the SHA-256 up in the journal (an existing twin whose hosted item still exists is returned
without a second upload), asks `confirm` with what will be sent, writes an INTENT to the journal,
uploads, and records the twin. The journal is the pod-mirror's; the mirror adopts a hosted item as
the twin of the pod item (never copying it back) by token, or by the bytes' hash while an intent is
open. See `libs/pod-mirror/src/lib/journal.ts` (`ImportTwin`, `recordImportTwin`).

Ports are injected (`RelayPorts`), so the relay runs against fakes. The app wires them in
`apps/artcraft/app/src/pod/relay-runtime.ts`.

Limits worth knowing: the hosted upload client takes no abort signal, so cancelling during the
upload request itself cannot stop it (the twin is still recorded, and the caller sees `aborted`);
a crash after the hosted upload but before the token is recorded leaves an intent only, so the next
import of the same bytes uploads again (the mirror still never copies either hosted item to the pod).
