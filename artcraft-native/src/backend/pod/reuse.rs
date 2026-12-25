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
use crate::backend::{Api, UploadedMedia};
use crate::prompt_box::refs::RefKind;

/// Copying waits for an upload, so one that never ends must not hold it up for good.
const UPLOAD_TIMEOUT: Duration = Duration::from_secs(15 * 60);

impl PodFiles {
  /// Makes the pod item at `address` (its token in the feed) something ArtCraft can use. The error
  /// is fit to show.
  pub(in crate::backend) async fn bring(&self, api: &Api, address: &str, kind: RefKind) -> Result<UploadedMedia, String> {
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
    for token in tokens {
      // It can have been deleted on another computer.
      if let Some(media) = api.find_upload(&token).await.map_err(|_| "ArtCraft didn't answer. Try again in a moment")? {
        return Ok(media);
      }
    }
    let library = self.inner().library(epoch).await.map_err(|halt| trouble_text(&halt))?;
    let description = library.read(&url).await.map_err(|err| plain(&err))?;
    if ref_kind(description.kind) != Some(kind) {
      return Err(format!("it isn't {}, so add it from My pod yourself", if kind == RefKind::Video { "a video".to_owned() } else { format!("an {}", noun(kind)) }));
    }
    let bytes = library.open_file(&description.file.url).await.map_err(|err| plain(&err))?;
    // Any app can write to a pod, so what a file is comes from its bytes.
    let found = solid_pod::identify(&bytes, None).filter(|found| ref_kind(found.kind) == Some(kind)).ok_or("it isn't what your pod says it is")?;
    if kind == RefKind::Video && found.extension != ".mp4" {
      return Err("ArtCraft only takes MP4 videos".to_owned());
    }
    let (owner, form) = tokio::task::spawn_blocking(move || {
      let form = reference(&owner, kind, bytes, found.extension);
      (owner, form)
    })
    .await
    .map_err(|_| "the file couldn't be prepared")?;
    if self.epoch() != epoch {
      return Err("your pod changed".to_owned());
    }
    let route = match kind {
      RefKind::Image => "image",
      RefKind::Video => "new_video",
      RefKind::Audio => "audio",
    };
    let token = tokio::time::timeout(UPLOAD_TIMEOUT, api.post_upload(route, form)).await.map_err(|_| "it took too long")??;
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
    state.copies.finish(Copy { owner, saved: Some(saved), made: Made::default(), ..Copy::new(storage, token, CopyState::Saved) });
    state.refresh_view();
  }
}

/// An interrupted POST may already have stored the file. Retry with the same idempotency key
/// even on another computer. Neither the filename nor the key contains a pod address.
fn reference(owner: &str, kind: RefKind, bytes: Vec<u8>, extension: &str) -> Form {
  let mut hash = Sha256::new();
  hash.update(b"ArtCraft reference\0");
  hash.update((owner.len() as u64).to_be_bytes());
  hash.update(owner.as_bytes());
  hash.update(&bytes);
  let mut key = [0; 16];
  key.copy_from_slice(&hash.finalize()[..16]);
  let id = uuid::Builder::from_custom_bytes(key).into_uuid();
  let form = Form::new().text("uuid_idempotency_token", id.to_string()).part("file", Part::bytes(bytes).file_name(format!("reference{extension}")));
  match kind {
    RefKind::Image => form.text("is_intermediate_system_file", "true"),
    RefKind::Video => form,
    RefKind::Audio => form.text("maybe_visibility", "private"),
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
