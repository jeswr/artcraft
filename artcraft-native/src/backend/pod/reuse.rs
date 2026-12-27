//! Using what is in the pod in new creations. ArtCraft makes things from files it has, so a pod
//! item is found in its library, or else uploaded, when the person picks it.

use std::time::Duration;

use reqwest::multipart::{Form, Part};
use sha2::{Digest, Sha256};
use solid_pod::PodError;
use solid_pod::asset::{Description, Kind};
use solid_pod::library::{Made, Saved};
use url::Url;

use super::shelf::{PodFiles, SCHEME, trouble_text};
use super::state::{Copy, CopyState};
use super::{mapping, sync};
use crate::backend::{Api, UploadedMedia};
use crate::prompt_box::refs::RefKind;

/// Copying waits for an upload, so one that never ends must not hold it up for good.
const UPLOAD_TIMEOUT: Duration = Duration::from_secs(15 * 60);
const UNCONFIRMED: &str = "ArtCraft didn't confirm the upload. It may have succeeded. Trying again could create a duplicate.";
const UNAVAILABLE: &str = "ArtCraft didn't answer. Try again in a moment";

impl PodFiles {
  /// Makes the pod item at `address` (its token in the feed) something ArtCraft can use. The error
  /// is fit to show.
  pub(in crate::backend) async fn bring(&self, api: &Api, address: &str, kind: RefKind, seen: Option<[u8; 32]>) -> Result<UploadedMedia, String> {
    let url = address.strip_prefix(SCHEME).and_then(|url| Url::parse(url).ok()).ok_or("it isn't in your pod")?;
    // Look up earlier uses under the same lock as the upload. Two prompts can pick a reference
    // before either of them has a token for it.
    let epoch = self.epoch();
    let using = self.inner().uploading.lock().await;
    let (storage, owner, tokens) = {
      let state = self.inner().at(epoch).ok_or("your pod changed")?;
      let storage = &state.connection().ok_or("your pod isn't connected")?.storage;
      let is_this = |copy: &&Copy| copy.state == CopyState::Saved && copy.belongs_to(state.username.as_deref()) && copy.saved.as_ref().is_some_and(|saved| saved.description == url);
      let tokens: Vec<String> = state.copies.of(storage).filter(is_this).map(|copy| copy.token.clone()).collect();
      (storage.clone(), state.username.clone().ok_or("you're signed out")?, tokens)
    };
    let library = self.inner().library(epoch).await.map_err(|halt| trouble_text(&halt))?;
    let description = library.read(&url).await.map_err(|err| plain(&err))?;
    if ref_kind(description.kind) != Some(kind) {
      return Err(format!("it isn't {}, so add it from My pod yourself", if kind == RefKind::Video { "a video".to_owned() } else { format!("an {}", noun(kind)) }));
    }
    let bytes = library.open_file(&description.file.url).await.map_err(|err| plain(&err))?;
    let bytes = match seen {
      Some(digest) => tokio::task::spawn_blocking(move || (Sha256::digest(&bytes)[..] == digest).then_some(bytes)).await.map_err(|_| "the picture couldn't be checked")?.ok_or("this picture changed in your pod. Open it again before using it.")?,
      None => bytes,
    };
    // Any app can write to a pod, so what a file is comes from its bytes.
    let found = solid_pod::identify(&bytes, None).filter(|found| ref_kind(found.kind) == Some(kind)).ok_or("it isn't what your pod says it is")?;
    if kind == RefKind::Video && found.extension != ".mp4" {
      return Err("ArtCraft only takes MP4 videos".to_owned());
    }
    // A description can still be at the same address after its file was replaced.
    // Check both sides before using even a locally known token.
    for token in tokens {
      let media = api.find_upload(&token, Some(kind)).await.map_err(|_| UNAVAILABLE)?;
      if self.epoch() != epoch {
        return Err("your pod changed".to_owned());
      }
      let Some(media) = media else {
        continue;
      };
      let Some(url) = &media.full_url else {
        continue;
      };
      if same_bytes(api, url, &bytes).await? {
        if self.epoch() != epoch {
          return Err("your pod changed".to_owned());
        }
        return Ok(media);
      }
    }
    let (owner, bytes, id, name) = tokio::task::spawn_blocking(move || {
      let (id, name) = identity(&owner, &bytes, found.extension);
      (owner, bytes, id, name)
    })
    .await
    .map_err(|_| "the file couldn't be prepared")?;
    let send = async {
      let earlier = listed(api, &owner, &description, kind, &bytes).await?;
      if self.epoch() != epoch {
        return Err("your pod changed".to_owned());
      }
      if let Some(token) = earlier {
        return Ok(token);
      }
      let route = match kind {
        RefKind::Image => "image",
        RefKind::Video => "new_video",
        RefKind::Audio => "audio",
      };
      api.post_upload(route, reference(kind, bytes, id, name)).await.map_err(|_| UNCONFIRMED.to_owned())
    };
    let token = tokio::time::timeout(UPLOAD_TIMEOUT, send).await.map_err(|_| UNCONFIRMED)??;
    self.note_upload(&storage, Some(owner), &description, &token);
    drop(using);
    self.inner().wake.notify_one();
    Ok(api.describe_upload(token).await)
  }

  /// Remembers that an upload is in the pod already, so that it isn't copied back there and what
  /// is made from it can name it. This app didn't make the pod's file for it, so never deletes it.
  /// `owner` may have signed out meanwhile; it is still true when they come back.
  fn note_upload(&self, storage: &Url, owner: Option<String>, description: &Description, token: &str) {
    let saved = Saved { description: description.url.clone(), file: description.file.url.clone(), thumbnail: description.thumbnail.as_ref().map(|thumbnail| thumbnail.url.clone()) };
    let mut state = self.inner().lock();
    // The copier might just have reached this item. Keep its record of what it wrote.
    let previous = state.copies.get(storage, token);
    if previous.is_some_and(|copy| copy.state == CopyState::Saved || !copy.belongs_to(owner.as_deref())) {
      return;
    }
    // A stopped save can already have written this description. Its receipt remains
    // subject to the same fingerprint and content checks when removing the item.
    let made = previous.map_or_else(Made::default, |copy| copy.made.clone());
    state.copies.finish(Copy { owner, saved: Some(saved), made, ..Copy::new(storage, token, CopyState::Saved) });
    state.refresh_view();
  }
}

/// Before a first sync (or while paused) this computer doesn't know the token. Look for an
/// original created at the same time or any upload, even one that was renamed.
async fn listed(api: &Api, owner: &str, description: &Description, kind: RefKind, bytes: &[u8]) -> Result<Option<String>, &'static str> {
  // The pod stores milliseconds. The hosted listing can carry more fractional digits.
  let created = description.details.created.map(|time| time.timestamp_millis());
  let mut page = 0;
  loop {
    let list = sync::list_page(api, owner, page).await.map_err(|_| UNAVAILABLE)?;
    let last = list.results.is_empty() || page.saturating_add(1) >= list.pagination.map_or(0, |p| p.total_page_count);
    for file in list.results {
      if file.token.is_empty() || file.media_class.as_deref() != Some(kind.noun()) {
        continue;
      }
      let original = created.is_some() && mapping::created_at(&file).map(|time| time.timestamp_millis()) == created;
      let upload = file.origin_category == "upload";
      if (original || upload) && same_bytes(api, &file.media_links.cdn_url, bytes).await? {
        return Ok(Some(file.token));
      }
    }
    if last {
      return Ok(None);
    }
    page += 1;
  }
}

/// Compare one chunk at a time, without buffering a second full-size file or sending cookies.
async fn same_bytes(api: &Api, url: &str, mut expected: &[u8]) -> Result<bool, &'static str> {
  let mut response = api.http.get(url).send().await.map_err(|_| UNAVAILABLE)?;
  if matches!(response.status(), reqwest::StatusCode::NOT_FOUND | reqwest::StatusCode::GONE) {
    return Ok(false);
  }
  if !response.status().is_success() {
    return Err(UNAVAILABLE);
  }
  if response.content_length().is_some_and(|size| size != expected.len() as u64) {
    return Ok(false);
  }
  while let Some(chunk) = response.chunk().await.map_err(|_| UNAVAILABLE)? {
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
