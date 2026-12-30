# ArtCraft Native

ArtCraft's desktop app in pure Rust: an [egui](https://github.com/emilk/egui) UI over the same
ArtCraft API client crates the Tauri app uses. There is no Tauri and no JavaScript; the only
webview is the Midjourney sign-in window, which exists to capture Midjourney's login cookies.

The look follows the brutalist webapp (`artcraft-services/frontend/apps/artcraft-webapp`). That
means near-black surfaces with white/15 hairlines and 3 px corners on controls. Type is Archivo for
display, Inter for body text and Geist Mono for labels. The brand blue marks the primary actions.

Create Image, Create Video and Create Audio are fully built. The other tools show a "coming soon"
page that links to the same tool in the web app.

## Running

```bash
cargo run -p artcraft_native --release
```

The workspace's default member is the Tauri app, so pass `-p artcraft_native`.

- **Sign-in.** On first launch the app reuses an existing ArtCraft login. It reads the session
  cookie from the Tauri app's jar (`<cache dir>/ai.artcraft.app/.cookies`) and keeps its own copy in
  `~/Artcraft/credentials/native_session.json`. Otherwise use "Sign in with browser" (device code)
  or a username and password.
- **API host.** `~/Artcraft/settings/env_configs.json` selects it, exactly as for the Tauri app.

## Architecture

| Module             | What it does                                                                   |
|--------------------|--------------------------------------------------------------------------------|
| `backend`          | Tokio runtime and every API call; results come back to the UI as `Event`s      |
| `backend::wire`    | Lenient response shapes; new server enum values can't break decoding           |
| `backend::session` | Credentials: own file, Tauri cookie import, env config                         |
| `backend::media_cache` | Thumbnails and previews: downloaded and decoded off-thread, evicted when unused |
| `backend::audio`   | One clip at a time: reference previews, feed tracks (pause, seek, volume), waveforms |
| `backend::providers` | Midjourney and fal: accounts, submitting, and a worker that finishes jobs into the library |
| `backend::pod`     | Solid pod: sign-in, the keychain, background copying, reading the pod's library |
| `models`           | Model catalog from OmniGen listings, plus names, families and limits           |
| `prompt_box`       | The shared prompt box: editor, reference deck, keyframes, pickers, model selector |
| `pages`            | Create Image, Video and Audio, Home, Library, and the shared page shell        |
| `feed`             | Generation feed: running, failed and finished jobs, library paging, grid and list |
| `overlays`         | Lightbox, library picker, sign-in, settings, provider setup and the Midjourney sign-in window |
| `shell`            | Custom title bar, sidebar flush to the window edge, content panel header       |
| `theme`, `ui`      | Tokens, Lucide-style icons, widgets, toasts, window chrome (drag, resize, caption buttons) |

How the backend works:

- **Generation.** It goes through OmniGen: `/v1/omni_gen/{models,cost,generate}/{image,video,audio}`.
  Model capabilities come from the server, so new models and options appear without an app update.
- **Typed client functions.** Model lists, uploads, credits, login and deletes use
  `artcraft_client`.
- **Lenient decoding.** Generate and cost requests are JSON maps, as in the Tauri app. Job polling
  (`/v1/jobs/session`), the audio model list, the library list, batches and prompts are decoded
  with lenient structs.
- **Identity headers.** Every request sends the desktop identity headers: `Origin` and
  `User-Agent`.
- **Other providers.** Images can also run on Midjourney (your own account) or fal (your own API
  key), through `artcraft_router` like the Tauri app. The accounts live in the same files
  (`~/Artcraft/credentials`), so connecting in either app works in both. Those jobs are tracked in
  `~/Artcraft/state/native_provider_jobs.json` and their results uploaded into your library, resuming
  after a restart.

## Solid pod

A [Solid](https://solidproject.org) pod is storage a person chooses for themselves. On the My pod
page or in Settings they can connect theirs, and the app keeps a copy of what they make there. ArtCraft's library works as
before; without a pod nothing changes.

- **Signing in** happens in the browser. The session is kept in the system keychain only. Where there
  is no keychain, the pod has to be connected again after a restart.
- **Copying** runs in the background, one item at a time: new items as they finish, and older ones if
  asked. A pod that is down, full or signed out puts copying on hold. When one month folder
  refuses files, other months still copy. Trouble at ArtCraft's media servers costs an item no tries.
  Automatic retries start after a minute and can spread out to a week, even across restarts.
  "Try again" checks now. What was copied is noted in `~/Artcraft/state/native_pod_copies.jsonl`.
- **Layout.** Files go to `creative-assets/<year>/<month>/<sha-256>` with a description (prompt, model,
  settings) next to each, as the Tauri app writes them, so either app shows what the other saved.
  The copier checks earlier months for the same bytes, including files left without a description
  by an interrupted copy. It keeps the first description and counts it once. When several
  ArtCraft items use the same copy, opening it in My pod shows how many were linked.
- **Privacy.** ArtCraft reads WAC and ACP rules and never changes them. With ACP it also checks
  inherited policies above the pod, including grants to a single person or app and write-only grants.
  A known outside grant stops copying even if you confirmed an earlier warning. Some providers hide
  server-wide policies from pod owners. A blocked public read and a blocked signed-in read outside
  the pod cannot rule out those grants. ArtCraft explains this in My pod and Settings and waits
  for your agreement before copying. Logs name no pod address.
- **Deleting** an item in ArtCraft deletes the files this app made for it, never one that was already
  there, that another app described, or whose description was changed since. Disconnecting leaves
  the copies in the pod.
- **My pod** shows what the pod holds, and new items as they arrive. A line at the top says how copying
  is going, with a button for what is wrong. Pictures, video and audio open there, and Recreate works
  from the saved prompt and settings. The search
  finds items by name, prompt, model or month (Ctrl/Cmd+F), and the buttons beside it keep one kind.
- **3D models** get pictures on their cards, drawn in the background as they come into view. When
  the file can't be drawn, the card keeps its 3D icon. In the viewer (`viewer3d`), drag or the arrow keys turn them, the wheel or plus
  and minus zoom, Shift+drag or Shift+arrows move them. GLB, OBJ, FBX and PLY are read with `craft-mesh` and drawn on
  the processor, up to two million triangles, with base colour, glow, embedded tangent-space normal
  maps and vertex colours. Normal maps use their own texture coordinates and strength. The viewer
  uses the model's tangents when provided and derives a direction per triangle otherwise.
  The preview is static, without reflections. When it can't show colours or pictures stored in
  separate files, such as an OBJ's `.mtl`, the viewer says so. PMX 2.0 and 2.1 show the static triangle mesh and
  diffuse material colours, up to one million vertices. Texture paths, scripts, rigging and physics
  are ignored. GLB metadata is limited to 4 MiB. Files using `EXT_meshopt_compression` or
  `KHR_meshopt_compression` can be opened with embedded data and up to 64 MiB of expanded
  buffer views. PLY point clouds show up to two million points, with RGB or intensity when
  supplied. The viewer accepts ASCII and both binary byte orders, with fixed-size fields and no
  faces. Each point appears as a dot at its own depth. Draco-only GLB, PMD and SPZ can be downloaded.
- **Using a pod item.** "From library" has a My pod tab, and Make Video works from a pod picture. What
  is used goes to ArtCraft, because that is where generating happens: an item ArtCraft still has is
  used as it is, any other is uploaded. Before the first sync, the app checks likely matches in
  ArtCraft's library and compares the bytes. Retrying an upload sends the same request ID for that
  account and file, even from a second computer. A retry can still create a second upload if
  ArtCraft hides the first or its bytes are unavailable and the server ignores the ID. The app
  remembers the source and content digest locally before sending. When both uploads can be
  listed and read, it checks the bytes against the current pod file, links both to that one
  item and leaves both uploads in ArtCraft. Either can be used again.

Items over 100 MB are not copied. The protocol and file format
live in `crates/lib/solid_pod`, which knows nothing about ArtCraft.

## Prompt box parity

| Feature                                                         | Status                                  |
|-----------------------------------------------------------------|-----------------------------------------|
| Auto-growing prompt (~4 lines), expand/collapse, resize grip    | Done                                    |
| Focus mode (fullscreen editor with deck and toolbar)            | Done                                    |
| Length counter, red over the model's limit                      | Done                                    |
| Enter to generate (setting; Shift+Enter for a new line)         | Done                                    |
| `@Image1` / `@Video1` / `@Audio1` highlight and autocomplete    | Done                                    |
| Reference deck: fan, +N badge, hover-expand, reorder, clear all | Done                                    |
| Keyframe slots: first/last frame, tilt, swap                    | Done                                    |
| Upload, pick from library, drag & drop, paste image             | Done (video uploads must be MP4)        |
| Model selector with families, logos, capability badges          | Done                                    |
| Aspect ratio, resolution, quality, count                        | Done                                    |
| Bitrate, output format, duration slider, sound, input mode      | Done                                    |
| Live credit cost on the generate button                         | Done                                    |
| Validation: starting frame, text-only banner, limits, uploads   | Done                                    |
| Clear all (confirms when references are attached)               | Done                                    |
| `@Character` mentions and the Characters modal (create/edit/delete) | Done                                |
| Provider choice (Midjourney direct, fal), "Select Provider"     | Done (images; video runs on ArtCraft)   |
| In-app video playback                                           | Done with FFmpeg on the PATH; otherwise opens in the system player |
| Audio reference playback (click to play/stop)                   | Done                                    |
| Animated video previews in the feed (with a stills toggle)      | Done                                    |
| Audio: style, instrumental, keep lyrics, loop                   | Done                                    |
| Audio: Beat & Key (BPM, musical key) and Tuning (sample rate, speed, volume, pitch) | Done                |
| Audio references (play, 600 s cap) or one image, never both     | Done                                    |

Feed and lightbox:

- **Feed.** Pending cards show progress, time left and a batch banner. Failed cards show the reason
  and can be dismissed. The grid is masonry, with a list view alongside. Hover actions are Recreate,
  Make Video, Share and Download. Select mode does batch downloads. The last viewed item is marked.
- **Audio.** Audio cards play in place: a waveform (click to seek), the time and a volume flyout.
  One track plays at a time and stops when you leave the page. Audio offers Share and Download.
- **Lightbox.** Prev/next with the arrow keys, prompt copy and details. Actions are Recreate, Make
  Video, Download, Share and Delete. Audio plays in a panel with the full-size player.

## Diagnostics

Set `ARTCRAFT_SCREENSHOT=<file.png>` to save a screenshot once the window has settled.
`ARTCRAFT_PAGE` (`home`, `create-image`, `create-video`, `create-audio`, `library` or `pod`) picks the page,
`ARTCRAFT_OPEN` (`settings` or `midjourney-login`) opens a dialog, and `ARTCRAFT_SCREENSHOT_EXIT=1`
closes the app afterwards. The screenshot shows egui only, not the sign-in webview.

## Tests

```bash
cargo test -p artcraft_native
```

There are unit tests for the catalog, feed store, wire decoding and backend helpers. Headless UI
tests (`egui_kittest`) drive the prompt box (generate gating, Enter to generate, the pickers, `@`
mentions, clear-all), the Characters dialog and the audio toolbar (toggles, Beat & Key, Tuning).

## Fonts and brand assets

`assets/fonts` holds Inter, Archivo and Geist Mono, all under the SIL Open Font License; the
licences sit next to the files. The wordmark, app icon and creator logos are the Tauri app's own
(`frontend/apps/artcraft/app/public/resources`, `crates/desktop/artcraft/icons`); see `NOTICE`
for their terms.
