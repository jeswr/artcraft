//! The background copying: one pass over the library at a time, oldest item first, so that a
//! copy can point at the copies of the images it was made from.
//!
//! A pod that is down, full or shared puts the whole queue on hold; ArtCraft's servers are not
//! asked for files that have nowhere to go. A problem with one item only delays that item.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;
use std::time::{Duration, Instant};

use chrono::{DateTime, Datelike, Utc};
use log::{info, warn};
use reqwest::{Method, StatusCode};
use serde::de::DeserializeOwned;
use sha2::{Digest, Sha256};
use solid_pod::PodError;
use solid_pod::library::{Library, MAX_FILE, Made, NewFile, Removed, SaveBatch, Saved, Visibility};
use url::Url;

use super::shelf::shelf_item;
use super::state::{Connection, Copy, CopyState, MAX_ATTEMPTS, Reference};
use super::{Activity, Inner, Retry, State, Trouble, mapping, retry};
use crate::backend::Api;
use crate::backend::wire::{MediaFile, MediaFileResponse, Prompt, PromptResponse, UserMediaList};

const CHECK_EVERY: Duration = Duration::from_secs(60);
const RETRY_FIRST: Duration = Duration::from_secs(5);
const RETRY_MOST: Duration = Duration::from_secs(15 * 60);
/// How often to look again at a pod that is shared, or at first one that doesn't store anything.
const RECHECK: Duration = Duration::from_secs(5 * 60);
const RECHECK_MOST: Duration = Duration::from_secs(2 * 60 * 60);
const PAGE_SIZE: u32 = 100;
/// How far behind the last finished pass to look again, for items that were listed late.
const OVERLAP: chrono::Duration = chrono::Duration::hours(24);
const THUMBNAIL_WIDTH: u32 = 512;
const MAX_THUMBNAIL: usize = 5 * 1024 * 1024;
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(15 * 60);
/// After this many tries an item is copied without a prompt or thumbnail that can't be fetched.
const PATIENT_ATTEMPTS: u8 = 4;
/// After this many items in a row that ArtCraft's servers had trouble with, the rest wait as well.
const MANY_TROUBLES: u8 = 3;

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
  /// Its server has trouble, which says nothing about the item: it keeps all its tries.
  Later,
  /// The prompt endpoint failed for this item.
  Prompt,
  /// The folder itself can't be used. Nothing in it should cost a try.
  Folder(Trouble),
  /// A previous copy elsewhere may be unavailable or have different access rules.
  Blocked(Trouble),
  /// A single file was turned away while the pod answered.
  Refused(Trouble),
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
  /// Short rests. Longer waits for a file are recorded on the copy itself.
  resting: HashMap<String, Rest>,
  /// Until when a full pod is left alone.
  full_until: Option<Instant>,
  /// How long the next such wait is.
  block_for: Duration,
  /// Trouble in one month must not prevent a later or earlier month from being copied.
  folders: BTreeMap<YearMonth, Hold>,
  /// Months where the last item couldn't be stored.
  unlucky: HashSet<YearMonth>,
  /// Items the pod didn't take. They go last, so that they can't hold up the others.
  turned_away: HashSet<String>,
  /// Descriptions to read again for the open shelf. The copies are already saved.
  missing_cards: HashSet<Url>,
  /// How many items in a row ArtCraft's servers had trouble with.
  troubles: u8,
}

type YearMonth = (i32, u32);

struct Hold {
  trouble: Trouble,
  until: Instant,
  delay: Duration,
}

struct Rest {
  until: Instant,
  privacy: Option<Trouble>,
  /// How many rests in a row this is.
  count: u8,
}

/// Why a file didn't download.
enum Lost {
  Unreachable,
  /// The server had trouble, or the connection broke halfway.
  Trouble,
  Gone,
  TooLarge,
  Failed,
}

enum Record<'a> {
  File(&'a str),
  Prompt(&'a str),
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
    Self { inner, epoch, held: None, resting: HashMap::new(), full_until: None, block_for: RECHECK, folders: BTreeMap::new(), unlucky: HashSet::new(), turned_away: HashSet::new(), missing_cards: HashSet::new(), troubles: 0 }
  }

  /// Runs until the connection ends or the session does.
  pub async fn run(mut self) {
    let mut retry = RETRY_FIRST;
    loop {
      let result = self.pass().await;
      let trouble = match &result {
        Ok(()) if !self.missing_cards.is_empty() => Some(Trouble::Listing),
        Ok(()) => None,
        Err(Halt::Pod(trouble)) => Some(*trouble),
        Err(Halt::ArtCraft) => Some(Trouble::ArtCraft),
        Err(Halt::Over) => return,
      };
      if let Some(mut state) = self.inner.at(self.epoch) {
        if trouble == Some(Trouble::SignedOut) {
          state.session = None;
        }
        if trouble.is_none() || state.view.connected.as_ref().is_some_and(|connected| connected.trouble != trouble) {
          state.view.error = None;
        }
        if let Some(connected) = &mut state.view.connected {
          (connected.activity, connected.trouble) = (Activity::Idle, trouble);
        }
      }
      self.inner.ctx.request_repaint();
      let wait = match trouble {
        None | Some(Trouble::Month | Trouble::Listing) => {
          retry = RETRY_FIRST;
          CHECK_EVERY
        },
        Some(Trouble::SignedOut) => {
          info!("The pod session has ended");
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
    self.apply_retry(library.storage())?;
    let connection = self.connection()?;
    if self.finish_deletes(&library).await? {
      // That made room.
      self.full_until = None;
    }
    self.retry_cards(&library).await?;
    if connection.paused {
      return Ok(());
    }
    let visibility = library.visibility().await?;
    self.inner.update_connected(self.epoch, |pod| pod.server_rules_hidden = visibility == Visibility::ServerRulesHidden);
    match visibility {
      Visibility::Shared => return Err(Halt::Pod(Trouble::Shared)),
      Visibility::Unknown | Visibility::ServerRulesHidden if !connection.accept_unknown => return Err(Halt::Pod(Trouble::MaybeShared)),
      _ => {},
    }

    if self.full_until.is_some_and(|until| until > Instant::now()) {
      return Err(Halt::Pod(Trouble::Full));
    }
    let api = self.inner.api();
    let found = self.look(&api, &connection).await?;
    let total = found.waiting.len();
    let mut batch = SaveBatch::default();
    if total > 0 {
      let state = self.state()?;
      for copy in state.copies.of(library.storage()).filter(|copy| copy.belongs_to(state.username.as_deref())) {
        if matches!(copy.state, CopyState::Saved | CopyState::Failed | CopyState::Deleting) {
          batch.remember(&library, copy.saved.as_ref(), &copy.made);
        }
      }
    }
    self.troubles = 0;
    let mut missed_prompts = 0;
    for (done, file) in found.waiting.iter().enumerate() {
      self.inner.update_connected(self.epoch, |connected| (connected.activity, connected.trouble, connected.waiting) = (Activity::Copying { done, total }, None, total - done));
      if self.copy(&api, &library, &connection, file, &mut batch).await? {
        missed_prompts += 1;
      }
      // A sign-in that failed earlier no longer says what is going on.
      self.state()?.view.error = None;
      // The person can change their mind halfway through.
      let now = self.connection()?;
      if now.paused || now.start != connection.start {
        return Ok(());
      }
    }
    if total > 0 {
      info!("Checked {total} items for copying to the pod");
    }
    self.held = None;
    self.folders.retain(|_, hold| hold.until > Instant::now());
    let mut state = self.state()?;
    if missed_prompts == total && total >= usize::from(MANY_TROUBLES) {
      // Every prompt failed. Let the usual service outage retry handle this batch,
      // so a recovery wakes it at once. Keep each item's wait count for the fallback.
      for file in &found.waiting {
        if let Some(copy) = state.copies.get(&connection.storage, &file.token).filter(|copy| copy.state == CopyState::Failed).cloned() {
          state.copies.put(Copy { retry_after: None, ..copy });
        }
      }
      if let Some(connected) = &mut state.view.connected {
        connected.waiting = total;
      }
      return Err(Halt::ArtCraft);
    }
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
    let again = state.copies.of(&connection.storage).filter(|copy| copy.state == CopyState::Failed && copy.attempts < MAX_ATTEMPTS && copy.belongs_to(state.username.as_deref())).count();
    if let Some(connected) = &mut state.view.connected {
      connected.waiting = again;
      if let Some(trouble) = self.folder_trouble(connected.saved, again) {
        return Err(Halt::Pod(trouble));
      }
    }
    Ok(())
  }

  /// Clear waits at the start of the requested pass. Clearing them in the UI lets a
  /// late failure from the previous pass put the item straight back to sleep.
  fn apply_retry(&mut self, storage: &Url) -> Result<(), Halt> {
    let mut state = self.state()?;
    let Some(retry) = state.retry.take() else {
      return Ok(());
    };
    if matches!(retry, Retry::All) {
      let failed: Vec<_> = state.copies.of(storage).filter(|copy| copy.belongs_to(state.username.as_deref()) && matches!(copy.state, CopyState::Failed | CopyState::Deleting)).cloned().collect();
      for copy in failed {
        state.copies.put(Copy { attempts: 0, retry_after: None, ..copy });
      }
      state.refresh_view();
    }
    drop(state);
    self.resting.clear();
    self.folders.clear();
    self.unlucky.clear();
    self.full_until = None;
    Ok(())
  }

  /// A privacy warning takes precedence over a retry. A working library should stay readable
  /// even when a particular month turns writes away.
  fn folder_trouble(&self, saved: usize, waiting: usize) -> Option<Trouble> {
    if waiting == 0 {
      return None;
    }
    let blocked = self.resting.values().filter(|rest| rest.until > Instant::now()).filter_map(|rest| rest.privacy);
    let trouble = self.folders.values().map(|hold| hold.trouble).chain(blocked).min_by_key(|trouble| match trouble {
      Trouble::Shared => 0,
      Trouble::MaybeShared => 1,
      _ => 2,
    })?;
    Some(match trouble {
      Trouble::Refused | Trouble::Failing if saved > 0 => Trouble::Month,
      other => other,
    })
  }

  fn state(&self) -> Result<std::sync::MutexGuard<'_, State>, Halt> {
    self.inner.at(self.epoch).ok_or(Halt::Over)
  }

  fn connection(&self) -> Result<Connection, Halt> {
    self.state()?.connection().cloned().ok_or(Halt::Over)
  }

  fn is_resting(&self, copy: &Copy) -> bool {
    copy.retry_after.is_some_and(|until| until > Utc::now()) || self.resting.get(&copy.token).is_some_and(|rest| rest.until > Instant::now())
  }

  fn rest(&mut self, token: &str) {
    let count = self.resting.get(token).map_or(0, |rest| rest.count).saturating_add(1);
    let rest = retry::ordinary(count);
    self.resting.insert(token.to_owned(), Rest { until: Instant::now() + rest, count, privacy: None });
  }

  /// Returns whether anything went.
  async fn finish_deletes(&mut self, library: &Library) -> Result<bool, Halt> {
    let mut any = false;
    let owner = self.state()?.username.clone().ok_or(Halt::Over)?;
    let pending = |copy: &&Copy| copy.owner.as_ref() == Some(&owner) && copy.state == CopyState::Deleting;
    let deletes: Vec<_> = self.state()?.copies.of(library.storage()).filter(pending).filter(|copy| !(copy.attempts > 0 && self.is_resting(copy))).map(|copy| copy.token.clone()).collect();
    let inner = self.inner.clone();
    for token in deletes {
      // A file that is being used goes later, or not at all when what it is used for needs it.
      let Ok(_unused) = inner.uploading.try_lock() else {
        break;
      };
      let Some(mut copy) = self.state()?.copies.get(library.storage(), &token).filter(pending).cloned() else {
        continue;
      };
      let mut remaining = copy.made.clone();
      let result = library.delete_recorded(&mut remaining, &|made| self.inner.lock().copies.note_made(&copy, made)).await;
      if remaining != copy.made {
        self.state()?.removed = true;
      }
      copy.made = remaining;
      match result {
        Ok(Removed::KeptThumbnail) => {
          any = true;
          copy.state = CopyState::KeptThumbnail;
          copy.retry_after = None;
        },
        Ok(removed) => {
          if removed == Removed::All {
            any = true;
          } else {
            info!("Left an item in the pod that another app or computer described");
          }
          (copy.state, copy.made, copy.retry_after) = (CopyState::Deleted, Made::default(), None);
        },
        Err(PodError::Offline) if library.ping().await.is_err() => return Err(Halt::Pod(Trouble::Offline)),
        Err(PodError::SignedOut) => return Err(Halt::Pod(Trouble::SignedOut)),
        Err(err) => {
          warn!("Couldn't delete an item from the pod: {err}");
          copy.attempts = copy.attempts.saturating_add(1);
          copy.retry_after = next_retry(copy.attempts);
        },
      }
      let mut state = self.inner.lock();
      state.copies.put(copy);
      state.refresh_view();
    }
    Ok(any)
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
    // What was just uploaded from the pod may be listed; wait until it is noted what it is.
    drop(self.inner.uploading.lock().await);
    let retries: Vec<String> = {
      let state = self.state()?;
      let settled = |token: &str| state.copies.get(&connection.storage, token).is_some_and(|copy| !copy.belongs_to(Some(&username)) || copy.state != CopyState::Failed || copy.attempts >= MAX_ATTEMPTS || self.is_resting(copy));
      found.retain(|file| !file.token.is_empty() && !settled(&file.token));
      state.copies.of(&connection.storage).filter(|copy| copy.belongs_to(Some(&username)) && !settled(&copy.token) && !found.iter().any(|file| file.token == copy.token)).map(|copy| copy.token.clone()).collect()
    };
    let complete = pages == 1 || found.is_empty();
    for token in retries {
      match fetch::<MediaFileResponse>(api, Record::File(&token)).await {
        Ok(Some(response)) if response.media_file.token == token => found.push(response.media_file),
        // Deleted somewhere else before it was copied.
        Ok(None) => self.state()?.copies.deleted(&connection.storage, &token, Some(&username)),
        Err(Miss::Later) => {
          // A previous upload or deletion may have settled this file during the request.
          let mut state = self.state()?;
          if let Some(mut copy) = state.copies.get(&connection.storage, &token).filter(|copy| copy.state == CopyState::Failed && copy.belongs_to(Some(&username))).cloned() {
            defer_media(&mut copy);
            state.copies.put(copy);
          }
        },
        Err(Miss::Halt(halt)) => return Err(halt),
        _ => warn!("An item to copy couldn't be looked up"),
      }
    }
    found.sort_by(|a, b| (&a.created_at, &a.token).cmp(&(&b.created_at, &b.token)));
    found.dedup_by(|a, b| a.token == b.token);
    found.sort_by_key(|file| self.turned_away.contains(&file.token));
    Ok(Found { waiting: found, newest, complete })
  }

  /// Records what became of the item. Returns whether it is waiting for a prompt.
  async fn copy(&mut self, api: &Api, library: &Library, connection: &Connection, file: &MediaFile, batch: &mut SaveBatch) -> Result<bool, Halt> {
    let (storage, token) = (&connection.storage, &file.token);
    let mut copy = match self.state()?.copies.get(storage, token) {
      Some(known) if known.state != CopyState::Failed => return Ok(false),
      Some(known) => known.clone(),
      None => Copy::new(storage, token, CopyState::Failed),
    };
    copy.owner = Some(self.inner.at(self.epoch).ok_or(Halt::Over)?.username.clone().unwrap_or_default());
    copy.retry_after = None;
    let created = mapping::created_at(file).unwrap_or_else(Utc::now);
    let month = (created.year(), created.month());
    if let Some(hold) = self.folders.get(&month).filter(|hold| hold.until > Instant::now()) {
      // Even items we didn't download need a record before the listing's cutoff moves on.
      self.resting.insert(token.to_owned(), Rest { until: hold.until, count: 0, privacy: None });
      let mut state = self.state()?;
      if state.copies.get(storage, token).is_none() {
        state.copies.put(copy);
      }
      return Ok(false);
    }
    let result = if !mapping::is_media(file) {
      Err(Miss::Skip)
    } else if let Err(err) = library.check_private(created, connection.accept_unknown).await {
      // Nothing should be downloaded for a folder we cannot use. Check whether the problem
      // reaches the library root before putting other months on hold too.
      Err(match err {
        PodError::SignedOut | PodError::Full => Miss::Halt(err.into()),
        PodError::Shared => Miss::Folder(Trouble::Shared),
        PodError::MaybeShared => Miss::Folder(Trouble::MaybeShared),
        _ => {
          library.ping().await?;
          Miss::Folder(Trouble::Month)
        },
      })
    } else {
      self.try_copy(api, library, connection, file, &mut copy, batch).await
    };
    if let Err(Miss::Halt(Halt::Pod(Trouble::Full))) = result {
      self.full_until = Some(Instant::now() + self.block_for);
      self.block_for = (self.block_for * 2).min(RECHECK_MOST);
    }
    if !matches!(result, Err(Miss::Later)) {
      self.troubles = 0;
    }
    let missed_prompt = matches!(result, Err(Miss::Prompt));
    let halt = match result {
      Ok(saved) => {
        self.block_for = RECHECK;
        self.unlucky.remove(&month);
        self.folders.remove(&month);
        self.turned_away.remove(token);
        self.resting.remove(token);
        (copy.state, copy.saved) = (CopyState::Saved, Some(saved));
        None
      },
      Err(Miss::Skip) => {
        copy.state = CopyState::Skipped;
        None
      },
      Err(Miss::Failed) => {
        copy.attempts += 1;
        self.rest(token);
        None
      },
      Err(Miss::Prompt) => {
        copy.prompt_waits = copy.prompt_waits.saturating_add(1);
        copy.retry_after = next_retry(copy.prompt_waits);
        self.resting.remove(token);
        None
      },
      Err(Miss::Later) => {
        defer_media(&mut copy);
        self.resting.remove(token);
        self.troubles += 1;
        (self.troubles >= MANY_TROUBLES).then_some(Halt::ArtCraft)
      },
      Err(Miss::Folder(trouble)) => {
        self.hold(month, trouble, token);
        None
      },
      Err(Miss::Blocked(trouble)) => {
        // The requested month passed preflight. A match in another month must
        // never put the requested month on hold. Recheck it for the next item.
        self.resting.insert(token.to_owned(), Rest { until: Instant::now() + RECHECK, count: 0, privacy: Some(trouble) });
        None
      },
      Err(Miss::Refused(trouble)) => {
        self.turned_away.insert(token.to_owned());
        copy.attempts += 1;
        self.rest(token);
        // One refusal can be about the file. Two in the same month can be about the folder.
        if !self.unlucky.insert(month) {
          self.hold(month, trouble, token);
        }
        None
      },
      Err(Miss::Halt(halt)) => Some(halt),
    };
    let arrived = copy.saved.as_ref().filter(|_| copy.state == CopyState::Saved).map(|saved| saved.description.clone());
    let arrived = {
      let mut state = self.inner.lock();
      // What happened in the pod is a fact, also when another account took over meanwhile.
      if halt.is_none() || copy.attempts > 0 || copy.waits > 0 || copy.prompt_waits > 0 || state.copies.get(storage, token).is_some() {
        state.copies.finish(copy);
      }
      if state.epoch == self.epoch {
        state.refresh_view();
      }
      state.arrived.as_ref().and(arrived)
    };
    if let Some(description) = arrived {
      self.show(library, description).await;
    }
    self.inner.ctx.request_repaint();
    halt.map_or(Ok(missed_prompt), Err)
  }

  fn hold(&mut self, month: YearMonth, trouble: Trouble, token: &str) {
    let delay = self.folders.get(&month).map_or(RECHECK, |hold| (hold.delay * 2).min(RECHECK_MOST));
    let until = Instant::now() + delay;
    self.folders.insert(month, Hold { trouble, until, delay });
    self.resting.insert(token.to_owned(), Rest { until, count: 0, privacy: None });
  }

  /// A new pass, including "Try again", can recover a card without another upload.
  /// Check the journal first: a copy may have been deleted or still have a twin.
  async fn retry_cards(&mut self, library: &Library) -> Result<(), Halt> {
    if self.missing_cards.is_empty() {
      return Ok(());
    }
    let mut missing = std::mem::take(&mut self.missing_cards);
    let retry: Vec<_> = {
      let state = self.state()?;
      if state.arrived.is_none() {
        return Ok(());
      }
      state.copies.of(library.storage())
        .filter(|copy| copy.state == CopyState::Saved && copy.belongs_to(state.username.as_deref()))
        .filter_map(|copy| missing.take(&copy.saved.as_ref()?.description))
        .collect()
    };
    for description in retry {
      if self.state()?.arrived.is_none() {
        break;
      }
      self.show(library, description).await;
    }
    Ok(())
  }

  /// Hands a copied item to whoever is looking at the pod.
  async fn show(&mut self, library: &Library, description: Url) {
    let item = library.read(&description).await.map(|description| shelf_item(&description));
    let Some(mut state) = self.inner.at(self.epoch) else {
      return;
    };
    if let Some(arrived) = &mut state.arrived {
      match item {
        Ok(item) => {
          self.missing_cards.remove(&description);
          arrived.push(item);
        },
        Err(_) => {
          self.missing_cards.insert(description);
        },
      }
    }
  }

  async fn try_copy(&mut self, api: &Api, library: &Library, connection: &Connection, file: &MediaFile, copy: &mut Copy, batch: &mut SaveBatch) -> Result<Saved, Miss> {
    let new = match self.held.take().filter(|(token, _)| *token == file.token) {
      Some((_, new)) => new,
      None => self.download_item(api, connection, file, copy).await?,
    };
    // A lost reply can leave several tokens for one reference. Look it up by
    // content, even if it was renamed or the artist started over on another device.
    let reference = if file.origin_category == "upload" {
      let owner = copy.owner.clone().ok_or(Halt::Over)?;
      let bytes = new.bytes.clone();
      let digest = tokio::task::spawn_blocking(move || Sha256::digest(bytes).into()).await.map_err(|_| Miss::Failed)?;
      let source = Reference { storage: copy.storage.clone(), owner, digest };
      self.state()?.copies.reference(&source).cloned()
    } else {
      None
    };
    let matched = match reference {
      Some(at) => library.matching_copy(&at, &new, connection.accept_unknown).await,
      None => Ok(None),
    };
    let result = match matched {
      Ok(None) => {
        let item = copy.clone();
        let record = |made: &Made| self.inner.lock().copies.note_made(&item, made);
        library.save_next(batch, &new, connection.accept_unknown, &mut copy.made, &record).await
      },
      Ok(Some(saved)) => Ok(saved),
      Err(err) => Err(err),
    };
    match result {
      Ok(saved) => Ok(saved),
      Err(PodError::Unsupported | PodError::TooLarge) => Err(Miss::Skip),
      Err(err @ (PodError::SignedOut | PodError::Full)) => {
        self.held = Some((file.token.clone(), new));
        Err(Miss::Halt(err.into()))
      },
      Err(PodError::Shared) => Err(Miss::Blocked(Trouble::Shared)),
      Err(PodError::MaybeShared) => Err(Miss::Blocked(Trouble::MaybeShared)),
      Err(PodError::PreviousUnavailable) => Err(Miss::Blocked(Trouble::Month)),
      Err(PodError::WriteRefused) => Err(Miss::Refused(Trouble::Month)),
      Err(PodError::Forbidden) => Err(Miss::Refused(Trouble::Refused)),
      Err(PodError::Offline) => match library.ping().await {
        Ok(()) => Err(Miss::Refused(Trouble::Failing)),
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

  async fn download_item(&self, api: &Api, connection: &Connection, file: &MediaFile, copy: &mut Copy) -> Result<NewFile, Miss> {
    let patient = copy.attempts < PATIENT_ATTEMPTS;
    let prompt = match &file.maybe_prompt_token {
      Some(token) => match fetch::<PromptResponse>(api, Record::Prompt(token)).await {
        Ok(Some(response)) if response.success => {
          copy.prompt_waits = 0;
          Some(response.prompt)
        },
        Ok(None) => None,
        Err(Miss::Halt(halt)) => return Err(Miss::Halt(halt)),
        Err(Miss::Later) if copy.prompt_waits < PATIENT_ATTEMPTS => return Err(Miss::Prompt),
        Err(Miss::Later) => None,
        _ if patient => return Err(Miss::Failed),
        _ => None,
      },
      None => None,
    };
    // Before the item itself, which can be a hundred times larger. In the end the item goes without.
    let waited = copy.waits >= PATIENT_ATTEMPTS;
    let thumbnail = match file.pod_thumbnail(THUMBNAIL_WIDTH) {
      Some(url) => match self.download(&url, MAX_THUMBNAIL).await {
        Ok(bytes) => Some(bytes),
        Err(Lost::Unreachable) => match self.whose_fault(api).await {
          Miss::Later if waited => None,
          miss => return Err(miss),
        },
        Err(Lost::Trouble) if !waited => return Err(Miss::Later),
        Err(Lost::Failed) if patient => return Err(Miss::Failed),
        Err(_) => None,
      },
      None => None,
    };
    let bytes = match self.download(&file.media_links.cdn_url, MAX_FILE).await {
      Ok(bytes) => bytes,
      Err(Lost::Unreachable) => return Err(self.whose_fault(api).await),
      Err(Lost::Trouble) => return Err(Miss::Later),
      Err(Lost::Failed | Lost::Gone) => return Err(Miss::Failed),
      Err(Lost::TooLarge) => return Err(Miss::Skip),
    };
    let details = mapping::details(file, prompt.as_ref(), self.sources(connection, prompt.as_ref()));
    Ok(NewFile { bytes: bytes.into(), declared_extension: extension(&file.media_links.cdn_url), thumbnail: thumbnail.map(Into::into), details })
  }

  /// When a file's server can't be reached: the item waits if ArtCraft itself still answers.
  async fn whose_fault(&self, api: &Api) -> Miss {
    let username = self.inner.lock().username.clone().unwrap_or_default();
    match list_page(api, &username, 0).await {
      Ok(_) => Miss::Later,
      Err(halt) => Miss::Halt(halt),
    }
  }

  /// The pod copies of the images a prompt used.
  fn sources(&self, connection: &Connection, prompt: Option<&Prompt>) -> Vec<String> {
    let state = self.inner.lock();
    let copies = prompt.map(mapping::reference_tokens).unwrap_or_default();
    copies.iter().filter_map(|token| state.copies.get(&connection.storage, token)).filter(|copy| copy.state == CopyState::Saved).filter_map(|copy| copy.saved.as_ref()).map(|saved| format!("{}#it", saved.description)).collect()
  }

  /// Downloads a file from ArtCraft, refusing one larger than `limit`.
  async fn download(&self, url: &str, limit: usize) -> Result<Vec<u8>, Lost> {
    let failed = |err: reqwest::Error| {
      let lost = match err.status() {
        Some(StatusCode::NOT_FOUND | StatusCode::GONE) => Lost::Gone,
        Some(status) if status.is_server_error() || status == StatusCode::TOO_MANY_REQUESTS => Lost::Trouble,
        Some(_) => Lost::Failed,
        None if err.is_connect() => Lost::Unreachable,
        // A download that is too slow would be just as slow, and as large, next time.
        None if err.is_builder() || err.is_timeout() => Lost::Failed,
        None => Lost::Trouble,
      };
      warn!("Downloading an item for the pod failed: {}", err.without_url());
      lost
    };
    let mut response = self.inner.http.get(url).timeout(DOWNLOAD_TIMEOUT).send().await.and_then(|response| response.error_for_status()).map_err(failed)?;
    if response.content_length().is_some_and(|length| length > limit as u64) {
      return Err(Lost::TooLarge);
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(failed)? {
      if bytes.len() + chunk.len() > limit {
        return Err(Lost::TooLarge);
      }
      bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
  }
}

fn defer_media(copy: &mut Copy) {
  copy.waits = copy.waits.saturating_add(1);
  copy.retry_after = next_retry(copy.waits);
}

fn next_retry(failures: u8) -> Option<DateTime<Utc>> {
  chrono::Duration::from_std(retry::media(failures)).ok().and_then(|wait| Utc::now().checked_add_signed(wait))
}

pub(super) async fn list_page(api: &Api, username: &str, page: u32) -> Result<UserMediaList, Halt> {
  let list = api.get_json::<UserMediaList>(&format!("/v1/media_files/list/user/{username}?include_user_uploads=true&page_size={PAGE_SIZE}&page_index={page}")).await;
  list.map_err(|_| Halt::ArtCraft)
}

/// Something from ArtCraft, or `None` when it isn't there. The library listing just worked,
/// so a server error looking up one old file can wait while new items are copied.
async fn fetch<T: DeserializeOwned>(api: &Api, record: Record<'_>) -> Result<Option<T>, Miss> {
  let path = match record {
    Record::File(token) => format!("/v1/media_files/file/{token}"),
    Record::Prompt(token) => format!("/v1/prompts/{token}"),
  };
  let (status, body) = api.request_text(Method::GET, &path, None).await.map_err(|_| Miss::Halt(Halt::ArtCraft))?;
  match status {
    StatusCode::NOT_FOUND | StatusCode::GONE => Ok(None),
    status if status.is_server_error() => Err(Miss::Later),
    StatusCode::UNAUTHORIZED | StatusCode::TOO_MANY_REQUESTS => Err(Miss::Halt(Halt::ArtCraft)),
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
