//! Looking through the pod: what is in its library, whichever app saved it there.
//!
//! The rest of the app knows pod items as [`FeedItem`]s whose token and addresses start with
//! [`SCHEME`]; [`PodFiles`] opens those with the pod's session.

use std::collections::HashMap;
use std::io::Write;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};

use futures::StreamExt;
use log::warn;
use solid_pod::PodError;
use solid_pod::asset::{Description, Kind};
use solid_pod::library::Library;
use tempfile::TempPath;
use url::Url;

use super::sync::Halt;
use super::{Inner, Pod, Trouble, mapping};
use crate::backend::wire::{ContextImage, Prompt};
use crate::feed::types::{FeedItem, MediaKind};

pub(super) const SCHEME: &str = "pod:";
const READS_AT_ONCE: usize = 6;
/// How many items to hand over at a time while a month is loading.
const CHUNK: usize = 24;
/// How many fetched videos stay on this computer; each can be 100 MB.
const LOCAL_FILES: usize = 3;
const LOCAL_PREFIX: &str = "artcraft-pod-";
/// Fetched files older than this were left by a crash.
const LEFT_BEHIND: Duration = Duration::from_secs(24 * 60 * 60);
/// How long until a pod file that couldn't be opened is asked for again.
pub const RETRY_AFTER: Duration = Duration::from_secs(20);

/// Whether an address is a file in the pod, which only [`PodFiles`] can open.
pub fn is_pod(address: &str) -> bool {
  address.starts_with(SCHEME)
}

/// Some of the pod's items, with how each was made.
pub type ShelfItems = Vec<(FeedItem, Option<Prompt>)>;

/// Opens files in the connected pod. Cheap to clone.
#[derive(Clone)]
pub struct PodFiles(Arc<Inner>);

/// Why a pod file didn't open. Fit to show: it names no address.
#[derive(Debug)]
pub struct ReadError {
  pub message: &'static str,
  /// Whether asking again later can help.
  pub retry: bool,
}

impl ReadError {
  fn new(message: &'static str, retry: bool) -> Self {
    Self { message, retry }
  }
}

/// A pod file's copy on this computer, for players that can't sign in to a pod.
#[derive(Clone, Debug, Default, PartialEq)]
pub enum LocalFile {
  #[default]
  Loading,
  Ready(PathBuf),
  Failed,
}

/// The files fetched for playing; removed when the pod is disconnected or the app closes.
#[derive(Default)]
pub(super) struct LocalFiles(HashMap<String, Fetched>);

enum Fetched {
  Coming,
  /// Deleted from disk when dropped.
  Here {
    path: TempPath,
    since: Instant,
  },
  /// When to ask again, if that can help.
  Failed(Option<Instant>),
}

impl LocalFiles {
  /// Makes room by dropping the videos opened longest ago.
  fn make_room(&mut self) {
    let mut here: Vec<(Instant, String)> = self.0.iter().filter_map(|(address, fetched)| if let Fetched::Here { since, .. } = fetched { Some((*since, address.clone())) } else { None }).collect();
    here.sort();
    let extra = (here.len() + 1).saturating_sub(LOCAL_FILES);
    for (_, address) in here.into_iter().take(extra) {
      self.0.remove(&address);
    }
  }
}

impl PodFiles {
  /// Identifies this connection, including a disconnect and sign-in at the same address.
  pub(crate) fn epoch(&self) -> u64 {
    self.0.lock().epoch
  }

  /// The bytes at a `pod:` address.
  pub async fn read(&self, address: &str) -> Result<Vec<u8>, ReadError> {
    let url = address.strip_prefix(SCHEME).and_then(|url| Url::parse(url).ok()).ok_or(ReadError::new("not a pod file", false))?;
    let library = self.library().await.map_err(|halt| ReadError::new(trouble_text(&halt), true))?;
    library.open_file(&url).await.map_err(|err| match err {
      PodError::TooLarge => ReadError::new("The file is too large to open here.", false),
      PodError::NotFound => ReadError::new("The file isn't in your pod any more.", false),
      err => ReadError { message: trouble_text(&err.clone().into()), retry: matches!(err, PodError::Offline | PodError::SignedOut) },
    })
  }

  /// The same, with the extension (no dot) that belongs to the bytes. Any app can write to a pod,
  /// so a file that isn't what the library holds is refused: it could be a program.
  pub async fn read_media(&self, address: &str) -> Result<(Vec<u8>, &'static str), String> {
    let bytes = self.read(address).await.map_err(|err| err.message)?;
    // Some 3D formats can't be told without their name; the bytes still have to be of that kind.
    let named = address.rsplit_once('.').map(|(_, extension)| extension);
    let extension = solid_pod::identify(&bytes, named).ok_or("it isn't a picture, video, sound or 3D model")?.extension;
    Ok((bytes, extension.trim_start_matches('.')))
  }

  pub(super) fn inner(&self) -> &Inner {
    &self.0
  }

  /// The pod's library, as long as the same pod is connected.
  async fn library(&self) -> Result<Library, Halt> {
    self.0.library(self.epoch()).await
  }

  /// The video at a `pod:` address as a file on this computer, fetching it the first time.
  pub fn local(&self, rt: &tokio::runtime::Handle, address: &str) -> LocalFile {
    let mut state = self.0.lock();
    match state.local.0.get(address) {
      Some(Fetched::Coming) => return LocalFile::Loading,
      Some(Fetched::Here { path, .. }) => return LocalFile::Ready(path.to_path_buf()),
      Some(Fetched::Failed(again)) if again.is_none_or(|again| again > Instant::now()) => return LocalFile::Failed,
      _ => {},
    }
    let epoch = state.epoch;
    state.local.make_room();
    state.local.0.insert(address.to_owned(), Fetched::Coming);
    drop(state);
    let (files, address) = (self.clone(), address.to_owned());
    rt.spawn(async move {
      let mut again = None;
      let stored = match files.read(&address).await {
        // The computer opens this file by its extension, so that has to come from the bytes.
        Ok(bytes) => match solid_pod::identify(&bytes, None).filter(|found| found.kind == Kind::Video) {
          Some(found) => tokio::task::spawn_blocking(move || write_temp(&bytes, found.extension)).await.ok().and_then(Result::ok),
          None => None,
        },
        Err(err) => {
          again = err.retry.then(|| Instant::now() + RETRY_AFTER);
          None
        },
      };
      if let Some(slot) = files.0.at(epoch).as_mut().and_then(|state| state.local.0.get_mut(&address)) {
        *slot = stored.map_or(Fetched::Failed(again), |path| Fetched::Here { path, since: Instant::now() });
      }
      files.0.ctx.request_repaint();
      if again.is_some() {
        files.0.ctx.request_repaint_after(RETRY_AFTER);
      }
    });
    LocalFile::Loading
  }
}

fn write_temp(bytes: &[u8], suffix: &str) -> std::io::Result<TempPath> {
  let mut file = tempfile::Builder::new().prefix(LOCAL_PREFIX).suffix(suffix).tempfile()?;
  file.write_all(bytes)?;
  Ok(file.into_temp_path())
}

/// Removes files that a crash left behind.
pub(super) fn clean_up() {
  let Ok(entries) = std::fs::read_dir(std::env::temp_dir()) else {
    return;
  };
  for entry in entries.flatten().filter(|entry| entry.file_name().to_string_lossy().starts_with(LOCAL_PREFIX)) {
    let age = entry.metadata().and_then(|data| data.modified()).ok().and_then(|at| SystemTime::now().duration_since(at).ok());
    if age.is_some_and(|age| age > LEFT_BEHIND) {
      let _ = std::fs::remove_file(entry.path());
    }
  }
}

impl Pod {
  pub fn files(&self) -> PodFiles {
    PodFiles(self.inner.clone())
  }
}

impl PodFiles {
  /// Reads the `page`th newest month, handing items over as they come in. Returns whether there
  /// are older months, or what to tell the person.
  pub async fn month(&self, page: usize, mut on_items: impl FnMut(ShelfItems)) -> Result<bool, String> {
    self.read_month(page, &mut on_items).await.map_err(|halt| trouble_text(&halt).to_owned())
  }

  async fn read_month(&self, page: usize, on_items: &mut impl FnMut(ShelfItems)) -> Result<bool, Halt> {
    let library = self.library().await?;
    let months = match library.months().await {
      // Nothing has been saved yet.
      Err(PodError::NotFound) => return Ok(false),
      months => months?,
    };
    let Some(month) = months.get(page) else {
      return Ok(false);
    };
    let urls = library.items(month).await?;
    let read = |url: Url| {
      let library: Library = library.clone();
      async move { library.read(&url).await }
    };
    let mut descriptions = futures::stream::iter(urls).map(read).buffer_unordered(READS_AT_ONCE);
    let mut chunk = ShelfItems::new();
    while let Some(description) = descriptions.next().await {
      match description {
        Ok(description) => chunk.push(shelf_item(&description)),
        Err(err @ (PodError::Offline | PodError::SignedOut)) => return Err(err.into()),
        // Any app can write here, so one odd item must not hide the others.
        Err(err) => warn!("Skipped a pod item that can't be read: {err}"),
      }
      if chunk.len() >= CHUNK {
        on_items(std::mem::take(&mut chunk));
      }
    }
    if !chunk.is_empty() {
      on_items(chunk);
    }
    Ok(page + 1 < months.len())
  }
}

pub(super) fn trouble_text(halt: &Halt) -> &'static str {
  match halt {
    Halt::Pod(Trouble::SignedOut) => "Sign in to your pod again to see what's in it.",
    Halt::Pod(Trouble::Refused) => "Your pod won't let ArtCraft read its library.",
    _ => "Your pod can't be reached right now.",
  }
}

/// A pod item as the feed shows it.
pub(super) fn shelf_item(description: &Description) -> (FeedItem, Option<Prompt>) {
  let kind = match description.kind {
    Kind::Image => MediaKind::Image,
    Kind::Video => MediaKind::Video,
    Kind::Audio => MediaKind::Audio,
    Kind::Model3d => MediaKind::Model,
  };
  let address = |url: &Url| format!("{SCHEME}{url}");
  let token = address(&description.url);
  let details = &description.details;
  let thumbnail = description.thumbnail.as_ref().map(|thumbnail| &thumbnail.url).or((kind == MediaKind::Image).then_some(&description.file.url));
  let model = details.generation.as_ref().and_then(|generation| generation.model.as_ref()).and_then(|model| mapping::short_text(model.identifier.as_deref().or(model.name.as_deref())));
  let prompt = details.generation.as_ref().map(|generation| {
    let setting = |name: &str| generation.settings.iter().find(|(key, _)| key == name).and_then(|(_, value)| mapping::short_text(Some(value)));
    Prompt { token: token.clone(), maybe_positive_prompt: mapping::prompt_text(generation.prompt.as_deref()), maybe_negative_prompt: setting("negative_prompt"), maybe_model_type: model.clone(), maybe_aspect_ratio: setting("aspect_ratio"), maybe_resolution: setting("resolution"), maybe_duration_seconds: setting("duration_seconds").and_then(|value| value.parse().ok()), maybe_generate_audio: setting("generate_audio").and_then(|value| value.parse().ok()), maybe_batch_count: setting("batch_count").and_then(|value| value.parse().ok()), ..Default::default() }
  });
  let mut prompt = prompt.filter(|prompt| prompt.maybe_positive_prompt.is_some());
  if let (Some(prompt), Some(generation)) = (&mut prompt, &details.generation) {
    // Named by their address in the pod; `reuse` makes them something ArtCraft can use.
    let sources = generation.sources.iter().filter_map(|source| Url::parse(source).ok()).map(|mut source| {
      source.set_fragment(None);
      ContextImage { media_token: address(&source), ..Default::default() }
    });
    prompt.maybe_context_images = Some(sources.collect::<Vec<_>>()).filter(|sources| !sources.is_empty());
  }
  let item = FeedItem { kind, title: mapping::short_text(details.name.as_deref()), thumbnail: thumbnail.map(address), full_url: address(&description.file.url), created_at: details.created.map_or(0, |created| created.timestamp()), created_subsec_millis: details.created.map_or(0, |created| created.timestamp_subsec_millis()), model_id: model, prompt_token: prompt.is_some().then(|| token.clone()), batch_token: None, duration_secs: details.duration.as_deref().and_then(seconds), animated: None, token };
  (item, prompt)
}

/// The seconds in an ISO 8601 duration without days, such as `PT1M5.5S`.
fn seconds(duration: &str) -> Option<f32> {
  let mut rest = duration.strip_prefix("PT")?;
  let mut total = 0.0;
  while let Some(end) = rest.find(|c: char| c.is_ascii_alphabetic()) {
    let value: f32 = rest[..end].parse().ok()?;
    total += value
      * match &rest[end..=end] {
        "H" => 3600.0,
        "M" => 60.0,
        "S" => 1.0,
        _ => return None,
      };
    rest = &rest[end + 1..];
  }
  (rest.is_empty() && total.is_finite()).then_some(total)
}

#[cfg(test)]
mod tests {
  use super::*;
  use chrono::{TimeZone, Utc};
  use solid_pod::asset::{Details, FileLink, Generation, Model};

  fn description(kind: Kind) -> Description {
    let url = |end: &str| Url::parse(&format!("https://pod.example/creative-assets/2026/12/abc{end}")).unwrap();
    let generation = Generation { prompt: Some("waves".into()), model: Some(Model { name: Some("Seedance".into()), identifier: Some("seedance_2p0".into()), provider: None }), settings: vec![("aspect_ratio".into(), "square".into()), ("duration_seconds".into(), "5".into())], sources: vec!["https://pod.example/creative-assets/2026/12/def#it".into()] };
    Description { url: url(""), kind, file: FileLink { url: url(".mp4"), mime: None }, thumbnail: Some(FileLink { url: url("-thumb.jpg"), mime: None }), details: Details { name: Some("Waves".into()), created: Utc.timestamp_opt(1_700_000_000, 0).single(), duration: Some("PT5.5S".into()), generation: Some(generation) } }
  }

  #[test]
  fn a_pod_item_shows_like_any_other() {
    let (item, prompt) = shelf_item(&description(Kind::Video));
    assert_eq!((item.title.as_deref(), item.created_at, item.duration_secs, item.model_id.as_deref()), (Some("Waves"), 1_700_000_000, Some(5.5), Some("seedance_2p0")));
    assert!([&item.token, &item.full_url, item.thumbnail.as_ref().unwrap()].iter().all(|address| is_pod(address)), "only the pod's session opens these");
    let prompt = prompt.unwrap();
    assert_eq!((item.prompt_token.as_deref(), prompt.maybe_aspect_ratio.as_deref(), prompt.maybe_duration_seconds), (Some(prompt.token.as_str()), Some("square"), Some(5)));
  }

  #[test]
  fn what_an_item_was_made_from_can_be_opened_too() {
    let (_, prompt) = shelf_item(&description(Kind::Image));
    let sources: Vec<String> = prompt.unwrap().maybe_context_images.unwrap().into_iter().map(|image| image.media_token).collect();
    assert_eq!(sources, ["pod:https://pod.example/creative-assets/2026/12/def"], "as the feed names it");
  }

  #[test]
  fn an_item_with_no_known_history_still_shows() {
    let mut plain = description(Kind::Image);
    (plain.details, plain.thumbnail) = (Details::default(), None);
    let (item, prompt) = shelf_item(&plain);
    assert!(prompt.is_none() && item.prompt_token.is_none());
    assert_eq!(item.thumbnail.as_ref(), Some(&item.full_url));
  }

  #[test]
  fn durations_read_as_seconds() {
    assert_eq!((seconds("PT1H1M1.5S"), seconds("PT5S")), (Some(3661.5), Some(5.0)));
    assert_eq!((seconds("P1D"), seconds("PTxS"), seconds("5"), seconds("PT5")), (None, None, None, None));
  }
}
