# solid_pod

Signs a person in to their [Solid](https://solidproject.org/) pod from a desktop app, and keeps a library of creative files there. It has no ArtCraft or UI types, so any desktop app can use it.

```rust,ignore
let session = auth::sign_in(&app, "solidcommunity.net", |page| open_browser(page), keep).await?;
let library = Library::open(&session, None).await?;
let mut made = Made::default();
let saved = library.save(&new_file, false, &mut made, &|made| store(made)).await?;
```

- **Sign-in** is Solid-OIDC in the person's own browser: authorization code with PKCE, a redirect to a port on this computer, and tokens bound to a key made on this device (DPoP). `Secrets` belongs in the system keychain; `Account` holds nothing secret.
- **Files** are named by their SHA-256 in a folder for their month, each with an RDF description beside it (schema.org and PROV). The layout is the one ArtCraft's desktop app uses, so each can read what the other saved.
- **Nothing is overwritten.** Files are only ever created, and a delete removes only what the same app created.
- **Nothing is shared.** Access rules are read, never written. Files are not sent to a folder that other people can see.
- **Nothing leaks into logs.** Errors and log lines never contain addresses or tokens, and tokens are only sent to the servers of the account's profile and storage.

## Tests

`cargo test -p solid_pod` needs no network. `testdata/descriptions` holds documents written by the desktop app's own code; the tests check that this crate writes the same statements and reads them back.

`tests/live_pod.rs` runs sign-in, saving, reading and deleting against a real Solid server. See the top of that file.
