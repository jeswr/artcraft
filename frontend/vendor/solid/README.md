<!-- AUTHORED-BY Claude Opus 5.6 -->
# Vendored Solid packages

Packed packages of the Solid SDK monorepo (https://github.com/jeswr/solid-sdk), all MIT. They are
here because the packages are not on npm yet; replace them with registry dependencies when they are.

Every tarball is what `pnpm pack` produces from SDK `main` at the commit in the table. The commit
is the one a file was last re-packed from: a package that did not change keeps its older file.

| Tarball | Role | SDK commit | SHA-256 |
| --- | --- | --- | --- |
| `jeswr-desktop-auth-0.1.0-d38b4b4.tgz` | desktop (system browser plus private-use scheme) sign-in | `d38b4b4` | `49c880a13c67ad8a71b8e3534582c6b1a0f652ae89965c42aee28b5f33acb5ef` |
| `jeswr-fetch-rdf-0.1.0-d38b4b4.tgz` | bounded RDF fetch and parse | `d38b4b4` | `eb88fc062a2813c30e4c199710bbcaa9325750e7b123c6f8968fe02837366c67` |
| `jeswr-guarded-fetch-0.1.0-d38b4b4.tgz` | pod-auth dependency (redirect refusal helper) | `d38b4b4` | `3398799a418f7acdd4c283868a6420953c3e91cd17a3999c78e49e9d94bf5e73` |
| `jeswr-ldp-container-0.1.0-d38b4b4.tgz` | shared LDP container listing helper | `d38b4b4` | `0207cc16ac80ba5c20685a85b9df4f182bd860d4503a3cf261490f1bd31e6c08` |
| `jeswr-model-runtime-0.2.0-d38b4b4.tgz` | runtime under the generated model | `d38b4b4` | `68965bcd871a1d2839a18ef69bf4e90cf866778ac2c90f38d90260f310a2555c` |
| `jeswr-pod-access-0.1.0-d38b4b4.tgz` | read-only owner-only check for the exposure probe | `d38b4b4` | `50ed71ccb970b335c755d018b38bde7fadcaeec316947643f32b2f6507a162c5` |
| `jeswr-pod-auth-0.1.0-d38b4b4.tgz` | session, DPoP-bound `fetch`, restore, logout | `d38b4b4` | `21e24d093a041da3c096c9489562f12b1b17b99668c38ad344537942cf6b854c` |
| `jeswr-pod-media-loader-0.1.0-d38b4b4.tgz` | session-bound loading of pod media as `blob:` URLs | `d38b4b4` | `d4ff19b05e9d1b6fe5123eb8e1be7e4a27d8790af6603faeba5549892d822940` |
| `jeswr-pod-media-store-0.1.0-d38b4b4.tgz` | content-addressed binary plus description store | `d38b4b4` | `b85b4ca04be652aeb2df05f0bb31125c25531aed3af1b27bfaf4f8b1c5afce68` |
| `jeswr-pod-type-index-0.1.0-d38b4b4.tgz` | Type Index discovery and registration | `d38b4b4` | `5fabc0804fc6483470bf88533d51846784bcc9d2402f347167029be97223bd4d` |
| `jeswr-rdf-serialize-0.1.0-d38b4b4.tgz` | `n3.Writer` serialisation helper | `d38b4b4` | `c3e84188c36298731f183d2d0f9e603afa0edc7391ee4da07fd0f2ce4fc787a0` |
| `jeswr-reactive-authentication-0.1.5-d38b4b4.tgz` | OIDC protocol engine under pod-auth | `d38b4b4` | `81d2f73c5a644619feb2c12192f08d98bd7b54f6de10ff338ee95a6384898b2c` |
| `jeswr-solid-creative-assets-0.1.0-d38b4b4.tgz` | the asset description model (build, parse and preserving edit) | `d38b4b4` | `52f342589b62282449289d494a2b79bb694fd6c3146ad520e9479211736f1059` |
| `jeswr-solid-odrl-0.1.0-d38b4b4.tgz` | pod-access dependency | `d38b4b4` | `72776cafe71942cbd889d3cf1c426ce539b5056d82c45cfac0b6155114f68325` |
| `jeswr-storage-capabilities-0.1.0-d38b4b4.tgz` | storage discovery under storage-client | `d38b4b4` | `31b79e5971fea52d8daf2d43e7ba9aa9a8eb76f90ac83049bf274b9eeb57506b` |
| `jeswr-storage-client-0.1.0-d38b4b4.tgz` | `createPodClient`, the one pod I/O interface | `d38b4b4` | `8415901ce9bb558a220f88005d875e8b437e24eb1c17830eb129b7e8720abc30` |
| `jeswr-suite-native-0.1.0-d38b4b4.tgz` | native redirect and code driver checks | `d38b4b4` | `aac89cd02a990375ca322cae8c56c51369a951b8c11d053e3eae5fb903dbe41b` |
| `jeswr-suite-vocab-0.1.0-d38b4b4.tgz` | vocabulary constants | `d38b4b4` | `2fff4ecab7718cbe18cab806b37b9ac193f1e6ae23bb6ad8054db9e2b0acf5f2` |
| `solid-agent-notify-0.1.0-d38b4b4.tgz` | pod-access dependency | `d38b4b4` | `6ca403b151235bdc7a423a3e311b675a828c723568d6766ec48044d3b0cbaab3` |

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
