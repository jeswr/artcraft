# @storyteller/pod-session

Solid pod session for the desktop app: a small state machine over `@jeswr/pod-auth` and
`@jeswr/desktop-auth`. No Tauri imports; the shell supplies `openUrl`, `onOpenUrl` and the
pod-mode requests.

States: `disconnected` (with an `outcome` of `disconnected` or `declined` so a rebuilt window
still shows the answer), `connecting` (the app's native dialog is open), `signing-in`, `confirm-provider`,
`needs-approval(origin, phase)` (pod-auth needs to read from an address the window may not contact yet),
`connected(webId)`, `leaving`, `signed-out-locally` (disconnected here, but the provider could
not be told), `error(kind)` and `unsupported(reason)`. Error kinds and reasons are closed sets;
no state, message or log carries a token, a callback URL or a host's error text.

```ts
const session = createPodSession({
  config, // readConfig(identifier)
  createAuth: (options) => createDefaultAuth(config, { openUrl, onOpenUrl }, options),
  wipeStores: () => deletePodAuthDatabases(),
  podMode: realPodModePort(requests), // requests: the app's pod-mode commands
});
await session.start();           // settle a step left by a rebuild, self-test, then sign in (one-shot grant) or restore
await session.connect(input);    // a WebID or a provider address: validates, asks the app, which confirms and rebuilds
const podFetch = session.getFetch(); // pod-auth's fetch, or null unless connected
await session.approveOrigin();   // from needs-approval: asks the app (dialog, rebuild)
await session.retry();           // from a declined address: runs the restore again
await session.leave();           // from any state: revoke, wipe locally, ask the app to leave
```

## Flow and rules

- `connect` validates what was typed, a WebID or a provider address (a bare host such as `solidcommunity.net`, an https origin or an https URL; `http://localhost` only in a dev build with `VITE_SOLID_ALLOW_LOOPBACK=true`; see
  "A WebID on another origin" below), and asks the app to enter pod mode for its origin. The app
  shows a native dialog naming the origin; on approval it records it, remembers the approval in
  memory and rebuilds the window. Accepting that dialog is the
  person's consent to sign in, so the rebuilt window signs in by itself, once: `start()` does it only
  when the app reports a fresh approval for the origin the page's own pending hint names and the
  window's policy lists. It clears the hint, consumes the approval (`consumeFreshConnect`, in-memory
  in the app and one-shot), wipes pod-auth's stores and signs in. The app answers with the origins its
  dialogs of this attempt named as where the browser opens (`signInAt`). A stray reload finds the
  approval used, and a record merely loaded from disk has none: both only restore a session. A declined dialog is shown as such; an answer that came too fast is reported as a
  too-fast answer, not as a decline. The app turns a connect away without a dialog for an address
  the person declined earlier in this run (`refused_origin`, until ArtCraft restarts) and once its
  dialogs for the run are used up (`too_many_prompts`); these are `connect-declined-earlier` and
  `connect-limit`, whose sentences say a restart is needed, not "try again".
- pod-auth is built only in a pod window, only when `sessionRestoreAllowed()`, only when a
  narrowing policy is confirmed (`podPolicyApplied()`), and only when the config is valid.
  Otherwise the state is a closed error. Building it happens inside the guarded section, so a
  throwing factory is a closed error too.
- Any failure after the token exchange (including a missing WebID or a cancel) logs out and
  wipes the stores.
- **Cancel sign-in** takes effect at once: the state becomes `disconnected` with
  `outcome: 'cancelled'` and the pending hint is cleared before anything else runs, without waiting
  for pod-auth (whose login, in a real webview, may wait on the browser until the provider
  answers). The attempt's signal also goes straight to the desktop code driver
  (`AuthOptions.signal`), which stops listening for the callback, so a callback that arrives
  later reaches nothing; a late login result is dropped. The attempt then logs out (waiting at
  most 5 s for that logout, then disposing pod-auth) and wipes the stores as for any failure. A
  `leave()` during the wait keeps its own answer. The state, PKCE and issuer checks are unchanged: a cancel only ends an attempt.
- `leave()` works from every state. It revokes through pod-auth if it can, **always** deletes
  the local pod-auth databases, then asks the app to leave pod mode. A failed revocation does
  not stop the wipe and ends in `signed-out-locally`. A delete that is only queued behind an
  open connection (`deferred`) is not reported as done: the window is rebuilt and the delete
  runs before pod-auth opens anything. If the wipe cannot finish, the state is
  `error('wipe-failed')`, the `leave` marker is kept until a wipe is confirmed, and the window
  stays in pod mode (or, when it is not in pod mode, in the finishing window below). The order is wipe, then leave; the
  app cannot check it, so this library enforces it.
- A small `localStorage` marker with a closed set of words (`wipe`, `leave`,
  `leave-revocation-failed`, `done`, `done-revocation-failed`) carries the flow across window
  rebuilds. It never holds an origin, token or URL, and a value outside the set is ignored.
- `artcraft.podSession.providerNotTold` in `localStorage` says, as a bare `true`, that a sign-out did
  not reach the provider (also one that cleaned up after a failed sign-in). It stays until a
  disconnect has ended in `signed-out-locally`, and never says who was signed in or where.
- A start-up self-test checks a secure context, that Web Locks exclude and release, IndexedDB,
  and that a non-extractable key persists, reopens on a fresh connection and still signs. A
  failure yields `unsupported(reason)`; leaving still works.
- `getFetch()` is pod-auth's fetch wrapped by an origin gate (`storage-origins.ts`): the first
  request to an origin the window's policy does not list asks the app to admit it (see the
  pod-mode README, "Storage origins", for the limits, which the app enforces). Only the origin
  is sent; a refusal rejects with `StorageOriginRefused` (`reason`: `declined`, `limit`,
  `invalid`, `too-fast`, `busy`, `unavailable`). Without a shell (a plain browser) the fetch is
  returned unwrapped.
- All pod HTTP uses `getFetch()`. Never route pod or identity-provider traffic through the
  Tauri HTTP plugin or `FetchProxy`: that would move tokens and DPoP proofs into Rust.

- **Finishing.** An ordinary window the app flags as possibly holding credentials
  (`finishing()`) loads no pod-auth and offers only "Finish disconnecting" (`leave()`); once
  the wipe is confirmed the app clears its flag (`requestCredentialsCleared`). Leaving pod
  mode always passes through this window: the app keeps the flag when it ends pod mode, so the
  window that follows a leave (or a launch after an interrupted one) repeats the wipe and is
  the only thing that clears the flag.

## Build-time configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `VITE_SOLID_CLIENT_ID` | a `.invalid` placeholder URL | https URL of the Client Identifier Document |
| `VITE_SOLID_ALLOW_LOOPBACK` | unset | `true` in a Vite dev run only (`import.meta.env.DEV` must also be true): allow an `http://localhost` or `http://127.0.0.1` issuer in the UI. It does not make pod-auth accept an insecure issuer, and the https requirement on the client identifier is unchanged |

Both are read through `import.meta.env`, so they are baked in when the frontend is built; they
are listed as Nx cache inputs (`nx.json`), so changing one is not served from a stale cache.
There is no run-time way to change the client identifier. There is also **no variable for the
redirect**: it is always `<app identifier>:/oauth/callback`. The scheme the OS hands to the app
comes from `plugins.deep-link` in each Tauri config file, which happens to equal the identifier
in each of them (a Rust test, `deep_link_tests`, fails if they ever differ); an override would
point the callback at a scheme nothing handles.

The redirect is derived from the app identifier (`<identifier>:/oauth/callback`, a private-use
scheme), so release (`ai.artcraft.app`) and the dev overlays (`ai.artcraft.app.dev`) never
share a callback or a single-instance lock. The Client Identifier Document must be served as
`application/ld+json` with `application_type: native` and list exactly that redirect (build it
with `desktopClientIdDocument` from `@jeswr/desktop-auth`); a dev build needs its own. Where the
document is hosted is the owner's decision: until a real URL is set the config is
`not-configured` and Connect stays disabled.

## Verified only in a real webview

Web Locks and key persistence on WebKitGTK/WKWebView/WebView2, that a queued IndexedDB delete
completes after the rebuild, deep-link delivery, single-instance forwarding, CORS from the
webview origin, and the window rebuild itself. Unit tests use fakes; the integration spec runs
real pod-auth and desktop-auth against pod-auth's in-memory provider and `fake-indexeddb`, and
checks that the wipe finds the database names pod-auth really creates.

`wipe.ts` matches pod-auth's IndexedDB database names (key-value-kit naming) as of the vendored
packages; the integration spec fails if a later version renames them.

## A WebID on another origin than the provider

The person may type either a **WebID** (`https://id.example/alice#me`) or a **provider address**
(`https://login.example`). `parseSignInInput` tells them apart: a bare origin is a provider, an
https URL with a path or fragment (no credentials, no query) is a WebID. Nothing is fetched to
decide.

`@jeswr/pod-auth` reads some documents itself before and after the sign-in: issuer metadata, the
Client Identifier Document, the WebID profile (also the engine's verify read) and storage
descriptions. Its `fetch` option is the transport for exactly those body-less, credential-less
GET and HEAD reads, never for token, registration or revocation POSTs and never for
`auth.fetch`. The session passes the origin gate there, in explain-first mode
(`{ prompt: false }`): a request to an origin the window's policy does not list is **not sent**;
it is refused with `StorageOriginRefused('needs-approval', origin)`, which pod-auth reports as
`InjectedFetchError` with the refusal as its `cause` (`refusalOf` finds it there). The gate passes
the request through unchanged (so `redirect` is honoured) and returns the real response.

- **WebID typed.** The app is asked to enter pod mode for the WebID's own origin, which becomes the
  window's recorded origin. After the dialog and rebuild, the window runs `login({ webId })`;
  pod-auth reads the profile first, finds the issuer there, and goes to it. A refusal before the
  authorization request costs no trip to the provider.
- **Provider typed.** The window allows the provider only. If pod-auth then needs another origin
  (the WebID the provider reports, the Client Identifier Document host), the state is
  `needs-approval` and the app's native dialog for that address opens at once (nothing was sent
  there). Accepting it rebuilds the window, which signs in again with what was typed. The page's own
  **Allow** (`approveOrigin()`) appears only after an answer that changed nothing, or for a restore.
- **The profile chooses the provider, so the person is shown it before the browser opens.** With a
  typed WebID, the provider is whatever the profile names, and a profile can be written by someone
  else. pod-auth's discovery read to that provider is refused until the person allows it with
  purpose `sign-in` (the native dialog says this is where they will be asked to sign in, that
  their profile named it, and to allow it only if they recognise it). Before the system browser opens,
  the session holds pod-auth at the point of `openUrl` (`confirmOpen`) and reads the origin of the
  authorization address it is about to open. When it is exactly one of the grant's `signInAt`
  origins, the person has just accepted it in a native dialog and the browser opens. Any other origin
  shows `confirm-provider`, naming the profile and the provider, with a button "Sign in at <provider
  origin>"; only that click opens the browser (`openBrowser()`), and Cancel aborts. `signInAt` comes
  from the app, never from page storage, which scripts of an ordinary window can write. The two origins are separate values in the
  state (`webId`, `provider`), and the signing-in text names only the provider, only once it is
  open. An address that is not an origin the app would allow is not opened.
- **Purposes.** The page tells the app why it asks, from a closed set it cannot be trusted on:
  `app-identity` for the host of the Client Identifier Document (ArtCraft's own identity
  document; the dialog says so, so the person is not told to refuse it), `sign-in` for another
  address while a WebID is signed in with, `profile` for another address while a provider is,
  `storage` for the pod's own files and a restore.
- **Restore.** A refusal while restoring keeps the stored session: nothing is wiped, logged out
  or revoked. `needs-approval` offers Allow (and Leave); a declined answer is an error that
  `retry()` runs again.
- **A too-fast Allow, or `busy` / `cooling_down` from the app, is not a dead end.** Nothing
  changed, so the state goes back to `needs-approval` for the same address, purpose and phase with
  `wait` set (`too-fast`, or `busy`), what was typed is kept, and the page says what to do:
  press Allow again (after a moment, for `busy`). Only a decline, the allowance running out, or an
  app failure ends the sign-in.
- `InvalidInjectedResponseError` (the supplied fetch returned something pod-auth cannot accept)
  is the fixed plain failure `invalid-response`.

What survives the rebuild is a `localStorage` entry (`artcraft.podSession.pending`) holding only
the hint the person typed, the origin awaiting approval and its purpose word: never a token,
code, verifier or callback URL. It is read back through the same validators as fresh input (with
the build's loopback flag), and used only when the app also reports a fresh approval for that
exact origin, which the window's policy must list. It is cleared on success, decline, cancel and
leave. The app sets that fresh approval (the origin just allowed) after an accepted add as well,
and clears it on a later decline or too-fast answer; without a pending hint (a connected
session's later approvals) the window just restores. A planted hint
  cannot start a sign-in by itself: the app's approval must be for that same origin, and the browser
  opens without a page question only at an origin a dialog of this attempt named.

**Remaining limits.**

- **An issuer-only sign-in costs a second sign-in when the WebID is elsewhere.** The engine
  verifies the WebID profile before persisting the session, so a refusal then fails the sign-in
  after authentication with nothing stored, and the retry goes to the provider again. Typing the
  WebID avoids this.
- POSTs (token, registration, revocation) and the browser's own redirect hops are not routed
  through the gate. Under the window's policy they fail untyped, and a provider whose token
  endpoint is on another origin than the issuer is not supported.
- The first sign-in may ask about the Client Identifier Document host (it is another origin than
  the provider). The dialog says it is ArtCraft's own identity document. The app
  admits that host at entry, without that dialog, when `VITE_SOLID_CLIENT_ID` is also set in the
  environment of the Rust build (`option_env!`); set it for both builds.
- A host name outside the validators (an internationalised name, a special-use name such as
  `.local` or `.lan`, port 0) cannot be a provider or a profile address; the sign-in message says
  internationalised names are not supported yet.

## The sign-in gate: only a sign-in the person started opens the browser

pod-auth asks for the system browser whenever it needs a new authorization, and that includes a
background read whose token can no longer be renewed (a refresh the provider refused, a provider
that issues no refresh token, a 401 that invalidates the token), and a restore at window load whose
refresh failed (pod-auth then tries a silent `prompt=none` authorization). The session hands every
pod-auth it builds an `authorizeSignIn` gate (`sign-in-gate.ts`), which pod-auth calls before its
code provider:

- It returns only for the attempt `start()` began on the app's one-shot approval and is still waiting for, and only once
  for that attempt. The provider confirmation (`confirmOpen`, `confirm-provider`) still sits
  between it and `openUrl`.
- Anything else throws `SignInNotInProgressError` (`code: 'sign-in-not-in-progress'`, fixed text,
  no URL, issuer or token). `createDefaultAuth` refuses to build a pod-auth without a gate.
- A refusal while `connected` ends the session: pod-auth is disposed, `getFetch()` is null, the
  mirror pauses and the state is `error('session-ended')`. A refusal during a restore is
  `error('restore-failed')`. Nothing is revoked or wiped, but pod-auth has usually removed the
  stored session already (it does so on `invalid_grant`), so a restore cannot bring it back.

**Signing in again.** In a pod window with a recorded issuer and a shell, `canSignInAgain()` is
true once `start()` has settled and the session is `disconnected` or in an error that left the
window itself sound (`session-ended`, `restore-failed`, a failed or timed-out sign-in, and the
like; not a refused address, a used-up allowance, a failed wipe or a window that is not clean).
Settings and the gallery's "My pod" then offer **Sign in again**. The click calls `signInAgain()`,
which stores a pending hint and asks the app (`requestSignInAgain`, the
`pod_mode_sign_in_again_command`): a native dialog names the recorded issuer, and on Allow the app
rebuilds the window with the same one-shot fresh grant a connect leaves, for that issuer only. The
mode, the recorded issuer and the storage origins do not change, so the window's policy is not
widened. The rebuilt window takes the ordinary path and the browser opens by itself when the provider is the origin the dialog named. The hint is what the person typed for the last sign-in that
succeeded (`artcraft.podSession.signedIn`, a public address, re-validated on read, cleared on
leave) when its origin is the recorded issuer, and otherwise the recorded issuer itself. A declined
or too-fast answer and the app's `busy`, `cooling_down` and `too_many_prompts` words are each
reported in their own words; the app bounds these dialogs (see the pod-mode crate).

## Deep links (the sign-in callback)

The callback is `<identifier>:/oauth/callback`. On Linux and Windows the OS starts a new instance
with the URL as its argument and learns the scheme from the installer. A dev run is not
installed, so a build whose identifier ends in `.dev` (the two dev overlays; the code checks the
identifier, not whether it is a debug build) registers its own scheme at start
(`register_dev_deep_links`; on Linux it registers again unless the `.desktop` file already names
this very binary, because every checkout's dev binary has the same file name and `is_registered`
alone would keep another build's registration; never the release scheme,
so a debug binary built from the base config does not take over an installed release's
callback). It writes a `.desktop` file or a registry key naming the current binary and nothing
removes it: delete `~/.local/share/applications/<binary>-handler.desktop` (Linux) or
`HKCU\Software\Classes\ai.artcraft.app.dev` (Windows) to undo it.

**A release AppImage registers the sign-in link when pod mode is entered.** An AppImage is not
installed, so the OS has no handler for `ai.artcraft.app:` and the callback would never reach the
app. In a release AppImage (`app.env().appimage` set, identifier not `.dev`) the "Connect your Solid pod?" dialog gains a paragraph saying that entering also adds a link handler for the current user,
and only accepting it runs `register_appimage_deep_link` (`crates/desktop/artcraft/src/lib.rs`). That
calls the deep-link plugin's `register`, which writes `~/.local/share/applications/artcraft-handler.desktop`
with `Exec` set to the AppImage file and runs `xdg-mime` and `update-desktop-database`. The
plugin quotes that path, which xdg-open without a desktop environment cannot run, so when the path
needs no quoting the app rewrites it bare (`unquote_handler_exec`; the dev registration too, and
an existing handler on the next enter). An AppImage kept under a path with spaces or other
characters that need quoting still cannot finish sign-in through xdg-open without a desktop
environment; GNOME, KDE and other desktops' openers handle the quoted form. Nothing is
registered at start, by a dev identifier's rules, or outside an AppImage. Each enter checks the
handler again, so an AppImage that was moved is pointed at its new place; a moved AppImage that is
still in pod mode needs a leave and enter (or AppImageLauncher) before "sign in again" works.
Deleting the handler file undoes it. The `.deb`/`.rpm` installers still register the scheme
themselves. Maintainers may prefer AppImageLauncher or deb/rpm only; this is the fork's choice.
