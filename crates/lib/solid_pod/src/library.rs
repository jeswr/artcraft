//! A library of creative files in a pod.
//!
//! ```text
//! creative-assets/2026/12/<sha256>            what the file is and how it was made (RDF)
//! creative-assets/2026/12/<sha256>.png        the file
//! creative-assets/2026/12/<sha256>-thumb.webp a small picture of it
//! ```
//!
//! Names come from the content, so saving the same file twice changes nothing, and two devices can
//! save at once. Files are only ever created. What was already there is left exactly as it was, and
//! [`Made`] records what this app made, because that is all it may later delete.

use std::collections::{BTreeMap, HashMap};
use std::fmt::Write;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use bytes::Bytes;
use chrono::{DateTime, Datelike, Utc};
use reqwest::header::{ETAG, HeaderValue};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use url::Url;

pub use crate::access::Visibility;
use crate::asset::{Description, Details, FileLink, Kind};
use crate::auth::Session;
use crate::profile::Profile;
use crate::{PodError, Result, filetype, http, rdf};

/// The folder's name when the pod doesn't already have a library.
const FOLDER: &str = "creative-assets";
/// The largest file saved or opened.
pub const MAX_FILE: usize = 100 * 1024 * 1024;
const MAX_THUMBNAIL: usize = 5 * 1024 * 1024;
/// How long an answer can be used to decide whether to start a download.
const VISIBILITY_AGE: Duration = Duration::from_secs(60);

/// The library in one pod.
#[derive(Clone)]
pub struct Library {
  session: Session,
  profile: Arc<Profile>,
  root: Url,
  folder: Url,
  visibility: Arc<Mutex<HashMap<Url, (Visibility, Instant)>>>,
}

#[derive(Clone, Copy, PartialEq)]
enum Check {
  Preflight,
  Saving,
}

/// A file to save.
pub struct NewFile {
  pub bytes: Bytes,
  /// What the file was called, for the few formats that can't be told from their bytes.
  pub declared_extension: Option<String>,
  pub thumbnail: Option<Bytes>,
  pub details: Details,
}

/// Hints for finding a previous copy. A hit must still be verified and a miss always
/// needs a fresh search, since another computer can write during this batch.
#[derive(Default)]
pub struct SaveBatch {
  library: Option<Url>,
  folders: HashMap<String, Arc<Url>>,
}

/// The addresses of the files this app made for one item, as opposed to finding them already there.
///
/// An address is added before its file is sent, because an answer can get lost on the way back, and
/// taken out again when it turns out that the file wasn't made, or that somebody else made it.
///
/// A description's address comes with the [`fingerprint`] of what it said, so that one that was
/// changed since can be told apart. A thumbnail's address comes with its own digest for cleanup
/// after an interrupted write. The original's digest is in its name.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct Made(BTreeMap<Url, Option<String>>);

impl Made {
  pub fn is_empty(&self) -> bool {
    self.0.is_empty()
  }

  pub fn contains(&self, url: &Url) -> bool {
    self.0.contains_key(url)
  }

  /// Takes over what `other` lists.
  pub fn absorb(&mut self, other: Made) {
    for (url, print) in other.0 {
      let mine = self.0.entry(url).or_default();
      *mine = mine.take().or(print);
    }
  }

  /// A local record can survive a lost reply even when the pod's listing hasn't caught up.
  fn folder_of(&self, library: &Url, hash: &str) -> Option<Url> {
    self.0.keys().find_map(|url| {
      let digest = recorded_digest(library, url)?;
      (digest == hash).then_some(())?;
      url.join(".").ok()
    })
  }
}

/// What a delete did.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Removed {
  /// Everything this app made is gone.
  All,
  /// Only older thumbnails without a recorded digest remain in the receipt.
  KeptThumbnail,
  /// Another app or computer described the file, or changed its description, so it stays.
  Kept,
}

/// Where a file ended up.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Saved {
  pub description: Url,
  pub file: Url,
  #[serde(default)]
  pub thumbnail: Option<Url>,
}

/// One month of the library.
#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct Month {
  pub year: u16,
  pub month: u8,
  folder: Url,
}

impl Library {
  /// Finds the signed-in person's library, or makes an empty one.
  ///
  /// `storage` picks one when the account has several ([`Library::storage`] of an earlier run).
  /// Making the folder says nothing about who can see it: ask [`Library::visibility`].
  pub async fn open(session: &Session, storage: Option<&Url>) -> Result<Library> {
    let profile = session.profile().await?;
    let root = storage.filter(|storage| profile.storages.contains(storage)).or(profile.storages.first()).cloned().ok_or(PodError::NoStorage)?;
    session.trust(&root);
    let registered = session.find_registered(&profile, &root, FOLDER).await?;
    let folder = match registered.folder {
      Some(folder) => folder,
      None => root.join(&format!("{FOLDER}/")).map_err(|_| PodError::NoStorage)?,
    };
    if !session.exists(&folder).await? {
      match session.create(&folder, "text/turtle", Vec::new()).await {
        Ok(()) => {},
        // Another app can have made it a moment ago.
        Err(PodError::Conflict) if session.exists(&folder).await? => {},
        Err(error) => return Err(error),
      }
    }
    Ok(Library { session: session.clone(), profile: Arc::new(profile), root, folder, visibility: Arc::default() })
  }

  /// Lists the library where other apps look for it. Saving works without this, so a failure is
  /// worth trying again another time and nothing more. `false` when it was already listed.
  pub async fn announce(&self) -> Result<bool> {
    // Read afresh: an earlier call may have added the index to the profile since.
    let profile = self.session.profile().await?;
    let registered = self.session.find_registered(&profile, &self.root, FOLDER).await?;
    self.session.register(&profile, &self.root, &self.folder, &registered.missing, registered.private_index.as_ref()).await?;
    Ok(!registered.missing.is_empty())
  }

  /// The person's name, when their profile gives one.
  pub fn owner_name(&self) -> Option<&str> {
    self.profile.name.as_deref()
  }

  pub fn storage(&self) -> &Url {
    &self.root
  }

  /// The library's own folder. Opening it in a browser shows it in the pod's own pages.
  pub fn folder(&self) -> &Url {
    &self.folder
  }

  pub fn session(&self) -> &Session {
    &self.session
  }

  /// Whether the pod answers at all, asked with the smallest request there is.
  pub async fn ping(&self) -> Result<()> {
    self.session.exists(&self.folder).await.map(|_| ())
  }

  /// Who else can see what is saved. Keep a private answer for a minute before a download.
  /// Recheck before saving, and let someone who changed the rules see the result at once.
  pub async fn visibility(&self) -> Result<Visibility> {
    self.visibility_of(&self.folder, Check::Preflight).await
  }

  async fn visibility_of(&self, folder: &Url, check: Check) -> Result<Visibility> {
    if check == Check::Preflight
      && let Some((known, _)) = lock(&self.visibility).get(folder).filter(|(_, at)| at.elapsed() < VISIBILITY_AGE)
    {
      return Ok(*known);
    }
    let found = self.session.visibility(folder).await?;
    let mut cache = lock(&self.visibility);
    if found != Visibility::Private {
      cache.remove(folder);
    } else {
      cache.insert(folder.clone(), (found, Instant::now()));
    }
    Ok(found)
  }

  /// Saves a file, with its description beside it. Saving the same file again finds the first copy.
  ///
  /// `made` lists what this app has made for the item. `record` is called with it whenever it
  /// changes, before anything is sent, so that a caller who stores it there and then can still
  /// clean up after a crash. Passing the same list in when trying again keeps it whole.
  ///
  /// Nothing is sent to a folder that others can see, nor to one whose rules can't be read unless
  /// `accept_unknown` says the person has agreed to that.
  pub async fn save(&self, new: &NewFile, accept_unknown: bool, made: &mut Made, record: &(dyn Fn(&Made) + Send + Sync)) -> Result<Saved> {
    self.save_next(&mut SaveBatch::default(), new, accept_unknown, made, record).await
  }

  /// As in [`Library::save`], remembering where earlier copies were found in this batch.
  pub async fn save_next(&self, batch: &mut SaveBatch, new: &NewFile, accept_unknown: bool, made: &mut Made, record: &(dyn Fn(&Made) + Send + Sync)) -> Result<Saved> {
    if new.bytes.len() > MAX_FILE {
      return Err(PodError::TooLarge);
    }
    let file_type = filetype::identify(&new.bytes, new.declared_extension.as_deref()).ok_or(PodError::Unsupported)?;
    let hash = sha256(&new.bytes);
    let created = new.details.created.unwrap_or_else(Utc::now);
    let requested = self.month_folder(created)?;
    self.require_private(&requested, accept_unknown, Check::Preflight).await?;

    let filename = format!("{hash}{}", file_type.extension);
    let (month, existing) = batch.destination(self, requested.clone(), &hash, &filename, made, accept_unknown).await?;
    let maker = Maker { library: self, month: &month, accept_unknown, made, record };
    let result = maker.save(new, file_type, &hash, &filename, existing).await;
    if month == requested { result } else { result.map_err(previous_error) }
  }

  /// Whether a file made at `created` may be saved, without needing the file. The error is the one
  /// [`Library::save`] would give.
  pub async fn check_private(&self, created: DateTime<Utc>, accept_unknown: bool) -> Result<()> {
    self.require_private(&self.month_folder(created)?, accept_unknown, Check::Preflight).await
  }

  /// Check a previous source, including descriptions named by another application.
  /// Neither a remembered digest nor a filename proves what is there now. This
  /// only reads, and never grants ownership of the files it finds.
  pub async fn matching_copy(&self, at: &Url, new: &NewFile, accept_unknown: bool) -> Result<Option<Saved>> {
    self.require_inside(at)?;
    let Some((description, _)) = self.existing(at).await.map_err(previous_error)? else {
      return Ok(None);
    };
    if filetype::identify(&new.bytes, new.declared_extension.as_deref()).is_none_or(|found| found.kind != description.kind) {
      return Ok(None);
    }
    let file = description.file.url;
    self.require_inside(&file)?;
    let folder = place(at, ".")?;
    self.require_private(&folder, accept_unknown, Check::Saving).await.map_err(previous_error)?;
    let media_folder = place(&file, ".")?;
    if media_folder != folder {
      self.require_private(&media_folder, accept_unknown, Check::Saving).await.map_err(previous_error)?;
    }
    match self.open_file(&file).await {
      Ok(bytes) if bytes.as_slice() == new.bytes.as_ref() => Ok(Some(Saved { description: at.clone(), file, thumbnail: description.thumbnail.map(|thumbnail| thumbnail.url) })),
      Ok(_) | Err(PodError::NotFound) => Ok(None),
      Err(error) => Err(previous_error(error)),
    }
  }

  async fn require_private(&self, month: &Url, accept_unknown: bool, check: Check) -> Result<()> {
    let mut visibility = self.visibility_of(&self.folder, check).await?;
    if visibility != Visibility::Shared {
      // The closest folder there is decides; a month not made yet will take its rules from it.
      let year = month.join("..").map_err(|_| PodError::unexpected("a month without a year"))?;
      for folder in [month, &year] {
        if self.session.exists(folder).await? {
          visibility = self.visibility_of(folder, check).await?;
          break;
        }
      }
    }
    match visibility {
      Visibility::Private => Ok(()),
      Visibility::Unknown | Visibility::ServerRulesHidden if accept_unknown => Ok(()),
      Visibility::Unknown | Visibility::ServerRulesHidden => Err(PodError::MaybeShared),
      Visibility::Shared => Err(PodError::Shared),
    }
  }

  async fn existing(&self, description: &Url) -> Result<Option<(Description, String)>> {
    match self.session.read_graph(description).await {
      Ok((graph, _)) => Description::from_graph(description, &graph).map(|found| Some((found, fingerprint(&graph)))).ok_or(PodError::Conflict),
      Err(PodError::NotFound) => Ok(None),
      Err(error) => Err(error),
    }
  }

  /// Deletes what this app made for an item, and only that. A file that somebody else described
  /// stays with its description, which would otherwise point at nothing.
  pub async fn delete(&self, made: &Made) -> Result<Removed> {
    self.delete_remaining(&mut made.clone()).await
  }

  /// Like [`Library::delete`], forgetting each address once the server confirms its removal.
  /// Keep the updated record even on error. A retry must distinguish our own successful
  /// deletion from a description that disappeared before we could check it.
  pub async fn delete_remaining(&self, made: &mut Made) -> Result<Removed> {
    self.delete_recorded(made, &|_| {}).await
  }

  /// As in [`Library::delete_remaining`], recording each confirmation before the next
  /// request. A caller can be cancelled while that request is in flight.
  pub async fn delete_recorded(&self, made: &mut Made, record: &(dyn Fn(&Made) + Send + Sync)) -> Result<Removed> {
    let mut parts: BTreeMap<_, Vec<_>> = BTreeMap::new();
    for url in made.0.keys() {
      let hash = recorded_digest(&self.folder, url).ok_or_else(|| PodError::unexpected("an address outside the library"))?;
      let description = place(url, hash)?;
      let media = *url != description;
      let files = parts.entry(description).or_default();
      if media {
        files.push(url.clone());
      }
    }
    let mut checked = Vec::new();
    let mut media = Vec::new();
    for (description, files) in &parts {
      if let Some(print) = made.0.get(description) {
        let Some(print) = print else {
          return Ok(Removed::Kept);
        };
        let Some(tag) = self.description_tag(description, print).await? else {
          return Ok(Removed::Kept);
        };
        checked.push((description, tag));
      } else if self.session.exists(description).await? {
        // Interrupted before writing a description, or after deleting ours. A new one
        // may depend on the remaining files.
        return Ok(Removed::Kept);
      }
      for file in files {
        let thumbnail = file.as_str().strip_prefix(description.as_str()).is_some_and(|suffix| suffix.starts_with("-thumb."));
        let (expected, limit) = if thumbnail { (made.0.get(file).and_then(Option::as_deref), MAX_THUMBNAIL) } else { (recorded_digest(&self.folder, file), MAX_FILE) };
        if thumbnail && expected.is_none() {
          // Older versions recorded only the thumbnail's address. Its name hashes
          // the original, so it can never prove which thumbnail we wrote.
          if matches!(self.session.exists(file).await, Ok(false)) {
            made.0.remove(file);
            record(made);
          }
          continue;
        }
        let reply = match self.session.read_file(file, limit).await {
          Ok(reply) => reply,
          Err(PodError::NotFound) => {
            made.0.remove(file);
            record(made);
            continue;
          },
          Err(PodError::TooLarge) => return Ok(Removed::Kept),
          Err(error) => return Err(error),
        };
        let Some(tag) = reply.headers.get(ETAG).filter(|tag| strong_etag(tag)) else {
          return Ok(Removed::Kept);
        };
        if expected.is_none_or(|hash| sha256(&reply.body) != hash) {
          return Ok(Removed::Kept);
        }
        media.push((description, file, tag.clone()));
      }
    }
    // Check the whole item before the first DELETE. The server cannot remove several
    // resources atomically, so require each representation to be unchanged at deletion.
    for (description, tag) in checked {
      match self.session.remove(description, tag).await {
        Ok(true) => {},
        Ok(false) | Err(PodError::NotFound) => return Ok(Removed::Kept),
        Err(error) => return Err(error),
      }
      made.0.remove(description);
      record(made);
    }
    for (description, file, tag) in media {
      if self.session.exists(description).await? {
        return Ok(Removed::Kept);
      }
      match self.session.remove(file, tag).await {
        Ok(true) | Err(PodError::NotFound) => {},
        Ok(false) => return Ok(Removed::Kept),
        Err(error) => return Err(error),
      }
      made.0.remove(file);
      record(made);
    }
    Ok(if made.is_empty() { Removed::All } else { Removed::KeptThumbnail })
  }

  async fn description_tag(&self, description: &Url, expected: &str) -> Result<Option<HeaderValue>> {
    let (found, headers) = match self.session.read_graph(description).await {
      Ok(found) => found,
      Err(PodError::NotFound | PodError::TooLarge) => return Ok(None),
      Err(PodError::Unexpected(_)) => {
        let reply = self.session.read_file(description, http::MAX_DOCUMENT).await?;
        let Ok(graph) = rdf::parse(&reply.body, description) else {
          return Ok(None);
        };
        (graph, reply.headers)
      },
      Err(error) => return Err(error),
    };
    Ok(headers.get(ETAG).filter(|tag| strong_etag(tag) && fingerprint(&found) == expected).cloned())
  }

  fn month_folder(&self, created: DateTime<Utc>) -> Result<Url> {
    self.folder.join(&format!("{:04}/{:02}/", created.year(), created.month())).map_err(|_| PodError::unexpected("a date that can't be stored"))
  }

  fn require_inside(&self, url: &Url) -> Result<()> {
    match url.as_str().starts_with(self.folder.as_str()) {
      true => Ok(()),
      false => Err(PodError::unexpected("an address outside the library")),
    }
  }

  /// The months that hold something, newest first.
  pub async fn months(&self) -> Result<Vec<Month>> {
    let mut months = Vec::new();
    for (folder, year) in self.numbered(&self.folder, 4).await? {
      for (folder, month) in self.numbered(&folder, 2).await? {
        if let Ok(month @ 1..=12) = u8::try_from(month) {
          months.push(Month { year, month, folder });
        }
      }
    }
    months.sort();
    months.reverse();
    Ok(months)
  }

  /// The descriptions in a month, to [`Library::read`] one by one.
  pub async fn items(&self, month: &Month) -> Result<Vec<Url>> {
    let mut items: Vec<Url> = self.children(&month.folder).await?.into_iter().filter(|(_, name)| is_digest(name)).map(|(url, _)| url).collect();
    items.sort();
    Ok(items)
  }

  pub async fn read(&self, description: &Url) -> Result<Description> {
    self.require_inside(description)?;
    self.existing(description).await?.map(|(found, _)| found).ok_or(PodError::NotFound)
  }

  /// A stored file. Descriptions can be written by any app, so only files in this pod are opened.
  pub async fn open_file(&self, url: &Url) -> Result<Vec<u8>> {
    match url.as_str().starts_with(self.root.as_str()) {
      true => self.session.read_bytes(url, MAX_FILE).await,
      false => Err(PodError::unexpected("a file outside this pod")),
    }
  }

  async fn numbered(&self, folder: &Url, digits: usize) -> Result<Vec<(Url, u16)>> {
    let children = self.children(folder).await?;
    Ok(children.into_iter().filter_map(|(url, name)| name.strip_suffix('/').filter(|name| name.len() == digits && name.bytes().all(|c| c.is_ascii_digit())).and_then(|name| name.parse().ok()).map(|number| (url, number))).collect())
  }

  /// A folder's direct children, with their names.
  async fn children(&self, folder: &Url) -> Result<Vec<(Url, String)>> {
    let (graph, _) = self.session.read_graph(folder).await?;
    let children = rdf::links(&graph, &rdf::node(folder.as_str())?.into(), &format!("{}contains", rdf::LDP));
    Ok(children.iter().filter_map(|child| Some((Url::parse(child).ok().filter(http::is_safe)?, child.strip_prefix(folder.as_str())?.to_string()))).filter(|(_, name)| !name.trim_end_matches('/').contains('/')).collect())
  }
}

impl SaveBatch {
  /// Include earlier saves and interrupted writes in the search, even during a listing outage.
  pub fn remember(&mut self, library: &Library, saved: Option<&Saved>, made: &Made) {
    self.select(library);
    for url in saved.map(|saved| &saved.description).into_iter().chain(made.0.keys()) {
      if let Some(hash) = recorded_digest(library.folder(), url)
        && !self.folders.contains_key(hash)
        && let Ok(folder) = url.join(".")
      {
        self.folders.insert(hash.to_owned(), Arc::new(folder));
      }
    }
  }

  fn select(&mut self, library: &Library) {
    if self.library.as_ref() != Some(library.folder()) {
      self.library = Some(library.folder().clone());
      self.folders.clear();
    }
  }

  /// An upload of a pod file gets a new creation date. An undated file can also be retried in
  /// a different month. Keep the first file and its description, including a partial write.
  async fn destination(&mut self, library: &Library, month: Url, hash: &str, filename: &str, made: &Made, accept_unknown: bool) -> Result<(Url, Option<(Description, String)>)> {
    self.select(library);
    if let Some(existing) = library.existing(&place(&month, hash)?).await? {
      self.folders.insert(hash.to_owned(), Arc::new(month.clone()));
      return Ok((month, Some(existing)));
    }
    if let Some(previous) = self.folders.get(hash).filter(|folder| folder.as_ref() != &month)
      && let Some(existing) = library.existing(&place(previous, hash)?).await.map_err(previous_error)?
    {
      return Ok((previous.as_ref().clone(), Some(existing)));
    }

    // A positive match can save a search. Never cache absence, including a listing
    // failure. A local receipt may also outlive a directory listing.
    let mut orphan = None;
    for prior in library.months().await? {
      if prior.folder == month {
        continue;
      }
      let folder = Arc::new(prior.folder);
      match library.children(&folder).await {
        Ok(children) => {
          for (_, name) in children {
            if is_digest(&name) {
              self.folders.insert(name, folder.clone());
            } else if name == filename {
              orphan = Some(folder.as_ref().clone());
            }
          }
        },
        Err(err @ (PodError::SignedOut | PodError::Full)) => return Err(err),
        Err(_) => {
          // Check the two exact names. With no receipt and no readable listing or
          // child, only a server-wide index could distinguish an unseen duplicate
          // from an unrelated file. Preserve positive hints and let other files pass.
          if library.session.found_in_search(&place(&folder, hash)?).await? {
            self.folders.insert(hash.to_owned(), folder.clone());
          } else if library.session.found_in_search(&place(&folder, filename)?).await? {
            orphan = Some(folder.as_ref().clone());
          }
        },
      }
    }
    let listed = self.folders.get(hash).map(|folder| folder.as_ref().clone());
    let noted = made.folder_of(&library.folder, hash);
    let mut partial = None;
    for previous in [listed, noted, orphan].into_iter().flatten().filter(|folder| folder != &month) {
      library.require_private(&previous, accept_unknown, Check::Preflight).await.map_err(previous_error)?;
      if let Some(description) = library.existing(&place(&previous, hash)?).await.map_err(previous_error)? {
        return Ok((previous, Some(description)));
      }
      if partial.is_none() && library.session.exists(&place(&previous, filename)?).await.map_err(previous_error)? {
        partial = Some(previous);
      }
    }
    let destination = partial.unwrap_or(month);
    self.folders.insert(hash.to_owned(), Arc::new(destination.clone()));
    Ok((destination, None))
  }
}

// An unavailable match delays this item alone, not other files in the requested month.
fn previous_error(err: PodError) -> PodError {
  match err {
    PodError::Offline | PodError::Forbidden | PodError::WriteRefused => PodError::PreviousUnavailable,
    other => other,
  }
}

fn place(folder: &Url, name: &str) -> Result<Url> {
  folder.join(name).map_err(|_| PodError::unexpected("a name that can't be stored"))
}

fn is_digest(name: &str) -> bool {
  name.len() == 64 && name.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}

/// Only the three forms of name written by this library can be acted on after a restart.
fn recorded_digest<'a>(library: &Url, url: &'a Url) -> Option<&'a str> {
  let mut parts = url.as_str().strip_prefix(library.as_str())?.split('/');
  let (year, month, name) = (parts.next()?, parts.next()?, parts.next()?);
  if parts.next().is_some() || year.len() != 4 || month.len() != 2 || !year.bytes().chain(month.bytes()).all(|byte| byte.is_ascii_digit()) || !(1..=12).contains(&month.parse::<u8>().ok()?) {
    return None;
  }
  let (hash, suffix) = name.split_at_checked(64)?;
  if !is_digest(hash) {
    return None;
  }
  if !suffix.is_empty() {
    let extension = suffix.strip_prefix("-thumb").unwrap_or(suffix).strip_prefix('.')?;
    if matches!(extension, "" | "acl" | "acr") || !extension.bytes().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit()) {
      return None;
    }
  }
  Some(hash)
}

#[derive(PartialEq, Eq)]
enum Making {
  New,
  Found,
}

/// Makes an item's files and keeps its [`Made`] list true.
struct Maker<'a> {
  library: &'a Library,
  month: &'a Url,
  accept_unknown: bool,
  made: &'a mut Made,
  record: &'a (dyn Fn(&Made) + Send + Sync),
}

impl Maker<'_> {
  async fn save(mut self, new: &NewFile, file_type: filetype::FileType, hash: &str, filename: &str, existing: Option<(Description, String)>) -> Result<Saved> {
    // Sharing can change while the file downloads or earlier months are searched. Only a
    // fresh answer for the actual destination counts when it is time to write.
    let month = self.month;
    self.library.require_private(month, self.accept_unknown, Check::Saving).await?;
    let (description_url, file_url) = (place(month, hash)?, place(month, filename)?);

    let small = new.thumbnail.as_ref().filter(|bytes| bytes.len() <= MAX_THUMBNAIL).and_then(|bytes| Some((bytes, filetype::identify(bytes, None).filter(|found| found.kind == Kind::Image)?)));
    let small = match small {
      Some((bytes, found)) => Some((bytes, FileLink { url: place(month, &format!("{hash}-thumb{}", found.extension))?, mime: Some(found.mime.to_string()) }, found.mime)),
      None => None,
    };
    let mut details = new.details.clone();
    if !matches!(file_type.kind, Kind::Video | Kind::Audio) {
      details.duration = None;
    }
    let description = Description { url: description_url.clone(), kind: file_type.kind, file: FileLink { url: file_url.clone(), mime: Some(file_type.mime.to_string()) }, thumbnail: small.as_ref().map(|(_, link, _)| link.clone()), details };
    let turtle = description.to_turtle()?;
    let print = fingerprint(&rdf::parse(&turtle, &description_url)?);

    if let Some((existing, found)) = existing {
      self.confirm(&description_url, &found, &print);
      if let Some((bytes, link, _)) = &small
        && self.made.0.get(&link.url).and_then(Option::as_deref).is_some_and(|noted| !is_digest(noted))
      {
        let digest = sha256(&self.library.session.read_bytes(&link.url, MAX_THUMBNAIL).await?);
        self.confirm(&link.url, &digest, &sha256(bytes));
      }
      if existing.kind != file_type.kind || !existing.file.url.as_str().starts_with(&format!("{description_url}.")) {
        // It describes some other file, so this one would not be saved.
        return Err(PodError::Conflict);
      }
      if existing.file.url == file_url {
        self.original(&file_url, file_type.mime, &new.bytes).await?;
      } else if self.library.open_file(&existing.file.url).await?.as_slice() != new.bytes.as_ref() {
        return Err(PodError::Conflict);
      }
      return Ok(Saved { description: description_url, file: existing.file.url, thumbnail: existing.thumbnail.map(|thumbnail| thumbnail.url) });
    }

    self.original(&file_url, file_type.mime, &new.bytes).await?;
    if let Some((bytes, link, mime)) = small
      && self.make(&link.url, mime, bytes.clone(), Some(sha256(bytes))).await? == Making::Found
      && self.library.session.read_bytes(&link.url, MAX_THUMBNAIL).await?.as_slice() != bytes.as_ref()
    {
      self.disown(&link.url);
      return Err(PodError::Conflict);
    }
    if self.make(&description_url, "text/turtle", turtle.into(), Some(print.clone())).await? == Making::Found {
      let (existing, found) = self.library.existing(&description_url).await?.ok_or(PodError::Conflict)?;
      self.confirm(&description_url, &found, &print);
      if existing.file.url != file_url || existing.kind != file_type.kind {
        return Err(PodError::Conflict);
      }
      return Ok(Saved { description: description_url, file: file_url, thumbnail: existing.thumbnail.map(|thumbnail| thumbnail.url) });
    }
    Ok(Saved { description: description_url, file: file_url, thumbnail: description.thumbnail.map(|thumbnail| thumbnail.url) })
  }

  /// A digest in the name is a hint, not proof. A competing write or interrupted transfer
  /// must not turn the wrong content into a successful save.
  async fn original(&mut self, url: &Url, mime: &'static str, bytes: &Bytes) -> Result<()> {
    if self.make(url, mime, bytes.clone(), None).await? == Making::Found && self.library.session.read_bytes(url, MAX_FILE).await?.as_slice() != bytes.as_ref() {
      self.disown(url);
      return Err(PodError::Conflict);
    }
    Ok(())
  }

  async fn make(&mut self, url: &Url, mime: &'static str, bytes: Bytes, print: Option<String>) -> Result<Making> {
    // Asked first because some servers ignore the condition that keeps `create` from replacing.
    if self.library.session.exists(url).await? {
      return Ok(Making::Found);
    }
    // Sharing may change during HEAD or a previous PUT. Solid cannot condition a PUT
    // on a separate access document, so check afresh at the last possible point.
    self.library.require_private(self.month, self.accept_unknown, Check::Saving).await?;
    // From an earlier try that never got an answer, and that can still arrive.
    let previous = self.made.0.insert(url.clone(), print);
    (self.record)(self.made);
    let status = match self.library.session.put_new(url, mime, bytes).await {
      Ok(status) => status,
      // No answer: the file may be there.
      Err(PodError::Offline) => return Err(PodError::Offline),
      Err(error) => {
        self.restore(url, previous);
        return Err(error);
      },
    };
    if status.is_success() {
      return Ok(Making::New);
    }
    let error = match http::failure(status) {
      PodError::Forbidden => PodError::WriteRefused,
      other => other,
    };
    if error == PodError::Conflict {
      // A competing create won. Even a retry with the same bytes cannot claim it.
      self.disown(url);
      if self.library.session.exists(url).await? {
        return Ok(Making::Found);
      }
    } else if !http::may_have_happened(status) {
      self.restore(url, previous);
    }
    Err(error)
  }

  fn restore(&mut self, url: &Url, previous: Option<Option<String>>) {
    if let Some(noted) = previous {
      self.made.0.insert(url.clone(), noted);
      (self.record)(self.made);
    } else {
      self.disown(url);
    }
  }

  /// A retry may have newer details. Compare the stored file with the original receipt.
  fn confirm(&mut self, url: &Url, found: &str, prepared: &str) {
    match self.made.0.get_mut(url) {
      None => {},
      Some(Some(noted)) if noted == found => {},
      // Older receipts used another representation. Upgrade one only after the entire
      // description matched the document this app prepared.
      Some(Some(noted)) if !is_digest(noted) && found == prepared => {
        *noted = found.to_owned();
        (self.record)(self.made);
      },
      Some(_) => self.disown(url),
    }
  }

  fn disown(&mut self, url: &Url) {
    if self.made.0.remove(url).is_some() {
      (self.record)(self.made);
    }
  }
}

/// What a document says, whatever way and order it is written in.
fn fingerprint(graph: &oxrdf::Graph) -> String {
  let mut statements: Vec<String> = graph.iter().map(|statement| statement.to_string()).collect();
  statements.sort_unstable();
  sha256(statements.join("\n").as_bytes())
}

/// If-Match uses strong comparison. Never echo a wildcard or a list supplied by a server.
fn strong_etag(value: &HeaderValue) -> bool {
  let bytes = value.as_bytes();
  bytes.len() >= 2 && bytes.first() == Some(&b'"') && bytes.last() == Some(&b'"') && !bytes[1..bytes.len() - 1].contains(&b'"')
}

fn sha256(bytes: &[u8]) -> String {
  Sha256::digest(bytes).iter().fold(String::with_capacity(64), |mut text, byte| {
    let _ = write!(text, "{byte:02x}");
    text
  })
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
  mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

#[cfg(test)]
#[path = "library_tests.rs"]
mod tests;
