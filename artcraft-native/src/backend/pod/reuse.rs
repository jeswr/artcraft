//! Using what is in the pod in new creations. ArtCraft makes things from files it has, so a pod
//! item is found in its library, or else uploaded, when the person picks it.

use solid_pod::PodError;
use solid_pod::asset::{Description, Kind};
use solid_pod::library::{Made, Saved};
use url::Url;

use super::shelf::{PodFiles, SCHEME, trouble_text, write_temp};
use super::state::{Copy, CopyState};
use crate::backend::{Api, UploadedMedia};
use crate::prompt_box::refs::RefKind;

impl PodFiles {
  /// Makes the pod item at `address` (its token in the feed) something ArtCraft can use. The error
  /// is fit to show.
  pub(in crate::backend) async fn bring(&self, api: &Api, address: &str, kind: RefKind) -> Result<UploadedMedia, String> {
    let url = address.strip_prefix(SCHEME).and_then(|url| Url::parse(url).ok()).ok_or("it isn't in your pod")?;
    let epoch = self.inner().lock().epoch;
    if let Some(token) = self.artcraft_token(&url) {
      // It can have been deleted on another computer.
      if let Ok(media) = api.find_upload(&token).await {
        return Ok(media);
      }
    }
    let library = self.inner().library(epoch).await.map_err(|halt| trouble_text(&halt))?;
    let description = library.read(&url).await.map_err(|err| plain(&err))?;
    if ref_kind(description.kind) != Some(kind) {
      return Err(format!("it isn't {}", if kind == RefKind::Video { "a video".to_owned() } else { format!("an {}", noun(kind)) }));
    }
    let bytes = library.open_file(&description.file.url).await.map_err(|err| plain(&err))?;
    // Any app can write to a pod, so what a file is comes from its bytes.
    let found = solid_pod::identify(&bytes, None).filter(|found| ref_kind(found.kind) == Some(kind)).ok_or("it isn't what your pod says it is")?;
    if kind == RefKind::Video && found.extension != ".mp4" {
      return Err("ArtCraft only takes MP4 videos".to_owned());
    }
    let extension = found.extension;
    let file = tokio::task::spawn_blocking(move || write_temp(&bytes, extension)).await.ok().and_then(Result::ok).ok_or("it couldn't be stored on this computer")?;
    let token = api.upload_reference(kind, &file).await?;
    self.note_upload(epoch, &description, &token);
    Ok(api.describe_upload(token).await)
  }

  /// The ArtCraft item that a pod item is the copy of, or was uploaded as.
  fn artcraft_token(&self, description: &Url) -> Option<String> {
    let state = self.inner().lock();
    let storage = &state.connection()?.storage;
    let is_this = |copy: &&Copy| copy.state == CopyState::Saved && copy.belongs_to(state.username.as_deref()) && copy.saved.as_ref().is_some_and(|saved| saved.description == *description);
    let token = state.copies.of(storage).find(is_this).map(|copy| copy.token.clone());
    token
  }

  /// Remembers that an upload is in the pod already, so that it isn't copied back there and what
  /// is made from it can name it. This app didn't make the pod's file for it, so never deletes it.
  fn note_upload(&self, epoch: u64, description: &Description, token: &str) {
    let Some(mut state) = self.inner().at(epoch) else {
      return;
    };
    let Some(storage) = state.connection().map(|connection| connection.storage.clone()) else {
      return;
    };
    if state.copies.get(&storage, token).is_none() {
      let saved = Saved { description: description.url.clone(), file: description.file.url.clone(), thumbnail: description.thumbnail.as_ref().map(|thumbnail| thumbnail.url.clone()) };
      let copy = Copy { owner: state.username.clone(), saved: Some(saved), made: Made::default(), ..Copy::new(&storage, token, CopyState::Saved) };
      state.copies.put(copy);
      state.refresh_view();
    }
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
