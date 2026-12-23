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
//! [`Wrote`] records what this app made, because that is all it may later delete.

use std::collections::HashMap;
use std::fmt::Write;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use bytes::Bytes;
use chrono::{DateTime, Datelike, Utc};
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
/// How long an answer about who can see a folder is relied on.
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

/// A file to save.
pub struct NewFile {
  pub bytes: Bytes,
  /// What the file was called, for the few formats that can't be told from their bytes.
  pub declared_extension: Option<String>,
  pub thumbnail: Option<Bytes>,
  pub details: Details,
}

/// Which files this app created, as opposed to finding them already there.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Wrote {
  #[serde(default)]
  pub file: bool,
  #[serde(default)]
  pub thumbnail: bool,
  #[serde(default)]
  pub description: bool,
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
        Ok(()) | Err(PodError::Conflict) => {},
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

  /// Who else can see what is saved. Answers are kept for a minute.
  pub async fn visibility(&self) -> Result<Visibility> {
    self.visibility_of(&self.folder).await
  }

  async fn visibility_of(&self, folder: &Url) -> Result<Visibility> {
    let known = lock(&self.visibility).get(folder).filter(|(_, at)| at.elapsed() < VISIBILITY_AGE).map(|(known, _)| *known);
    if let Some(known) = known {
      return Ok(known);
    }
    let found = self.session.visibility(folder).await?;
    lock(&self.visibility).insert(folder.clone(), (found, Instant::now()));
    Ok(found)
  }

  /// Saves a file, with its description beside it. Saving the same file again finds the first copy.
  ///
  /// `wrote` is updated as each part is created, so the caller can record it even when a later part
  /// fails; passing it back in when trying again keeps the record whole. Nothing is sent to a folder
  /// that others can see, nor to one whose rules can't be read unless `accept_unknown` says the
  /// person has agreed to that.
  pub async fn save(&self, new: &NewFile, accept_unknown: bool, wrote: &mut Wrote) -> Result<Saved> {
    if new.bytes.len() > MAX_FILE {
      return Err(PodError::TooLarge);
    }
    let file_type = filetype::identify(&new.bytes, new.declared_extension.as_deref()).ok_or(PodError::Unsupported)?;
    let hash = sha256(&new.bytes);
    let created = new.details.created.unwrap_or_else(Utc::now);
    let month = self.month_folder(created)?;
    self.require_private(&month, accept_unknown).await?;

    let place = |name: String| month.join(&name).map_err(|_| PodError::unexpected("a name that can't be stored"));
    let (description_url, file_url) = (place(hash.clone())?, place(format!("{hash}{}", file_type.extension))?);

    if let Some(existing) = self.existing(&description_url).await? {
      // Somebody, perhaps this app on another computer, already described this file.
      if existing.file.url == file_url && !self.session.exists(&file_url).await? {
        self.create_file(&file_url, file_type.mime, &new.bytes, &hash, &mut wrote.file).await?;
      }
      return Ok(Saved { description: description_url, file: existing.file.url, thumbnail: existing.thumbnail.map(|thumbnail| thumbnail.url) });
    }

    self.create_file(&file_url, file_type.mime, &new.bytes, &hash, &mut wrote.file).await?;
    let thumbnail = match &new.thumbnail {
      Some(bytes) if bytes.len() <= MAX_THUMBNAIL => match filetype::identify(bytes, None).filter(|thumbnail| thumbnail.kind == Kind::Image) {
        Some(thumbnail) => {
          let url = place(format!("{hash}-thumb{}", thumbnail.extension))?;
          match self.session.create(&url, thumbnail.mime, bytes.clone()).await {
            Ok(()) => wrote.thumbnail = true,
            Err(PodError::Conflict) => {},
            Err(error) => return Err(error),
          }
          Some(FileLink { url, mime: Some(thumbnail.mime.to_string()) })
        },
        None => None,
      },
      _ => None,
    };

    let mut details = new.details.clone();
    if !matches!(file_type.kind, Kind::Video | Kind::Audio) {
      details.duration = None;
    }
    let description = Description { url: description_url.clone(), kind: file_type.kind, file: FileLink { url: file_url.clone(), mime: Some(file_type.mime.to_string()) }, thumbnail, details };
    match self.session.create(&description_url, "text/turtle", description.to_turtle()?).await {
      Ok(()) => wrote.description = true,
      Err(PodError::Conflict) => {},
      Err(error) => return Err(error),
    }
    Ok(Saved { description: description_url, file: file_url, thumbnail: description.thumbnail.map(|thumbnail| thumbnail.url) })
  }

  async fn require_private(&self, month: &Url, accept_unknown: bool) -> Result<()> {
    // The month's own rules decide once it exists; until then it takes them from the library.
    let visibility = match self.visibility_of(&self.folder).await? {
      Visibility::Shared => Visibility::Shared,
      library => match self.session.exists(month).await? {
        true => self.visibility_of(month).await?,
        false => library,
      },
    };
    match visibility {
      Visibility::Private => Ok(()),
      Visibility::Unknown if accept_unknown => Ok(()),
      Visibility::Unknown => Err(PodError::MaybeShared),
      Visibility::Shared => Err(PodError::Shared),
    }
  }

  async fn existing(&self, description: &Url) -> Result<Option<Description>> {
    match self.session.read_graph(description).await {
      Ok((graph, _)) => Description::from_graph(description, &graph).map(Some).ok_or(PodError::Conflict),
      Err(PodError::NotFound) => Ok(None),
      Err(error) => Err(error),
    }
  }

  async fn create_file(&self, url: &Url, mime: &'static str, bytes: &Bytes, hash: &str, wrote: &mut bool) -> Result<()> {
    match self.session.create(url, mime, bytes.clone()).await {
      Ok(()) => {
        *wrote = true;
        Ok(())
      },
      // The name promises the content, so make sure it is true before relying on it.
      Err(PodError::Conflict) => match sha256(&self.session.read_bytes(url, MAX_FILE).await?) == hash {
        true => Ok(()),
        false => Err(PodError::Conflict),
      },
      Err(error) => Err(error),
    }
  }

  /// Deletes the parts of a saved file that this app created, and only those.
  pub async fn delete(&self, saved: &Saved, wrote: Wrote) -> Result<()> {
    // The description goes first, so a half-finished delete never leaves one pointing at nothing.
    let parts = [(Some(&saved.description), wrote.description), (Some(&saved.file), wrote.file), (saved.thumbnail.as_ref(), wrote.thumbnail)];
    for (url, _) in parts.into_iter().filter(|(_, wrote)| *wrote) {
      if let Some(url) = url {
        self.require_inside(url)?;
        self.session.remove(url).await?;
      }
    }
    Ok(())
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
    let mut items: Vec<Url> = self.children(&month.folder).await?.into_iter().filter(|(_, name)| name.len() == 64 && name.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))).map(|(url, _)| url).collect();
    items.sort();
    Ok(items)
  }

  pub async fn read(&self, description: &Url) -> Result<Description> {
    self.require_inside(description)?;
    self.existing(description).await?.ok_or(PodError::NotFound)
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

fn sha256(bytes: &[u8]) -> String {
  Sha256::digest(bytes).iter().fold(String::with_capacity(64), |mut text, byte| {
    let _ = write!(text, "{byte:02x}");
    text
  })
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
  mutex.lock().unwrap_or_else(PoisonError::into_inner)
}
