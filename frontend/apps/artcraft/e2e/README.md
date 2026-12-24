<!-- AUTHORED-BY Claude Opus 5.6 -->
# Solid pod journeys

End-to-end tests of ArtCraft's Solid pod features, each a story of an artist who has never heard of Solid. They drive the production build of the page in Chromium, against a real Solid server.

## Running

Needs Node 22 or later, `openssl`, and `npm ci` done in `frontend/`.

```sh
cd frontend/apps/artcraft/e2e
npm ci --ignore-scripts
npm run build:app      # after every change to the page
npm test               # or, from frontend/: npm run test:solid-journeys
npm test -- mood-board # one journey
```

| Variable        | Meaning                                                              |
|-----------------|----------------------------------------------------------------------|
| `E2E_CHROMIUM`  | A Chromium to use, instead of Playwright's own                       |
| `E2E_WORKERS`   | Journeys at a time (2). Each worker has its own servers and browser  |
| `E2E_CSS_DIR`   | A folder with `@solid/community-server` 7.2.0 installed, if not here |

To see what ArtCraft asks of a pod, and how long an artist with a provider far away waits: `E2E_POD_DELAY_MS=100 E2E_REQUEST_LOG=requests.tsv npm test -- speed` holds every request to the pod for 100 ms and adds each one to the file, with its time, status and whether it carried the artist's sign-in.

A journey that fails leaves a picture of the window, its console and a Playwright trace in `.output/results/`.

This folder has its own `package.json` and lockfile, so ArtCraft's install does not gain a Solid server.

## What is real

- **The page**: `vite build`, unchanged, with a client identifier of the suite's own (`build-app.mjs`), under the content security policy of `tauri.conf.json`, or the pod window's own.
- **The Solid server**: Community Solid Server 7.2.0 with its published `file.json` (WAC) and, for `acp.spec.ts`, `file-acp.json` (ACP). Accounts and pods are made through its own account API and never prepared.
- **Signing in**: ArtCraft opens an address, a second browser profile signs in on the server's pages and gives consent, and the link comes back.

## What stands in

- **The desktop shell** (`support/shell.ts`, `bridge.ts`): answers the page's Tauri commands, hands native dialogs to the test, and rebuilds the window as the shell does. `support/pod-mode.ts` is a twin of `crates/lib/pod_mode`, which has its own Rust tests; a change of its rules belongs in both.
- **ArtCraft's hosted API** (`support/hosted.ts`): one artist's library in memory. Generations finish at once.
- **The internet** (`support/front.ts`): one TLS server on this computer answers for every host name, with a throwaway certificate. Nothing leaves the computer.

So this does not test the real shell, WebKit or WebView2, or a provider other than Community Solid Server.

## Writing one

Words of the app are in one place, `WORDS` in `support/artcraft.ts`: the short part of a name that a better sentence would keep. Find controls by role and name. One that cannot be found that way is a fault of the app; the page object marks each way around with its number in the list below.

Every test gets an account, a library and a computer of its own. `newComputer()` gives another computer of the same artist. An error the page does not catch fails the test. Wait for what the artist would see, never for a time.

A test of right behaviour that ArtCraft does not have yet is marked `test.fail` with the bug's number. It turns red when the bug is fixed: take the mark away then.

| Number | Missing |
|--------|---------|
| A1     | The button that generates has no name |
| A2     | The six icons at the left of the top bar have no names |
| A6     | Objects can be put on the 3D stage only by dragging |
| B1     | Disconnect never finishes after a sign-in that failed |
| B2     | ArtCraft does not say that a sign-in ended while it was closed |
| B3     | ArtCraft says that it is saving while the pod's server is down |
