//! What the app remembers about pods between runs, in `~/Artcraft/state`: which pod each ArtCraft
//! account uses, and what became of every item copied there. Nothing here is secret.

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use chrono::{DateTime, Utc};
use log::warn;
use serde::{Deserialize, Serialize};
use solid_pod::auth::Account;
use solid_pod::library::{Saved, Wrote};
use url::Url;

const CONNECTIONS: &str = "native_pod.json";
const COPIES: &str = "native_pod_copies.jsonl";

/// One ArtCraft account's pod.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Connection {
  pub account: Account,
  pub storage: Url,
  #[serde(default)]
  pub name: Option<String>,
  /// Only items made after this are copied; `None` copies the whole library.
  #[serde(default)]
  pub start: Option<DateTime<Utc>>,
  /// Everything made before this has been dealt with.
  #[serde(default)]
  pub done_until: Option<DateTime<Utc>>,
  /// The person chose to go on although the pod's access rules can't be read.
  #[serde(default)]
  pub accept_unknown: bool,
  #[serde(default)]
  pub paused: bool,
}

/// The connections by ArtCraft username.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Connections {
  #[serde(default)]
  connections: BTreeMap<String, Connection>,
  #[serde(skip)]
  path: PathBuf,
}

impl Connections {
  pub fn load(data_root: &Path) -> Self {
    let path = data_root.join("state").join(CONNECTIONS);
    let loaded = fs::read_to_string(&path).ok().and_then(|text| serde_json::from_str::<Self>(&text).map_err(|err| warn!("Ignoring unreadable {}: {err}", path.display())).ok());
    Self { path, ..loaded.unwrap_or_default() }
  }

  pub fn get(&self, username: &str) -> Option<&Connection> {
    self.connections.get(username)
  }

  pub fn set(&mut self, username: &str, connection: Option<Connection>) {
    match connection {
      Some(connection) => self.connections.insert(username.to_owned(), connection),
      None => self.connections.remove(username),
    };
    let result = serde_json::to_string_pretty(self).map_err(std::io::Error::from).and_then(|text| replace(&self.path, text.as_bytes()));
    if let Err(err) = result {
      warn!("Couldn't save {}: {err}", self.path.display());
    }
  }
}

/// What became of one library item in one pod.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Copy {
  pub storage: Url,
  /// The media file's token.
  pub token: String,
  pub state: CopyState,
  /// Where it is, once it is known.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub saved: Option<Saved>,
  /// The files this app made, which are the only ones it may delete.
  #[serde(default)]
  pub wrote: Wrote,
  #[serde(default)]
  pub attempts: u8,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CopyState {
  Saved,
  /// Not a kind of file a pod library holds, or too large.
  Skipped,
  /// Didn't work; tried again until [`MAX_ATTEMPTS`].
  Failed,
  /// Deleted in ArtCraft; the pod's copy still has to go.
  Deleting,
  Deleted,
}

/// After this many tries an item waits for "Try again".
pub const MAX_ATTEMPTS: u8 = 5;

/// Every copy, kept as a list of changes so that recording one is a single short write.
pub struct Copies {
  path: PathBuf,
  copies: HashMap<(Url, String), Copy>,
}

impl Copies {
  /// Reads the list and writes it back without the changes that later ones replaced.
  pub fn load(data_root: &Path) -> Self {
    let path = data_root.join("state").join(COPIES);
    let mut copies = HashMap::new();
    let mut lines = 0;
    for line in fs::read_to_string(&path).unwrap_or_default().lines().filter(|line| !line.trim().is_empty()) {
      lines += 1;
      // A crash can leave half a line at the end; everything before it still counts.
      match serde_json::from_str::<Copy>(line) {
        Ok(copy) => drop(copies.insert((copy.storage.clone(), copy.token.clone()), copy)),
        Err(_) => warn!("Ignoring an unreadable line in {}", path.display()),
      }
    }
    let loaded = Self { path, copies };
    if lines > loaded.copies.len() {
      loaded.compact();
    }
    loaded
  }

  fn compact(&self) {
    let text: String = self.copies.values().filter_map(|copy| serde_json::to_string(copy).ok()).map(|line| line + "\n").collect();
    if let Err(err) = replace(&self.path, text.as_bytes()) {
      warn!("Couldn't tidy {}: {err}", self.path.display());
    }
  }

  pub fn get(&self, storage: &Url, token: &str) -> Option<&Copy> {
    self.copies.get(&(storage.clone(), token.to_owned()))
  }

  /// The copies in one pod.
  pub fn of<'a>(&'a self, storage: &'a Url) -> impl Iterator<Item = &'a Copy> {
    self.copies.values().filter(move |copy| copy.storage == *storage)
  }

  pub fn count(&self, storage: &Url, state: CopyState) -> usize {
    self.of(storage).filter(|copy| copy.state == state).count()
  }

  /// Records a change, on disk first.
  pub fn put(&mut self, copy: Copy) {
    if let Err(err) = append(&self.path, &copy) {
      warn!("Couldn't save {}: {err}", self.path.display());
    }
    self.copies.insert((copy.storage.clone(), copy.token.clone()), copy);
  }

  /// Another item with the same content, which shares the file in the pod.
  fn twin<'a>(&'a self, copy: &'a Copy) -> Option<&'a Copy> {
    let saved = copy.saved.as_ref()?;
    self.of(&copy.storage).find(|other| other.token != copy.token && other.state == CopyState::Saved && other.saved.as_ref().is_some_and(|theirs| theirs.description == saved.description))
  }

  pub fn has_twin(&self, copy: &Copy) -> bool {
    self.twin(copy).is_some()
  }

  /// Records that `token` was deleted in ArtCraft. When another item has the same content, the
  /// file stays for it, and that item becomes the one that may delete it later.
  pub fn deleted(&mut self, storage: &Url, token: &str) {
    let old = self.get(storage, token).cloned();
    let mut copy = old.unwrap_or(Copy { storage: storage.clone(), token: token.to_owned(), state: CopyState::Deleted, saved: None, wrote: Wrote::default(), attempts: 0 });
    if matches!(copy.state, CopyState::Deleting | CopyState::Deleted) && copy.saved.is_none() {
      return self.put(copy);
    }
    let twin = self.twin(&copy).cloned();
    if let Some(mut twin) = twin {
      twin.wrote = Wrote { file: twin.wrote.file || copy.wrote.file, thumbnail: twin.wrote.thumbnail || copy.wrote.thumbnail, description: twin.wrote.description || copy.wrote.description };
      self.put(twin);
      copy.wrote = Wrote::default();
    }
    copy.attempts = 0;
    copy.state = if copy.saved.is_some() && copy.wrote != Wrote::default() { CopyState::Deleting } else { CopyState::Deleted };
    self.put(copy);
  }
}

fn append(path: &Path, copy: &Copy) -> std::io::Result<()> {
  if let Some(dir) = path.parent() {
    fs::create_dir_all(dir)?;
  }
  let mut line = serde_json::to_vec(copy)?;
  line.push(b'\n');
  fs::OpenOptions::new().create(true).append(true).open(path)?.write_all(&line)
}

/// Replaces a file in one step, so a crash can't leave half of it.
fn replace(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
  let dir = path.parent().unwrap_or(Path::new("."));
  fs::create_dir_all(dir)?;
  let mut file = tempfile::NamedTempFile::new_in(dir)?;
  file.write_all(bytes)?;
  file.persist(path)?;
  Ok(())
}

#[cfg(test)]
mod tests {
  use super::*;

  fn copy(token: &str, content: &str, wrote: bool) -> Copy {
    let at = |suffix: &str| Url::parse(&format!("https://pod.example/creative-assets/2026/12/{content}{suffix}")).unwrap();
    Copy { storage: storage(), token: token.into(), state: CopyState::Saved, saved: Some(Saved { description: at(""), file: at(".png"), thumbnail: None }), wrote: Wrote { file: wrote, thumbnail: false, description: wrote }, attempts: 0 }
  }

  fn storage() -> Url {
    Url::parse("https://pod.example/").unwrap()
  }

  #[test]
  fn copies_survive_a_restart_and_a_torn_line() {
    let dir = tempfile::tempdir().unwrap();
    let mut copies = Copies::load(dir.path());
    copies.put(Copy { state: CopyState::Failed, saved: None, attempts: 1, ..copy("m1", "a", false) });
    copies.put(copy("m1", "a", true));
    copies.put(copy("m2", "b", true));
    let path = dir.path().join("state").join(COPIES);
    fs::OpenOptions::new().append(true).open(&path).unwrap().write_all(b"{\"storage\":\"https://pod").unwrap();

    let reloaded = Copies::load(dir.path());
    assert_eq!(reloaded.get(&storage(), "m1"), Some(&copy("m1", "a", true)));
    assert_eq!(reloaded.count(&storage(), CopyState::Saved), 2);
    assert_eq!(fs::read_to_string(&path).unwrap().lines().count(), 2, "replaced and torn lines are gone");
  }

  #[test]
  fn a_delete_only_takes_what_this_app_made() {
    let dir = tempfile::tempdir().unwrap();
    let mut copies = Copies::load(dir.path());
    copies.put(copy("mine", "a", true));
    copies.put(copy("theirs", "b", false));
    for token in ["mine", "theirs", "never-copied"] {
      copies.deleted(&storage(), token);
    }
    let state = |token: &str| copies.get(&storage(), token).unwrap().state;
    assert_eq!((state("mine"), state("theirs"), state("never-copied")), (CopyState::Deleting, CopyState::Deleted, CopyState::Deleted));
  }

  #[test]
  fn a_file_two_items_share_stays_until_the_last_is_deleted() {
    let dir = tempfile::tempdir().unwrap();
    let mut copies = Copies::load(dir.path());
    copies.put(copy("one", "same", true));
    copies.put(copy("two", "same", false));
    copies.deleted(&storage(), "one");
    assert_eq!(copies.get(&storage(), "one").unwrap().state, CopyState::Deleted);
    assert!(copies.get(&storage(), "two").unwrap().wrote.file, "the other item takes over");
    copies.deleted(&storage(), "two");
    assert_eq!(copies.get(&storage(), "two").unwrap().state, CopyState::Deleting);
  }

  #[test]
  fn each_artcraft_account_has_its_own_pod() {
    let dir = tempfile::tempdir().unwrap();
    let account = Account { web_id: "https://pod.example/me#me".into(), issuer: "https://idp.example/".into(), token_endpoint: "https://idp.example/token".into(), revocation_endpoint: None, client_id: "c".into(), client_auth: Default::default() };
    let connection = Connection { account, storage: storage(), name: Some("Alice".into()), start: Some(Utc::now()), done_until: None, accept_unknown: false, paused: true };
    Connections::load(dir.path()).set("alice", Some(connection.clone()));
    let mut reloaded = Connections::load(dir.path());
    assert_eq!(reloaded.get("alice"), Some(&connection));
    assert_eq!(reloaded.get("bob"), None);
    reloaded.set("alice", None);
    assert_eq!(Connections::load(dir.path()).get("alice"), None);
  }
}
