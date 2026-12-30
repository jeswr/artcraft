//! Using what is in the pod in new creations. ArtCraft makes things from files it has, so a pod
//! item is found in its library, or else uploaded, when the person picks it.

use std::collections::HashSet;
use std::time::Duration;

use reqwest::multipart::{Form, Part};
use sha2::{Digest, Sha256};
use solid_pod::PodError;
use solid_pod::asset::{Description, Kind};
use solid_pod::library::{Made, Saved};
use tokio::time::{Instant, timeout_at};
use url::Url;

use super::shelf::{PodFiles, SCHEME, trouble_text};
use super::state::{Copy, CopyState, Reference};
use super::{mapping, sync};
use crate::backend::{Api, UploadedMedia};
use crate::prompt_box::refs::RefKind;

/// Copying waits for an upload, so one that never ends must not hold it up for good.
const UPLOAD_TIMEOUT: Duration = Duration::from_secs(15 * 60);
const UNCONFIRMED: &str = "ArtCraft didn't confirm the upload. It may have succeeded. Trying again could create a duplicate.";
const UNAVAILABLE: &str = "ArtCraft couldn't check the file. Try again in a moment.";

enum Unreadable {
  Missing,
  Unavailable,
}

impl PodFiles {
  /// A receipt can outlive its session. Only send a result to the prompt that requested it.
  pub(in crate::backend) async fn prompt_reference(&self, epoch: u64, api: &Api, address: &str, kind: RefKind, seen: Option<[u8; 32]>) -> Option<Result<UploadedMedia, String>> {
    if self.epoch() != epoch {
      return None;
    }
    let result = self.bring(epoch, api, address, kind, seen).await;
    (self.epoch() == epoch).then_some(result)
  }

  /// Makes the pod item at `address` (its token in the feed) something ArtCraft can use. The error
  /// is fit to show.
  pub(super) async fn bring(&self, epoch: u64, api: &Api, address: &str, kind: RefKind, seen: Option<[u8; 32]>) -> Result<UploadedMedia, String> {
    let url = address.strip_prefix(SCHEME).and_then(|url| Url::parse(url).ok()).ok_or("it isn't in your pod")?;
    // Look up earlier uses under the same lock as the upload. Two prompts can pick a reference
    // before either of them has a token for it.
    let current = || (self.epoch() == epoch).then_some(()).ok_or("your pod changed");
    let using = self.inner().uploading.lock().await;
    let (storage, owner, known) = {
      let state = self.inner().at(epoch).ok_or("your pod changed")?;
      let storage = &state.connection().ok_or("your pod isn't connected")?.storage;
      let is_this = |copy: &&Copy| copy.state == CopyState::Saved && copy.belongs_to(state.username.as_deref()) && copy.saved.as_ref().is_some_and(|saved| saved.description == url);
      let known: HashSet<String> = state.copies.of(storage).filter(is_this).map(|copy| copy.token.clone()).collect();
      (storage.clone(), state.username.clone().ok_or("you're signed out")?, known)
    };
    let library = self.inner().library(epoch).await.map_err(|halt| trouble_text(&halt))?;
    let description = library.read(&url).await.map_err(|err| plain(&err))?;
    current()?;
    if ref_kind(description.kind) != Some(kind) {
      return Err(format!("it isn't {}, so add it from My pod yourself", if kind == RefKind::Video { "a video".to_owned() } else { format!("an {}", noun(kind)) }));
    }
    let bytes = library.open_file(&description.file.url).await.map_err(|err| plain(&err))?;
    let (digest, bytes) = tokio::task::spawn_blocking(move || (<[u8; 32]>::from(Sha256::digest(&bytes)), bytes)).await.map_err(|_| "the file couldn't be checked")?;
    if seen.is_some_and(|seen| seen != digest) {
      return Err("this picture changed in your pod. Open it again before using it.".to_owned());
    }
    // Any app can write to a pod, so what a file is comes from its bytes.
    let found = solid_pod::identify(&bytes, None).filter(|found| ref_kind(found.kind) == Some(kind)).ok_or("it isn't what your pod says it is")?;
    if kind == RefKind::Video && found.extension != ".mp4" {
      return Err("ArtCraft only takes MP4 videos".to_owned());
    }
    // Remember the source before sending. A cancelled request can still leave a
    // file in ArtCraft and another computer may already have sent the same bytes.
    let source = Reference { storage: storage.clone(), owner: owner.clone(), digest };
    self.inner().at(epoch).ok_or("your pod changed")?.copies.remember_reference(source, &description.url);
    // A description can still be at the same address after its file was replaced.
    // Check both sides before using even a locally known token.
    let mut unavailable = false;
    for token in &known {
      let media = api.find_upload(token, Some(kind)).await;
      current()?;
      let Ok(media) = media else {
        unavailable = true;
        continue;
      };
      let Some(media) = media else {
        continue;
      };
      let Some(url) = &media.full_url else {
        unavailable = true;
        continue;
      };
      let matched = same_bytes(api, url, &bytes).await;
      current()?;
      match matched {
        Ok(true) => return Ok(media),
        Ok(false) => {},
        Err(_) => unavailable = true,
      }
    }
    // A failed lookup cannot justify a new upload. Another matching file may
    // have appeared in the listing since the last successful lookup.
    let until = Instant::now() + UPLOAD_TIMEOUT;
    let mut tokens = timeout_at(until, listed(api, &owner, &description, kind, &bytes, &known, current)).await.map_err(|_| UNAVAILABLE)??;
    current()?;
    if tokens.is_empty() {
      if unavailable {
        return Err(UNAVAILABLE.to_owned());
      }
      let username = owner.clone();
      let form = tokio::task::spawn_blocking(move || {
        let (id, name) = identity(&username, &bytes, found.extension);
        reference(kind, bytes, id, name)
      })
      .await
      .map_err(|_| "the file couldn't be prepared")?;
      current()?;
      let route = match kind {
        RefKind::Image => "image",
        RefKind::Video => "new_video",
        RefKind::Audio => "audio",
      };
      let token = timeout_at(until, api.post_upload(route, form)).await.map_err(|_| UNCONFIRMED)?.map_err(|_| UNCONFIRMED)?;
      tokens.push(token);
    }
    let token = tokens.first().ok_or(UNCONFIRMED)?.clone();
    // A successful POST belongs to the sender, even across a sign-out. Only that
    // session may look up the result or pass it to the next generation.
    self.note_uploads(&storage, &owner, &description, &tokens);
    drop(using);
    if self.epoch() != epoch {
      return Ok(UploadedMedia::receipt(token));
    }
    self.inner().wake.notify_one();
    let media = api.describe_upload(token).await;
    current()?;
    Ok(media)
  }

  /// Remembers that an upload is in the pod already, so that it isn't copied back there and what
  /// is made from it can name it. This app didn't make the pod's file for it, so never deletes it.
  /// `owner` may have signed out meanwhile; it is still true when they come back.
  fn note_uploads(&self, storage: &Url, owner: &str, description: &Description, tokens: &[String]) {
    let saved = Saved { description: description.url.clone(), file: description.file.url.clone(), thumbnail: description.thumbnail.as_ref().map(|thumbnail| thumbnail.url.clone()) };
    let mut state = self.inner().lock();
    for token in tokens {
      // Keep settled receipts, including deletions. An interrupted save may have
      // written files already, still subject to the usual fingerprint checks.
      let previous = state.copies.get(storage, token);
      if previous.is_some_and(|copy| copy.state != CopyState::Failed || !copy.belongs_to(Some(owner))) {
        continue;
      }
      let made = previous.map_or_else(Made::default, |copy| copy.made.clone());
      state.copies.finish(Copy { owner: Some(owner.to_owned()), saved: Some(saved.clone()), made, ..Copy::new(storage, token, CopyState::Saved) });
    }
    state.refresh_view();
  }
}

/// Before a first sync (or while paused) this computer doesn't know the token. Look for an
/// original created at the same time or any upload, even one that was renamed.
async fn listed(api: &Api, owner: &str, description: &Description, kind: RefKind, bytes: &[u8], known: &HashSet<String>, current: impl Fn() -> Result<(), &'static str>) -> Result<Vec<String>, &'static str> {
  // The pod stores milliseconds. The hosted listing can carry more fractional digits.
  let created = description.details.created.map(|time| time.timestamp_millis());
  let mut page = 0;
  let mut found = Vec::new();
  let mut unavailable = false;
  loop {
    current()?;
    let Ok(list) = sync::list_page(api, owner, page).await else {
      unavailable = true;
      break;
    };
    let last = list.results.is_empty() || page.saturating_add(1) >= list.pagination.map_or(0, |p| p.total_page_count);
    for file in list.results {
      if file.token.is_empty() || known.contains(&file.token) || file.media_class.as_deref() != Some(kind.noun()) {
        continue;
      }
      let original = created.is_some() && mapping::created_at(&file).map(|time| time.timestamp_millis()) == created;
      let upload = file.origin_category == "upload";
      if original || upload {
        current()?;
        match same_bytes(api, &file.media_links.cdn_url, bytes).await {
          Ok(true) => found.push(file.token),
          // A listing also contains unrelated uploads. An absent candidate is
          // only a reason to wait if we already know it belongs to this item.
          Ok(false) | Err(Unreadable::Missing) => {},
          Err(Unreadable::Unavailable) => unavailable = true,
        }
      }
    }
    if last {
      break;
    }
    page += 1;
  }
  // Only a complete, empty search is a reason to send another file.
  if unavailable && found.is_empty() {
    Err(UNAVAILABLE)
  } else {
    Ok(found)
  }
}

/// Compare one chunk at a time, without buffering a second full-size file or sending cookies.
async fn same_bytes(api: &Api, url: &str, mut expected: &[u8]) -> Result<bool, Unreadable> {
  let mut response = api.http.get(url).send().await.map_err(|_| Unreadable::Unavailable)?;
  if matches!(response.status(), reqwest::StatusCode::NOT_FOUND | reqwest::StatusCode::GONE) {
    return Err(Unreadable::Missing);
  }
  if !response.status().is_success() {
    return Err(Unreadable::Unavailable);
  }
  if response.content_length().is_some_and(|size| size != expected.len() as u64) {
    return Ok(false);
  }
  while let Some(chunk) = response.chunk().await.map_err(|_| Unreadable::Unavailable)? {
    let Some(rest) = expected.strip_prefix(chunk.as_ref()) else {
      return Ok(false);
    };
    expected = rest;
  }
  Ok(expected.is_empty())
}

/// An interrupted POST may already have stored the file. Use a stable key even on another
/// computer. If the upload is hidden or its CDN temporarily returns 404, only the server
/// can prevent a duplicate by honoring that key. Never retry an uncertain POST automatically.
fn identity(owner: &str, bytes: &[u8], extension: &str) -> (uuid::Uuid, String) {
  let mut hash = Sha256::new();
  hash.update(b"ArtCraft reference\0");
  hash.update((owner.len() as u64).to_be_bytes());
  hash.update(owner.as_bytes());
  hash.update(bytes);
  let digest = hash.finalize();
  let mut key = [0; 16];
  key.copy_from_slice(&digest[..16]);
  let id = uuid::Builder::from_custom_bytes(key).into_uuid();
  let mut hint = [0; 8];
  hint.copy_from_slice(&digest[16..24]);
  (id, format!("reference-{:016x}{extension}", u64::from_be_bytes(hint)))
}

fn reference(kind: RefKind, bytes: Vec<u8>, id: uuid::Uuid, name: String) -> Form {
  // Request a private library upload. Intermediate images disappear from even the
  // owner's listing and cannot be found after a lost reply on another computer.
  let form = Form::new().text("uuid_idempotency_token", id.to_string()).text("maybe_visibility", "private").part("file", Part::bytes(bytes).file_name(name));
  match kind {
    RefKind::Image => form.text("is_intermediate_system_file", "false"),
    RefKind::Video | RefKind::Audio => form,
  }
}

fn ref_kind(kind: Kind) -> Option<RefKind> {
  match kind {
    Kind::Image => Some(RefKind::Image),
    Kind::Video => Some(RefKind::Video),
    Kind::Audio => Some(RefKind::Audio),
    Kind::Model3d => None,
  }
}

fn noun(kind: RefKind) -> &'static str {
  match kind {
    RefKind::Audio => "audio clip",
    kind => kind.noun(),
  }
}

fn plain(err: &PodError) -> String {
  match err {
    PodError::NotFound => "it isn't in your pod any more".to_owned(),
    PodError::TooLarge => "the file is too large".to_owned(),
    PodError::Unexpected(_) | PodError::Conflict => "it can't be read".to_owned(),
    err => err.to_string(),
  }
}
