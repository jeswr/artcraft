//! The background copying: one pass over the library at a time, oldest item first, so that a
//! copy can point at the copies of the images it was made from.
//!
//! A pod that is down, full or shared puts the whole queue on hold; ArtCraft's servers are not
//! asked for files that have nowhere to go. A problem with one item only delays that item.

use std::sync::Arc;
use std::time::Duration;

use chrono::{DateTime, Utc};
use log::{info, warn};
use solid_pod::PodError;
use solid_pod::library::{Library, MAX_FILE, NewFile, Saved, Visibility, Wrote};
use url::Url;

use super::state::{Connection, Copy, CopyState, MAX_ATTEMPTS};
use super::{Activity, Inner, Trouble, mapping};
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
/// After this many tries an item is copied without a prompt or thumbnail that can't be fetched.
const PATIENT_ATTEMPTS: u8 = 3;

/// Why a pass ended early.
#[derive(Debug, PartialEq)]
pub(super) enum Halt {
  Pod(Trouble),
  /// ArtCraft couldn't be reached; the rest of the app already says so.
  ArtCraft,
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

impl Inner {
  /// Runs until the connection ends or the session does.
  pub(super) async fn sync(self: Arc<Self>) {
    let mut retry = RETRY_FIRST;
    loop {
      let result = self.pass().await;
      let trouble = match &result {
        Err(Halt::Pod(trouble)) => Some(*trouble),
        _ => None,
      };
      self.update_connected(|connected| (connected.activity, connected.trouble) = (Activity::Idle, trouble));
      let wait = match result {
        Ok(()) => {
          retry = RETRY_FIRST;
          CHECK_EVERY
        },
        Err(Halt::Pod(Trouble::SignedOut)) => {
          info!("The pod session has ended");
          self.lock().session = None;
          return;
        },
        Err(Halt::Pod(Trouble::Offline) | Halt::ArtCraft) => {
          let wait = retry;
          retry = (retry * 2).min(RETRY_MOST);
          wait
        },
        Err(Halt::Pod(_)) => RECHECK,
      };
      let _ = tokio::time::timeout(wait, self.wake.notified()).await;
    }
  }

  async fn pass(&self) -> Result<(), Halt> {
    let library = self.library().await?;
    let connection = self.connection().ok_or(Halt::Pod(Trouble::SignedOut))?;
    self.finish_deletes(&library).await?;
    if connection.paused {
      return Ok(());
    }
    match library.visibility().await? {
      Visibility::Shared => return Err(Halt::Pod(Trouble::Shared)),
      Visibility::Unknown if !connection.accept_unknown => return Err(Halt::Pod(Trouble::MaybeShared)),
      _ => {},
    }

    let api = self.api();
    let (waiting, newest) = self.waiting(&api, &connection).await?;
    let total = waiting.len();
    for (done, file) in waiting.iter().enumerate() {
      self.update_connected(|connected| (connected.activity, connected.trouble) = (Activity::Copying { done, total }, None));
      self.copy(&api, &library, &connection, file).await?;
      // The person can change their mind, or delete something, halfway through.
      match self.connection() {
        Some(now) if now.paused || now.start != connection.start => return Ok(()),
        Some(_) => {},
        None => return Err(Halt::Pod(Trouble::SignedOut)),
      }
    }
    if total > 0 {
      info!("Copied new items to the pod ({total} looked at)");
    }
    // Everything listed in this pass has an entry of its own now, even if it failed.
    self.lock().update_connection(|now| {
      if now.start == connection.start {
        now.done_until = newest.or(now.done_until);
      }
    });
    Ok(())
  }

  fn connection(&self) -> Option<Connection> {
    self.lock().connection().cloned()
  }

  /// The pod's library, opened once per run.
  pub(super) async fn library(&self) -> Result<Library, Halt> {
    let (session, library, storage) = {
      let state = self.lock();
      (state.session.clone(), state.library.clone(), state.connection().map(|connection| connection.storage.clone()))
    };
    let library = match library {
      Some(library) => library,
      None => {
        self.update_connected(|connected| connected.activity = Activity::Opening);
        let library = Library::open(&session.ok_or(Halt::Pod(Trouble::SignedOut))?, storage.as_ref()).await?;
        if storage.as_ref() != Some(library.storage()) {
          // The account's storage moved: its copies can't be found by the old addresses.
          return Err(Halt::Pod(Trouble::Refused));
        }
        let mut state = self.lock();
        state.library = Some(library.clone());
        state.refresh_view();
        library
      },
    };
    // Cheap when the library is already listed.
    if !std::mem::replace(&mut self.lock().announced, true) {
      if let Err(err) = library.announce().await {
        warn!("Couldn't list the library for other pod apps: {err}");
      }
    }
    Ok(library)
  }

  async fn finish_deletes(&self, library: &Library) -> Result<(), Halt> {
    let deletes: Vec<Copy> = self.lock().copies.of(library.storage()).filter(|copy| copy.state == CopyState::Deleting && copy.attempts < MAX_ATTEMPTS).cloned().collect();
    for mut copy in deletes {
      let Some(saved) = copy.saved.clone() else {
        continue;
      };
      match library.delete(&saved, copy.wrote).await {
        Ok(()) => (copy.state, copy.wrote) = (CopyState::Deleted, Wrote::default()),
        Err(PodError::Offline) if library.ping().await.is_err() => return Err(Halt::Pod(Trouble::Offline)),
        Err(PodError::SignedOut) => return Err(Halt::Pod(Trouble::SignedOut)),
        Err(err) => {
          warn!("Couldn't delete an item from the pod: {err}");
          copy.attempts += 1;
        },
      }
      self.lock().copies.put(copy);
    }
    Ok(())
  }

  /// When the newest item in the library was made, so that only later ones are copied. `None`
  /// (copy everything) for an empty library.
  pub(super) async fn newest_item(&self, username: &str) -> Option<DateTime<Utc>> {
    match list_page(&self.api(), username, 0).await {
      Ok(list) => list.results.iter().filter_map(mapping::created_at).max(),
      Err(_) => Some(Utc::now()),
    }
  }

  /// The items to copy now, oldest first, and when the newest item in the library was made.
  async fn waiting(&self, api: &Api, connection: &Connection) -> Result<(Vec<MediaFile>, Option<DateTime<Utc>>), Halt> {
    let username = self.lock().username.clone().ok_or(Halt::ArtCraft)?;
    let floor = connection.done_until.map(|done| done - OVERLAP).max(connection.start);
    let mut found: Vec<MediaFile> = Vec::new();
    let mut newest = None;
    for page in 0.. {
      let list = list_page(api, &username, page).await?;
      newest = newest.max(list.results.iter().filter_map(mapping::created_at).max());
      let reached_floor = floor.is_some_and(|floor| list.results.iter().filter_map(mapping::created_at).any(|created| created <= floor));
      let last = list.results.is_empty() || reached_floor || page + 1 >= list.pagination.map_or(0, |p| p.total_page_count);
      found.extend(list.results.into_iter().filter(|file| connection.start.is_none_or(|start| mapping::created_at(file).is_some_and(|created| created > start))));
      if last {
        break;
      }
    }
    let retries: Vec<String> = {
      let state = self.lock();
      let settled = |token: &str| state.copies.get(&connection.storage, token).is_some_and(|copy| copy.state != CopyState::Failed || copy.attempts >= MAX_ATTEMPTS);
      found.retain(|file| !file.token.is_empty() && !settled(&file.token));
      state.copies.of(&connection.storage).filter(|copy| !settled(&copy.token) && !found.iter().any(|file| file.token == copy.token)).map(|copy| copy.token.clone()).collect()
    };
    for token in retries {
      match api.get_json::<MediaFileResponse>(&format!("/v1/media_files/file/{token}")).await {
        Ok(response) if response.media_file.token == token => found.push(response.media_file),
        _ => self.record(&connection.storage, &token, CopyState::Failed, None, Wrote::default()),
      }
    }
    found.sort_by(|a, b| (&a.created_at, &a.token).cmp(&(&b.created_at, &b.token)));
    found.dedup_by(|a, b| a.token == b.token);
    Ok((found, newest))
  }

  /// Copies one item and records what became of it.
  async fn copy(&self, api: &Api, library: &Library, connection: &Connection, file: &MediaFile) -> Result<(), Halt> {
    let (mut wrote, attempts) = {
      let state = self.lock();
      let known = state.copies.get(&connection.storage, &file.token);
      if known.is_some_and(|copy| copy.state != CopyState::Failed) {
        return Ok(());
      }
      known.map(|copy| (copy.wrote, copy.attempts)).unwrap_or_default()
    };
    let result = self.try_copy(api, library, connection, file, attempts, &mut wrote).await;
    let (state, saved) = match result {
      Ok(saved) => (CopyState::Saved, Some(saved)),
      Err(Miss::Skip) => (CopyState::Skipped, None),
      Err(Miss::Failed) => (CopyState::Failed, None),
      Err(Miss::Halt(halt)) => {
        // Not the item's fault, but what it already left in the pod has to be remembered.
        if wrote != Wrote::default() {
          self.lock().copies.put(Copy { storage: connection.storage.clone(), token: file.token.clone(), state: CopyState::Failed, saved: None, wrote, attempts });
        }
        return Err(halt);
      },
    };
    self.record(&connection.storage, &file.token, state, saved, wrote);
    Ok(())
  }

  fn record(&self, storage: &Url, token: &str, new: CopyState, saved: Option<Saved>, wrote: Wrote) {
    let mut state = self.lock();
    let old = state.copies.get(storage, token).cloned();
    let attempts = old.as_ref().map_or(0, |old| old.attempts) + u8::from(new == CopyState::Failed);
    let deleted_meanwhile = old.is_some_and(|old| matches!(old.state, CopyState::Deleting | CopyState::Deleted));
    state.copies.put(Copy { storage: storage.clone(), token: token.to_owned(), state: new, saved, wrote, attempts });
    if deleted_meanwhile {
      state.copies.deleted(storage, token);
      self.wake.notify_one();
    }
    state.refresh_view();
    drop(state);
    self.ctx.request_repaint();
  }

  async fn try_copy(&self, api: &Api, library: &Library, connection: &Connection, file: &MediaFile, attempts: u8, wrote: &mut Wrote) -> Result<Saved, Miss> {
    if !mapping::is_media(file) {
      return Err(Miss::Skip);
    }
    let patient = attempts < PATIENT_ATTEMPTS;
    let prompt = match &file.maybe_prompt_token {
      Some(token) => match api.get_json::<PromptResponse>(&format!("/v1/prompts/{token}")).await {
        Ok(response) if response.success => Some(response.prompt),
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
    let new = NewFile { bytes: bytes.into(), declared_extension: extension(&file.media_links.cdn_url), thumbnail: thumbnail.map(Into::into), details: mapping::details(file, prompt.as_ref(), self.sources(connection, prompt.as_ref())) };
    match library.save(&new, connection.accept_unknown, wrote).await {
      Ok(saved) => Ok(saved),
      Err(PodError::Unsupported | PodError::TooLarge) => Err(Miss::Skip),
      Err(err @ (PodError::SignedOut | PodError::Forbidden | PodError::Full | PodError::Shared | PodError::MaybeShared)) => Err(Miss::Halt(err.into())),
      // One failing upload to a pod that answers is about the item, not the pod.
      Err(PodError::Offline) => match library.ping().await {
        Ok(()) => Err(Miss::Failed),
        Err(err) => Err(Miss::Halt(err.into())),
      },
      Err(err) => {
        warn!("Couldn't copy an item to the pod: {err}");
        Err(Miss::Failed)
      },
    }
  }

  /// The pod copies of the images a prompt used.
  fn sources(&self, connection: &Connection, prompt: Option<&Prompt>) -> Vec<String> {
    let state = self.lock();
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
    let mut response = self.http.get(url).timeout(DOWNLOAD_TIMEOUT).send().await.and_then(|response| response.error_for_status()).map_err(failed)?;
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

/// The extension in a download address.
fn extension(url: &str) -> Option<String> {
  let url = Url::parse(url).ok()?;
  let (_, extension) = url.path_segments()?.next_back()?.rsplit_once('.')?;
  Some(extension.to_owned())
}
