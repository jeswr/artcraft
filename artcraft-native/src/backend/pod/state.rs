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
use solid_pod::library::{Made, Saved};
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
    // The parser's error can quote the connection data.
    let loaded = fs::read_to_string(&path).ok().and_then(|text| serde_json::from_str::<Self>(&text).map_err(|err| warn!("Ignoring unreadable {} at line {}, column {}", path.display(), err.line(), err.column())).ok());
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
  /// The ArtCraft account it belongs to. Two accounts can use one pod.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub owner: Option<String>,
  pub state: CopyState,
  /// Where it is, once it is known.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub saved: Option<Saved>,
  /// The files this app made, which are the only ones it may delete. Written down before each
  /// upload, so it also holds after a crash or a sign-out halfway.
  #[serde(default)]
  pub made: Made,
  #[serde(default)]
  pub attempts: u8,
  /// How often trouble at ArtCraft's media servers put it off. Not a reason to give up on it.
  #[serde(default)]
  pub waits: u8,
  /// Prompt retries are independent of failures downloading the media itself.
  #[serde(default)]
  pub prompt_waits: u8,
  /// Earliest automatic retry after a media server or deletion failure, even after a restart.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub retry_after: Option<DateTime<Utc>>,
}

impl Copy {
  pub fn new(storage: &Url, token: &str, state: CopyState) -> Self {
    Self { storage: storage.clone(), token: token.to_owned(), owner: None, state, saved: None, made: Made::default(), attempts: 0, waits: 0, prompt_waits: 0, retry_after: None }
  }

  /// Whether it is this ArtCraft account's.
  pub fn belongs_to(&self, username: Option<&str>) -> bool {
    self.owner.is_none() || self.owner.as_deref() == username
  }

  /// Whether any of the files in `made` is part of this copy.
  fn needs(&self, made: &Made) -> bool {
    self.saved.as_ref().is_some_and(|saved| [Some(&saved.description), Some(&saved.file), saved.thumbnail.as_ref()].into_iter().flatten().any(|url| made.contains(url)))
  }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CopyState {
  Saved,
  /// Not a kind of file a pod library holds, or too large.
  Skipped,
  /// Not copied, or not completely; tried again until [`MAX_ATTEMPTS`].
  Failed,
  /// Deleted in ArtCraft; the pod's copy still has to go.
  Deleting,
  /// Verified files removed. The old receipt could not identify the thumbnail.
  KeptThumbnail,
  Deleted,
}

/// After this many tries an item waits for "Try again". Deletes are never given up.
pub const MAX_ATTEMPTS: u8 = 5;

/// A reference can reach ArtCraft even if the app never receives its token.
/// A digest is a hint to check a description, never a receipt for a write.
#[derive(Hash, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Reference {
  pub storage: Url,
  pub owner: String,
  pub digest: [u8; 32],
}

/// Every copy, kept as a list of changes so that recording one is a single short write.
pub struct Copies {
  path: PathBuf,
  copies: HashMap<(Url, String), Copy>,
  references: HashMap<Reference, Url>,
}

impl Copies {
  /// Reads the list and writes it back without the changes that later ones replaced.
  pub fn load(data_root: &Path) -> Self {
    let path = data_root.join("state").join(COPIES);
    let mut copies = HashMap::new();
    let mut references = HashMap::new();
    let mut lines = 0;
    for line in fs::read_to_string(&path).unwrap_or_default().lines().filter(|line| !line.trim().is_empty()) {
      lines += 1;
      // A crash can leave half a line at the end; everything before it still counts.
      if let Ok(copy) = serde_json::from_str::<Copy>(line) {
        copies.insert((copy.storage.clone(), copy.token.clone()), copy);
      } else if let Ok((reference, description)) = serde_json::from_str::<(Reference, Url)>(line) {
        references.insert(reference, description);
      } else {
        warn!("Ignoring an unreadable line in {}", path.display());
      }
    }
    let loaded = Self { path, copies, references };
    if lines > loaded.copies.len() + loaded.references.len() {
      loaded.compact();
    }
    loaded
  }

  fn compact(&self) {
    let copies = self.copies.values().map(serde_json::to_string);
    let references = self.references.iter().map(|entry| serde_json::to_string(&entry));
    let text: String = copies.chain(references).filter_map(Result::ok).map(|line| line + "\n").collect();
    if let Err(err) = replace(&self.path, text.as_bytes()) {
      warn!("Couldn't tidy {}: {err}", self.path.display());
    }
  }

  pub fn get(&self, storage: &Url, token: &str) -> Option<&Copy> {
    self.copies.get(&(storage.clone(), token.to_owned()))
  }

  pub(super) fn remember_reference(&mut self, reference: Reference, description: &Url) {
    if self.references.get(&reference) == Some(description) {
      return;
    }
    if let Err(err) = append(&self.path, &(&reference, description)) {
      warn!("Couldn't save {}: {err}", self.path.display());
    }
    self.references.insert(reference, description.clone());
  }

  pub(super) fn reference(&self, reference: &Reference) -> Option<&Url> {
    self.references.get(reference)
  }

  /// The copies in one pod.
  pub fn of<'a>(&'a self, storage: &'a Url) -> impl Iterator<Item = &'a Copy> {
    self.copies.values().filter(move |copy| copy.storage == *storage)
  }

  /// Records a change, on disk first.
  pub fn put(&mut self, copy: Copy) {
    if let Err(err) = append(&self.path, &copy) {
      warn!("Couldn't save {}: {err}", self.path.display());
    }
    self.copies.insert((copy.storage.clone(), copy.token.clone()), copy);
  }

  /// Another item with the same content, which needs the files `copy` made.
  fn twin<'a>(&'a self, copy: &'a Copy) -> Option<&'a Copy> {
    self.of(&copy.storage).find(|other| other.token != copy.token && other.state == CopyState::Saved && other.needs(&copy.made))
  }

  pub fn has_twin(&self, copy: &Copy) -> bool {
    self.twin(copy).is_some()
  }

  /// Notes what this app has made for `item` so far.
  pub fn note_made(&mut self, item: &Copy, made: &Made) {
    let mut copy = self.get(&item.storage, &item.token).unwrap_or(item).clone();
    if copy.owner != item.owner {
      return;
    }
    if copy.state == CopyState::Deleted {
      // Deleted while it was being copied, so this has to go again.
      copy.state = CopyState::Deleting;
    }
    copy.made = made.clone();
    self.put(copy);
  }

  /// Records how copying an item ended. An item that was deleted in ArtCraft meanwhile stays
  /// deleted, along with what was made for it.
  pub fn finish(&mut self, copy: Copy) {
    let (storage, token, owner) = (copy.storage.clone(), copy.token.clone(), copy.owner.clone());
    let previous = self.get(&storage, &token);
    if previous.is_some_and(|old| !old.belongs_to(owner.as_deref())) {
      return;
    }
    let deleted_meanwhile = previous.is_some_and(|old| matches!(old.state, CopyState::Deleting | CopyState::Deleted));
    self.adopt(copy);
    if deleted_meanwhile {
      self.deleted(&storage, &token, owner.as_deref());
    }
  }

  /// Stores a copy. A saved one takes over files it needs from an item that is being deleted.
  fn adopt(&mut self, mut copy: Copy) {
    if copy.state == CopyState::Saved {
      let leaving: Vec<Copy> = self.of(&copy.storage).filter(|other| other.token != copy.token && other.state == CopyState::Deleting && copy.needs(&other.made)).cloned().collect();
      for mut other in leaving {
        // A second account using the same pod can keep a file in use, but cannot
        // acquire the first account's permission to remove it.
        if copy.owner == other.owner {
          copy.made.absorb(std::mem::take(&mut other.made));
        }
        self.put(Copy { state: CopyState::Deleted, ..other });
      }
    }
    self.put(copy);
  }

  /// Records that `token` was deleted in ArtCraft. When another item has the same content, the
  /// file stays for it, and that item becomes the one that may delete it later.
  pub fn deleted(&mut self, storage: &Url, token: &str, owner: Option<&str>) {
    // Even before the first PUT the deletion needs an owner. A cancelled save may
    // leave this entry as the only record of who can finish removing the files.
    let mut copy = match self.get(storage, token) {
      Some(copy) if copy.owner.as_deref() != owner => return,
      Some(copy) => copy.clone(),
      None => Copy { owner: owner.map(str::to_owned), ..Copy::new(storage, token, CopyState::Deleted) },
    };
    if copy.state == CopyState::KeptThumbnail {
      return;
    }
    copy.attempts = 0;
    copy.retry_after = None;
    if let Some(mut twin) = self.twin(&copy).cloned() {
      if copy.owner == twin.owner {
        twin.made.absorb(std::mem::take(&mut copy.made));
        self.put(twin);
      }
      copy.state = CopyState::Deleted;
    } else if copy.state != CopyState::Deleted {
      copy.state = if copy.made.is_empty() { CopyState::Deleted } else { CopyState::Deleting };
    }
    self.put(copy);
  }
}

fn append(path: &Path, entry: &impl Serialize) -> std::io::Result<()> {
  if let Some(dir) = path.parent() {
    fs::create_dir_all(dir)?;
  }
  let mut line = serde_json::to_vec(entry)?;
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

  fn copy(token: &str, content: &str, ours: bool) -> Copy {
    let at = |suffix: &str| Url::parse(&format!("https://pod.example/creative-assets/2026/12/{content}{suffix}")).unwrap();
    let saved = Saved { description: at(""), file: at(".png"), thumbnail: None };
    let made = if ours { serde_json::from_value(serde_json::json!({ saved.description.as_str(): null, saved.file.as_str(): null })).unwrap() } else { Made::default() };
    Copy { saved: Some(saved), made, ..Copy::new(&storage(), token, CopyState::Saved) }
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
    assert_eq!(reloaded.of(&storage()).filter(|copy| copy.state == CopyState::Saved).count(), 2);
    assert_eq!(fs::read_to_string(&path).unwrap().lines().count(), 2, "replaced and torn lines are gone");
  }

  #[test]
  fn a_delete_only_takes_what_this_app_made() {
    let dir = tempfile::tempdir().unwrap();
    let mut copies = Copies::load(dir.path());
    copies.put(copy("mine", "a", true));
    copies.put(copy("theirs", "b", false));
    for token in ["mine", "theirs", "never-copied"] {
      copies.deleted(&storage(), token, None);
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
    copies.deleted(&storage(), "one", None);
    assert_eq!(copies.get(&storage(), "one").unwrap().state, CopyState::Deleted);
    assert!(copies.get(&storage(), "two").unwrap().made.contains(&copy("", "same", false).saved.unwrap().file), "the other item takes over");
    copies.deleted(&storage(), "two", None);
    assert_eq!(copies.get(&storage(), "two").unwrap().state, CopyState::Deleting);
  }

  #[test]
  fn an_item_saved_while_its_twin_is_being_deleted_keeps_the_file() {
    let dir = tempfile::tempdir().unwrap();
    let mut copies = Copies::load(dir.path());
    copies.put(copy("one", "same", true));
    copies.deleted(&storage(), "one", None);
    copies.finish(copy("two", "same", false));
    let get = |token: &str| copies.get(&storage(), token).unwrap();
    assert_eq!((get("one").state, get("one").made.is_empty()), (CopyState::Deleted, true));
    assert_eq!(get("two").made, copy("", "same", true).made);
  }

  #[test]
  fn a_shared_file_never_transfers_deletion_rights_between_accounts() {
    for late in [false, true] {
      let dir = tempfile::tempdir().unwrap();
      let mut copies = Copies::load(dir.path());
      let first = Copy { owner: Some("alice".into()), ..copy("one", "same", true) };
      let other = Copy { owner: Some("carol".into()), ..copy("two", "same", false) };
      copies.put(first.clone());
      if !late {
        copies.finish(other.clone());
      }
      copies.deleted(&storage(), "one", Some("alice"));
      if late {
        copies.finish(other);
      }
      assert!(copies.get(&storage(), "two").unwrap().made.is_empty());
      assert_eq!(copies.get(&storage(), "one").unwrap().made, first.made);
      copies.deleted(&storage(), "two", Some("carol"));
      assert!(copies.of(&storage()).all(|copy| copy.state == CopyState::Deleted));
    }
  }

  #[test]
  fn an_item_deleted_while_it_was_copied_stays_deleted_whatever_became_of_it() {
    for state in [CopyState::Saved, CopyState::Failed] {
      let dir = tempfile::tempdir().unwrap();
      let mut copies = Copies::load(dir.path());
      copies.deleted(&storage(), "one", None);
      let ours = copy("one", "a", true);
      copies.note_made(&ours, &ours.made);
      copies.finish(Copy { state, ..ours });
      assert_eq!(copies.get(&storage(), "one").unwrap().state, CopyState::Deleting);
    }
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
