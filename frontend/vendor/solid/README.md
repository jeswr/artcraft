# Vendored Solid sign-in packages (placeholder)

**Current state:** every tarball here is packed from plain Solid SDK `main` at `398313c`, except
`storage-client` (SDK `main` at `e32a0ca`) and `solid-creative-assets`, `pod-media-store` and
`pod-media-loader` (an SDK branch **not merged yet**, see [Audio](#audio-at-204ea502)); see
[Current vendored set](#current-vendored-set-re-vendor-at-main-398313c). The sections below
describe earlier sets and are kept as history.

These tarballs are a **placeholder** until the maintainers decide how ArtCraft consumes the
`@jeswr` Solid packages (npm publishing is undecided). They are the packed output of five
workspace packages of the Solid SDK monorepo (four are private there; `guarded-fetch` is a public package), branch `feat/desktop-auth`, commit
`225a553` ("fix(desktop-auth): address review findings M1-M3, L1-L7"). Replace them with a
registry dependency, or remove them, when that decision is made.

**(Superseded: pod-auth is now `jeswr-pod-auth-0.1.0-398313c.tgz`, built from SDK main after #677 merged; see the [current vendored set](#current-vendored-set-re-vendor-at-main-398313c) below.)** **`jeswr-pod-auth-0.1.0.tgz` is the exception to the branch above: it was packed from the
unmerged draft PR #677 of the Solid SDK (`feat/pod-auth-identity-hook` at `b58caad`), which adds
`PodAuthOptions.fetch`. Its SHA-256 is `b2d2ba406b7f8f36e4295a7fd0fae6f4f6e1a7ea4313635f2e15c3f329db7c2e`; the hash
in the list below for that file is the older one. Pinned code is normally merged upstream first
(AGENTS rule 10); this one is not yet, and ArtCraft's cross-origin WebID sign-in depends on it.
Replace it with the merged build when #677 lands.**

| Tarball | Role | Licence |
| --- | --- | --- |
| `jeswr-desktop-auth-0.1.0.tgz` | desktop (system browser plus private-use scheme) sign-in | MIT |
| `jeswr-pod-auth-0.1.0.tgz` | session, DPoP-bound `fetch`, restore, logout | MIT |
| `jeswr-reactive-authentication-0.1.5.tgz` | OIDC protocol engine under pod-auth | MIT |
| `jeswr-suite-native-0.1.0.tgz` | native redirect and code driver checks | MIT |
| `jeswr-guarded-fetch-0.1.0.tgz` | pod-auth dependency (redirect refusal helper) | MIT |

`frontend/package.json` references `pod-auth` and `desktop-auth` with `file:` specs and maps the
other three through `overrides`, because the packed manifests name each other by plain version.

Licence check. The allowlist is `standards/licences.md` in storytold/craft-contrib, fetched from
https://raw.githubusercontent.com/storytold/craft-contrib/main/standards/licences.md on
2026-11-25. Its rule, lines 9 and 11-25 to 33:

> A licence expression is allowed when every identifier in it is on this list. A licence not on
> it MUST NOT be used until an RFC adds it.
> `ISC`, `MIT`, `BSD-2-Clause`, `BSD-3-Clause`, `Apache-2.0`, `Apache-2.0 WITH LLVM-exception`, ...
> `0BSD`, `Unlicense`, ..., `CC0-1.0`, `CC-BY-4.0`, ...
> Each keeps its notice: you MUST record it in `ATTRIBUTION.md` and `NOTICE`.

Every new package was checked against that list: each npm package below and each new Rust crate
(`const-random`, `const-random-macro`, `dlv-list` MIT OR Apache-2.0; `ordered-multimap`,
`rust-ini` MIT; `tauri-plugin-deep-link`, `tauri-plugin-single-instance` Apache-2.0 OR MIT;
`tiny-keccak` CC0-1.0) carries only allowlisted identifiers. They are recorded in the repository
`NOTICE`; this repository has no `ATTRIBUTION.md`, so `NOTICE` is the record. The workspace crate
`pod_mode` is our own code and declares `MIT OR Apache-2.0`.

Third-party packages these add (production closure, all licences are on the allowlist in
`standards/licences.md`): `@capacitor/core` MIT, `@key-value-kit/core` MIT,
`@key-value-kit/storage` MIT, `@rdfjs/wrapper` MIT, `dpop` MIT, `http-link-header` MIT,
`idb-keyval` Apache-2.0, `jose` MIT, `multiformats` Apache-2.0 OR MIT, `n3` MIT (with `buffer`
MIT and `readable-stream` MIT), `oauth4webapi` MIT, `process` MIT, `undici` MIT. The two Tauri
JS plugins, `@tauri-apps/plugin-deep-link` and `@tauri-apps/plugin-opener`, are MIT OR
Apache-2.0. The test-only `fake-indexeddb` (Apache-2.0) is a dev dependency of `libs/pod-session`. `undici` is only reachable from `@jeswr/guarded-fetch/node`, which ArtCraft does not
import.

## Rebuilding

From a checkout of the SDK at the commit above, with Node 24:

```sh
pnpm install --frozen-lockfile --filter "@jeswr/desktop-auth..." --filter "@jeswr/pod-auth..."
for p in suite-native guarded-fetch reactive-authentication pod-auth desktop-auth; do
  (cd packages/$p && pnpm run build && pnpm pack --pack-destination <this directory>)
done
```

SHA-256 of the tarballs as first committed. (Superseded: several of these files were replaced later; the [current vendored set](#current-vendored-set-re-vendor-at-main-398313c) below is the authority. This list is kept as history.)

```
75f91bdc463a3a3d0ca96f5dd6e406364dbb71299dd4ed2528a099a6bee070ea  jeswr-desktop-auth-0.1.0.tgz
198d0b6b78381df298071345d87d7769888ab467140d94b2ea11417e812d4f97  jeswr-guarded-fetch-0.1.0.tgz
b2d2ba406b7f8f36e4295a7fd0fae6f4f6e1a7ea4313635f2e15c3f329db7c2e  jeswr-pod-auth-0.1.0.tgz
5acce3f79351b6e7efb69f5e5d1c214fe4ae03f4d35d2bf5d4be9f533e43a0a2  jeswr-reactive-authentication-0.1.5.tgz
89d27479963625ada5355a62d9a277d18a9f08ebd63948039fe11d3bcd4229a0  jeswr-suite-native-0.1.0.tgz
```

## Pod mirror packages (added with `libs/pod-mirror`)

Twelve more packed workspace packages of the Solid SDK monorepo, all private there, all MIT.
`pod-media-store` was packed from the local branch `feat/pod-media-store` at `ce7d766`
(no `origin/feat/pod-media-store` ref exists in the checkout; the same commit is on the remote
under `refs/heads/feat/pod-media-store`). `solid-creative-assets` was packed from
`feat/creative-assets` at `d6dcc9a`. Every other package was packed from the first of those two
branches, whose other packages equal main at `d20ddf6`. `jeswr-guarded-fetch-0.1.0.tgz` above is
unchanged: its built `dist/` is byte-identical to the one at this commit.

| Tarball | Role | Licence |
| --- | --- | --- |
| `jeswr-pod-media-store-0.1.0.tgz` | content-addressed binary plus description store | MIT |
| `jeswr-solid-creative-assets-0.1.0-357ecc6.tgz` | the asset description model (build, parse and preserving edit) | MIT |
| `jeswr-storage-client-0.1.0.tgz` | `createPodClient`, the one pod I/O interface | MIT |
| `jeswr-storage-capabilities-0.1.0.tgz` | storage discovery under storage-client | MIT |
| `jeswr-pod-type-index-0.1.0.tgz` | Type Index discovery and registration | MIT |
| `jeswr-pod-access-0.1.0.tgz` | read-only owner-only check for the exposure probe | MIT |
| `jeswr-fetch-rdf-0.1.0.tgz` | bounded RDF fetch and parse | MIT |
| `jeswr-model-runtime-0.2.0.tgz` | runtime under the generated model | MIT |
| `jeswr-rdf-serialize-0.1.0.tgz` | `n3.Writer` serialisation helper | MIT |
| `jeswr-suite-vocab-0.1.0.tgz` | vocabulary constants | MIT |
| `jeswr-solid-odrl-0.1.0.tgz` | pod-access dependency | MIT |
| `solid-agent-notify-0.1.0.tgz` | pod-access dependency | MIT |

`frontend/package.json` references `pod-media-store`, `solid-creative-assets`, `storage-client`,
`pod-type-index` and `pod-access` with `file:` specs and maps the other seven through `overrides`.

New third-party packages in the production closure, each checked against the same allowlist
(quoted above, fetched 2026-11-25): `@solid/object` MIT, `jsonld-streaming-parser` MIT,
`jsonld-context-parser` MIT, `rdf-data-factory` MIT, `relative-to-absolute-iri` MIT,
`@bergos/jsonparse` MIT, `canonicalize` Apache-2.0, `content-type` MIT, `abort-controller` MIT,
`event-target-shim` MIT, `events` MIT, `base64-js` MIT, `ieee754` BSD-3-Clause,
`safe-buffer` MIT, `string_decoder` MIT; type-only packages `@rdfjs/types`, `@types/n3`,
`@types/http-link-header`, `@types/readable-stream` (MIT). Nothing is Node-only in the paths the
app imports (`undici` is reachable only from `@jeswr/guarded-fetch/node`). The app imports
`@jeswr/storage-client` only at its root, as the SDK layer rules ask; the memory pod
(`@jeswr/storage-client/memory`) is imported only by the integration test.

Rebuilding, from a checkout of the SDK with Node 24, one worktree per branch:

```sh
# branch feat/creative-assets
pnpm install --frozen-lockfile --filter "@jeswr/solid-creative-assets..." --filter "@jeswr/solid-sdk-workspace"
pnpm exec turbo run build --filter "@jeswr/solid-creative-assets..."
for p in fetch-rdf model-runtime suite-vocab solid-creative-assets; do (cd packages/$p && pnpm pack --pack-destination <dir>); done
# branch feat/pod-media-store
pnpm install --frozen-lockfile --filter "@jeswr/pod-media-store..." --filter "@jeswr/pod-access..." --filter "@jeswr/solid-sdk-workspace"
pnpm exec turbo run build --filter "@jeswr/pod-media-store..." --filter "@jeswr/pod-access..."
for p in pod-media-store storage-client storage-capabilities pod-type-index pod-access rdf-serialize solid-odrl solid-agent-notify; do (cd packages/$p && pnpm pack --pack-destination <dir>); done
```

SHA-256 of the added tarballs as first committed. (Superseded: several of these files were replaced later; the [current vendored set](#current-vendored-set-re-vendor-at-main-398313c) below is the authority. This list is kept as history.)

```
0dbcc9440b342e6dea45a7e29fe47918e417b300abce592ee0318c4faaf9af63  jeswr-fetch-rdf-0.1.0.tgz
cf164e21246efe5c8ef3455df3f604592bf39eaaa8e7e457e27e48d852f71351  jeswr-model-runtime-0.2.0.tgz
9295bc1f24ddcaf7dd0e4be2860ebf0a5e1057a533e614de30126f1e1819220c  jeswr-pod-access-0.1.0.tgz
eaa3464c4d0e752c686b3795fd4a0a75be8d7f7680f90b2e9b939859fa24ab75  jeswr-pod-media-store-0.1.0.tgz
ecc187de5fc5bfd202da239ada0a957ce69b067cda31b7deec670d833039d3cf  jeswr-pod-type-index-0.1.0.tgz
f99e60e4b33c8bd66232680f1782f305a3af6a623b7451fd88c00a637e2f3a74  jeswr-rdf-serialize-0.1.0.tgz
228dc2a65acbbde1db2f7ab45484c1ca8c6be8a4bab0690e628e0ed5e3b46e34  jeswr-solid-creative-assets-0.1.0.tgz  (superseded by `-357ecc6`, see the section at the end)
1165f1d01c8b021471c374fb446bead14d76a030c6183f74f81f175e5244cea4  jeswr-solid-odrl-0.1.0.tgz
5bea6ce143ea34ad9c5428d08a29dd42908a1ed18caf81ef24f3ec9bea596b72  jeswr-storage-capabilities-0.1.0.tgz
4cf3522225827b709c949fc41b17c0815866dc9ac55f6a2623047a71490facfe  jeswr-storage-client-0.1.0.tgz
f4ed44e367e4344b5bfa97674c6d5cc1fa3dee7c6a9c3711f1a3b345dbc3b4a6  jeswr-suite-vocab-0.1.0.tgz
3ed8c7e94a5c0463e166889b43a6b49f0983db18ed43c2ef543f24ce037bb933  solid-agent-notify-0.1.0.tgz
```

Re-vendored later: `jeswr-pod-media-store-0.1.0.tgz` from `origin/feat/pod-media-store` at `bd52f77`
(Blob pass-through, `allowUnknownExposureFor`, PLY and SPZ sniffing) and `jeswr-pod-type-index-0.1.0.tgz`
from `origin/fix/pod-type-index-vite-regex` at `2f1ece2` (regex literals hoisted to constants), each
built and packed as described above in its own worktree; the hashes above are the new ones. Every
other tarball is unchanged. With the new pod-type-index the app's `vite build` no longer needs the
regex rewrite plugin, which was removed.

`jeswr-pod-media-store-0.1.0.tgz` was packed once more from `origin/feat/pod-media-store` at `de074a7`
(the body is read once and the hashed bytes are the sent bytes; a failed exposure probe cannot be
lifted by `allowUnknownExposureFor`; HTTP 413 and 507 are reported as `too-large` with reasons
`payload-too-large` and `insufficient-storage`). Its SHA-256 is now
`0e04678aa9bc81059adaf825b1a6892a6708405530ac81f5f2dbcd94cec5c7e4`; the hash in the list above is the
older one. Every other tarball is unchanged.

It was packed a third time from `origin/feat/pod-media-store` at `fa9889c` (adds `ensureLibrary({ signal })`, which
finds or creates the library and reports its exposure before the first `put`, and an `update` that never
resurrects a concurrently deleted description). SHA-256 now
`dddf848335bf654db3e5b57b7aa74f5d6cd01ac330213f8ae0c92ba766761b61`.

`jeswr-pod-auth-0.1.0.tgz` was packed again from solid-sdk `feat/pod-auth-identity-hook` at `b58caad`
(draft PR #677; adds `PodAuthOptions.fetch`, `InjectedFetchError` and `InvalidInjectedResponseError`: pod-auth's own
body-less GET and HEAD reads go through an injected fetch). Its `package.json` is the old one apart from
dependency key order, and it works with the vendored reactive-authentication 0.1.5. SHA-256 now
`b2d2ba406b7f8f36e4295a7fd0fae6f4f6e1a7ea4313635f2e15c3f329db7c2e`; the list above carries it now (the earlier
`349742b5...` is gone). Every other tarball is unchanged.

It was packed a fourth time from `origin/feat/pod-media-store` at `690ecee7c` (adds `resumePending({ signal, shouldResume })`
with a per-delete veto that may answer `true`, `false` or `"withdraw"`, `ResumeSummary.skipped` and per-entry `entries`,
`withdrawPending(descriptionUrl)`, a per-copy lock inside the store, a `put` that withdraws a pending delete for a copy it
adopts, and the `reentrant` reason). It was built in a scratch git worktree of the SDK with the recipe above. SHA-256 now
`2814fa93aee8e4edb1bf2f986d97b96cd0dbe27c4435ff2dbd39ef2b8032a998`; the `frontend/package-lock.json` integrity is the
tarball's SHA-512 (`sha512-qdXo998c...`).

These packages are experimental and security critical; they are unreleased and unaudited.

## Pod media loader (added with the "My pod" gallery source)

`jeswr-pod-media-loader-0.1.0-fdf084a.tgz` is the packed `@jeswr/pod-media-loader` (MIT, `securityCritical`,
private in the SDK, experimental and unaudited). It reads authenticated pod media through the storage
client, sniffs the bytes against a passive-media allowlist and hands out reference-counted `blob:` URLs typed by
the sniffed type only, inside a hard memory budget. It was packed from `origin/feat/pod-media-loader` of the SDK
at commit `fdf084ab4029a2d2cf8cd4ac2cacdf2f8be48a68` ("fix(pod-media-loader): reserve declared length at header
time, wait for room, retryable over-budget"). An earlier build (5810c65) was replaced: it had no hard memory bound
and a pixel-limit bypass for GIF.

`jeswr-storage-client-0.1.0-fdf084a.tgz` was re-packed from the same commit, because the loader reads the new
optional `ReadResult.contentLength` that the storage client gained there. Against the previous tarball the
built output differs only by that field (`http.js`, `memory.js`, `types.d.ts`, `http.d.ts`); its manifest and
dependencies are unchanged, so every vendored package that depends on it (`pod-media-store`, `pod-type-index`,
`pod-access`, `solid-creative-assets` through them) still resolves to it. The file names carry the short SDK
commit so a re-vendor is visible in the name.

```sh
pnpm install --frozen-lockfile --filter "@jeswr/pod-media-loader..." --filter "@jeswr/solid-sdk-workspace"
pnpm exec turbo run build --filter "@jeswr/pod-media-loader..."
(cd packages/pod-media-loader && pnpm pack --pack-destination <this directory>)
(cd packages/storage-client && pnpm pack --pack-destination <this directory>)
# then rename each to <name>-0.1.0-fdf084a.tgz
```

Nothing else is added: the loader's dependencies are `@jeswr/storage-client` and `@jeswr/guarded-fetch`, both
vendored; its only peer, `react`, is optional and already present. No new third-party package enters the
production closure; the licence (MIT) is on the allowlist. The lockfile integrity values are the real sha512 of
these files.

(Superseded: several of these files were replaced later; the [current vendored set](#current-vendored-set-re-vendor-at-main-398313c) below is the authority. This list is kept as history.)

```
b69d680862d923516b339df849693303ca7b73416f4f3feca8079e9163b3e9fc  jeswr-pod-media-loader-0.1.0-fdf084a.tgz
a72b3814f2769d25916e6e273f9c7395465a5e8b8129f1c5e3f39cd86c6f87bf  jeswr-storage-client-0.1.0-fdf084a.tgz
```

The hash listed for `jeswr-storage-client-0.1.0.tgz` in the older section above is the previous tarball, which
this file replaces.

## Current vendored set (re-vendor at main 398313c)

One tarball per package. This table is the authority; earlier hash lists in this file describe tarballs that were replaced. Every file is what `pnpm pack` produces from plain SDK `main` at `398313ce0` (see [Re-vendor at main `398313c`](#re-vendor-at-main-398313c)); no local merge or draft-branch code is in the set. The three files without the `-398313c` suffix are kept because that build packs them to the same bytes.

| Tarball | SDK source | SHA-256 |
| --- | --- | --- |
| `jeswr-desktop-auth-0.1.0-398313c.tgz` | main 398313c | `0a519b688b76b1d122db5ba5cfc898ff6909e48e3bf2fa7d3c9829df3a2d0274` |
| `jeswr-fetch-rdf-0.1.0-398313c.tgz` | main 398313c | `91e84be7001f98433405f147101107331748182d66fe8a12a3e571b7e2a5ee6f` |
| `jeswr-guarded-fetch-0.1.0-398313c.tgz` | main 398313c | `7a39413441a7d92502cc6bdedee282cf472e5ece9625103d65f0b4d56efbf5a6` |
| `jeswr-ldp-container-0.1.0-398313c.tgz` | main 398313c | `08fc7de1223e0b906cbdcb15e73410bfca1f946f2c41817325625bd1c96f8bb1` |
| `jeswr-model-runtime-0.2.0-398313c.tgz` | main 398313c | `32135abacbd40cec1e7423d34e4e99b51e9032759ea730df43d61c3d26824b9f` |
| `jeswr-pod-access-0.1.0-398313c.tgz` | main 398313c | `d8aa5edadefc003badbd18c6da97b13ad72a3e0bc23fb622894d79419efcc7e2` |
| `jeswr-pod-auth-0.1.0-398313c.tgz` | main 398313c | `b88153cea85ab475b90ae60826cc5686c18703513133bcb04b599c18ac5546f6` |
| `jeswr-pod-media-loader-0.1.0-204ea502.tgz` | branch `claude/project-thread-s8jcw7` at `204ea502`; see [Audio](#audio-at-204ea502) | `a7697c0ca7086eedef61142f9e738330f0ad65efaeeeab6d25d33a8cdbb6fefe` |
| `jeswr-pod-media-store-0.1.0-204ea502.tgz` | branch `claude/project-thread-s8jcw7` at `204ea502`; see [Audio](#audio-at-204ea502) | `9ac00ea776b1fd4d2db2c00e7cc43904cf715236dc8c1211a0656051f24ee4bb` |
| `jeswr-pod-type-index-0.1.0-398313c.tgz` | main 398313c | `a25ac0b2f974b3fb55cf22ea60413d4a9dbf68e5d2e9e434fd5b5eeba2c6e280` |
| `jeswr-rdf-serialize-0.1.0.tgz` | feat/pod-media-store ce7d766, merged; main 398313c packs it to the same bytes | `f99e60e4b33c8bd66232680f1782f305a3af6a623b7451fd88c00a637e2f3a74` |
| `jeswr-reactive-authentication-0.1.5-398313c.tgz` | main 398313c | `9ebd30527ee6cf3b8b784595b1b0bf6e74882289aea701aa74eb55ba3715168b` |
| `jeswr-solid-creative-assets-0.1.0-204ea502.tgz` | branch `claude/project-thread-s8jcw7` at `204ea502`; see [Audio](#audio-at-204ea502) | `aa8df9c15672189c47399b01135bb190ab2df7fe5e857b0e1df8cd326d5dd6c7` |
| `jeswr-solid-odrl-0.1.0-961a8a9.tgz` | build 961a8a95e; main 398313c packs it to the same bytes | `5f16bfefefba8196180ec2ee257ab32dba91989bc21bd992da8695b69379f8d8` |
| `jeswr-storage-capabilities-0.1.0-398313c.tgz` | main 398313c | `7dd4b9fc84547839eaec1326ed8e83915c4ae52e45f14d8703a676409afe2ec0` |
| `jeswr-storage-client-0.1.0-e32a0ca.tgz` | SDK `main` at `e32a0ca` | `4e4fd6ca87bbd8fe9953053ec7f473bc6a06b06fa8899f1cb92485336aa75e7c` |
| `jeswr-suite-native-0.1.0-398313c.tgz` | main 398313c | `e33030c01303c7dc87b01d0dd5a3ae482a9af03942f83393f76d89b4d316b8ed` |
| `jeswr-suite-vocab-0.1.0-398313c.tgz` | main 398313c | `4d0379931bcdb0031d516cb12ba0053b7fcd04f592ffd4280cb724d828e2afc5` |
| `solid-agent-notify-0.1.0-398313c.tgz` | main 398313c | `521764f447464f97e27eaf01724b1ef084088bc0c85d6cafb6d7cff0033a363d` |

The table before this one (the `961a8a95e` local build: main `1164871d` plus draft PRs #677 and #772) is in git history; [Re-vendor at main `1164871d`](#re-vendor-at-main-1164871d) below lists which files it replaced.

The table this replaced (the integration of sign-in-fixes, pod-mirror-fixes and pod-gallery) is
in git history; its files are listed by name in the sections above and below.

## Re-vendor at SDK draft PR #690 (`14143e09b`)

Three tarballs were re-packed so the app gets pod-auth's `nonInteractiveFetch`, the typed replay
cap (`ReplayBodyTooLargeError`), `identity.storageDiscovery` (the credential boundary learned from
the WebID server's storage description when the profile has no `pim:storage`), the storage
client's `allow` fix and `parentOf({ signal })`, and the reactive-authentication engine changes
under them. #690 (`claude/project-thread-jn2p5t` at `14143e09b`) does not contain the two draft
branches the replaced tarballs needed, so the build commit is a local, unpushed one on top of it:

1. `git merge origin/feat/pod-auth-identity-hook` (`b58caad`, draft PR #677, `PodAuthOptions.fetch`).
   Six files conflicted, all in `packages/pod-auth`; every conflict was resolved by keeping both
   sides: the union of the `AUTHORED-BY` lines, both import blocks in `index.ts`, and the export
   list `AmbiguousIssuerError, InjectedFetchError, InvalidInjectedResponseError,
   OwnershipChangedError`. No code line of either side was dropped. Result: `330d69c2d`.
2. `git diff 8a51401fb origin/feat/pod-media-loader -- packages/storage-client | git apply --3way`
   (the optional `ReadResult.contentLength` from `fdf084a` that the vendored media loader reads;
   applies cleanly). Result: `324f75d24`.

**Known open review finding.** An adversarial review of `14143e09b` found a high-severity issue
in the new storage discovery: on a Community Solid Server with the default root-storage
configuration, pod-auth learns the origin root `/` as the credential boundary. It was fixed on the same SDK
branch in `7c09caa78`, and pod-auth was re-vendored from it (see below); the `14143e0` pod-auth
build described here is gone. (The test server used for ArtCraft's webview runs uses per-pod storage, which this does
not affect.)

At that commit the pod-auth (944), storage-client (1305) and reactive-authentication (623) test
suites pass. Built and packed as before, in a scratch worktree, with Node 24:

```sh
pnpm install --frozen-lockfile --filter "@jeswr/pod-auth..." --filter "@jeswr/storage-client..." \
  --filter "@jeswr/pod-type-index..." --filter "@jeswr/pod-access..." --filter "@jeswr/solid-sdk-workspace"
pnpm exec turbo run build --concurrency=2 --filter "@jeswr/pod-auth..." --filter "@jeswr/storage-client..."
for p in pod-auth reactive-authentication storage-client; do (cd packages/$p && pnpm pack --pack-destination <dir>); done
# then rename each to <name>-<version>-14143e0.tgz
```

Only these three are replaced. Every other tarball is kept, for one of two reasons:

- `desktop-auth`, `pod-media-store`, `pod-media-loader` and `solid-creative-assets` do not exist
  at `14143e09b`; they come from the draft branches named in the table. Their manifests name
  `@jeswr/storage-client` and the others by plain version. `@jeswr/storage-client` is not in
  `overrides`: it is a top-level `file:` dependency of `frontend/package.json`, and npm dedupes
  those plain-version references to that single top-level copy (the lockfile has no nested
  `@jeswr/*/node_modules/@jeswr/*` entry). The packages that are not top-level dependencies are
  mapped to their tarballs by `overrides`. Every name they import from `@jeswr/storage-client` (root and `/helpers`) is still
  exported by the new build.
- The rest (`guarded-fetch`, `storage-capabilities`, `pod-type-index`, `pod-access`, `fetch-rdf`,
  `model-runtime`, `rdf-serialize`, `suite-vocab`, `solid-odrl`, `solid-agent-notify`,
  `suite-native`) either did not change in #690 or changed only in ways the app does not need
  (`pod-type-index` gained an abort option and, on main, a generated model needing newer
  `model-runtime` and `suite-vocab`, which the kept `solid-creative-assets` was not built
  against). Every name the new pod-auth and storage-client import from `guarded-fetch`,
  `storage-capabilities`, `fetch-rdf`, `rdf-serialize` and `reactive-authentication` is exported
  by the vendored copy.

No package manifest's dependencies changed, so no third-party package enters the production
closure. The lockfile integrity values are the real SHA-512 of the new files. These replace the
older `pod-auth`, `reactive-authentication` and `storage-client` builds listed above; the
current-set table above carries the new names and hashes. Replace them with merged builds when
#677, #690 and the loader's storage-client change land.

### pod-auth re-packed at `7c09caa78` (review fix)

The review finding above was fixed on the same SDK branch in `7c09caa78` ("fail closed in
WebID-document storage discovery; prefer the nearest storage": on CSS's default configuration a
user now learns `/alice/`, never `/`; unreadable, contradictory or failed evidence gives
`source: "none"` with the new reasons `storage-unconfirmed` and `discovery-failed`, and
`storage-ineligible` gains `declaredBy`). The local build branch was brought up to it with
`git merge origin/claude/project-thread-jn2p5t` (result `8362139e6`). One file conflicted,
`packages/pod-auth/src/boundary.ts`: the fix moved the storage description read into
`readStorageDescription`; the resolution takes the fix's version and keeps #677's rule there that
a refusal by the injected fetch (`injectedFetchFailure`) is rethrown rather than read as "no
roots" or a transient failure. The pod-auth suite (964 tests) passes at that commit. Only
`jeswr-pod-auth-0.1.0-14143e0.tgz` was replaced, by `jeswr-pod-auth-0.1.0-7c09caa.tgz` (its
manifest and dependencies are unchanged; only `dist/boundary.js` and `dist/types.d.ts` differ,
plus the README and skill). The reactive-authentication and storage-client tarballs from
`14143e0` are unchanged: the fix touches neither.

It was packed once more from `c86c6eab7` ("never widen past a passed container in WebID-document
storage discovery"), merged into the same local build branch without conflicts (result
`80eacc891`; #677's rethrow of host refusals is still in `readStorageDescription`). The pod-auth
suite (979 tests) passes there. Behaviour that matters here: on a server whose storage description
claims each pod root itself (CSS's file-based configuration, as on the webview test server), a
profile without `pim:storage` now learns no storage at all (`source: "none"`), on purpose, because
that case cannot be told apart from an attack; only CSS's default layout (a typed pod container
under a claimed origin root) is discovered. `jeswr-pod-auth-0.1.0-7c09caa.tgz` is replaced by
`jeswr-pod-auth-0.1.0-c86c6ea.tgz`, SHA-256 `9da5779d304951aa834fcc3714e97b102f3d93298aa2985f15900296e2198dbd`; manifest and dependencies unchanged.

### pod-auth re-packed at `eb76ddf75` (origin root never a boundary)

`eb76ddf75` ("never learn the origin root as a user's storage boundary") refuses the origin root
at every step of the storage-description walk: a WebID document stored directly in an
origin-root storage no longer makes the whole origin the credential boundary; it gives
`source: "none"` with reason `no-storage-declared`. Following the recipe above, a scratch SDK
worktree at `eb76ddf75` merged the previous local build commit `80eacc891` (which carries #677,
the `contentLength` patch and the earlier conflict resolutions) without conflicts; the result is
`f44edab4d`, whose tree differs from `80eacc891` only by `eb76ddf75`'s own change. The pod-auth suite
(981 tests) passes there with coverage off, and `tsc --noEmit` is clean. With coverage on, the
package's 100% threshold is not met (statements 99.95%, branches 99.93%); this was not
investigated. `jeswr-pod-auth-0.1.0-c86c6ea.tgz` is replaced by `jeswr-pod-auth-0.1.0-eb76ddf.tgz`.
Against it only `dist/boundary.js` (and its maps) and the README differ; the manifest is
identical.

The local build commit is not pushed to the SDK. To make the build reproducible it is saved as a
git bundle, `solid-sdk-artcraft-vendor-eb76ddf.bundle` in the project files
(`/mnt/project-files/artcraft/vendor-builds/`, SHA-256
`487b5806dd81491bc4b626a719b4acfc5de8492926247dd46104754686c200e3`). It holds the ref
`refs/heads/artcraft-vendor-eb76ddf` at `f44edab4d` and the four local commits under it
(`330d69c2d`, `324f75d24`, `8362139e6`, `80eacc891`). Its prerequisites are all on pushed SDK
branches: `eb76ddf75`, `c86c6eab7`, `7c09caa78` and `14143e09b` on `claude/project-thread-jn2p5t`,
and `b58caad06` on `feat/pod-auth-identity-hook`.

```sh
# in a clone of jeswr/solid-sdk that has both branches fetched
git bundle verify <path>/solid-sdk-artcraft-vendor-eb76ddf.bundle
git fetch <path>/solid-sdk-artcraft-vendor-eb76ddf.bundle artcraft-vendor-eb76ddf
git worktree add ../vendor-build FETCH_HEAD   # f44edab4d
cd ../vendor-build
pnpm install --frozen-lockfile --filter "@jeswr/pod-auth..." --filter "@jeswr/solid-sdk-workspace"
pnpm exec turbo run build --filter "@jeswr/pod-auth..."
(cd packages/pod-auth && pnpm pack --pack-destination <dir>)   # then rename to jeswr-pod-auth-0.1.0-eb76ddf.tgz
```

## Creative-assets re-vendor at `357ecc641` (preserving edit)

`jeswr-solid-creative-assets-0.1.0-357ecc6.tgz` replaces `jeswr-solid-creative-assets-0.1.0.tgz` (its
hash, `228dc2a6...`, is superseded). It was packed from the SDK branch `claude/project-thread-jqgvf9`
at `357ecc641` and adds `editAssetDocument` and `AssetEditRefusedError`: a change to a stored
description's name or thumbnail that keeps every other statement, and refuses (by throwing) a
description it cannot edit safely. SHA-256
`ad0ddb18ceddccb366859dbc9aa12714c78eb9f91095b01c3c701d5579acadb9`.

**Caveat.** This commit is on a draft PR (772, stacked on draft PR 663) that is not merged. Pinned
code is normally merged upstream first (AGENTS rule 10); this one is not yet, and the pod mirror's
write-back of renames and the late thumbnail backfill depend on it. Replace it with the merged build
when those land.

## Re-vendor at main `1164871d`

The SDK draft PRs most of these tarballs were packed from have merged: `feat/desktop-auth`,
`feat/creative-assets`, `feat/pod-media-store` (through `690ecee7c`), `feat/pod-media-loader`
(`fdf084a`), `fix/pod-type-index-vite-regex`, and #690 with its review fixes (`14143e09b` to
`eb76ddf75`) are all ancestors of SDK `main` at `1164871d` ("Merge pull request #778"). Two
branches ArtCraft needs are still unmerged drafts, so the build commit is again a local, unpushed
one, made in a scratch worktree from `origin/main`:

1. `git merge origin/feat/pod-auth-identity-hook` (draft PR #677 at `34d3cd8b`, which already
   merges main; `PodAuthOptions.fetch`, `InjectedFetchError`, `InvalidInjectedResponseError`).
   No conflicts. #677's rule that a refusal by the injected fetch is rethrown in
   `readStorageDescription` (`boundary.ts`) is present. Result `b3bb0df3`.
2. `git merge origin/claude/project-thread-jqgvf9` (draft PR #772 at `3c6f1cdb`;
   `editAssetDocument`, `AssetEditRefusedError`). No conflicts. Result `9dc8335d`.
3. `git merge origin/claude/project-thread-n0xwt3` (`184abdc7`, #772's follow-up fix: trim
   `encodingFormat` again after control characters are stripped; it touches only
   `packages/solid-creative-assets`). No conflicts. Result `961a8a95e`, the build commit.

The `contentLength` patch that earlier builds applied by hand to storage-client is on main
(`fdf084a`), so it is not re-applied.

**(Superseded by [Re-vendor at main `398313c`](#re-vendor-at-main-398313c): #677 and #772 have merged, the set is built from plain main, and this bundle is no longer needed to reproduce any vendored file. It is kept for history.)** The build was saved as `solid-sdk-artcraft-vendor-961a8a9.bundle` in the project files
(`/mnt/project-files/artcraft/vendor-builds/`, SHA-256
`aaad9d20299ce363469cc91099b000f763bbf3c637fac98bc0603585a1fb9a4a`). It holds
`refs/heads/artcraft-vendor-961a8a9` at `961a8a95e` and the three merge commits above; its
prerequisites are `1164871d` (main), `34d3cd8b` (`feat/pod-auth-identity-hook`), `3c6f1cdb`
(`claude/project-thread-jqgvf9`) and `184abdc7` (`claude/project-thread-n0xwt3`), all pushed.

```sh
# in a clone of jeswr/solid-sdk with those four refs fetched, Node 24 and corepack pnpm
git bundle verify <path>/solid-sdk-artcraft-vendor-961a8a9.bundle
git fetch <path>/solid-sdk-artcraft-vendor-961a8a9.bundle artcraft-vendor-961a8a9
git worktree add ../vendor-build FETCH_HEAD   # 961a8a95e
cd ../vendor-build
pkgs="desktop-auth fetch-rdf guarded-fetch ldp-container model-runtime pod-access pod-auth pod-media-loader
  pod-media-store pod-type-index rdf-serialize reactive-authentication solid-creative-assets solid-odrl
  storage-capabilities storage-client suite-native suite-vocab solid-agent-notify"
filters=$(for p in $pkgs; do printf -- '--filter %s... ' "$(node -p "require('./packages/$p/package.json').name")"; done)
pnpm install --frozen-lockfile $filters --filter @jeswr/solid-sdk-workspace
pnpm exec turbo run build --concurrency=2 $filters
for p in $pkgs; do (cd packages/$p && pnpm pack --pack-destination <dir>); done
# then rename each replaced file to <name>-<version>-961a8a9.tgz
```

Every package was packed and compared with the vendored file. `pnpm pack` is deterministic
except for the order of the `workspace:` dependencies it rewrites in the packed `package.json`,
which can differ between runs.

- **Kept** (the build packs them to the same bytes): `desktop-auth`, `pod-media-loader`
  (`-fdf084a`), `rdf-serialize`, `reactive-authentication` (`-14143e0`). `pod-media-store` is
  also kept: its packed files are identical and only the dependency key order of its manifest
  differs.
- **Replaced** by `-961a8a9` builds: `fetch-rdf`, `guarded-fetch`, `model-runtime`,
  `pod-access`, `pod-auth` (was `-eb76ddf`), `pod-type-index`, `solid-creative-assets` (was
  `-357ecc6`), `solid-odrl`, `storage-capabilities`, `storage-client` (was `-14143e0`),
  `suite-native`, `suite-vocab`, `solid-agent-notify`.
- **Added**: `jeswr-ldp-container-0.1.0-961a8a9.tgz` (`@jeswr/ldp-container`, MIT,
  `securityCritical` in the SDK, the shared LDP container-listing helper). `pod-access` now
  depends on it; it is mapped through `overrides`.

Manifest changes in the replaced packages: `pod-access` gains `@jeswr/ldp-container`;
`pod-type-index` gains `@jeswr/model-runtime` (its generated model); `suite-native` gains a
`./push` export. No third-party dependency range changed.

Licence check against the allowlist quoted above (`standards/licences.md`, fetched 2026-11-25):
no new third-party package enters the production closure. `@jeswr/ldp-container` (MIT) depends
on `@solid/object` `^0.6.0` (MIT) and `n3` `^2.0.3` (MIT), both already in the closure and
resolved to the existing hoisted copies (0.6.0 and 2.13.12); its other dependencies are vendored
`@jeswr` packages. The lockfile gained only the `node_modules/@jeswr/ldp-container` entry; the
integrity values are the real SHA-512 of the files.

Package test suites at the build (`pnpm --filter <pkg> test`, Node 24.23.0; all except
`solid-creative-assets` ran at `9dc8335d`, which differs from the build only in that package):
desktop-auth 170, fetch-rdf 205, guarded-fetch 1109 (1 skipped), ldp-container 82,
model-runtime 1300, pod-auth 1099, pod-media-loader 508, pod-media-store 504 (5 skipped),
pod-type-index 299, rdf-serialize 501, reactive-authentication 623, solid-creative-assets 138,
solid-odrl 943, storage-capabilities 572, storage-client 1368, suite-native 620, suite-vocab 49,
solid-agent-notify 901, all passing. **pod-access: 1607 pass, 21 fail**, all in
`src/roles/securing-residue.test.ts` (added by SDK #687): each expects `checkOwnerOnly` to
answer `{ private: true }` and gets `no-wac-evidence`. The same failures occur on plain `main`
(neither draft branch touches pod-access or its dependencies). They are a semantic conflict
between #687 and #669 (merged minutes apart): #669's WAC evidence gate needs a `WAC-Allow`
header that #687's new test pod does not send; #669 updated the older fixtures
(`test/roles-helpers.ts`) but could not update the new file. The fixture, not the gate, looks
at fault, but this is not fixed here; it needs an SDK fix on main.

One behaviour change mattered to ArtCraft's tests. #677 as merged with main now refuses, with
`InvalidInjectedResponseError("unverifiable-url")`, a `Response` from the injected fetch that has
no final `url` when pod-auth did not ask to follow redirects (it used to skip the redirect check
then). The platform `fetch` that pod-session hands pod-auth always sets `url`, so the app is
not affected, but the two specs that drive real pod-auth against its in-memory provider
(`libs/pod-session/src/lib/sign-in.integration.spec.ts` and
`apps/artcraft/app/src/pod/background-read.spec.ts`) returned `new Response(...)` objects
without one and ended in `invalid-response`. Their fetch stubs now set the final URL as the
platform would (`withFinalUrl`).

**Caveat (resolved at `398313c`).** `pod-auth` and `solid-creative-assets` carried code from unmerged draft PRs
(#677 and #772 with `184abdc7`). Both have merged (#677, and #772's change through #803), and the
`398313c` re-vendor below replaces them with main builds.

## Re-vendor at main `398313c`

SDK `main` at `398313ce0` ("Merge pull request #803") contains both changes that the `961a8a95e`
build merged by hand: #677 (`feat/pod-auth-identity-hook`, merged as `be64cc90f`; `PodAuthOptions.fetch`,
`InjectedFetchError`, `InvalidInjectedResponseError`) and #772's `editAssetDocument` with its
`184abdc7` fix (merged through #803). `34d3cd8b`, `3c6f1cdb` and `184abdc7` are all ancestors of
`398313ce0`. So there is no local merge any more: every vendored file is the `pnpm pack` output of
plain main, and anyone can rebuild it from a clone of jeswr/solid-sdk. The `961a8a9` bundle is
superseded (see above).

```sh
# in a clone of jeswr/solid-sdk, Node 24.23.0 and pnpm 10.4.1
git fetch origin main
git worktree add ../vendor-build 398313ce0
cd ../vendor-build
pkgs="desktop-auth fetch-rdf guarded-fetch ldp-container model-runtime pod-access pod-auth pod-media-loader
  pod-media-store pod-type-index rdf-serialize reactive-authentication solid-creative-assets solid-odrl
  storage-capabilities storage-client suite-native suite-vocab solid-agent-notify"
filters=$(for p in $pkgs; do printf -- '--filter %s... ' "$(node -p "require('./packages/$p/package.json').name")"; done)
pnpm install --frozen-lockfile $filters --filter @jeswr/solid-sdk-workspace
pnpm exec turbo run build --concurrency=2 $filters
for p in $pkgs; do (cd packages/$p && pnpm pack --pack-destination <dir>); done
# then rename each replaced file to <name>-<version>-398313c.tgz
```

Every package was packed and compared with the vendored file (unpacked files, and the packed
`package.json` compared with keys sorted, since `pnpm pack` may order rewritten dependencies
differently between runs).

- **Kept** (packed to the same bytes): `pod-media-loader` (`-fdf084a`), `rdf-serialize`,
  `solid-odrl` (`-961a8a9`).
- **Replaced** by `-398313c` builds (all 16 others):
  - built output changed in `model-runtime` (exact-decimal follow-ups), `pod-access` (sealed
    residue passes for WAC and ACP; review follow-ups), `pod-auth` (only `dist/types.d.ts`
    comments on grant sharing and removal, plus README and skill) and `storage-client` (a create
    whose follow-up HEAD cannot observe the resource now rejects with `committedUrl`; a
    server-named Solid create refuses an auxiliary-looking container path before any request);
  - `guarded-fetch`'s manifest pins `undici` `8.10.2` (was `8.5.0`), from a Dependabot batch;
  - the rest (`desktop-auth`, `fetch-rdf`, `ldp-container`, `pod-media-store`, `pod-type-index`,
    `reactive-authentication`, `solid-creative-assets`, `storage-capabilities`, `suite-native`,
    `suite-vocab`, `solid-agent-notify`) differ only in `devDependencies` ranges (`vitest` and
    `@vitest/coverage-v8` `^4.1.11`) in the packed manifest. They are replaced anyway, so each
    file in the set is exactly what main packs. `solid-creative-assets` carries the same
    `editAssetDocument` code as the `961a8a9` build.

Old to new names: `desktop-auth-0.1.0`, `pod-media-store-0.1.0` (unsuffixed),
`reactive-authentication-0.1.5-14143e0` and the thirteen `-961a8a9` files other than
`solid-odrl` became `-398313c`.

No manifest's `dependencies` or `peerDependencies` changed except `guarded-fetch`'s `undici` pin.
Licence check against the allowlist quoted above (`standards/licences.md`, fetched 2026-11-25):
no new third-party package enters the production closure. `undici` 8.10.2 is MIT (as 8.5.0 was),
has no dependencies, and is still reachable only from `@jeswr/guarded-fetch/node`, which ArtCraft
does not import. In `frontend/package-lock.json` the nested
`node_modules/@jeswr/guarded-fetch/node_modules/undici` entry moved to 8.10.2 with the registry's
integrity (`sha512-/y4/bH9Y...`, the same value as the SDK's `pnpm-lock.yaml`); the `@jeswr`
entries carry the real SHA-512 of the new files.

Package test suites at `398313ce0` (`pnpm test` in each package, Node 24.23.0), all passing:
desktop-auth 170, fetch-rdf 205, guarded-fetch 1109 (1 skipped), ldp-container 82,
model-runtime 1365, pod-access 1646, pod-auth 1100, pod-media-loader 508, pod-media-store 504
(5 skipped), pod-type-index 299, rdf-serialize 501, reactive-authentication 625,
solid-creative-assets 138, solid-odrl 943, storage-capabilities 572, storage-client 1408,
suite-native 620, suite-vocab 49, solid-agent-notify 901. The 21 pod-access failures in
`src/roles/securing-residue.test.ts` recorded at `1164871d` are fixed on main (`4c68ac53b`: the
fixture now sends `WAC-Allow`).

ArtCraft's suites pass unchanged against the new set (pod-session 324, pod-mirror 381,
pod-gallery 51, pod-relay 40, pod-mirror-ui 14, gallery-modal 80, settings-modal 89, and the app's
`app/src/pod` 148), and `apps/artcraft` builds with the chunk check passing. No app code changed.

## Re-vendor at SDK draft PR #869 (`10cdba3ff`) (superseded by `e32a0ca` below)

<!-- AUTHORED-BY Claude Opus 5.5 -->

The board copier (`BoardMirror` in `libs/pod-mirror`) needs `@jeswr/pod-media-store/documents`
(`openProjectDocumentStore`: a description plus a JSON sibling with stable names, conditional
updates, a journal and `recover`). It exists only on the SDK branch `claude/project-thread-53f2m3`,
**draft PR #869, not merged**. Pinned code is normally merged upstream first (AGENTS rule 10); this
is not yet. **Re-vendor both files from SDK `main` once #869 merges.**

Two tarballs were replaced, packed from `10cdba3ff` (a descendant of `398313ce0`) with Node 24.24.0:

```sh
git worktree add ../vendor-build 10cdba3ff
cd ../vendor-build
pnpm install --frozen-lockfile --filter "@jeswr/pod-media-store..." --filter @jeswr/solid-sdk-workspace
pnpm exec turbo run build --filter "@jeswr/pod-media-store..."
for p in pod-media-store storage-client; do (cd packages/$p && pnpm pack --pack-destination <dir>); done
# then rename each to <name>-<version>-10cdba3ff.tgz
```

- `pod-media-store`: adds the `./documents` export. Its manifest now also names
  `@jeswr/solid-creative-assets` (already vendored and a top-level dependency). The names it imports
  from `storage-client`, `storage-client/helpers`, `guarded-fetch` (`isWithinPodScope`) and
  `solid-creative-assets` (`parseProjectDocumentTtl`, `serializeProjectDocument`) are all exported
  by the vendored copies.
- `storage-client`: re-packed so the store runs on the storage client it was tested with (LWS create
  parent screening, `AbortSignal` in `metadata`, one WAC-Allow rule). Manifest dependencies unchanged.

Every other tarball is kept at `398313c`. `guarded-fetch` also changed on the branch (a pod-scope
fix, and its manifest pins `undici` 8.12.2), but re-vendoring it needs a registry lockfile change for
`undici`, so it is left at `398313c` for the re-vendor from main. No third-party package enters the
production closure. The lockfile integrity values are the real SHA-512 of the new files.

## Re-vendor at SDK main (`e32a0ca`)

PR #869 merged into SDK `main` on 10 Dec 2026 (`e32a0ca60`). Both files from the draft were
replaced, packed from that commit with Node 24 (`pnpm run build` then `pnpm pack` in each
package, renamed to `<name>-<version>-e32a0ca.tgz`). Compared with `10cdba3ff`, `main` carries the
final project-document store review fixes. Every other tarball stays at `398313c`.

```
47848982da87f95e9d931bf870a6184d22cebdce9abec54aed8646d9e6af0be8  jeswr-pod-media-store-0.1.0-e32a0ca.tgz
4e4fd6ca87bbd8fe9953053ec7f473bc6a06b06fa8899f1cb92485336aa75e7c  jeswr-storage-client-0.1.0-e32a0ca.tgz
```

## Audio at `204ea502`

<!-- AUTHORED-BY Claude Opus 5.6 -->

Copying music and sound effects needs the audio kind (`schema:AudioObject`) in
`@jeswr/solid-creative-assets`. It is on the SDK branch `claude/project-thread-s8jcw7` at `204ea502`,
which is SDK `main` at `c4d85b51` plus one commit. **Not merged yet: re-vendor these three files from
SDK `main` once it is.**

- `solid-creative-assets`: the audio kind. Documents of the other kinds are written and read as before.
- `pod-media-store`: when a library was made before audio, the next copy also registers it for audio in the
  private Type Index. It also carries what `main` gained since `e32a0ca` (safer first create, aborts honoured).
- `pod-media-loader`: shows M4A by default. It also carries what `main` gained since `fdf084a` (animation evidence on handles).

Every other tarball is kept, and no dependency or licence changed. Packed with Node 24:

```sh
pnpm install --frozen-lockfile --ignore-scripts --filter "@jeswr/solid-creative-assets..." --filter "@jeswr/pod-media-store..." \
  --filter "@jeswr/pod-media-loader..." --filter @jeswr/solid-sdk-workspace
pnpm exec turbo run build --filter "@jeswr/pod-media-store..." --filter "@jeswr/pod-media-loader..."
for p in solid-creative-assets pod-media-store pod-media-loader; do (cd packages/$p && pnpm pack --pack-destination <dir>); done
# then rename each to <name>-0.1.0-204ea502.tgz, set its real SHA-512 in package-lock.json, and run npm ci
```
