# @storyteller/pod-gallery

The "My pod" source of the gallery: a read-only list of the assets in the person's Solid pod
library. The panel that draws it is in `libs/components/gallery-modal/src/lib/pod/` (a lazy chunk);
the app opens the store and the two media loaders in `apps/artcraft/app/src/pod/gallery-runtime.ts`
(also lazy) and offers the result through `PodGalleryHost`. Without a connected pod none of it
renders or loads.

## What is where

- `PodAssetRef`, `PodMediaAddress`: opaque objects, not strings (a unique-symbol brand plus a
  private `WeakMap`). Every hosted media token, reference image, delete id, lightbox source and
  generation input in the app is a `string`, so a pod item handed to any of them does not compile
  (`ref.spec.ts` and `address.spec.ts` pin this with `@ts-expect-error`). The only things that can
  open an address are the components in `@storyteller/pod-gallery/media`, which hand it to a media
  loader and draw the element themselves.
  The package index exports no accessor that returns a raw URL (`address.spec.ts` checks the export
  list). There is no way to turn an item into a hosted token here; that is the later, explicit
  import step.
- `createPodLibrarySource(store)`: `list` and `get` over an opened `@jeswr/pod-media-store`
  store. Content and thumbnail addresses are the ones the store returns (always inside the library);
  none is built from a container and a name. The parameter type has no write method. Bidirectional
  control characters are removed from pod text.
- `PodLibrary`: the source, a **tile loader** (thumbnails: image types only, 512 KiB per file,
  at most 1.1 megapixels, 64 MiB total, `maxEntries` twice `MAX_MOUNTED_TILES`), a **viewer loader**
  (originals: 100 MiB per file, 4 entries, 2 reads at a time) and `sessionEnded()`.
  The pixel cap: a tile is a few hundred pixels across, so a thumbnail up to 1024 x 1024 is already
  larger than any tile can show, while a 16 MP file (the earlier cap) decodes to about 64 MB and a
  screen of them is gigabytes. A thumbnail over the cap, or over 512 KiB, is not an error: an image's
  original is drawn instead (next entry), anything else is the generic tile with the item's name. 512 KiB also keeps a tile that cannot fit the budget from
  holding a connection open while it waits (`budgetWaitMs` is 5 s).
- `PodTilePicture` (in `./media`): the picture on a grid tile. The thumbnail; or, for an image whose
  thumbnail is missing or refused, the original through the optional **original tile loader** (images
  only, 15 MiB and 25 megapixels per file, 45 MiB total, 6 entries). It is drawn once to a canvas of
  128, 256 or 512 pixels (by tile size and screen density) and the file is let go at once, three at a
  time (`shrunk.ts`), and a tile scrolled away before its turn is never read. So a pod with no
  thumbnails at all still costs at most three files and three decoded pictures (a 25 MP picture decodes
  to about 100 MB) at any moment, plus the small drawings: 32 MB kept per library, least recently used
  dropped first, all of them cleared when the loader is purged. An animation shows its first frame.
- `savePodOriginal(library, asset, saver)` (in `./media`): "Save to computer" in the viewer. It
  reads the whole file through the library's **save loader** (any type, inert, 100 MiB
  `POD_SAVE_MAX_BYTES`, one read at a time, nothing kept) and hands the BYTES and a suggested name
  to the app's `PodDiskSaver` (`PodGalleryProvider`'s `diskSaver`). No URL ever reaches the app:
  Rust has no pod credentials and is never asked to fetch. The app (`apps/artcraft/app/src/pod/tauri-save.ts`,
  Rust `pod_save_file_command`) gets the bytes as the raw request body and the name in a request
  header, shows the native save dialog and writes the bytes to the place the person chose, through
  a new temporary file with a random name renamed into place; the page never names a path. The name
  (`podSaveFileName`) is the item's name without path separators, control, format (bidirectional,
  zero-width and other invisible) characters or a Windows device name, at most 200 UTF-8 bytes,
  with the extension of the type SNIFFED in the bytes (`.bin` when unknown), never the declared
  type's. The app cleans the name again and keeps only an extension the sniffer can name. Closing the dialog is a cancel, not an error. A read that fails or ends
  with the session ended hands nothing over and says "Sign in to your pod again". It takes a
  `PodAsset`, never a string (`save.spec.ts` pins this with `@ts-expect-error`).
- For a selection, `chooseFolder` opens one native folder dialog before reading the first original.
  The page gets an opaque id valid for this batch only. Rust exclusively creates each cleaned name
  in the chosen folder, trying ` (2)`, ` (3)` and so on before the extension on collision.
  The gallery reads one file at a time, unchecks confirmed saves and reports failures and uncertain
  writes separately. Finishing or cancelling releases the folder. A stale id cannot start a save.
- `createPodLibraryController`: owns the one open library and purges both loaders when the pod is
  disconnected, when the WebID changes and on dispose. The loaders also take `getSessionKey` (the
  WebID) and purge themselves when it changes; the controller does not rely on that alone.
- `usePodAssets`: paging, empty and error states, refresh, a retry when the network returns, and a
  back-off after a failed "load more" (2 s, doubling to 30 s; the Retry button skips it).
- `PodAsset.modelForm`: for a 3D item, `mesh` or `splat` when its description says which, else
  `null`. It comes from the declared type (`model/gltf-binary` and other glTF/OBJ/FBX types are a
  mesh; a type naming a splat, such as `application/x-gaussian-splat`, is a splat), then from the
  extension of the file's name (`.glb`, `.gltf`, `.fbx`, `.obj` mesh; `.splat`, `.spz` splat: the
  mirror stores SPZ as `application/octet-stream`, told apart only by that extension). A `.ply`
  file gives no answer, since PLY is also a mesh and point-cloud format, so a PLY with no
  splat-specific declared type is "3D model". It is a best guess and display only (glTF can also
  carry a splat, `KHR_gaussian_splatting`): the tile's icon and word ("3D mesh", "Gaussian splat",
  or "3D model" when unknown). The model's file is never read for it.
- `drawPodStill(loader, address, { maxEdge })` (in `./media`): one picture painted onto a canvas, for a
  caller that draws pictures itself (the mood board). The loader's handle is released before it answers.
- `@storyteller/pod-gallery/media`: `PodImage` (one picture, such as a thumbnail) and `PodOriginal`
  (the viewer's file: `<img>`, `<video>` or `<audio>` by its sniffed type). Each acquires on mount
  and releases on unmount through the loader's `useMedia` (which retries `over-budget` by itself
  three times), and hands its child function a status, an error code, `retry` and the element to
  place, never the URL. The string-returning hooks behind them (`usePodMedia`, `usePodOriginal`) are
  internal and not exported; `media.spec.tsx` checks the export list and walks every value the
  components hand out, element props included, for a `blob:` string. Also exported:
  `detectAnimation` and `usePrefersReducedMotion`.
- `PodSourceSwitch`: the "ArtCraft library" / "My pod" switch; renders nothing without a pod.
- Folders (`PodFolder`, `PodFolderRef`, `source.folders`, `source.listFolder`): see below.

## Folders

The library is laid out as `@jeswr/pod-media-store` writes it: a folder per year, a folder per month
inside it (`<library>/<yyyy>/<mm>/`), and the items in the month folders. Those are the folders "My
pod" offers, because they are the only ones the store reads items from: any other container in the
library (an album someone made by hand, a folder another app wrote) is not shown, and its contents
are not counted.

- The library view shows its year folders above the grid, which pages through items across all
  months, newest first. A year shows its month folders; a month shows its own items, paged by `usePodAssets`
  exactly like the library (the same page size, empty and error states, "load more" back-off and
  Retry). Each folder starts afresh: a back-off or cursor of one folder never carries over.
- A path above the folder ("Library", then each folder opened) leads back. The folder buttons and
  the path are ordinary buttons, so Tab, Enter and Space work. Moving to another folder moves focus
  to its first folder or tile, or to its empty or error state. If there is nothing to focus yet
  and the first page offers a cursor, focus waits on the spinner unless the person moves it. A failed continuation
  offers Retry even when there are no tiles. A detected listing loop stops paging and offers Refresh list
  to start over. The live region includes the folder path
  ("2026, June: 12 items loaded").
- Leaving a folder unmounts its tiles, so every thumbnail hold is released (`PodFolders.spec.tsx`
  counts them); the tile loader's limits are the same in every folder.
- Addresses come from listings only. `PodFolderRef` is opaque like `PodAssetRef`, and only the source
  that listed it can open it. A folder is opened only when that source listed it from the library
  the store has resolved now (or from a year it listed), and on Solid only when its address is
  exactly `<parent><yyyy>/` or `<parent><mm>/` (same origin, no query, fragment, credentials, dot
  segments or encoded delimiters). Anything else, a forged object, another library's folder or a
  month asked for its sub-folders, is answered `not-found` without a request. A month's items are
  read with `store.get`, which checks again that each description is a direct child of a shard of
  the library and that its media are inside it. Cursors are keys the source handed out for that
  folder, never parsed; only each folder's latest is kept (at most 32 folders' at once), and a page
  size outside the store's 1 to 200 is refused without a request.
- On LWS, where addresses are opaque, the path check cannot apply: a folder is opened when the
  source listed it and the storage client says the address is within the storage; `store.get`
  still proves each item's containment with `parentOf`. That proof costs a request: for a
  description the store has not listed itself (any item beyond the library pages already loaded),
  `store.get` asks `parentOf` before reading it, so a month page of N items costs about 2N requests
  on LWS against N in the library view. A `list({ shard })` in the store would remove that cost.
  No LWS pod was available to test this.
- Session problems inside a folder are reported as in the library ("Sign in to your pod again").

How it is built, and the SDK gap: when this was built, the vendored store (`@jeswr/pod-media-store`) listed
only the whole library and had no listing per folder, and its cursor is internal. The folder view
(`folders.ts`) therefore lists containers with the storage client (`list`, `listAll`, through the
runtime's listing cache) and pages a month itself, the way the store pages a shard: members newest
first by modification time, description types only (an untyped member only while it is at most
1 MiB), `store.get` four at a time. The page size and the counting of unreadable descriptions match
the store's: a refused, unparseable or out-of-scope description is counted, one still being written
(an upload in progress) is skipped without being counted, and a transport failure while reading
a description fails the page.
Each month call reads at most 50 listing pages and returns a cursor if more remain. The cursor
remembers the listing pages already consumed. Resuming partway through a page is allowed, but
following a `next` link back to a consumed page fails before it is read again, even on a later
call. A cancelled walk cannot replace the current cursor. A `listShards()` and a
`list({ shard })` in the store would remove this copy.

In both the library and a month, the gallery follows cursors from empty pages. A month can reach
the per-call cap before finding any viewable items, and later pages may still contain items.
If a continuation contains only duplicate descriptions and still offers a cursor, the gallery
stops paging, explains why and suggests using Refresh list.

Requests (from `gallery-runtime.http.spec.ts`, and through the hook the panel uses in
`gallery-runtime.hook.spec.tsx`): container listings are cached for the gallery session, and only a
new mount, a refresh or another account drops them; moving between the library and its folders
does not. After the library's first page, listing its year and month folders costs no request (the
store already listed them), and going back to the library lists nothing again.
A month's first page lists that month (no request when the library's pages already reached it)
and reads one description per item; its later pages read only descriptions.

## Rules kept

- Pod bytes reach the screen only as `blob:` URLs from `@jeswr/pod-media-loader`, typed by what the
  loader sniffed in the bytes, never by the pod's declared type or kind. The loader's default type
  list is kept for originals; the grid's loader is narrowed to images.
- The grid reads thumbnails, and an image's original only when it has no usable one (see
  `PodTilePicture`). Anything else without a thumbnail is a generic tile with its icon, name and kind. A model or video never has its file read for a
  tile, and a model's file is never read for display (3D preview is not offered); see `savePodOriginal` above.
- The grid is drawn by row: only the rows in the view plus one row of overscan are mounted, so the
  view is always full. The tile count follows from the window (12 columns in a 1056 x 1400 view is
  about 240); `MAX_MOUNTED_TILES` (320) sizes the tile loader (`maxEntries` 640) and only trims rows
  beyond the view. `podLayout.spec.ts` checks the fill at 12 columns.
- Pod text is rendered as text and nothing in it is followed. Nothing is written to the pod and
  nothing is logged.
- No share, copy-link or other hosted-only link action is offered for a pod item, not even turned off:
  a pod item has no hosted page. None was ever offered; `PodSave.spec.tsx` guards against one
  appearing by checking every control in the document, portaled menus included.
- A 3D model's file is read only when the person chooses to save it, and then only as bytes for the
  app to write: it is never given to a 3D loader. GLB, PLY, SPZ, OBJ, FBX, PMX and PMD keep their
  extension when the bytes check out (formats with no signature also need the pod file's own extension);
  glTF JSON saves as `.bin` and the person renames it.
- Media in the viewer and tiles are not draggable and have no context menu, and a `<video>` has no
  download, remote-playback or picture-in-picture entry (an `<audio>` has no download or
  remote-playback entry in its controls list).
- Closing the gallery frees the pictures: the panel purges and resumes the loaders when it
  unmounts (the last one, if a picker is open over the gallery), so every blob URL is revoked (released holds alone would leave them cached).
- With the library's own `library.tileLoader` or `library.viewerLoader`, the render-prop views,
  element props and component output carry no blob URL. Code that holds a loader can already
  call `acquire`, and a supplied loader can see both the requested pod address and the resulting
  blob URL. The playing element takes a sealed token. A layout effect sets its DOM `src` and
  clears it on cleanup. Same-origin code can read the mounted element's `src` and fetch the URL.
  A still-frame canvas also takes a token. Its bitmap or decoded image stays in a private map.
  `media.spec.tsx` walks the views and props, calls function elements recursively, and checks
  their results or errors for blob URLs.
- Tiles check for motion when the system requests reduced motion. The viewer checks every
  picture it opens, including a 3D item's preview thumbnail. The check reads up to 64 KiB from
  the loader's blob URL. The pod-mode CSP admits `blob:` in `connect-src`. `detectAnimation`
  identifies GIF, WebP, APNG and AVIF animations from those bytes. Still pictures display normally.
- The viewer's **Play animation** toggle is available when the bytes show an animation or the
  check is inconclusive. It starts on unless the system requests reduced motion. Its visible
  On/Off indicator and `aria-pressed` state follow playback. An explicit choice lasts while the
  item is open, including when its description refreshes.
- While paused, the viewer shows the first frame on a canvas (`motionStilled`) or a placeholder
  if the webview cannot draw it (`motionHidden`). The message distinguishes a manual pause
  from the system preference. For inconclusive bytes, it says the picture may be animated.
  Tiles under reduced motion also show a first frame when possible, or a generic tile with the
  item's name and an `aria-describedby` note. A paused picture stays hidden until the check
  finishes, and loading placeholders pulse only under `motion-safe`.
- The viewer reuses its byte check and first frame across playback changes. When the URL changes
  or the component unmounts, pending reads are aborted, bitmaps are closed, and fallback images
  have their `src` cleared.
- A key map (`podAssetKey`) lives at module level; it is cleared when a library is torn down
  (sign-out, account change).

## Session problems

A refused request (401), an ended or changed session (`Session expired`, `Session changed during
authentication`) or a missing session fetch is reported as `sign-in`: "Sign in to your pod again",
with a pointer to Settings, under Solid pod, where a pod window offers "Sign in again". The kind is carried
through every path: opening, the first page, a failed "load more" (`loadMoreError`), tiles and the
viewer. The loaders cannot say "session": an expired session reaches them as `offline` and a 401
as `forbidden`, so a tile or the viewer asks `library.sessionEnded()` (set by the session fetch
wrapper on a 401 or an ended session, cleared by the next good answer or when the gallery starts
a listing on mount, refresh, account change or folder navigation) and shows
"Sign in to your pod again" instead. A 403 from the pod with the session intact is `forbidden`.
"Can't reach your pod" is the one sentence for network failures.

A read never opens the system browser: `pod-session`'s sign-in gate refuses pod-auth's request
for a new authorization unless the person started a sign-in, and ends the session instead
(`apps/artcraft/app/src/pod/background-read.spec.ts` pins this with real pod-auth). The gallery's
access then goes away. When the window can sign in again, `PodGalleryProvider` gets `signedOut`
instead: the source switch and "My pod" stay, and "My pod" says the session ended and offers
"Sign in again", whose click only calls `signedOut.signInAgain()` (the session then asks the app,
and the browser opens after the person's later clicks). Without it, the gallery returns to the
ArtCraft library as before. Nothing in the gallery starts a sign-in on its own.

## Requests (measured)

`apps/artcraft/app/src/pod/gallery-runtime.http.spec.ts` runs the real store, SDK client and
loaders over a Solid pod served as an HTTP `fetch` and counts requests (120 items, `PAGE_SIZE` 50):

| When | Requests |
| --- | --- |
| Opening the library (once per gallery open) | 8 on the test pod: `HEAD` x3, `GET` the storage description, `OPTIONS`, `GET` the profile, preferences and private type index |
| Page 1 | 3 container listings (library, year, month) plus 52 description `GET`s |
| Pages 2 and 3 | **0** container listings; 52 and 20 description `GET`s |
| One tile | 1 `GET` of its thumbnail, only while mounted |
| Opening an item | 1 `GET` of its description (`store.get`) and 1 of its original (counted at the loader, not over HTTP) |

Container listings are cached for the life of the library (`withListingCache` in
`gallery-runtime.ts`), so paging does not list the pod's folders again; opening the panel and the
refresh button list afresh (`invalidateListing`). The store reads a few descriptions more than a page
needs in its last batch, so a page costs up to eight more than its item count. Only `GET`, `HEAD`
and `OPTIONS` are sent, on an empty pod, a pod with a type index but no library, and a populated
one (same spec). The one extra request an LWS pod makes for discovery (a `QUERY`) is not exercised:
no LWS fixture is available offline.

## Not reused from the mirror

The mirror's `createStoreOpener` builds a store that can write, over the mirror's journal. The
gallery needs a store that cannot, so it opens its own client and store (an in-memory journal that
is never read, an exposure probe that answers "unknown", which makes any write refuse) and the
discovery above is repeated once per gallery open. No public API of `pod-mirror` returns the
mirror's already-opened, read-only client, and this change does not touch `pod-mirror`.

## Dependencies

`package.json` declares none: like its sibling libraries it uses `react` and the `@jeswr/*`
packages (`pod-media-loader`, `pod-media-store`, `solid-creative-assets`, all vendored under
`frontend/vendor/solid`) from the single `frontend/package.json`. Only types are imported from
the store and model packages; the loader's React hook is imported by `./media` only (through
`PodMedia.tsx`).

## Chunks

Measured with `vite build` of `apps/artcraft`: the entry chunk contains this library's controller,
hooks, source mapper and switch, and the gallery's small header frame and error boundary
(`PodPanelFrame`, `PodPanelBoundary`). The panel, tile, viewer, `@jeswr/pod-media-loader` and its
hook are in the `PodGalleryPanel` chunk; the store, SDK client and runtime are in the
`gallery-runtime` chunk. Both load only when "My pod" is first chosen.

The tests exercise first-frame drawing and cleanup with stubbed decoding, bitmap and canvas APIs.
Real webview image decoding, rendering under the pod-mode CSP, CORS behaviour of `auth.fetch`,
and loader limits on a real pod still need webview verification.
