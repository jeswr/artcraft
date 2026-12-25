//! Local destinations for a selection from My pod.

use std::fs;
use std::io;
use std::io::Write;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// Drop access left behind by a reloaded or closed window. A slow selection can keep making progress.
const IDLE_LIMIT: Duration = Duration::from_secs(15 * 60);
/// Bound work even in a directory deliberately filled with the same name.
const MAX_NAMES: u32 = 10_000;

/// Only the native chooser supplies a path. The main window gets a random id scoped to this batch.
#[derive(Default)]
pub struct SaveFolder {
  current: Mutex<Option<Selection>>,
}

struct Selection {
  id: String,
  directory: PathBuf,
  remaining: u32,
  last_used: Instant,
}

impl SaveFolder {
  pub fn begin(&self, id: String, directory: PathBuf, count: u32) -> io::Result<()> {
    if count < 2 || !directory.is_absolute() || !directory.is_dir() {
      return Err(io::ErrorKind::InvalidInput.into());
    }
    let mut current = self.current.lock().map_err(|_| io::Error::other("unavailable"))?;
    *current = Some(Selection { id, directory, remaining: count, last_used: Instant::now() });
    Ok(())
  }

  /// A refused, stale or exhausted request must never fall back to a per-file dialog.
  pub fn destination(&self, id: &str) -> Option<PathBuf> {
    let mut current = self.current.lock().ok()?;
    let selection = current.as_mut()?;
    if selection.last_used.elapsed() >= IDLE_LIMIT {
      *current = None;
      return None;
    }
    if selection.id != id {
      return None;
    }
    let path = selection.directory.clone();
    selection.last_used = Instant::now();
    selection.remaining -= 1;
    if selection.remaining == 0 {
      *current = None;
    }
    Some(path)
  }

  pub fn close(&self, id: &str) {
    if let Ok(mut current) = self.current.lock() {
      if current.as_ref().is_some_and(|selection| selection.id == id) {
        *current = None;
      }
    }
  }
}

/// The command has already applied the same name and extension checks as the single-file dialog.
/// Reserve the final name in one exclusive open. A check followed by a rename could overwrite a
/// file saved at the same time. This also works on removable drives without hard links.
pub fn write_unique(directory: &Path, name: &str, bytes: &[u8]) -> io::Result<()> {
  create_unique(directory, name, |file| {
    file.write_all(bytes)?;
    file.sync_all()
  })
}

fn create_unique(
  directory: &Path,
  name: &str,
  write: impl FnOnce(&mut fs::File) -> io::Result<()>,
) -> io::Result<()> {
  if name.contains(['/', '\\', ':']) || name.starts_with('.') {
    return Err(io::ErrorKind::InvalidInput.into());
  }
  let (stem, extension) = name.rsplit_once('.').ok_or(io::ErrorKind::InvalidInput)?;
  for number in 1..=MAX_NAMES {
    let path = if number == 1 {
      directory.join(name)
    } else {
      directory.join(format!("{stem} ({number}).{extension}"))
    };
    let mut file = match fs::File::create_new(&path) {
      Ok(file) => file,
      Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
      // Windows can report access denied for an existing directory or a read-only entry.
      Err(error) if error.kind() == io::ErrorKind::PermissionDenied && path.symlink_metadata().is_ok() => {
        continue
      },
      Err(error) => return Err(error),
    };
    let result = write(&mut file);
    drop(file);
    if result.is_err() {
      let _ = fs::remove_file(path);
    }
    return result;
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
      write_unique(dir, "Sky.png", b"morning").unwrap();
      write_unique(dir, "Sky.png", b"evening").unwrap();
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
      std::thread::scope(|scope| {
        for byte in 0..8 {
          let name = &name;
          scope.spawn(move || write_unique(dir, name, &[byte]).unwrap());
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
      write_unique(dir, "Sky.png", b"new").unwrap();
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
    let result = create_unique(dir, "Sky.png", |file| {
      file.write_all(b"partial")?;
      Err(io::ErrorKind::StorageFull.into())
    });
    assert_eq!(result.unwrap_err().kind(), io::ErrorKind::StorageFull);
    assert_eq!(fs::read(dir.join("Sky.png")).unwrap(), b"original");
    assert_eq!(fs::read_dir(dir).unwrap().count(), 1);
  }

  mod selection {
    use super::*;

    #[test]
    fn limits_the_selection_and_never_reuses_a_previous_one() {
      let directory = TestFolder::new();
      let dir = &directory.0;
      let folders = SaveFolder::default();
      folders.begin("first".into(), dir.clone(), 2).unwrap();
      assert_eq!(folders.destination("other"), None);
      assert_eq!(folders.destination("first").as_ref(), Some(dir));
      folders.begin("second".into(), dir.clone(), 2).unwrap();
      folders.close("first");
      assert_eq!(folders.destination("first"), None);
      assert_eq!(folders.destination("second").as_ref(), Some(dir));
      assert_eq!(folders.destination("second").as_ref(), Some(dir));
      assert_eq!(folders.destination("second"), None);
    }

    #[test]
    fn stops_accepting_files_on_close_or_inactivity() {
      let directory = TestFolder::new();
      let folders = SaveFolder::default();
      folders.begin("closed".into(), directory.0.clone(), 2).unwrap();
      folders.close("closed");
      assert_eq!(folders.destination("closed"), None);
      folders.begin("expired".into(), directory.0.clone(), 2).unwrap();
      folders.current.lock().unwrap().as_mut().unwrap().last_used -= IDLE_LIMIT;
      assert_eq!(folders.destination("expired"), None);
    }

    #[test]
    fn a_suggestion_cannot_choose_a_directory() {
      let directory = TestFolder::new();
      let dir = &directory.0;
      for name in ["../outside.png", "folder/choice.jpg", r"..\outside.bin", "C:device.png"] {
        assert_eq!(write_unique(dir, name, &[]).unwrap_err().kind(), io::ErrorKind::InvalidInput);
      }
      assert_eq!(fs::read_dir(dir).unwrap().count(), 0);
    }
  }

  struct TestFolder(PathBuf);

  impl TestFolder {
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
