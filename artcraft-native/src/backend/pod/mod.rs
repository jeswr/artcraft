//! Keeps a copy of the person's creations in their own Solid pod.
//!
//! ArtCraft's library stays as it is. Once a pod is connected, everything new is copied there, and
//! the library made before that on request. [`Pod`] is what the UI talks to: it starts things and
//! reads a [`PodView`]; the work happens in one background task per connection (`sync`).

mod keychain;
mod mapping;
pub mod shelf;
mod state;
mod sync;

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
use url::Url;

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
  /// The library's folder in the pod, once it has been opened.
  pub folder: Option<Url>,
  pub saved: usize,
  /// Items that didn't copy after several tries.
  pub failed: usize,
  pub activity: Activity,
  pub trouble: Option<Trouble>,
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
  Copying {
    done: usize,
    total: usize,
  },
}

/// Why copying is on hold. Everything not copied yet is remembered.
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
  state: Mutex<State>,
}

struct State {
  /// The signed-in ArtCraft account.
  username: Option<String>,
  connections: Connections,
  copies: Copies,
  view: PodView,
  session: Option<Session>,
  library: Option<Library>,
  /// Whether other pod apps were told about the library in this run.
  announced: bool,
  local: shelf::LocalFiles,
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
      return;
    };
    let (saved, failed) = (self.copies.count(&connection.storage, CopyState::Saved), self.copies.of(&connection.storage).filter(|copy| copy.state == CopyState::Failed && copy.attempts >= state::MAX_ATTEMPTS).count());
    let old = self.view.connected.take();
    let label = connection.name.clone().unwrap_or_else(|| connection.storage.as_str().trim_start_matches("https://").trim_start_matches("http://").trim_end_matches('/').to_owned());
    self.view.connected = Some(Connected {
      label,
      address: connection.account.web_id,
      folder: self.library.as_ref().map(|library| library.folder().clone()),
      saved,
      failed,
      activity: old.as_ref().map(|old| old.activity).unwrap_or_default(),
      trouble: old.as_ref().and_then(|old| old.trouble),
      whole_library: connection.start.is_none(),
      paused: connection.paused,
      lasting: old.is_none_or(|old| old.lasting),
    });
  }

  /// Stops this account's work and forgets its session (not its connection).
  fn stop(&mut self) {
    for task in [self.signing_in.take(), self.syncing.take()].into_iter().flatten() {
      task.abort();
    }
    self.session = None;
    self.library = None;
    self.announced = false;
    self.local = shelf::LocalFiles::default();
    self.view = PodView::default();
  }
}

impl Pod {
  pub(super) fn new(rt: Handle, ctx: egui::Context, host: ApiHost, creds: Arc<RwLock<Option<Credentials>>>, http: reqwest::Client, data_root: &Path) -> Self {
    Self::with_secrets(rt, ctx, host, creds, http, data_root, Arc::new(Keychain))
  }

  fn with_secrets(rt: Handle, ctx: egui::Context, host: ApiHost, creds: Arc<RwLock<Option<Credentials>>>, http: reqwest::Client, data_root: &Path, secrets: Arc<dyn SecretStore>) -> Self {
    let app = App { name: "ArtCraft".to_owned(), user_agent: format!("artcraft-native/{}", env!("CARGO_PKG_VERSION")) };
    let state = State { username: None, connections: Connections::load(data_root), copies: Copies::load(data_root), view: PodView::default(), session: None, library: None, announced: false, local: shelf::LocalFiles::default(), signing_in: None, syncing: None };
    Self { inner: Arc::new(Inner { app, ctx, host, creds, http, secrets, wake: Notify::new(), state: Mutex::new(state) }), rt }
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
    let Some(connection) = state.connection().cloned() else {
      return;
    };
    drop(state);
    let (inner, username) = (self.inner.clone(), username.unwrap_or_default().to_owned());
    // The keychain can stop to ask the person for its password.
    self.rt.spawn_blocking(move || inner.resume(&username, connection));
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
    state.signing_in = Some(self.rt.spawn(async move { inner.connect(username, address).await }).abort_handle());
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
    state.connections.set(&username, None);
    drop(state);
    let inner = self.inner.clone();
    self.rt.spawn_blocking(move || {
      if let Err(err) = inner.secrets.remove(&handle(&username, &connection.account)) {
        warn!("Couldn't remove the pod session from the keychain: {err}");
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
    self.inner.lock().update_connection(|connection| connection.accept_unknown = true);
    self.inner.wake.notify_one();
  }

  /// Gives items that didn't copy another chance, and checks the pod now rather than later.
  pub fn try_again(&self) {
    let mut state = self.inner.lock();
    if let Some(storage) = state.connection().map(|connection| connection.storage.clone()) {
      let failed: Vec<_> = state.copies.of(&storage).filter(|copy| copy.state == CopyState::Failed).cloned().collect();
      for copy in failed {
        state.copies.put(state::Copy { attempts: 0, ..copy });
      }
      state.refresh_view();
    }
    drop(state);
    self.inner.wake.notify_one();
  }

  /// Something new may be in the library.
  pub fn nudge(&self) {
    self.inner.wake.notify_one();
  }

  /// An item was deleted in ArtCraft: its copy goes too, if this app made it.
  pub fn deleted(&self, token: &str) {
    let mut state = self.inner.lock();
    let Some(storage) = state.connection().map(|connection| connection.storage.clone()) else {
      return;
    };
    state.copies.deleted(&storage, token);
    state.refresh_view();
    drop(state);
    self.inner.wake.notify_one();
  }

  /// Where an item's copy is, when it has one.
  pub fn copy_of(&self, token: &str) -> Option<Url> {
    let state = self.inner.lock();
    let storage = &state.connection()?.storage;
    let copy = state.copies.get(storage, token).filter(|copy| copy.state == CopyState::Saved)?;
    copy.saved.as_ref().map(|saved| saved.file.clone())
  }
}

impl Inner {
  fn lock(&self) -> MutexGuard<'_, State> {
    self.state.lock().unwrap_or_else(PoisonError::into_inner)
  }

  fn update_view(&self, change: impl FnOnce(&mut PodView)) {
    change(&mut self.lock().view);
    self.ctx.request_repaint();
  }

  fn update_connected(&self, change: impl FnOnce(&mut Connected)) {
    self.update_view(|view| {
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
  fn resume(self: &Arc<Self>, username: &str, connection: Connection) {
    let handle = handle(username, &connection.account);
    let stored = self.secrets.get(&handle);
    let keep = self.keep(move || Some(handle.clone()));
    let session = match stored {
      Ok(Some(secrets)) => Session::restore(&self.app, connection.account.clone(), secrets, keep).ok(),
      Ok(None) => None,
      Err(err) => {
        warn!("Couldn't read the pod session from the keychain: {err}");
        None
      },
    };
    let mut state = self.lock();
    // The person may have signed out, or connected again, meanwhile.
    if state.username.as_deref() != Some(username) || state.session.is_some() || state.connection().is_none() {
      return;
    }
    match session {
      Some(session) => {
        state.session = Some(session);
        self.start_sync(&mut state);
      },
      None => {
        if let Some(connected) = &mut state.view.connected {
          connected.trouble = Some(Trouble::SignedOut);
        }
      },
    }
    drop(state);
    self.ctx.request_repaint();
  }

  async fn connect(self: Arc<Self>, username: String, address: String) {
    match self.sign_in(&username, &address).await {
      Ok(()) => info!("Connected a Solid pod"),
      Err(err) => {
        warn!("Connecting a pod failed: {err}");
        self.update_view(|view| {
          view.connecting = None;
          view.error = connect_message(&err).map(str::to_owned);
        });
      },
    }
  }

  async fn sign_in(self: &Arc<Self>, username: &str, address: &str) -> Result<(), PodError> {
    let account_handle: Arc<Mutex<Option<String>>> = Arc::default();
    let slot = account_handle.clone();
    let keep = self.keep(move || slot.lock().unwrap_or_else(PoisonError::into_inner).clone());
    let open_page = |page: &str| {
      self.update_view(|view| view.connecting = Some(Connecting { page: Some(page.to_owned()) }));
      if open::that(page).is_err() {
        warn!("Couldn't open the browser");
      }
    };
    let session = sign_in(&self.app, address, open_page, keep).await?;
    let previous = self.lock().connection().cloned().filter(|old| old.account.web_id == session.web_id());
    let library = Library::open(&session, previous.as_ref().map(|old| &old.storage)).await?;

    let handle = handle(username, session.account());
    let (secrets, store, name) = (session.secrets().await, self.secrets.clone(), handle.clone());
    let stored = tokio::task::spawn_blocking(move || store.put(&name, &secrets)).await.map_err(|err| err.to_string()).and_then(|stored| stored);
    if let Err(err) = &stored {
      warn!("Couldn't store the pod session in the keychain: {err}");
    }
    *account_handle.lock().unwrap_or_else(PoisonError::into_inner) = stored.is_ok().then_some(handle);
    let lasting = stored.is_ok() && session.is_lasting().await;

    let connection = match previous.filter(|old| old.storage == *library.storage()) {
      // Signing in again picks up where it left off.
      Some(old) => Connection { account: session.account().clone(), name: library.owner_name().map(str::to_owned), ..old },
      None => Connection { account: session.account().clone(), storage: library.storage().clone(), name: library.owner_name().map(str::to_owned), start: self.newest_item(username).await, done_until: None, accept_unknown: false, paused: false },
    };
    let mut state = self.lock();
    if state.username.as_deref() != Some(username) {
      return Err(PodError::Declined);
    }
    if let Some(old) = state.syncing.take() {
      old.abort();
    }
    state.signing_in = None;
    state.view = PodView::default();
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
    Ok(())
  }

  fn start_sync(self: &Arc<Self>, state: &mut State) {
    if let Some(old) = state.syncing.take() {
      old.abort();
    }
    let inner = self.clone();
    state.syncing = Some(tokio::runtime::Handle::current().spawn(async move { inner.sync().await }).abort_handle());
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
