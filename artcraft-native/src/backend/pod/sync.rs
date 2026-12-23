//! The background copying: one pass over the library at a time, oldest item first, so that a
//! copy can point at the copies of the images it was made from.
//!
//! A pod that is down, full or shared puts the whole queue on hold; ArtCraft's servers are not
//! asked for files that have nowhere to go. A problem with one item only delays that item.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use log::{info, warn};
use reqwest::{Method, StatusCode};
use serde::de::DeserializeOwned;
use solid_pod::PodError;
use solid_pod::library::{Library, MAX_FILE, Made, NewFile, Removed, Saved, Visibility};
use url::Url;

use super::state::{Connection, Copy, CopyState, MAX_ATTEMPTS};
use super::{Activity, Inner, State, Trouble, mapping};
use crate::backend::Api;
use crate::backend::wire::{MediaFile, MediaFileResponse, Prompt, PromptResponse, UserMediaList};

const CHECK_EVERY: Duration = Duration::from_secs(60);
const RETRY_FIRST: Duration = Duration::from_secs(5);
const RETRY_MOST: Duration = Duration::from_secs(15 * 60);
/// How often to look again at a pod that is full, shared or refusing.
const RECHECK: Duration = Duration::from_secs(5 * 60);
const PAGE_SIZE: u32 = 100;
/// How far behind the last finished pass to look again, for items that were listed late.
const OVERLAP: chrono::Duration = chrono::Duration::hours(24);
const THUMBNAIL_WIDTH: u32 = 512;
const MAX_THUMBNAIL: usize = 5 * 1024 * 1024;
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(15 * 60);
/// How long an item that failed rests before the next try; four times longer each time.
const REST_FIRST: Duration = Duration::from_secs(60);
const REST_MOST: Duration = Duration::from_secs(60 * 60);
/// After this many tries an item is copied without a prompt or thumbnail that can't be fetched.
const PATIENT_ATTEMPTS: u8 = 3;

/// Why a pass ended early.
#[derive(Debug, PartialEq)]
pub(super) enum Halt {
  Pod(Trouble),
  ArtCraft,
  /// Another account or pod took over.
  Over,
}

/// Why one item wasn't copied.
enum Miss {
  /// Never will be.
  Skip,
  Failed,
  Halt(Halt),
}

impl From<PodError> for Halt {
  fn from(err: PodError) -> Self {
    Halt::Pod(match err {
      PodError::SignedOut => Trouble::SignedOut,
      PodError::Forbidden | PodError::NoStorage => Trouble::Refused,
      PodError::Full => Trouble::Full,
      PodError::Shared => Trouble::Shared,
      PodError::MaybeShared => Trouble::MaybeShared,
      _ => Trouble::Offline,
    })
  }
}

impl From<Halt> for Miss {
  fn from(halt: Halt) -> Self {
    Miss::Halt(halt)
  }
}

impl Inner {
  /// The pod's library, opened once per connection. Waits for a stored session to be picked up.
  pub(super) async fn library(&self, epoch: u64) -> Result<Library, Halt> {
    let (session, library, storage) = loop {
      let resumed = self.resumed.notified();
      {
        let state = self.at(epoch).ok_or(Halt::Over)?;
        if !state.resuming {
          break (state.session.clone(), state.library.clone(), state.connection().map(|connection| connection.storage.clone()));
        }
      }
      resumed.await;
    };
    let library = match library {
      Some(library) => library,
      None => {
        self.update_connected(epoch, |connected| connected.activity = Activity::Opening);
        let library = Library::open(&session.ok_or(Halt::Pod(Trouble::SignedOut))?, storage.as_ref()).await?;
        if storage.as_ref() != Some(library.storage()) {
          // The account's storage moved: its copies can't be found by the old addresses.
          return Err(Halt::Pod(Trouble::Refused));
        }
        let mut state = self.at(epoch).ok_or(Halt::Over)?;
        state.library = Some(library.clone());
        state.refresh_view();
        library
      },
    };
    // Cheap when the library is already listed.
    let announced = std::mem::replace(&mut self.at(epoch).ok_or(Halt::Over)?.announced, true);
    if !announced {
      if let Err(err) = library.announce().await {
        warn!("Couldn't list the library for other pod apps: {err}");
      }
    }
    Ok(library)
  }

  /// When the newest item in the library was made, so that only later ones are copied. `None`
  /// (copy everything) for an empty library.
  pub(super) async fn newest_item(&self, username: &str) -> Option<DateTime<Utc>> {
    match list_page(&self.api(), username, 0).await {
      Ok(list) => list.results.iter().filter_map(mapping::created_at).max(),
      Err(_) => Some(Utc::now()),
    }
  }
}

/// Copies one account's items to one pod.
pub(super) struct Worker {
  inner: Arc<Inner>,
  epoch: u64,
  /// The item a pod turned away, so that it isn't downloaded again for the next try.
  held: Option<(String, NewFile)>,
  /// When items that failed are tried again. A restart or "Try again" tries them at once.
  resting: HashMap<String, Instant>,
  /// The presses of "Try again" that `resting` takes into account.
  asked: u64,
}

/// What a look at ArtCraft's library found.
struct Found {
  /// The items to copy now, oldest first.
  waiting: Vec<MediaFile>,
  /// When the newest item was made.
  newest: Option<DateTime<Utc>>,
  /// Whether nothing can have been missed. A deletion while the pages are read moves the items
  /// after it, so a look at several pages only counts when it finds nothing new.
  complete: bool,
}

impl Worker {
  pub fn new(inner: Arc<Inner>, epoch: u64) -> Self {
    Self { inner, epoch, held: None, resting: HashMap::new(), asked: 0 }
  }

  /// Runs until the connection ends or the session does.
  pub async fn run(mut self) {
    let mut retry = RETRY_FIRST;
    loop {
      let result = self.pass().await;
      let trouble = match &result {
        Ok(()) => None,
        Err(Halt::Pod(trouble)) => Some(*trouble),
        Err(Halt::ArtCraft) => Some(Trouble::ArtCraft),
        Err(Halt::Over) => return,
      };
      self.inner.update_connected(self.epoch, |connected| (connected.activity, connected.trouble) = (Activity::Idle, trouble));
      let wait = match trouble {
        None => {
          retry = RETRY_FIRST;
          CHECK_EVERY
        },
        Some(Trouble::SignedOut) => {
          info!("The pod session has ended");
          if let Some(mut state) = self.inner.at(self.epoch) {
            state.session = None;
          }
          return;
        },
        Some(Trouble::Offline | Trouble::ArtCraft) => {
          let wait = retry;
          retry = (retry * 2).min(RETRY_MOST);
          wait
        },
        Some(_) => RECHECK,
      };
      let _ = tokio::time::timeout(wait, self.inner.wake.notified()).await;
    }
  }

  async fn pass(&mut self) -> Result<(), Halt> {
    let library = self.inner.library(self.epoch).await?;
    let asked = self.state()?.asked;
    if std::mem::replace(&mut self.asked, asked) != asked {
      self.resting.clear();
    }
    let connection = self.connection()?;
    self.finish_deletes(&library).await?;
    if connection.paused {
      return Ok(());
    }
    match library.visibility().await? {
      Visibility::Shared => return Err(Halt::Pod(Trouble::Shared)),
      Visibility::Unknown if !connection.accept_unknown => return Err(Halt::Pod(Trouble::MaybeShared)),
      _ => {},
    }

    let api = self.inner.api();
    let found = self.look(&api, &connection).await?;
    let total = found.waiting.len();
    for (done, file) in found.waiting.iter().enumerate() {
      self.inner.update_connected(self.epoch, |connected| (connected.activity, connected.trouble, connected.waiting) = (Activity::Copying { done, total }, None, total - done));
      self.copy(&api, &library, &connection, file).await?;
      // The person can change their mind halfway through.
      let now = self.connection()?;
      if now.paused || now.start != connection.start {
        return Ok(());
      }
    }
    if total > 0 {
      info!("Copied new items to the pod ({total} looked at)");
    }
    self.held = None;
    let mut state = self.state()?;
    if found.complete {
      // Everything listed has an entry of its own now, even if it failed.
      state.update_connection(|now| {
        if now.start == connection.start {
          now.done_until = found.newest.or(now.done_until);
        }
      });
    } else {
      self.inner.wake.notify_one();
    }
    let again = state.copies.of(&connection.storage).filter(|copy| copy.state == CopyState::Failed && copy.attempts < MAX_ATTEMPTS).count();
    if let Some(connected) = &mut state.view.connected {
      connected.waiting = again;
    }
    Ok(())
  }

  fn state(&self) -> Result<std::sync::MutexGuard<'_, State>, Halt> {
    self.inner.at(self.epoch).ok_or(Halt::Over)
  }

  fn connection(&self) -> Result<Connection, Halt> {
    self.state()?.connection().cloned().ok_or(Halt::Over)
  }

  fn is_resting(&self, copy: &Copy) -> bool {
    self.resting.get(&copy.token).is_some_and(|until| *until > Instant::now())
  }

  fn rest(&mut self, token: &str, attempts: u8) {
    let rest = REST_FIRST.saturating_mul(4u32.saturating_pow(u32::from(attempts.saturating_sub(1)))).min(REST_MOST);
    self.resting.insert(token.to_owned(), Instant::now() + rest);
  }

  async fn finish_deletes(&mut self, library: &Library) -> Result<(), Halt> {
    let deletes: Vec<Copy> = self.state()?.copies.of(library.storage()).filter(|copy| copy.state == CopyState::Deleting && !self.is_resting(copy)).cloned().collect();
    for mut copy in deletes {
      match library.delete(&copy.made).await {
        Ok(removed) => {
          if removed == Removed::Kept {
            info!("Left an item in the pod that another app or computer described");
          }
          (copy.state, copy.made) = (CopyState::Deleted, Made::default());
        },
        Err(PodError::Offline) if library.ping().await.is_err() => return Err(Halt::Pod(Trouble::Offline)),
        Err(PodError::SignedOut) => return Err(Halt::Pod(Trouble::SignedOut)),
        Err(err) => {
          warn!("Couldn't delete an item from the pod: {err}");
          copy.attempts = copy.attempts.saturating_add(1);
          self.rest(&copy.token, copy.attempts);
        },
      }
      let mut state = self.inner.lock();
      state.copies.put(copy);
      state.refresh_view();
    }
    Ok(())
  }

  async fn look(&self, api: &Api, connection: &Connection) -> Result<Found, Halt> {
    let username = self.state()?.username.clone().ok_or(Halt::Over)?;
    let floor = connection.done_until.map(|done| done - OVERLAP).max(connection.start);
    let mut found: Vec<MediaFile> = Vec::new();
    let (mut newest, mut pages) = (None, 0);
    for page in 0.. {
      let list = list_page(api, &username, page).await?;
      pages = page + 1;
      newest = newest.max(list.results.iter().filter_map(mapping::created_at).max());
      let reached_floor = floor.is_some_and(|floor| list.results.iter().filter_map(mapping::created_at).any(|created| created <= floor));
      let last = list.results.is_empty() || reached_floor || pages >= list.pagination.map_or(0, |p| p.total_page_count);
      found.extend(list.results.into_iter().filter(|file| connection.start.is_none_or(|start| mapping::created_at(file).is_some_and(|created| created > start))));
      if last {
        break;
      }
    }
    let retries: Vec<String> = {
      let state = self.state()?;
      let settled = |token: &str| state.copies.get(&connection.storage, token).is_some_and(|copy| copy.state != CopyState::Failed || copy.attempts >= MAX_ATTEMPTS || self.is_resting(copy));
      found.retain(|file| !file.token.is_empty() && !settled(&file.token));
      state.copies.of(&connection.storage).filter(|copy| !settled(&copy.token) && !found.iter().any(|file| file.token == copy.token)).map(|copy| copy.token.clone()).collect()
    };
    let complete = pages == 1 || found.is_empty();
    for token in retries {
      match fetch::<MediaFileResponse>(api, &format!("/v1/media_files/file/{token}")).await {
        Ok(Some(response)) if response.media_file.token == token => found.push(response.media_file),
        // Deleted somewhere else before it was copied.
        Ok(None) => self.inner.lock().copies.deleted(&connection.storage, &token),
        Err(Miss::Halt(halt)) => return Err(halt),
        _ => warn!("An item to copy couldn't be looked up"),
      }
    }
    found.sort_by(|a, b| (&a.created_at, &a.token).cmp(&(&b.created_at, &b.token)));
    found.dedup_by(|a, b| a.token == b.token);
    Ok(Found { waiting: found, newest, complete })
  }

  /// Copies one item and records what became of it.
  async fn copy(&mut self, api: &Api, library: &Library, connection: &Connection, file: &MediaFile) -> Result<(), Halt> {
    let (storage, token) = (&connection.storage, &file.token);
    let mut copy = match self.state()?.copies.get(storage, token) {
      Some(known) if known.state != CopyState::Failed => return Ok(()),
      Some(known) => known.clone(),
      None => Copy::new(storage, token, CopyState::Failed),
    };
    let result = self.try_copy(api, library, connection, file, &mut copy).await;
    let halt = match result {
      Ok(saved) => {
        (copy.state, copy.saved) = (CopyState::Saved, Some(saved));
        None
      },
      Err(Miss::Skip) => {
        copy.state = CopyState::Skipped;
        None
      },
      Err(Miss::Failed) => {
        copy.attempts += 1;
        self.rest(token, copy.attempts);
        None
      },
      // Not the item's fault, so it doesn't count as a try.
      Err(Miss::Halt(halt)) => Some(halt),
    };
    let mut state = self.inner.lock();
    // What happened in the pod is a fact, also when another account took over meanwhile.
    if halt.is_none() || state.copies.get(storage, token).is_some() {
      state.copies.finish(copy);
    }
    if state.epoch == self.epoch {
      state.refresh_view();
    }
    drop(state);
    self.inner.ctx.request_repaint();
    halt.map_or(Ok(()), Err)
  }

  async fn try_copy(&mut self, api: &Api, library: &Library, connection: &Connection, file: &MediaFile, copy: &mut Copy) -> Result<Saved, Miss> {
    if !mapping::is_media(file) {
      return Err(Miss::Skip);
    }
    // Asked first, so that nothing is downloaded that has nowhere to go.
    library.check_private(mapping::created_at(file).unwrap_or_else(Utc::now), connection.accept_unknown).await.map_err(Halt::from)?;
    let new = match self.held.take().filter(|(token, _)| *token == file.token) {
      Some((_, new)) => new,
      None => self.download_item(api, connection, file, copy.attempts).await?,
    };
    let record = |made: &Made| self.inner.lock().copies.note_made(&connection.storage, &file.token, made);
    let result = library.save(&new, connection.accept_unknown, &mut copy.made, &record).await;
    match result {
      Ok(saved) => Ok(saved),
      Err(PodError::Unsupported | PodError::TooLarge) => Err(Miss::Skip),
      Err(err @ (PodError::SignedOut | PodError::Forbidden | PodError::Full | PodError::Shared | PodError::MaybeShared)) => {
        self.held = Some((file.token.clone(), new));
        Err(Miss::Halt(err.into()))
      },
      // One failing upload to a pod that answers is about the item, not the pod.
      Err(PodError::Offline) => match library.ping().await {
        Ok(()) => Err(Miss::Failed),
        Err(err) => {
          self.held = Some((file.token.clone(), new));
          Err(Miss::Halt(err.into()))
        },
      },
      Err(err) => {
        warn!("Couldn't copy an item to the pod: {err}");
        Err(Miss::Failed)
      },
    }
  }

  async fn download_item(&self, api: &Api, connection: &Connection, file: &MediaFile, attempts: u8) -> Result<NewFile, Miss> {
    let patient = attempts < PATIENT_ATTEMPTS;
    let prompt = match &file.maybe_prompt_token {
      Some(token) => match fetch::<PromptResponse>(api, &format!("/v1/prompts/{token}")).await {
        Ok(Some(response)) if response.success => Some(response.prompt),
        Ok(None) => None,
        Err(Miss::Halt(halt)) => return Err(Miss::Halt(halt)),
        _ if patient => return Err(Miss::Failed),
        _ => None,
      },
      None => None,
    };
    let bytes = self.download(&file.media_links.cdn_url, MAX_FILE).await?;
    let thumbnail = match file.pod_thumbnail(THUMBNAIL_WIDTH) {
      Some(url) => match self.download(&url, MAX_THUMBNAIL).await {
        Ok(bytes) => Some(bytes),
        Err(Miss::Failed) if patient => return Err(Miss::Failed),
        Err(Miss::Halt(halt)) => return Err(Miss::Halt(halt)),
        Err(_) => None,
      },
      None => None,
    };
    let details = mapping::details(file, prompt.as_ref(), self.sources(connection, prompt.as_ref()));
    Ok(NewFile { bytes: bytes.into(), declared_extension: extension(&file.media_links.cdn_url), thumbnail: thumbnail.map(Into::into), details })
  }

  /// The pod copies of the images a prompt used.
  fn sources(&self, connection: &Connection, prompt: Option<&Prompt>) -> Vec<String> {
    let state = self.inner.lock();
    let copies = prompt.map(mapping::reference_tokens).unwrap_or_default();
    copies.iter().filter_map(|token| state.copies.get(&connection.storage, token)).filter(|copy| copy.state == CopyState::Saved).filter_map(|copy| copy.saved.as_ref()).map(|saved| format!("{}#it", saved.description)).collect()
  }

  /// Downloads a file from ArtCraft, refusing one larger than `limit`.
  async fn download(&self, url: &str, limit: usize) -> Result<Vec<u8>, Miss> {
    let failed = |err: reqwest::Error| {
      let unreachable = err.is_connect();
      warn!("Downloading an item for the pod failed: {}", err.without_url());
      if unreachable { Miss::Halt(Halt::ArtCraft) } else { Miss::Failed }
    };
    let mut response = self.inner.http.get(url).timeout(DOWNLOAD_TIMEOUT).send().await.and_then(|response| response.error_for_status()).map_err(failed)?;
    if response.content_length().is_some_and(|length| length > limit as u64) {
      return Err(Miss::Skip);
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(failed)? {
      if bytes.len() + chunk.len() > limit {
        return Err(Miss::Skip);
      }
      bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
  }
}

async fn list_page(api: &Api, username: &str, page: u32) -> Result<UserMediaList, Halt> {
  let list = api.get_json::<UserMediaList>(&format!("/v1/media_files/list/user/{username}?include_user_uploads=true&page_size={PAGE_SIZE}&page_index={page}")).await;
  list.map_err(|_| Halt::ArtCraft)
}

/// Something from ArtCraft, or `None` when it isn't there. An answer that says nothing about the
/// item itself holds up the whole queue.
async fn fetch<T: DeserializeOwned>(api: &Api, path: &str) -> Result<Option<T>, Miss> {
  let (status, body) = api.request_text(Method::GET, path, None).await.map_err(|_| Miss::Halt(Halt::ArtCraft))?;
  match status {
    StatusCode::NOT_FOUND | StatusCode::GONE => Ok(None),
    StatusCode::UNAUTHORIZED | StatusCode::TOO_MANY_REQUESTS | StatusCode::BAD_GATEWAY | StatusCode::SERVICE_UNAVAILABLE | StatusCode::GATEWAY_TIMEOUT => Err(Miss::Halt(Halt::ArtCraft)),
    status if status.is_success() => serde_json::from_str(&body).map(Some).map_err(|_| Miss::Failed),
    _ => Err(Miss::Failed),
  }
}

/// The extension in a download address.
fn extension(url: &str) -> Option<String> {
  let url = Url::parse(url).ok()?;
  let (_, extension) = url.path_segments()?.next_back()?.rsplit_once('.')?;
  Some(extension.to_owned())
}
