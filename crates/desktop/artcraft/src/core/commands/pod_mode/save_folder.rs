//! Local destinations for a selection from My pod.

use std::fs;
use std::io;
use std::io::Write;
#[cfg(target_os = "linux")]
use std::os::fd::AsRawFd;
#[cfg(target_os = "linux")]
use std::os::unix::fs::OpenOptionsExt;
#[cfg(unix)]
use std::os::unix::fs::MetadataExt;
#[cfg(windows)]
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tempfile::NamedTempFile;

/// Drop access left behind by a reloaded or closed window. A slow selection can keep making progress.
const IDLE_LIMIT: Duration = Duration::from_secs(15 * 60);
/// Bound work even in a directory deliberately filled with the same name.
const MAX_NAMES: u32 = 10_000;
/// Linux O_PATH pins the directory for metadata and /proc/self/fd without opening it for listing.
#[cfg(target_os = "linux")]
const O_PATH: i32 = 0o10000000;

/// Only the native chooser supplies a path. The main window gets a random id scoped to this batch.
#[derive(Default)]
pub struct SaveFolder {
  current: Mutex<Option<Selection>>,
}

struct Selection {
  id: String,
  directory: Arc<Destination>,
  remaining: u32,
  last_used: Instant,
}

/// Keep the directory open through the last blocking write, even after the batch id expires.
pub struct Destination {
  path: PathBuf,
  handle: fs::File,
}

impl SaveFolder {
  pub fn begin(&self, id: String, directory: PathBuf, count: u32) -> io::Result<()> {
    if count < 2 || !directory.is_absolute() {
      return Err(io::ErrorKind::InvalidInput.into());
    }
    let directory = Arc::new(Destination::open(directory)?);
    let mut current = self.current.lock().map_err(|_| io::Error::other("unavailable"))?;
    *current = Some(Selection { id, directory, remaining: count, last_used: Instant::now() });
    Ok(())
  }

  /// A refused, stale or exhausted request must never fall back to a per-file dialog.
  pub fn destination(&self, id: &str) -> Option<Arc<Destination>> {
    let mut current = self.current.lock().ok()?;
    let selection = current.as_mut()?;
    if selection.last_used.elapsed() >= IDLE_LIMIT {
      *current = None;
      return None;
    }
    if selection.id != id {
      return None;
    }
    let directory = selection.directory.clone();
    selection.last_used = Instant::now();
    selection.remaining -= 1;
    if selection.remaining == 0 {
      *current = None;
    }
    Some(directory)
  }

  pub fn close(&self, id: &str) {
    if let Ok(mut current) = self.current.lock() {
      if current.as_ref().is_some_and(|selection| selection.id == id) {
        *current = None;
      }
    }
  }
}

impl Destination {
  fn open(path: PathBuf) -> io::Result<Self> {
    let path = path.canonicalize()?;
    let mut options = fs::File::options();
    options.read(true);
    #[cfg(target_os = "linux")]
    options.custom_flags(O_PATH);
    // Open the directory itself and keep Windows from renaming or removing it while in use.
    #[cfg(windows)]
    options.custom_flags(0x02000000 /* FILE_FLAG_BACKUP_SEMANTICS */).share_mode(1 | 2);
    let handle = options.open(&path)?;
    if !handle.metadata()?.is_dir() {
      return Err(io::ErrorKind::InvalidInput.into());
    }
    Ok(Self { path, handle })
  }

  fn checked_path(&self) -> io::Result<PathBuf> {
    let selected = self.handle.metadata()?;
    let current = self.path.metadata()?;
    #[cfg(unix)]
    let same = (selected.dev(), selected.ino()) == (current.dev(), current.ino());
    #[cfg(windows)]
    let same = selected.creation_time() == current.creation_time();
    if !same || !current.is_dir() {
      return Err(io::Error::other("chosen folder changed"));
    }
    // On Linux resolve the actual writes through the handle, even during a concurrent rename.
    #[cfg(target_os = "linux")]
    return Ok(PathBuf::from(format!("/proc/self/fd/{}", self.handle.as_raw_fd())));
    #[cfg(not(target_os = "linux"))]
    Ok(self.path.clone())
  }
}

/// The command has already applied the same name and extension checks as the single-file dialog.
pub fn write_unique(directory: &Destination, name: &str, bytes: &[u8]) -> io::Result<()> {
  create_unique(directory, name, |file| {
    file.write_all(bytes)?;
    file.sync_all()
  })
}

fn create_unique(
  directory: &Destination,
  name: &str,
  write: impl FnOnce(&mut fs::File) -> io::Result<()>,
) -> io::Result<()> {
  if name.contains(['/', '\\', ':']) || name.starts_with('.') {
    return Err(io::ErrorKind::InvalidInput.into());
  }
  let (stem, extension) = name.rsplit_once('.').ok_or(io::ErrorKind::InvalidInput)?;
  // Never clean up a final filename. Another editor may have saved to it during the write.
  let mut staged = NamedTempFile::new_in(directory.checked_path()?)?;
  let result = write(staged.as_file_mut());
  if let Err(error) = staged.reopen() {
    // The temporary name may no longer point to our file either.
    staged.disable_cleanup(true);
    result?;
    return Err(error);
  }
  result?;
  let directory = directory.checked_path()?;
  for number in 1..=MAX_NAMES {
    let path = if number == 1 {
      directory.join(name)
    } else {
      directory.join(format!("{stem} ({number}).{extension}"))
    };
    match staged.persist_noclobber(&path) {
      Ok(_) => return Ok(()),
      Err(error) => {
        // Windows can report access denied for an existing directory or a read-only entry.
        let kind = error.error.kind();
        if kind != io::ErrorKind::AlreadyExists
          && !(kind == io::ErrorKind::PermissionDenied && path.symlink_metadata().is_ok())
        {
          return Err(error.error);
        }
        staged = error.file;
      },
    }
  }
  Err(io::ErrorKind::AlreadyExists.into())
}

#[cfg(test)]
mod tests {
  use super::*;
  use std::sync::atomic::{AtomicU32, Ordering};

  mod collisions {
    use super::*;

    #[test]
    fn preserves_existing_files_and_every_copy_with_the_same_name() {
      let directory = TestFolder::new();
      let dir = &directory.0;
      fs::write(dir.join("Sky.png"), b"original").unwrap();
      fs::write(dir.join("Sky (2).png"), b"earlier").unwrap();
      write_unique(&directory.open(), "Sky.png", b"morning").unwrap();
      write_unique(&directory.open(), "Sky.png", b"evening").unwrap();
      assert_eq!(fs::read(dir.join("Sky.png")).unwrap(), b"original");
      assert_eq!(fs::read(dir.join("Sky (2).png")).unwrap(), b"earlier");
      assert_eq!(fs::read(dir.join("Sky (3).png")).unwrap(), b"morning");
      assert_eq!(fs::read(dir.join("Sky (4).png")).unwrap(), b"evening");
    }

    #[test]
    fn simultaneous_saves_keep_their_own_bytes_and_the_extension() {
      let directory = TestFolder::new();
      let dir = &directory.0;
      let name = format!("{}.draft.png", "海".repeat(62));
      let destination = &directory.open();
      std::thread::scope(|scope| {
        for byte in 0..8 {
          let name = &name;
          scope.spawn(move || write_unique(destination, name, &[byte]).unwrap());
        }
      });
      let mut found = Vec::new();
      for item in fs::read_dir(dir).unwrap() {
        let path = item.unwrap().path();
        assert_eq!(path.extension().unwrap(), "png");
        found.push(fs::read(path).unwrap());
      }
      found.sort();
      assert_eq!(found, (0..8).map(|n| vec![n]).collect::<Vec<_>>());
    }

    #[cfg(unix)]
    #[test]
    fn does_not_follow_links_or_replace_them() {
      let directory = TestFolder::new();
      let dir = &directory.0;
      let other = dir.join("elsewhere");
      fs::write(&other, b"untouched").unwrap();
      std::os::unix::fs::symlink(&other, dir.join("Sky.png")).unwrap();
      write_unique(&directory.open(), "Sky.png", b"new").unwrap();
      assert!(dir.join("Sky.png").is_symlink());
      assert_eq!(fs::read(other).unwrap(), b"untouched");
      assert_eq!(fs::read(dir.join("Sky (2).png")).unwrap(), b"new");
    }
  }

  #[test]
  fn removes_only_the_new_file_after_a_partial_write() {
    let directory = TestFolder::new();
    let dir = &directory.0;
    fs::write(dir.join("Sky.png"), b"original").unwrap();
    let result = create_unique(&directory.open(), "Sky.png", |file| {
      file.write_all(b"partial")?;
      Err(io::ErrorKind::StorageFull.into())
    });
    assert_eq!(result.unwrap_err().kind(), io::ErrorKind::StorageFull);
    assert_eq!(fs::read(dir.join("Sky.png")).unwrap(), b"original");
    assert_eq!(fs::read_dir(dir).unwrap().count(), 1);
  }

  #[test]
  fn a_failed_write_never_unlinks_another_editors_completed_save() {
    let directory = TestFolder::new();
    let dir = &directory.0;
    let replacement = dir.join("other.png");
    let target = dir.join("Sky.png");
    fs::write(&replacement, b"completed elsewhere").unwrap();
    let result = create_unique(&directory.open(), "Sky.png", |file| {
      file.write_all(b"partial")?;
      fs::rename(&replacement, &target)?;
      Err(io::ErrorKind::StorageFull.into())
    });
    assert_eq!(result.unwrap_err().kind(), io::ErrorKind::StorageFull);
    assert_eq!(fs::read(target).unwrap(), b"completed elsewhere");
  }

  mod selection {
    use super::*;

    #[cfg(target_os = "linux")]
    #[test]
    fn a_batch_can_save_without_permission_to_list_the_folder() {
      use std::os::unix::fs::PermissionsExt;

      let chosen = TestFolder::new();
      let folders = SaveFolder::default();
      fs::set_permissions(&chosen.0, fs::Permissions::from_mode(0o300)).unwrap();
      let result = folders.begin("batch".into(), chosen.0.clone(), 2).and_then(|()| {
        write_unique(&folders.destination("batch").unwrap(), "Sky.png", b"first")?;
        write_unique(&folders.destination("batch").unwrap(), "Sky.png", b"second")
      });
      fs::set_permissions(&chosen.0, fs::Permissions::from_mode(0o700)).unwrap();
      result.unwrap();
      assert_eq!(fs::read(chosen.0.join("Sky.png")).unwrap(), b"first");
      assert_eq!(fs::read(chosen.0.join("Sky (2).png")).unwrap(), b"second");
    }

    #[cfg(unix)]
    #[test]
    fn stops_if_the_chosen_folder_moves_during_a_write() {
      let parent = TestFolder::new();
      let chosen = parent.0.join("chosen");
      let moved = parent.0.join("moved");
      fs::create_dir(&chosen).unwrap();
      let folders = SaveFolder::default();
      folders.begin("batch".into(), chosen.clone(), 2).unwrap();
      let destination = folders.destination("batch").unwrap();
      let result = create_unique(&destination, "Sky.png", |file| {
        file.write_all(b"new")?;
        fs::rename(&chosen, &moved)?;
        fs::create_dir(&chosen)?;
        Ok(())
      });
      assert!(result.is_err());
      assert_eq!(fs::read_dir(chosen).unwrap().count(), 0);
      assert!(!moved.join("Sky.png").exists());
    }

    #[cfg(unix)]
    #[test]
    fn refuses_a_different_directory_at_the_chosen_path_even_after_dispatch() {
      for dispatched in [false, true] {
        let parent = TestFolder::new();
        let chosen = parent.0.join("chosen");
        let moved = parent.0.join("moved");
        fs::create_dir(&chosen).unwrap();
        let folders = SaveFolder::default();
        folders.begin("batch".into(), chosen.clone(), 2).unwrap();
        write_unique(&folders.destination("batch").unwrap(), "Sky.png", b"first").unwrap();
        let pending = dispatched.then(|| folders.destination("batch").unwrap());
        fs::rename(&chosen, &moved).unwrap();
        fs::create_dir(&chosen).unwrap();
        if let Some(second) = pending.or_else(|| folders.destination("batch")) {
          assert!(write_unique(&second, "Woods.png", b"second").is_err());
        }
        assert_eq!(fs::read_dir(chosen).unwrap().count(), 0);
        assert_eq!(fs::read(moved.join("Sky.png")).unwrap(), b"first");
      }
    }

    #[test]
    fn limits_the_selection_and_never_reuses_a_previous_one() {
      let directory = TestFolder::new();
      let dir = &directory.0;
      let folders = SaveFolder::default();
      let expected = dir.canonicalize().unwrap();
      folders.begin("first".into(), dir.clone(), 2).unwrap();
      assert!(folders.destination("other").is_none());
      assert_eq!(folders.destination("first").unwrap().path, expected);
      folders.begin("second".into(), dir.clone(), 2).unwrap();
      folders.close("first");
      assert!(folders.destination("first").is_none());
      assert_eq!(folders.destination("second").unwrap().path, expected);
      assert_eq!(folders.destination("second").unwrap().path, expected);
      assert!(folders.destination("second").is_none());
    }

    #[test]
    fn stops_accepting_files_on_close_or_inactivity() {
      let directory = TestFolder::new();
      let folders = SaveFolder::default();
      folders.begin("closed".into(), directory.0.clone(), 2).unwrap();
      folders.close("closed");
      assert!(folders.destination("closed").is_none());
      folders.begin("expired".into(), directory.0.clone(), 2).unwrap();
      folders.current.lock().unwrap().as_mut().unwrap().last_used -= IDLE_LIMIT;
      assert!(folders.destination("expired").is_none());
    }

    #[test]
    fn a_suggestion_cannot_choose_a_directory() {
      let directory = TestFolder::new();
      let dir = &directory.0;
      for name in ["../outside.png", "folder/choice.jpg", r"..\outside.bin", "C:device.png"] {
        assert_eq!(write_unique(&directory.open(), name, &[]).unwrap_err().kind(), io::ErrorKind::InvalidInput);
      }
      assert_eq!(fs::read_dir(dir).unwrap().count(), 0);
    }
  }

  struct TestFolder(PathBuf);

  impl TestFolder {
    fn open(&self) -> Destination {
      Destination::open(self.0.clone()).unwrap()
    }

    fn new() -> Self {
      static NEXT: AtomicU32 = AtomicU32::new(0);
      let dir = std::env::temp_dir().join(format!(
        "artcraft-save-{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
      ));
      fs::create_dir(&dir).unwrap();
      Self(dir)
    }
  }

  impl Drop for TestFolder {
    fn drop(&mut self) {
      fs::remove_dir_all(&self.0).unwrap();
    }
  }
}
