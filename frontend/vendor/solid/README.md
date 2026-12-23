<!-- AUTHORED-BY Claude Opus 5.6 -->
# Vendored Solid packages

Packed packages of the Solid SDK monorepo (https://github.com/jeswr/solid-sdk), all MIT. They are
here because the packages are not on npm yet; replace them with registry dependencies when they are.

Every tarball is what `pnpm pack` produces from SDK `main` at the commit in the table. The commit
is the one a file was last re-packed from: a package that did not change keeps its older file.

| Tarball | Role | SDK commit | SHA-256 |
| --- | --- | --- | --- |
| `jeswr-desktop-auth-0.1.0-398313c.tgz` | desktop (system browser plus private-use scheme) sign-in | `398313c` | `0a519b688b76b1d122db5ba5cfc898ff6909e48e3bf2fa7d3c9829df3a2d0274` |
| `jeswr-fetch-rdf-0.1.0-398313c.tgz` | bounded RDF fetch and parse | `398313c` | `91e84be7001f98433405f147101107331748182d66fe8a12a3e571b7e2a5ee6f` |
| `jeswr-guarded-fetch-0.1.0-398313c.tgz` | pod-auth dependency (redirect refusal helper) | `398313c` | `7a39413441a7d92502cc6bdedee282cf472e5ece9625103d65f0b4d56efbf5a6` |
| `jeswr-ldp-container-0.1.0-398313c.tgz` | shared LDP container listing helper | `398313c` | `08fc7de1223e0b906cbdcb15e73410bfca1f946f2c41817325625bd1c96f8bb1` |
| `jeswr-model-runtime-0.2.0-398313c.tgz` | runtime under the generated model | `398313c` | `32135abacbd40cec1e7423d34e4e99b51e9032759ea730df43d61c3d26824b9f` |
| `jeswr-pod-access-0.1.0-398313c.tgz` | read-only owner-only check for the exposure probe | `398313c` | `d8aa5edadefc003badbd18c6da97b13ad72a3e0bc23fb622894d79419efcc7e2` |
| `jeswr-pod-auth-0.1.0-398313c.tgz` | session, DPoP-bound `fetch`, restore, logout | `398313c` | `b88153cea85ab475b90ae60826cc5686c18703513133bcb04b599c18ac5546f6` |
| `jeswr-pod-media-loader-0.1.0-bcb2029.tgz` | session-bound loading of pod media as `blob:` URLs | `bcb2029` | `a7697c0ca7086eedef61142f9e738330f0ad65efaeeeab6d25d33a8cdbb6fefe` |
| `jeswr-pod-media-store-0.1.0-34d30ef.tgz` | content-addressed binary plus description store | `34d30ef` | `c10d881f88d8213ebadcaf42bbf3ea2cb7fa6972900980fc7a2b08ca9767b296` |
| `jeswr-pod-type-index-0.1.0-398313c.tgz` | Type Index discovery and registration | `398313c` | `a25ac0b2f974b3fb55cf22ea60413d4a9dbf68e5d2e9e434fd5b5eeba2c6e280` |
| `jeswr-rdf-serialize-0.1.0.tgz` | `n3.Writer` serialisation helper | `398313c` | `f99e60e4b33c8bd66232680f1782f305a3af6a623b7451fd88c00a637e2f3a74` |
| `jeswr-reactive-authentication-0.1.5-398313c.tgz` | OIDC protocol engine under pod-auth | `398313c` | `9ebd30527ee6cf3b8b784595b1b0bf6e74882289aea701aa74eb55ba3715168b` |
| `jeswr-solid-creative-assets-0.1.0-bcb2029.tgz` | the asset description model (build, parse and preserving edit) | `bcb2029` | `aa8df9c15672189c47399b01135bb190ab2df7fe5e857b0e1df8cd326d5dd6c7` |
| `jeswr-solid-odrl-0.1.0-961a8a9.tgz` | pod-access dependency | `398313c` | `5f16bfefefba8196180ec2ee257ab32dba91989bc21bd992da8695b69379f8d8` |
| `jeswr-storage-capabilities-0.1.0-398313c.tgz` | storage discovery under storage-client | `398313c` | `7dd4b9fc84547839eaec1326ed8e83915c4ae52e45f14d8703a676409afe2ec0` |
| `jeswr-storage-client-0.1.0-e32a0ca.tgz` | `createPodClient`, the one pod I/O interface | `e32a0ca` | `4e4fd6ca87bbd8fe9953053ec7f473bc6a06b06fa8899f1cb92485336aa75e7c` |
| `jeswr-suite-native-0.1.0-398313c.tgz` | native redirect and code driver checks | `398313c` | `e33030c01303c7dc87b01d0dd5a3ae482a9af03942f83393f76d89b4d316b8ed` |
| `jeswr-suite-vocab-0.1.0-398313c.tgz` | vocabulary constants | `398313c` | `4d0379931bcdb0031d516cb12ba0053b7fcd04f592ffd4280cb724d828e2afc5` |
| `solid-agent-notify-0.1.0-398313c.tgz` | pod-access dependency | `398313c` | `521764f447464f97e27eaf01724b1ef084088bc0c85d6cafb6d7cff0033a363d` |

`frontend/package.json` names the packages ArtCraft imports with `file:` specs and maps the rest
through `overrides`, because the packed manifests name each other by plain version.

## Replacing a tarball

In a checkout of the SDK at the commit you want, with Node 24:

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm exec turbo run build --filter "@jeswr/<package>..."
(cd packages/<package> && pnpm pack --pack-destination <dir>)
```

1. Copy the file here as `jeswr-<package>-<version>-<commit>.tgz` and delete the old one.
2. Change its path in `frontend/package.json` and `frontend/package-lock.json`.
3. Set its SHA-512 in `package-lock.json` by hand: `npm install` keeps the old one, and `npm ci`
   then fails.
4. Update the table above, run `npm ci`, the `pod-*` suites and the app build.

If a manifest's dependencies changed, check each new package's licence against `standards/licences.md`
in storytold/craft-contrib and record it in `NOTICE`.

## Licences

The npm packages these bring in are all on that allowlist and are listed in the repository's `NOTICE`:
`@capacitor/core`, `@key-value-kit/core`, `@key-value-kit/storage`, `@rdfjs/wrapper`, `@solid/object`,
`dpop`, `http-link-header`, `jose`, `n3` (with `buffer` and `readable-stream`), `oauth4webapi`,
`process` and `undici` are MIT; `idb-keyval` is Apache-2.0; `multiformats` is Apache-2.0 OR MIT.
`undici` is reachable only from `@jeswr/guarded-fetch/node`, which ArtCraft does not import.
