# @storyteller/pod-mirror

Copies every asset that enters ArtCraft's hosted library to the person's Solid pod, with a
description and the provenance the hosted side states. The hosted library stays the working
library; nothing here changes how the gallery, editors or Rust use hosted tokens. No React, no
Tauri: everything external (hosted calls, byte download, session, network, events, the store) is
injected by the app.

- `PodMirror`: `start`, `stop`, `enqueue(token)`, `retry(token)`, `reconcile()`, `stateOf`,
  `subscribe`, `summary`, `forgetAccount`. Every item ends `saved`, `pending`, `failed(reason,
  attempts)` or `skipped(reason)` (or `removing` / `remove-failed` after a hosted delete).
- `MirrorJournal`: IndexedDB pairing of (WebID, hosted username, hosted token) with the pod
  description address and content hash, the connect-time watermark, and the delete journal the
  media store needs. Survives sign-out; `forgetAccount` is the only purge.
- `mapping`: pure functions from a hosted media file and prompt to the description input. Nothing
  is inferred; a provider is written only when the hosted value already is an IRI.
- `assets-store`: the creative-assets model plugged into `@jeswr/pod-media-store`. All RDF is
  built and read by `@jeswr/solid-creative-assets`.

Rules kept here: pod requests use only the session's `fetch` (through the store); the hosted
token is never written to the pod; the library is checked private before the first write and the
mirror pauses (`exposed` / `exposure-unknown`) rather than write; access rules are never written;
project files (3D scenes and the like) and intermediate files are not copied as media, with a visible reason.

Images, videos, 3D models and audio are copied. An item an older build skipped as audio is queued
again at the next start (one from a cancelled import waits for the next import instead).

When ArtCraft offers no thumbnail, or it still cannot be fetched after its retries, `makeThumbnail`
makes one from the item's bytes, or a video's first frames, after the item is saved. It never delays
or fails the copy, and items saved earlier without a thumbnail get one the same way. If the webview
cannot decode the file, the item stays saved without one and is not tried again.

## 3D scenes

`SceneMirror` follows accepted saves and checks the hosted library at startup and every ten minutes.
Older scenes wait for “Copy my library”. For one scene, list the pod documents and follow the highest
numbered copy, even across gaps. Only `artcraft-scene/1` documents for this scene can be changed.

| State or event                              | Action                                                                                     |
| ------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Hosted scene removed                        | Retire the question and saved count. Leave the pod alone.                                  |
| Either version unreadable or unknown        | Report the problem. Never replace an unreadable copy or count it as saved.                 |
| Valid title and scene match, even on undo   | Count the match. Preserve local write evidence without acquiring it from a read.           |
| Pod copy missing                            | Create on a new or changed save. Leave a deletion alone until the next change.             |
| Different, still this computer’s last write | Update automatically, including website edits. An unanswered question elsewhere is local.  |
| Different, foreign or kept version          | Ask. A decision applies only to the two versions shown.                                    |
| Keep the one from ArtCraft                  | Replace conditionally on both current strong ETags.                                        |
| Keep the one in my pod                      | Mark the kept document conditionally. Remember this pair here. Other computers must ask.   |
| Keep both                                   | Mark first, then create separately. Read back and verify both before claiming success.     |
| Before, during and after a write            | Use current hosted data. Save returned ETags even if offline. Recheck races and ask again. |
| Restart or library check                    | Verify pod presence and versions before counting. Never delete a pod scene.                |

`listPodScenes` and `openPodScene` read them back. `readPodScene` is the only way from pod JSON to the
scene loader: it builds a new scene from allowed fields, because the loader follows any address it finds.
When the scene file format gains a field, add it there, or it is lost on opening from the pod.

## Shared pod copies, delete, and the verification pass

Assets are named by content hash, and the library is sharded by the month of the hosted creation
time, so several hosted tokens can share ONE pod copy when they hold the same bytes and were created
in the same month: two hosted accounts used with one pod, or one account holding the same bytes
twice. A hosted delete removes the pod copy only when NO other journal record in this browser
profile's journal, of any hosted account or WebID, pairs with the same pod description (and is not
itself being removed); otherwise only that token's pairing is dropped. The check and the delete run
under a per-copy lock: a queue within this running app, and, where the browser has the Web Locks API
(`navigator.locks`), a lock named by the copy's address, so two windows of the app on one database
are covered too. A copy that a delete took while another item was writing the same bytes is written
again rather than left as a dead link (an adopting put asks the pod before it is called saved).

A delete the store recorded and did not finish (its durable delete journal) is guarded in layers, from
the store outwards (`@jeswr/pod-media-store` at `690ecee7c`). The store withdraws the pending delete as
a put adopts the copy, takes a lock per copy for put, remove, update, resume and withdraw, and re-reads
its journal before each destructive request. On top of that the mirror gives `resumePending` a
`shouldResume` veto, asked just before each destructive request. It answers `true` only for a copy
nothing pairs with. It answers `"withdraw"` when a journal record of any hosted account or WebID pairs
with the copy, and `false` (the delete stays journalled and is asked again at a later start) when the
journal cannot say, cannot be written or has closed, or when a put has returned for the copy and not yet
recorded it. It answers from the journal and this app's records, never from the store, because a store
call on that copy fails `conflict` / `reentrant` while the question is open. Pod addresses are compared
in the store's canonical form (`new URL(url).href`) everywhere (the journal rewrites them on write,
on lookup, and once for an older database), so a differently spelt address (upper-case host,
explicit default port, raw non-ASCII) still counts as the same copy.

A copy whose description an earlier delete had already taken, but that a record pairs with, is
copied again from the hosted item if it still exists: the veto keeps such an entry (`false`) until the
records that pair with the copy have been queued, and the put that copies it withdraws the entry. If
the repair cannot run (hosted lookup unavailable, stopped), the entry stays and the next `prepare`
(start, reconnect, or a back-off retry) resumes again. `incomplete` from `withdrawPending` is handled
the same way. `failed` / `journal` from an adopting put and `conflict` / `reentrant` are transient: the
item stays pending and is tried again. Nothing is deleted while the journal cannot be read or written.

Known limits of this layer: (1) a resumed delete runs under the store's lock, which is per store
instance, not under the cross-window Web Lock; between two windows the protection is the store's
re-read of the shared journal before each request, which leaves the time of one request. (2) A repair
queues only this hosted account's records. If the record that keeps a copy belongs to another hosted
account or WebID, the entry stays journalled and that account's own verification pass repairs its
record. (3) Two stores with separate journals, or two devices, are unprotected (see below). (4) A pod
that lists addresses in a non-canonical form cannot be mirrored at all: the description builder
(`@jeswr/solid-creative-assets` `documentUrl`) refuses them, so the put fails and is retried.
The description of a kept copy stays the first writer's (its prompt and provenance), including after
that hosted item is deleted.

Limits that cannot be fixed from here: the guarantee is per running app (one browser profile on one
device). Another device, or another profile, that mirrors a different hosted account into the same
pod is invisible, so its delete of the shared bytes can remove a copy this device still pairs with.
The verification pass reduces the damage. It has two halves, recorded apart (`verifiedAt`,
`podVerifiedAt`) so one that could not run never makes the other repeat: the hosted half marks saved
items ArtCraft no longer lists, and the pod half asks the pod for the description of every saved item
and queues the ones it says are gone to be copied again. Each runs at start when its last pass is over
an hour old (the pod half once the store is open), then once a day. Only the pod's own 404 or 410
counts as gone; a network error, 401, 403, 5xx or an unreadable description is "cannot tell" and
changes nothing. The 404 is believed only with a second opinion and under a ceiling: the library
container must answer with the current session in the same pass, and if more than max(5, 10%) of the
items asked are missing the pass stops, queues nothing and raises `summary.libraryMissing`, which the
person answers with "Copy again" (`copyAgain()`, shown by `PodLibraryMissingBlock`). A pass keeps a
cursor and continues after an interruption. A missing copy is requeued and written again, never
deleted; the check costs one description read per saved item per pass, paced by `podCheckPaceMs`.
A copy deleted elsewhere is found at the next pass, not at once.

### Deleting a pod item from "My pod"

`deleteFromPod(descriptionUrl, { onlyCopies: true })` is the desktop gallery's delete, made only
after the person confirmed it. Under the copy's lock, the gallery requires a record that this
account created the copy at this address. Without it, the item stays and the answer is
`unverified`. The ArtCraft item stays. In order, still under the lock:

1. This account's records of the copy (saved, a twin, or queued to be copied again) become `skipped` /
   `removed-by-person` with no pod address. From then on no walk, event, import run or pod check copies
   the item again or calls it missing, and a later hosted delete only drops the record.
2. If a record of any other hosted account or WebID still pairs with the copy, the records are put back
   and the answer is `shared`: nothing is deleted.
3. The store's journalled `remove` deletes the description, the file and its thumbnail.
4. When that fails, `withdrawPending` says what is true: nothing pending (or withdrawn) means the item is
   still there, so the records are put back (`failed`); otherwise the delete is journalled and
   `resumePending` completes it (`finishing`), with the records already out of its way.

A copy that is being written answers `busy`. Another window of the same account learns of the delete from
the journal before it would queue the missing copy. Another device does not: its pod check copies the item
again from ArtCraft, as after any delete made elsewhere.

## Edits of a saved item (write-back)

A rename in ArtCraft is announced as the source event `{ type: 'edited', token }`. The mirror puts a
durable `edit` marker on the item's journal record (so it survives a restart, going offline, signing
out of the pod and an exposure pause), re-reads the hosted item when it runs, and writes the
changed name with the store's conditional `update`. The marker is removed only once the pod
confirmed the update or the stored description already says it; the last written name
(`writtenName`) is kept so an unchanged title costs no pod request.

- The description is edited in place by an injected `editDescription` (the model package's
  `editAssetDocument` signature), so statements other apps wrote are kept and a lost race re-runs on
  the fresh body. Without one nothing is written: the item shows "update failed" (`unsupported`).
- The verification pass compares each hosted item's name with `writtenName` (no extra request) and
  marks differences, which catches edits made while ArtCraft was closed or on another device. A
  record from before this existed has no `writtenName`: the pod check, which already reads every
  description, finds it, and the hosted name becomes its starting point. When the pod's name differs
  from the hosted one, the pod is left alone (a hosted rename from before the upgrade cannot be told
  from another app's rename on the pod, and overwriting the person's pod data on a guess is the worse
  mistake); only a later hosted rename is written. Until a pod check has run it, such a record is
  left alone.
- The marker carries a generation: an attempt clears only the marker it started from, so a rename
  made while another is being written is written next. An editor's "nothing to change" is believed
  only when the description already carries the target name. An editor that refuses or throws ends
  the update (`edit-refused`, `unexpected`); `unsupported` and `shared-copy` are shown as "not
  copied" and have no retry button; they are tried again when ArtCraft starts with an editor, and a
  `shared-copy` one when the item it shared the copy with is removed.
- A description shared by several hosted items is never renamed (`shared-copy`). A 404 on the
  update is retried a few times, then shown as `description-gone`; nothing is recreated or deleted
  (only the pod check, with its second opinion, ever queues a copy again).
- An import twin (an item added from the pod with "Add to ArtCraft library") is never written: its
  pod item is the person's own original ("Your pod keeps the original"). This holds for every route:
  the `edited` event, the verification pass's catch-up, an edit announced before the import was
  recorded (the marker is dropped when the twin is adopted or recorded), and a marker a twin carries
  from an older build (dropped unwritten when it comes up). A twin has no `writtenName`. Renaming
  the item in ArtCraft changes only the hosted copy.
- Only the title is written. Visibility is not (the app never writes access rules).
- Journal: new optional fields on the item record, no IndexedDB version change; older records
  simply lack them.

## Items added from the pod (import twins)

The pod gallery's "Add to ArtCraft library" (`@storyteller/pod-relay`) uploads a pod item and records
the hosted item as the TWIN of that pod item (`recordImportTwin`). The mirror never copies a twin to
the pod, never deletes its pod item and never renames it (see write-back above).

A twin counts as saved ("Saved to pod"): its bytes are on the pod, as the person's original. The relay
writes the twin straight into the journal, so a running mirror takes that row into memory when its walk
(or "copy my existing library") meets the token, and the count is the same before and after a restart. Only a twin row is taken in that way: any other row
another writer made (another window's mirror copying the item) is left to that writer, so the item is
not copied twice. Such a row is counted by this window only after its next start, so with two windows
open this window's "Saved to pod" can lag behind; nothing is lost or copied twice.

- When the mirror had already started copying the hosted item before the twin was recorded, the copy
  it made is not wanted. It is listed in the journal (`AccountState.createdStrayCopies`) and removed through
  the same pairing check as any removal: a copy another record of any account pairs with, or that a
  put of the same bytes is writing, is kept (and stays listed). A removal that fails stays listed and
  is tried again whenever the store is opened (start, reconnect). `recordImportTwin` lists the copy
  when it replaces a saved row of the mirror's own; the mirror running in that window still pairs the
  copy until it restarts, so that copy is removed at the next start. Only a copy the mirror's own put
  CREATED is ever listed: the saved row names the address its put created (`createdCopyAt`), and the
  copy is listed only while the row still points at that address. A pod item the put found already
  there (equal bytes stored earlier, possibly by the person), a row another build moved to a different
  address, and a row saved by an older build that does not say (no field, or the interim
  `createdCopy: true`) are left alone: a leftover copy is better than a deleted original. The stray
  list older builds kept (`strayCopies`) could hold items their put found already there and cannot be
  checked again, so it is never read or removed.
- The same rule holds for a hosted delete: only a copy the mirror wrote (`createdCopyAt` at its present
  address, on this row or on another live row that shares the copy) is deleted from the pod. Another
  computer that imported the item is the only one whose journal says it is a twin, so a file this
  computer's put found already there is left on the pod and only the pairing goes. A copy whose journal
  was lost ("Forget", a reinstall) is therefore left too.
- Adoption asks the pod whether the original exists. Its own 404 or 410 means no twin: the item is
  copied like any other. Offline, a 5xx or a conflict means "wait": nothing is recorded over the twin
  and the next attempt adopts it. An answer that asking again cannot change (403, a description outside
  the library, an unreadable description) adopts without the check, because adopting writes nothing to
  the pod; the pod check flags the original later if it is in fact gone.


### When the pod is down

A server error or no answer is the pod's failure, not the item's. One item waits by itself; once three
different items in a row have met it the queue pauses (`store-unavailable`, "waiting for your pod"), and
after 5 seconds and then up to 15 minutes one item at a time tries again. Every try downloads the file
from ArtCraft first, so without the pause each waiting item would be downloaded over and over. The first
item that gets through ends the pause, and items that waited for the pod are due at once (also at start).

## Copy my existing library

Pause stops the walk and every import item that has not started uploading: those wait as `pending`
(an item already uploading finishes). Resume goes on from the saved cursor (one page back). The
progress counter `walked` is where the walk has been, by position, and survives pause, resume,
catch-up passes and restarts. An item the pod check queued to be copied again no longer belongs to
the run.

An item newer than the connect baseline that the walk meets before the live walk does is queued as
live work (pause and cancel of the run never hold or drop it), but the run remembers it
(`ImportRun.live`) and counts it: the status's saved / waiting / not saved / not copied cover the
import items plus these, and the run is not `done` while any of them is still `pending`. `queued`
says how many items this run queued at all; a finished run with `queued: 0` found every item
already in the copy, and Settings says nothing needed copying rather than "Saved 0" (webview R9-2).

If another window upgrades the journal's database, this window's connection is closed and the
mirror pauses as `journal-closed` (reload needed): nothing is copied or removed without a record.

Verified only in a real webview or against a real pod: CDN byte download through plain `fetch`
(CORS), IndexedDB durability, and the owner-only probe on a real server.

## Size ceiling and memory

The CDN response is read into a `Blob` (bounded; larger than `DEFAULT_MAX_BYTES`, 100 MiB, the limit the
store is opened with too, is `skipped(too-large)`), and that same `Blob` goes to the store. Sniffing reads
only the first 4096 bytes.

Memory is several times a file's size while it uploads, not one to two times. All figures below are
from the end-to-end harness against a real Community Solid Server 7.2 with DPoP, in Node 24
(undici); the webview was not measured. One image at a time:

| File | RSS increase (peak) | `arrayBuffers` increase (peak) | Runs |
|---|---|---|---|
| 16 MiB + 1234 B | 150 to 158 MiB (9x to 10x) | 90 to 106 MiB (5.4x to 6.3x) | 2 before this work, 2 after |
| 48 MiB | 275 to 295 MiB (5.7x to 6.1x) | not recorded | 2 before, 2 after |

The per-item cost did not change with this work. RSS did not fall back afterwards (allocator
retention). Where it goes, in a separate micro-measurement of a 16 MiB `Blob` (`arrayBuffers`
increase): the download held as a `Blob` 19 to 32 MiB, the store's SHA-256 read
(`blob.arrayBuffer()`, WebCrypto has no streaming digest) 32 MiB, and a `fetch` PUT of the `Blob`
21 to 27 MiB (undici buffers a `Blob` body; measured without DPoP, to a plain local server). Only the
download is ArtCraft's. The hash read and the PUT happen inside `@jeswr/pod-media-store` and
`@jeswr/storage-client` (vendored): the store reads the body once to hash it, then uploads a fresh
`Blob` made from it. Hashing from `blob.stream()` incrementally, and sending a stream with a known
length, are the SDK-side changes that would remove most of it; nothing here can.

What ArtCraft does about it: the upload step is admitted by bytes in flight, not only by item count
(`maxBytesInFlight`, default 32 MiB, on top of `concurrency`, default 2). An item that does not fit
waits, holding its downloaded `Blob`, until the uploads ahead of it finish; one item larger than the
whole budget runs alone. Four 24 MiB images offered at once (peak increase over the pre-batch
state, two runs each):

| `concurrency` | Budget | RSS increase | `arrayBuffers` increase |
|---|---|---|---|
| 4 | off | 586 and 631 MiB | 360 and 408 MiB |
| 4 | 32 MiB (default) | 420 and 424 MiB | 251 and 254 MiB |
| 2 (default) | off | 358 and 359 MiB | 222 and 222 MiB |
| 2 (default) | 32 MiB (default) | 318 and 340 MiB | 192 and 218 MiB |

So at the default `concurrency` of 2 the budget helps a little (about 5% to 11% of RSS), and the
bound matters when `concurrency` is raised. The batch took 2.1 to 2.5 s with `concurrency` 4
against 2.0 s without the budget (1.9 s against 1.7 to 1.8 s at `concurrency` 2). A planning figure for the
worst case the 100 MiB ceiling admits: about 600 MiB of RSS for the item uploading (275 to 295 MiB
measured at 48 MiB, about six times the file; not measured at 100 MiB), plus the downloaded `Blob` of each other item waiting for room. Lower `maxBytes`
for a small webview. Folding the download into `Blob` segments as it streams was tried and removed:
no difference could be measured in Node.

3D files: GLB, PLY, FBX, PMX and PMD are recognised by their bytes; SPZ, OBJ and text FBX only when the
hosted record also declares them (`media_type` or file name). They are written as `model3d` with the store's
sniffed type (`model/gltf-binary`, `model/obj`, otherwise `application/octet-stream` with the extension).
Other formats (glTF JSON) end `skipped(unsupported-type)`. Items an earlier build skipped for that reason are
tried once more by a build that knows more formats (`FORMATS` in `mirror.ts`, `skippedFormats` in the journal).

Unknown exposure: a container the probe cannot judge is written to only after the person confirmed it;
the confirmation is stored per container and WebID and handed to the store as
`allowUnknownExposureFor`, which asks per container (the library and its shards) on every write.

## Mood boards (`BoardMirror`, design phase 3 step 2)

<!-- AUTHORED-BY Claude Opus 5.5 -->

`BoardMirror` copies the mood boards owned by the signed-in ArtCraft account to the pod as project
documents (`@jeswr/pod-media-store/documents`: a `schema:CreativeWork` description plus a JSON
sibling, stable names, conditional updates). The local board library is the source of truth.

- **Ownership and keys (D1).** Only boards whose `ownerId` is the signed-in account's user id are
  copied; new boards are stamped with it, and a board made without an account is copied only after
  the person assigns it ("Copy to my pod"). The journal (`openBoardJournal`, its own IndexedDB
  database `artcraft-pod-boards`, so the asset journal's version is untouched) is keyed by (WebID,
  storage root, local board id). The copy id is random, minted on the first copy and recorded before
  the first pod write.
- **What is written (section 3, D4, D5).** `buildPodBoardContent` keeps layout, sections, text,
  links, colours and the canvas, and drops every `src` and `mediaId`. A picture or video is named
  only by the `#it` IRI of a copy the asset mirror saved, re-checked to lie under the storage root;
  others carry a status (`pending`, `failed`, `not-queued`, `not-copied` with a reason). Every string
  is checked with `containsHostedMediaUrl`: one hosted media or service address refuses the whole board, and
  the board line says so. `hasPart` is the saved members.
- **One partition for the copy and the line (D4).** `partitionBoardMedia` sorts the grid items and
  canvas image and video nodes (`boardGridEntries`, `canvasEntries`); the copier writes its
  references and the board line counts its plan, one picture once however often it is placed on
  the grid and canvas. Its `members` are the written `hasPart`. The line passes the storage root
  from `BoardMirror.summary()`, so a saved address outside the pod is counted as the copy writes it.
- **View-only state (webview round 10, R10-3).** The canvas's `canvasSize` is the stage's measured
  size, which the moodboard never applies when it opens a board and which differs between Grid view
  (not measured) and Canvas view. It is written with the board but left out of the copier's hash and
  of the restore's "exactly the pod copy" check (`VIEW_ONLY_CANVAS_KEYS`), and the app's board source
  does not report a change of it, so opening or resizing never rewrites a pod copy; the next real edit
  writes the size of the moment. `viewport` (pan and zoom) is view-only too: looking around is no edit
  and makes no conflict on a second computer. A board opened from the pod still starts at the view it
  was last written with. Hashes recorded while the viewport counted are recognised (`legacyHash`,
  `isLastSaved`) and renewed in the journal at start-up without a pod request, so the change rewrites
  no board. The exception is a board panned after its last save and before this build first ran: it is
  written once more, conditionally, with the same content.
- **Writes.** Debounced (2 s, with a 10 s maximum wait), skipped when the hash of JSON, name and members is unchanged,
  retried with back-off. An outage (offline, a server error, 429, a busy document) is retried at the
  slowest pace for as long as it lasts; `failed` is for what will not pass by itself (refused access and
  unexpected errors after `maxAttempts`, a conflict, too large, unreadable) and waits for the person
  (`retry`). The store reports every refusal it has no reason for as `storage`, so a lasting 400 is
  retried like an outage. Nothing is attempted without a pod
  session, offline, while the asset mirror is paused (its pause is the gate) or while the store
  says the library is exposed or cannot confirm it is private. The copier's own privacy pause
  (`summary().recheckable`) is lifted by the person's `retry`; one that could not be answered
  (`exposure-unknown`, often a pod outage) is also asked again by itself with back-off, and when the
  network comes back. Each re-check is the store's own check on the next write, so nothing is written
  until the library is confirmed private; an `exposed` answer waits for the person. Until a re-check's
  write gets an answer the pause is still reported, and a write that cannot reach the pod returns to
  it with the next back-off step (webview round 11, R11-1), so the line keeps its Retry and never
  falls back to "waiting to be saved" while the pod is down. A conflicting update is not overwritten unless the pod holds the
  board's confirmed or in-flight JSON, its description has the matching board name and members, and
  either the description's validator is the last confirmed one or the description holds every other
  field ArtCraft writes as it wrote them (`dateCreated`, `dateModified`, `schemaVersion`). Recovery
  adopts a pod copy by the same rule; anything else is a conflict. The store does not report
  statements outside its model, so after a lost answer (the validator has changed anyway) a change
  made only to such statements cannot be seen, and the store's next put drops them.
  "Replace pod copy" authorizes a write against the two validators seen in the conflict. If either
  changes, even during a later retry, ArtCraft asks again. A copy deleted on the pod is created again.
  "Use the pod version" is the other choice (below).
- **Recovery.** A write or delete is marked in the journal before it starts. A marked row is
  recovered (`recover`) before the next write, at start-up first; a store journal whose writer made
  progress within ten debounce intervals is left to that writer. One known case asks the person
  once: a put that a build before this rule sent (it wrote `dateModified` at put time, later than
  the journal's mark) and whose answer was lost when that build stopped. The new build does not
  recognise that copy as its own (the validator changed, and `dateModified` is not the mark), so the
  board shows "The pod copy may have changed" and waits for "Replace pod copy". Nothing is lost,
  and it can happen at most once per board, for a put in flight at the upgrade; adopting it
  silently would also adopt a foreign change made in the same window, so it is left this way.
- **Deletes (D2).** Before a stamped board leaves the local library, ArtCraft records a durable
  marker for its owner and board ID when the board journal exists. It queues that owner's recorded
  copies across WebIDs and storage roots, even while signed out. The marker also blocks a racing first copy. Unstamped
  boards can be deleted locally. With no copier running and no journal on this computer, an owned
  board can also be deleted locally. If another window creates the journal and pairs the board
  between the journal check and local removal, it can still write its first copy from its local
  snapshot. That copy may remain on the pod without a delete marker.
  If an existing journal cannot be updated, ArtCraft keeps the local board.
  A damaged pairing is left aside and its pod copy may remain. A missing board alone never queues
  deletion. The copier checks the last known validators when deleting. For a conflict, the person
  can delete the changed copy or keep it on that pod. Keeping it removes only that copy's pending
  delete. Confirmed deletes and replacements survive a temporary failure and a copier restart.
- **Copy id in the JSON.** `buildPodBoardContent` writes the board's copy id (`copyId`, right after
  `schemaVersion`). A copy written before this carries none; the next write that has another reason
  to happen adds it with one conditional put. A copy id read from the pod is trusted only when the
  store, asked for that id, returns the same document (its key is derived from the id), so a forged
  or copied id cannot pair a board with another document.
- **A lost board journal (webview round 10, R10-4).** The copier records each board's copy id on
  the local board (`BoardSnapshot.podCopyId`, through `BoardSource.recordCopyId`) when it first
  copies it, on the next pass for a board copied before boards carried it, and the restore sets it
  on the board it brings back. Recording it is not an edit: the board is not marked changed, for
  the copier or the hosted sync, and the id never enters the pod JSON or the hosted document. A board
  with no journal row on this pod that records a copy id is paired with that copy, under the copy
  lock, only when the store proves it is this board's (`get(copyId)` answers a document whose JSON
  carries that copy id, the restore's proof). Like a restore, the pairing never claims authorship
  (no `writtenJsonHash`): if the board projects to exactly the pod's JSON it reads as saved with no
  request; otherwise the board shows the conflict and "Replace pod copy" writes over the same
  document, conditionally on the validators read. A copy id the store does not know is written
  under the same id; one another row here holds, or a document whose JSON names another id, gets a
  new copy. An unreadable or unreachable answer waits; a second document is never made on a guess.
  The restore answers "already here" for a copy that a library board records, before the
  copier has paired it again. Left as before: a board whose journal row was lost before this build first ran with
  it (the start-up walk records the copy id of every board with a row) cannot be matched (nothing
  local proves which copy is its own), so it gets a new document and its old copy stays on the pod, listed
  under "Open from my pod…". Opening that one adds a second local board.

### Open from my pod (restore)

"Open from my pod…" in the mood board page's board menu lists the account's boards on the pod
(`listPodBoards`, at most 200, newest first, with counts of items that are not boards, still being
saved, or unreadable) and opens one (`restorePodBoard`). The app opens the store read only:
every request goes through the session's background fetch for the gallery (never the system
browser), the store's exposure probe answers "unknown", and a pod without a library gets none
created.

- **Checks, all or nothing.** `parsePodBoardContent` requires the exact keys ArtCraft writes, ids of
  1 to 128 letters, digits, `-` or `_`, colours as `#` hex (3, 4, 6 or 8 digits), http(s) addresses
  without credentials and without surrounding space, of at most 2,048 characters, finite numbers
  in the range every shipped writer can have stored for each field (`RESTORE_NUMBERS`), complete
  item and section order, a canvas tree without cycles and at most 64 parents deep, every string
  (and each address as the URL parser reads it) free of hosted media addresses, and the caps in
  `RESTORE_LIMITS`; then the description's name and members must agree with the JSON. Any failure
  refuses the whole board and nothing is added.
- **The writer and the reader agree (delta review at 60244d0, finding 1).** The reader accepts what
  ArtCraft's own actions store, and where a view needs a bound the moodboard's action enforces the
  same one, so a board the library holds can come back:

  | Value                         | Reader accepts                    | Writer                                                         |
  | ----------------------------- | --------------------------------- | -------------------------------------------------------------- |
  | Canvas `x`, `y`, `rotation`   | any finite number                 | unbounded (drags, group scaling, ungroup adds rotations)       |
  | Canvas `width`, `height`      | any finite number, either sign    | a resize past the opposite edge stores a negative size         |
  | Text `fontSize`               | finite, 0 or more                 | scales with its group; a non-finite result keeps the old size  |
  | Viewport `pan`                | any finite number                 | unbounded (pan, fit to content)                                |
  | Viewport `zoom`               | 0.1 to 8                          | the zoom control clamps to the same                            |
  | Item `aspect`                 | 1e-6 to 1e6                       | `mediaAspect` clamps to the same (`MAX_MEDIA_ASPECT`)          |
  | `naturalW`, `naturalH`        | 0 to 1e9                          | clamped to the same where stored (`MAX_NATURAL_SIZE`)          |
  | Canvas nesting                | at most 64 parents                | group and card actions refuse deeper (`MAX_CANVAS_NESTING`)    |
  | Names, section names, tags    | any characters, 200 / 200 / 100   | made one plain line and capped (`oneLine`)                     |
  | Link address                  | inner tab and line breaks allowed | a pasted address loses them; one with credentials is no link   |
  | Notes, captions, descriptions | any characters, within the caps   | as typed                                                       |
  | `createdAt`, `rating`, `zIndex`, `padding`, `canvasSize`, grid step | as before | as before                     |

  Accepting any finite geometry does not let a board stall the canvas for long: a text note is
  laid out from at most its first 2,000 characters and 100 lines, and the whole board's notes
  share one layout budget (about two million characters times lines, `TEXT_LAYOUT_BOARD_BUDGET`
  in the moodboard's `textLayout`). Ordinary notes are allotted first, so ordinary boards are
  drawn in full; a note past the budget is drawn from its first 40 characters on one line. With a
  counting stub in jsdom, the worst boards the reader accepts (950 notes of 2,000 characters, or
  2,000 of 840) take about two seconds to lay out, against minutes before. The note itself is
  always kept whole, and the canvas says when part of a note is not drawn.

  A one-line field is made plain when it enters this computer's library (`plainLine`: controls
  become spaces, bidirectional marks are removed), so a name read from the pod cannot reorder the
  app's sentences; a board whose names held such marks is then rewritten once, and the restore
  says so. The copier reads its own projection back with the same reader before writing: a board
  the reader would refuse (an older credentialed link, a note or name over a cap, too many items, an
  older canvas nested deeper than 64) is not written, and its line says it is not copied and stays
  on this computer (`refused`, `unrestorable`). Nothing is lost locally.
- **Paired with the same document.** Under the copier's lock (`withCopyLock`), the document is read
  again at the same version and the journal row for its description is created or updated with that
  copy id and the validators read at restore, before the board enters the library. The restore never
  claims authorship: the written hash is recorded only when the board projects to exactly the pod's
  JSON, name and members, so a restore followed by a copier pass makes no request; otherwise the copier
  rewrites the copy once. A pod copy
  that already conflicted keeps its old validators, so the first later 412 asks the person. A board
  already on this computer, waiting to be deleted, or paired with another account is not brought back.
- **The pod's version over a board that is here (`takePodVersion`).** Offered on a conflict and in the
  list, where a board whose pod copy is not the one the journal names reads "Changed on your pod". The
  same checks as a restore, then the content goes under the same local id and journal row; the pod is
  only read. When the board here is not what the journal last saved, the first call changes nothing and
  answers `confirm`; the second goes on only while the board is still what the person was asked about,
  and asks again otherwise. Under the copy lock the journal first records the pod version with the
  conflict still open, then the board is compared and replaced in one synchronous step, then the
  conflict is closed. A failure puts the record back; after a crash the question is still open, or the
  copier finds the board equal to the record and closes it. Pictures the pod copy has no file for, and
  links equal to the ones here, stay as they are here (`keepLocalMedia`). The board becomes
  `origin: "pod"` (below). The library and the canvas are two storage keys: a crash exactly between
  them can leave the old grid with the new canvas, with the pod copy intact and the question open.
- **Automatic updates.** Before an automatic swap, the desktop app stores this computer's grid and
  canvas together, outside the board library. If storage refuses, the board stays as it was. A photo
  still uploading delays the swap. The offer to keep the old version returns when this ArtCraft account
  opens Mood Boards again, including after a reload. Only saving a separate board or explicitly
  discarding the old version clears that offer. Multiple updates wait in order.
- **Stopping.** The signal is honoured up to the journal write: closing the dialog before it stops
  the restore (`cancelled`) and nothing changes. After it, the restore completes; the dialog's
  component keeps the result and, when the dialog has closed, shows it as a notice with
  "Open board" (or in the next view, when the page itself has gone).
- **What comes back.** Layout, sections, text notes, colours and the canvas. Links come back as plain
  text (`inert: true`): ArtCraft does not open them, load their previews or show their favicons.
  Each picture or video keeps its pod reference (`podRef`); it shows from the ArtCraft library when
  this computer's mirror journal pairs the pod copy with a hosted item that still exists, and from
  the pod otherwise (below).
- **What does not come back.** Pictures and videos never saved to the pod (only their places), any
  hosted copy of the board, and anything outside what ArtCraft writes.
- **Not uploaded to the hosted library.** A restored board is inserted marked `origin: "pod"` and
  lives on this computer and the pod only: the moodboard's hosted sync never saves, creates, deletes
  or hydrates it, and the hosted save control is not shown for it, so nothing read from the pod
  reaches hosted code except through `HostedRelay.import`. This is a policy call (reversible): a
  later "add to my ArtCraft account" would be an explicit action. The desktop app passes no hosted
  persistence adapter today; the rule guards hosts that do.
- **Pictures shown from the pod.** The app (`pod/BoardPodMedia.tsx`) gives the moodboard a host
  (`ExternalMediaHost`) for every picture or video that has a pod reference and no hosted token. On
  the grid and the canvas it hands over a canvas painted from the thumbnail, or from the picture
  itself when there is none (`drawPodStill` in `@storyteller/pod-gallery/media`), so the moodboard
  never holds a pod URL; a video with no thumbnail says so instead of being read whole. Item details
  and the presentation show the whole file with `PodOriginal`. Painted pictures nothing shows are kept
  up to 24 megapixels, and all are dropped when the pod account changes or the page goes. These items
  cannot be used as a reference.
- **Add to ArtCraft library.** Offered on such an item, on a selection and below the canvas. Each
  file goes through `HostedRelay.import`, one at a time, after one question that lists the exact
  names, types and sizes (`pod/board-add.ts`). The item then gets its hosted token and address on every
  board, canvas and undo step (`applyLibraryTwins`) and keeps its pod reference, so the pod copy does
  not change. When a board opens, pictures this computer has paired since become ordinary items too
  (`findLibraryTwins`): no pod request, and ArtCraft is asked only about items paired here.
- **Kept across the copier and hosted sync.** The partition keeps a restored item's asset reference as
  a member and a status reference as written, so the pod's members and media references do not change;
  the hosted document serialiser strips `podRef`, reading a hosted document drops any `podRef` it
  holds (one there was not written by ArtCraft), and a hosted hydration carries this computer's own
  across from the local board.
