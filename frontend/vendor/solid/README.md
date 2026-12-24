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
| `jeswr-ldp-container-0.1.0-f4696bc.tgz` | shared LDP container listing helper | `f4696bc` | `100b10b040dc26a04651bdf4465bf3a431e9fb699e4c9873bf801e7a476de105` |
| `jeswr-model-runtime-0.2.0-f4696bc.tgz` | runtime under the generated model | `f4696bc` | `f5d16b031bf2dc6dac511780bf49e7f7311363bd7ba9b79414b742848e580098` |
| `jeswr-pod-access-0.1.0-b78eb7a.tgz` | read-only owner-only check for the exposure probe | `b78eb7a` | `7bd78e6d826694cf935f2a6978b7ec4d1e0769dffbe0d6833e780dff9e19e393` |
| `jeswr-pod-auth-0.1.0-f4696bc.tgz` | session, DPoP-bound `fetch`, restore, logout | `f4696bc` | `1ae1796d2951e2feefc783cb434c1f6a3562fe66e19522a10bb4fd389ca106f6` |
| `jeswr-pod-media-loader-0.1.0-b78eb7a.tgz` | session-bound loading of pod media as `blob:` URLs | `b78eb7a` | `2103fb78745ac9348dd45563ee497109dcb36dc4cb26f1cbe70fff5fa47d04d9` |
| `jeswr-pod-media-store-0.1.0-b78eb7a.tgz` | content-addressed binary plus description store | `b78eb7a` | `23ab143e9cd4816bdf5accea9fb4d171ef5806ff6888dd087319e20d14ceddc9` |
| `jeswr-pod-type-index-0.1.0-c7ccfb2.tgz` | Type Index discovery and registration | `c7ccfb2` | `71dd27ea655909e48eb6235168d180f1f56b8a6bda5b1f25e4a80fc1a62bcedd` |
| `jeswr-rdf-serialize-0.1.0-d38b4b4.tgz` | `n3.Writer` serialisation helper | `d38b4b4` | `c3e84188c36298731f183d2d0f9e603afa0edc7391ee4da07fd0f2ce4fc787a0` |
| `jeswr-reactive-authentication-0.1.5-f4696bc.tgz` | OIDC protocol engine under pod-auth | `f4696bc` | `2ea8bbd2f44f605e63e846f1add099791dc5ffb949c812a83cb7a3de515e8f35` |
| `jeswr-solid-creative-assets-0.1.0-b78eb7a.tgz` | the asset description model (build, parse and preserving edit) | `b78eb7a` | `25e4333f0563fc5555cd08499ecf737364c841e0529b951f5a414b5ccfa961d7` |
| `jeswr-solid-odrl-0.1.0-d38b4b4.tgz` | pod-access dependency | `d38b4b4` | `72776cafe71942cbd889d3cf1c426ce539b5056d82c45cfac0b6155114f68325` |
| `jeswr-storage-capabilities-0.1.0-f4696bc.tgz` | storage discovery under storage-client | `f4696bc` | `4e49acab784c2071822b5ab08fdaa2b27fa4244aa4a62874d5673641281c3a68` |
| `jeswr-storage-client-0.1.0-b78eb7a.tgz` | `createPodClient`, the one pod I/O interface | `b78eb7a` | `136588dcfa076e4f9709da35b4225a4368395b78056adfc89b944b5eb875348d` |
| `jeswr-suite-native-0.1.0-f4696bc.tgz` | native redirect and code driver checks | `f4696bc` | `e8d9f858996753d53fe72b9fbd305d02124095b3872146cddd5f12007d58cf7a` |
| `jeswr-suite-vocab-0.1.0-f4696bc.tgz` | vocabulary constants | `f4696bc` | `8b9dc659c58f26190adaefe37aa418f257be5c0c4b50408baf5410ce1ac7d6b2` |
| `solid-agent-notify-0.1.0-b78eb7a.tgz` | pod-access dependency | `b78eb7a` | `0447ded2f8c72144c0a154e027ecb3e54a4b0fdd0c400ae996ff69410a77d4cd` |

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
