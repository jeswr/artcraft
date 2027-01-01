//! Keeps a copy of the person's creations in their own Solid pod.
//!
//! ArtCraft's library stays as it is. Once a pod is connected, everything new is copied there, and
//! the library made before that on request. [`Pod`] is what the UI talks to: it starts things and
//! reads a [`PodView`]; the work happens in one background task per connection (`sync`).

mod keychain;
mod mapping;
mod retry;
mod reuse;
pub mod shelf;
mod state;
mod sync;

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, RwLock};

use artcraft_client::utils::api_host::ApiHost;
use log::{info, warn};
use solid_pod::PodError;
use solid_pod::auth::{App, Keep, Session, sign_in};
use solid_pod::library::Library;
use tokio::runtime::Handle;
use tokio::sync::Notify;
use tokio::task::AbortHandle;

use super::Api;
use super::session::Credentials;
use keychain::{Keychain, SecretStore, handle};
use state::{Connection, Connections, Copies, CopyState};

/// Everything the UI shows about the pod.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct PodView {
  /// A sign-in is waiting for the browser.
  pub connecting: Option<Connecting>,
  /// Why the last sign-in didn't work.
  pub error: Option<String>,
  pub connected: Option<Connected>,
  /// Pod card token to number of ArtCraft items, only for copies used more than once.
  pub(crate) linked_items: Arc<HashMap<String, usize>>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Connecting {
  /// The sign-in page, once it is known.
  pub page: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Connected {
  /// The person's name, or else their pod's address.
  pub label: String,
  /// The account's address, to sign in again with.
  pub address: String,
  pub saved: usize,
  /// Items made since that aren't in the pod yet.
  pub waiting: usize,
  /// Items that didn't copy after several tries.
  pub failed: usize,
  /// Items that never will be copied: too large, or not a kind a pod library holds.
  pub skipped: usize,
  /// Copies of deleted items that the pod hasn't let go of yet.
  pub undeleted: usize,
  /// Older items whose thumbnail couldn't be verified for deletion.
  pub kept_thumbnails: usize,
  pub activity: Activity,
  pub trouble: Option<Trouble>,
  /// The owner could inspect the pod's policies, but not all the server's.
  pub server_rules_hidden: bool,
  /// Whether the library made before connecting is copied too.
  pub whole_library: bool,
  pub paused: bool,
  /// Whether the pod is still connected after a restart.
  pub lasting: bool,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Activity {
  #[default]
  Idle,
  /// Reaching the pod for the first time.
  Opening,
  /// Checking for changes after signing in or retrying.
  Checking,
  Copying {
    done: usize,
    total: usize,
  },
}

/// Problems copying or showing items. Everything not copied yet is remembered.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Trouble {
  Offline,
  SignedOut,
  Full,
  Refused,
  /// Other people can see the pod's folder.
  Shared,
  /// It can't be told whether other people can see the folder.
  MaybeShared,
  /// The pod answers, but nothing can be stored in it.
  Failing,
  /// A month folder can't be used. Other folders can still be read and written.
  Month,
  /// A saved item could not be read back for the open shelf.
  Listing,
  /// ArtCraft's own servers can't be reached.
  ArtCraft,
}

impl Trouble {
  /// Whether what is in the pod can't be looked at either.
  pub fn hides_the_pod(self) -> bool {
    matches!(self, Trouble::Offline | Trouble::SignedOut | Trouble::Refused)
  }
}

/// The UI's handle on the pod. Nothing here blocks.
pub struct Pod {
  inner: Arc<Inner>,
  rt: Handle,
}

struct Inner {
  app: App,
  ctx: egui::Context,
  host: ApiHost,
  creds: Arc<RwLock<Option<Credentials>>>,
  http: reqwest::Client,
  secrets: Arc<dyn SecretStore>,
  /// Rings when there may be something to copy or delete.
  wake: Notify,
  /// Rings when [`State::resuming`] ends.
  resumed: Notify,
  /// A second use of the item, a fresh listing and deletes must see the result of the upload.
  uploading: tokio::sync::Mutex<()>,
  state: Mutex<State>,
}

enum Retry {
  Folders,
  All,
}

struct State {
  /// The signed-in ArtCraft account.
  username: Option<String>,
  /// Counts the times the account or its pod changed. Work that started in an earlier epoch must
  /// not touch this state any more, or one account's items could end up in another's pod.
  epoch: u64,
  /// Applied by the worker after any requests already in flight finish.
  retry: Option<Retry>,
  /// The stored session is still being read from the keychain.
  resuming: bool,
  connections: Connections,
  copies: Copies,
  view: PodView,
  session: Option<Session>,
  library: Option<Library>,
  /// Whether other pod apps were told about the library in this run.
  announced: bool,
  local: shelf::LocalFiles,
  /// What was copied since it was last asked for, while somebody is looking.
  arrived: Option<shelf::ShelfItems>,
  /// A page read while a DELETE was in flight may still contain the removed card.
  removed: bool,
  signing_in: Option<AbortHandle>,
  syncing: Option<AbortHandle>,
}

impl State {
  fn connection(&self) -> Option<&Connection> {
    self.connections.get(self.username.as_deref()?)
  }

  fn update_connection(&mut self, change: impl FnOnce(&mut Connection)) {
    let Some(username) = self.username.clone() else {
      return;
    };
    if let Some(mut connection) = self.connections.get(&username).cloned() {
      change(&mut connection);
      self.connections.set(&username, Some(connection));
    }
    self.refresh_view();
  }

  /// Brings the view's lasting facts in line with what is stored.
  fn refresh_view(&mut self) {
    let Some(connection) = self.connection().cloned() else {
      self.view.connected = None;
      self.view.linked_items = Arc::default();
      return;
    };
    let count = |state: CopyState, attempts: u8| self.copies.of(&connection.storage).filter(|copy| copy.state == state && copy.attempts >= attempts && copy.belongs_to(self.username.as_deref())).count();
    // An item that was uploaded from the pod, or that is there twice in ArtCraft, is one file.
    let mut by_description = HashMap::new();
    for saved in self.copies.of(&connection.storage).filter(|copy| copy.state == CopyState::Saved && copy.belongs_to(self.username.as_deref())).filter_map(|copy| copy.saved.as_ref()) {
      *by_description.entry(&saved.description).or_insert(0) += 1;
    }
    let saved = by_description.len();
    self.view.linked_items = Arc::new(by_description.into_iter().filter(|(_, count)| *count > 1).map(|(url, count)| (format!("{}{url}", shelf::SCHEME), count)).collect());
    let (skipped, undeleted, failed) = (count(CopyState::Skipped, 0), count(CopyState::Deleting, 1), count(CopyState::Failed, state::MAX_ATTEMPTS));
    let kept_thumbnails = count(CopyState::KeptThumbnail, 0);
    let old = self.view.connected.take();
    let label = connection.name.clone().unwrap_or_else(|| connection.storage.as_str().trim_start_matches("https://").trim_start_matches("http://").trim_end_matches('/').to_owned());
    self.view.connected = Some(Connected { label, address: connection.account.web_id, saved, waiting: old.as_ref().map_or(0, |old| old.waiting), failed, skipped, undeleted, kept_thumbnails, activity: old.as_ref().map(|old| old.activity).unwrap_or_default(), trouble: old.as_ref().and_then(|old| old.trouble), server_rules_hidden: old.as_ref().is_some_and(|old| old.server_rules_hidden), whole_library: connection.start.is_none(), paused: connection.paused, lasting: old.is_none_or(|old| old.lasting) });
  }

  /// Stops this account's work and forgets its session (not its connection).
  fn stop(&mut self) {
    self.epoch += 1;
    self.retry = None;
    self.resuming = false;
    for task in [self.signing_in.take(), self.syncing.take()].into_iter().flatten() {
      task.abort();
    }
    self.session = None;
    self.library = None;
    self.announced = false;
    self.local = shelf::LocalFiles::default();
    self.arrived = None;
    self.removed = false;
    self.view = PodView::default();
  }
}

impl Pod {
  pub(super) fn new(rt: Handle, ctx: egui::Context, host: ApiHost, creds: Arc<RwLock<Option<Credentials>>>, http: reqwest::Client, data_root: &Path) -> Self {
    Self::with_secrets(rt, ctx, host, creds, http, data_root, Arc::new(Keychain))
  }

  fn with_secrets(rt: Handle, ctx: egui::Context, host: ApiHost, creds: Arc<RwLock<Option<Credentials>>>, http: reqwest::Client, data_root: &Path, secrets: Arc<dyn SecretStore>) -> Self {
    let app = App { name: "ArtCraft".to_owned(), user_agent: format!("artcraft-native/{}", env!("CARGO_PKG_VERSION")) };
    let state = State { username: None, epoch: 0, retry: None, resuming: false, connections: Connections::load(data_root), copies: Copies::load(data_root), view: PodView::default(), session: None, library: None, announced: false, local: shelf::LocalFiles::default(), arrived: None, removed: false, signing_in: None, syncing: None };
    rt.spawn_blocking(shelf::clean_up);
    Self { inner: Arc::new(Inner { app, ctx, host, creds, http, secrets, wake: Notify::new(), resumed: Notify::new(), uploading: Default::default(), state: Mutex::new(state) }), rt }
  }

  pub fn view(&self) -> PodView {
    self.inner.lock().view.clone()
  }

  /// Tells the pod who is signed in to ArtCraft; each account has its own pod.
  pub fn set_user(&self, username: Option<&str>) {
    let mut state = self.inner.lock();
    if state.username.as_deref() == username {
      return;
    }
    state.stop();
    state.username = username.map(str::to_owned);
    state.refresh_view();
    self.inner.resumed.notify_waiters();
    let Some(connection) = state.connection().cloned() else {
      return;
    };
    state.resuming = true;
    if let Some(connected) = &mut state.view.connected {
      connected.activity = Activity::Opening;
    }
    let epoch = state.epoch;
    drop(state);
    let (inner, username) = (self.inner.clone(), username.unwrap_or_default().to_owned());
    // The keychain can stop to ask the person for its password.
    self.rt.spawn_blocking(move || inner.resume(epoch, &username, connection));
  }

  /// Signs in to a pod through the browser and starts copying. `address` is the person's
  /// provider, pod or profile.
  pub fn connect(&self, address: String) {
    let mut state = self.inner.lock();
    let Some(username) = state.username.clone() else {
      return;
    };
    if let Some(task) = state.signing_in.take() {
      task.abort();
    }
    state.view.connecting = Some(Connecting::default());
    state.view.error = None;
    let inner = self.inner.clone();
    let epoch = state.epoch;
    state.signing_in = Some(self.rt.spawn(async move { inner.connect(epoch, username, address).await }).abort_handle());
  }

  pub fn cancel_connect(&self) {
    let mut state = self.inner.lock();
    if let Some(task) = state.signing_in.take() {
      task.abort();
    }
    state.view.connecting = None;
  }

  /// Forgets the pod on this computer. What was copied stays in the pod.
  pub fn disconnect(&self) {
    let mut state = self.inner.lock();
    let (Some(username), Some(connection)) = (state.username.clone(), state.connection().cloned()) else {
      return;
    };
    let session = state.session.take();
    state.stop();
    self.inner.resumed.notify_waiters();
    state.connections.set(&username, None);
    drop(state);
    let inner = self.inner.clone();
    self.rt.spawn_blocking(move || {
      if inner.secrets.remove(&handle(&username, &connection.account)).is_err() {
        warn!("Couldn't remove the pod session from the keychain");
      }
    });
    if let Some(session) = session {
      self.rt.spawn(async move { session.sign_out().await });
    }
  }

  /// Copies everything made before the pod was connected too.
  pub fn copy_whole_library(&self) {
    self.inner.lock().update_connection(|connection| (connection.start, connection.done_until, connection.paused) = (None, None, false));
    self.inner.wake.notify_one();
  }

  pub fn set_paused(&self, paused: bool) {
    self.inner.lock().update_connection(|connection| connection.paused = paused);
    self.inner.wake.notify_one();
  }

  /// Goes on although the pod's access rules can't be read.
  pub fn accept_unknown(&self) {
    let mut state = self.inner.lock();
    state.update_connection(|connection| connection.accept_unknown = true);
    state.retry.get_or_insert(Retry::Folders);
    drop(state);
    self.inner.wake.notify_one();
  }

  /// Gives items that didn't copy, and copies that didn't go, another chance, and checks the pod now rather than later.
  pub fn try_again(&self) {
    let mut state = self.inner.lock();
    if state.connection().is_some() {
      state.retry = Some(Retry::All);
      state.view.error = None;
      let runs = state.session.is_some() && state.syncing.as_ref().is_some_and(|worker| !worker.is_finished());
      if let Some(connected) = state.view.connected.as_mut().filter(|_| runs) {
        (connected.activity, connected.trouble) = (Activity::Checking, None);
      }
    }
    drop(state);
    self.inner.wake.notify_one();
  }

  /// New cards while someone is looking. After a removal return None to reload the
  /// shelf, even when a new arrival has already brought the count back up.
  /// Read the status with the cards. A later status may count an item still in the queue.
  pub fn arrivals(&self, looking: bool) -> (PodView, Option<shelf::ShelfItems>) {
    let mut state = self.inner.lock();
    let arrived = state.arrived.take().unwrap_or_default();
    state.arrived = looking.then(shelf::ShelfItems::new);
    (state.view.clone(), (!std::mem::take(&mut state.removed)).then_some(arrived))
  }

  /// Something new may be in the library.
  pub fn nudge(&self) {
    self.inner.wake.notify_one();
  }

  /// Capture the requesting account and pod before the hosted DELETE. Its confirmation
  /// belongs in that account's journal even when its UI has already gone away.
  pub(super) fn on_deletion(&self) -> impl FnOnce(&str) + Send + 'static {
    let inner = self.inner.clone();
    let target = {
      let state = inner.lock();
      state.username.clone().zip(state.connection().map(|c| c.storage.clone()))
    };
    move |token| {
      let Some((owner, storage)) = target else {
        return;
      };
      let mut state = inner.lock();
      state.copies.deleted(&storage, token, Some(&owner));
      if state.username.as_ref() == Some(&owner) && state.connection().is_some_and(|c| c.storage == storage) {
        state.refresh_view();
        drop(state);
        inner.wake.notify_one();
      }
    }
  }

  #[cfg(test)]
  pub fn deleted(&self, token: &str) {
    self.on_deletion()(token);
  }

  /// Whether an item has a copy in the pod and, if so, whether deleting the item deletes it.
  pub fn copy_of(&self, token: &str) -> Option<bool> {
    let state = self.inner.lock();
    let storage = &state.connection()?.storage;
    let copy = state.copies.get(storage, token).filter(|copy| copy.owner == state.username && copy.state == CopyState::Saved)?;
    Some(copy.saved.as_ref().is_some_and(|saved| copy.made.contains(&saved.file) && copy.made.contains(&saved.description)) && !state.copies.has_twin(copy))
  }
}

impl Inner {
  fn lock(&self) -> MutexGuard<'_, State> {
    self.state.lock().unwrap_or_else(PoisonError::into_inner)
  }

  /// The state, if it is still the one that work began with.
  fn at(&self, epoch: u64) -> Option<MutexGuard<'_, State>> {
    Some(self.lock()).filter(|state| state.epoch == epoch)
  }

  fn update_view(&self, epoch: u64, change: impl FnOnce(&mut PodView)) {
    if let Some(mut state) = self.at(epoch) {
      change(&mut state.view);
    }
    self.ctx.request_repaint();
  }

  fn update_connected(&self, epoch: u64, change: impl FnOnce(&mut Connected)) {
    self.update_view(epoch, |view| {
      if let Some(connected) = &mut view.connected {
        change(connected);
      }
    });
  }

  fn api(&self) -> Api {
    let creds = self.creds.read().ok().and_then(|creds| creds.as_ref().map(Credentials::to_set));
    Api { host: self.host.clone(), creds, http: self.http.clone() }
  }

  /// Stores each new secret as soon as the provider hands it out.
  fn keep(&self, account_handle: impl Fn() -> Option<String> + Send + Sync + 'static) -> Keep {
    let secrets = self.secrets.clone();
    Arc::new(move |new| {
      let (secrets, new, Some(handle)) = (secrets.clone(), new.clone(), account_handle()) else {
        return;
      };
      // On a thread of its own because a keychain may run its own event loop, and waited for
      // because the old secret no longer works.
      let stored = std::thread::spawn(move || secrets.put(&handle, &new)).join();
      if !matches!(stored, Ok(Ok(()))) {
        warn!("Couldn't store the renewed pod session; it ends when the app closes");
      }
    })
  }

  /// Picks up a stored connection when the app starts.
  fn resume(self: &Arc<Self>, epoch: u64, username: &str, connection: Connection) {
    let handle = handle(username, &connection.account);
    let stored = self.secrets.get(&handle);
    let keep = self.keep(move || Some(handle.clone()));
    let session = match stored {
      Ok(Some(secrets)) => Session::restore(&self.app, connection.account.clone(), secrets, keep).ok(),
      Ok(None) => None,
      Err(_) => {
        warn!("Couldn't read the pod session from the keychain");
        None
      },
    };
    // The person may have signed out, or connected again, meanwhile.
    let Some(mut state) = self.at(epoch) else {
      return;
    };
    state.resuming = false;
    self.resumed.notify_waiters();
    match session {
      Some(session) => {
        state.session = Some(session);
        self.start_sync(&mut state);
      },
      None => {
        if let Some(connected) = &mut state.view.connected {
          (connected.activity, connected.trouble) = (Activity::Idle, Some(Trouble::SignedOut));
        }
      },
    }
    drop(state);
    self.ctx.request_repaint();
  }

  async fn connect(self: Arc<Self>, epoch: u64, username: String, address: String) {
    match self.sign_in(epoch, &username, &address).await {
      Ok(()) => info!("Connected a Solid pod"),
      Err(err) => {
        warn!("Connecting a pod failed: {err}");
        self.update_view(epoch, |view| {
          view.connecting = None;
          view.error = connect_message(&err).map(str::to_owned);
        });
      },
    }
  }

  async fn sign_in(self: &Arc<Self>, epoch: u64, username: &str, address: &str) -> Result<(), PodError> {
    let account_handle: Arc<Mutex<Option<String>>> = Arc::default();
    let slot = account_handle.clone();
    let keep = self.keep(move || slot.lock().unwrap_or_else(PoisonError::into_inner).clone());
    let open_page = |page: &str| {
      self.update_view(epoch, |view| view.connecting = Some(Connecting { page: Some(page.to_owned()) }));
      if open::that(page).is_err() {
        warn!("Couldn't open the browser");
      }
    };
    let session = sign_in(&self.app, address, open_page, keep).await?;
    let replaced = self.at(epoch).ok_or(PodError::Declined)?.connection().cloned();
    let previous = replaced.clone().filter(|old| old.account.web_id == session.web_id());
    let library = Library::open(&session, previous.as_ref().map(|old| &old.storage)).await?;

    let old_handle = replaced.map(|old| handle(username, &old.account));
    let handle = handle(username, session.account());
    let (secrets, store, name) = (session.secrets().await, self.secrets.clone(), handle.clone());
    let stored = matches!(tokio::task::spawn_blocking(move || store.put(&name, &secrets)).await, Ok(Ok(())));
    if !stored {
      warn!("Couldn't store the pod session in the keychain");
    }
    *account_handle.lock().unwrap_or_else(PoisonError::into_inner) = stored.then(|| handle.clone());
    let lasting = stored && session.is_lasting().await;

    let connection = match previous.filter(|old| old.storage == *library.storage()) {
      // Signing in again picks up where it left off.
      Some(old) => Connection { account: session.account().clone(), name: library.owner_name().map(str::to_owned), ..old },
      None => Connection { account: session.account().clone(), storage: library.storage().clone(), name: library.owner_name().map(str::to_owned), start: self.newest_item(username).await, done_until: None, accept_unknown: false, paused: false },
    };
    let mut state = self.at(epoch).ok_or(PodError::Declined)?;
    // This task itself is `signing_in`, which has to outlive the reset.
    state.signing_in = None;
    state.stop();
    self.resumed.notify_waiters();
    state.connections.set(username, Some(connection));
    state.session = Some(session);
    state.library = Some(library);
    state.refresh_view();
    if let Some(connected) = &mut state.view.connected {
      connected.lasting = lasting;
    }
    self.start_sync(&mut state);
    drop(state);
    self.ctx.request_repaint();
    if let Some(old) = old_handle.filter(|old| *old != handle) {
      let secrets = self.secrets.clone();
      tokio::task::spawn_blocking(move || secrets.remove(&old));
    }
    Ok(())
  }

  fn start_sync(self: &Arc<Self>, state: &mut State) {
    if let Some(old) = state.syncing.take() {
      old.abort();
    }
    if let Some(connected) = &mut state.view.connected {
      connected.activity = if state.library.is_some() { Activity::Checking } else { Activity::Opening };
    }
    let worker = sync::Worker::new(self.clone(), state.epoch);
    state.syncing = Some(tokio::runtime::Handle::current().spawn(worker.run()).abort_handle());
  }
}

/// What to tell the person, or nothing when they cancelled.
fn connect_message(err: &PodError) -> Option<&'static str> {
  Some(match err {
    PodError::Declined => return None,
    PodError::Offline => "Couldn't reach that address. Check it and your connection.",
    PodError::NotSolid => "There's no Solid sign-in at that address. Try your provider's address, like solidcommunity.net.",
    PodError::NoStorage => "That account has no pod storage.",
    PodError::TimedOut => "The sign-in took too long. Please try again.",
    PodError::Forbidden | PodError::SignedOut => "Your pod didn't let ArtCraft in. Please try again and allow access.",
    PodError::Full => "Your pod is full.",
    _ => "Something went wrong while connecting. Please try again.",
  })
}

#[cfg(test)]
pub(crate) mod tests;
