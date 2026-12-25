// AUTHORED-BY Claude Opus 5.5
//! Saves a pod item to the person's computer. The page reads the file from the pod itself (Rust has
//! no pod credentials and is never asked to fetch anything) and sends the BYTES in the request body,
//! with a suggested file name. For a single file the person chooses a name in the native dialog.
//! A batch supplies the id of a folder the person already chose. Only the main window may ask.
//! The page never supplies a path.
//!
//! The request body is the file itself, unframed. The suggested name travels in the `x-pod-name`
//! request header, percent-encoded (`encodeURIComponent`). The file is written from the borrowed
//! body on Tauri's default multi-thread runtime. A current-thread runtime copies the body for the
//! blocking worker.
//!
//! The size cap is checked here only after Tauri has read the whole body into memory: that is how
//! its IPC works, and only code in the main window can send one. The page checks the cap before it
//! sends anything.

use std::fs;
use std::io;
use std::io::Write;
use std::path::Path;
use std::path::PathBuf;

use log::warn;
use serde_derive::Serialize;
use tauri::ipc::InvokeBody;
use tauri::ipc::Request;
use tauri::Manager;
use tauri::State;
use tauri::WebviewWindow;
use tauri_plugin_dialog::DialogExt;
use tokio::runtime::Handle;
use tokio::runtime::RuntimeFlavor;

use crate::core::windows::main_window::constants::MAIN_WINDOW_NAME;
use super::save_folder::{write_unique, SaveFolder};

/// The largest file saved, matching the page's `POD_SAVE_MAX_BYTES`.
pub const MAX_FILE_BYTES: usize = 100 * 1024 * 1024;
/// The request header carrying the suggested name, percent-encoded.
pub const NAME_HEADER: &str = "x-pod-name";
const FOLDER_HEADER: &str = "x-pod-folder";
/// The longest suggested name accepted, in bytes once decoded.
const MAX_NAME_BYTES: usize = 1024;
/// The longest name offered in the dialog, in UTF-8 bytes, matching the page's `MAX_SAVE_NAME_BYTES`.
/// File systems limit a name to 255 bytes (ext4, APFS); a name of 100 CJK characters is about 300.
const MAX_OFFERED_NAME_BYTES: usize = 200;

#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SaveOutcome {
  Saved,
  /// The person closed the dialog without choosing a place. Not an error.
  Cancelled,
}

#[derive(Debug, PartialEq, Eq)]
pub enum SaveError {
  NotAllowed,
  Malformed,
  TooLarge,
  WriteFailed,
}

impl SaveError {
  pub fn as_str(&self) -> &'static str {
    match self {
      SaveError::NotAllowed => "not_allowed",
      SaveError::Malformed => "malformed",
      SaveError::TooLarge => "too_large",
      SaveError::WriteFailed => "write_failed",
    }
  }
}

#[tauri::command]
pub async fn pod_save_file_command(
  window: WebviewWindow,
  folders: State<'_, SaveFolder>,
  request: Request<'_>,
) -> Result<SaveOutcome, String> {
  if !allowed(window.label()) {
    return Err(SaveError::NotAllowed.as_str().to_string());
  }
  let InvokeBody::Raw(bytes) = request.body() else {
    return Err(SaveError::Malformed.as_str().to_string());
  };
  check_size(bytes).map_err(|e| e.as_str().to_string())?;
  let name = suggested_name(request.headers().get(NAME_HEADER).map(|value| value.as_bytes())).map_err(|e| e.as_str().to_string())?;
  if let Some(header) = request.headers().get(FOLDER_HEADER) {
    let id = header.to_str().map_err(|_| SaveError::Malformed.as_str().to_string())?;
    let directory = folders.destination(id).ok_or_else(|| SaveError::NotAllowed.as_str().to_string())?;
    return saved(write_blocking(bytes, move |data| write_unique(&directory, &name, data)).await);
  }
  let app = window.app_handle().clone();

  let shown = tauri::async_runtime::spawn_blocking(move || {
    let builder = app.dialog().file().set_file_name(name);
    let builder = match app.get_webview_window(MAIN_WINDOW_NAME) {
      Some(main) => builder.set_parent(&main),
      None => builder,
    };
    builder.blocking_save_file()
  })
  .await;
  let chosen = match shown {
    Ok(Some(chosen)) => chosen,
    Ok(None) => return Ok(SaveOutcome::Cancelled),
    Err(_) => return Err(SaveError::WriteFailed.as_str().to_string()),
  };
  let Ok(path) = chosen.into_path() else {
    return Err(SaveError::WriteFailed.as_str().to_string());
  };

  saved(write_saved_file(path, bytes).await)
}

fn saved(result: io::Result<()>) -> Result<SaveOutcome, String> {
  match result {
    Ok(()) => Ok(SaveOutcome::Saved),
    Err(error) => {
      // The kind only: the path is the person's and stays out of the log.
      warn!("saving a pod file failed: {:?}", error.kind());
      Err(SaveError::WriteFailed.as_str().to_string())
    }
  }
}

async fn write_saved_file(path: PathBuf, bytes: &[u8]) -> io::Result<()> {
  write_blocking(bytes, move |data| write_replacing(&path, data)).await
}

async fn write_blocking(bytes: &[u8], write: impl FnOnce(&[u8]) -> io::Result<()> + Send + 'static) -> io::Result<()> {
  if Handle::current().runtime_flavor() == RuntimeFlavor::MultiThread {
    return tokio::task::block_in_place(|| write(bytes));
  }

  // A current-thread runtime cannot block in place. Its blocking worker needs owned bytes.
  let bytes = bytes.to_vec();
  tokio::task::spawn_blocking(move || write(&bytes))
    .await
    .map_err(io::Error::other)?
}

/// Only the main window may save: the sign-in and other windows never can.
pub fn allowed(label: &str) -> bool {
  label == MAIN_WINDOW_NAME
}

/// Refuses a file over the cap.
pub fn check_size(file: &[u8]) -> Result<(), SaveError> {
  if file.len() > MAX_FILE_BYTES {
    return Err(SaveError::TooLarge);
  }
  Ok(())
}

/// The cleaned suggested name from the `x-pod-name` header: percent-decoded, at most
/// `MAX_NAME_BYTES` once decoded, UTF-8. A missing or malformed header is refused.
pub fn suggested_name(header: Option<&[u8]>) -> Result<String, SaveError> {
  let Some(encoded) = header else {
    return Err(SaveError::Malformed);
  };
  if encoded.len() > MAX_NAME_BYTES * 3 {
    return Err(SaveError::Malformed);
  }
  let decoded = percent_decode(encoded).ok_or(SaveError::Malformed)?;
  if decoded.len() > MAX_NAME_BYTES {
    return Err(SaveError::Malformed);
  }
  let name = String::from_utf8(decoded).map_err(|_| SaveError::Malformed)?;
  Ok(clean_file_name(&name))
}

/// Decodes `%XX` escapes; any other byte is kept. A truncated or non-hex escape is refused.
fn percent_decode(encoded: &[u8]) -> Option<Vec<u8>> {
  let hex = |b: u8| (b as char).to_digit(16).map(|d| d as u8);
  let mut out = Vec::with_capacity(encoded.len());
  let mut i = 0;
  while i < encoded.len() {
    if encoded[i] == b'%' {
      let high = hex(*encoded.get(i + 1)?)?;
      let low = hex(*encoded.get(i + 2)?)?;
      out.push(high << 4 | low);
      i += 3;
    } else {
      out.push(encoded[i]);
      i += 1;
    }
  }
  Some(out)
}

/// The extensions a saved file may carry: the types the page's sniffer can name in the bytes, plus
/// `.bin` for anything else. The page already chooses the extension from the sniffed type; this is
/// enforced here as well, so no script in the main window can suggest `invoice.pdf.exe` or `x.desktop`.
const ALLOWED_EXTENSIONS: &[&str] = &[
  ".png", ".jpg", ".gif", ".webp", ".avif", ".heic", ".mp4", ".m4a", ".mov", ".webm", ".glb", ".mp3", ".wav",
  ".ogg", ".flac", ".aac", ".aiff", ".ply", ".spz", ".obj", ".fbx", ".pmx", ".pmd", ".bin",
];
const FALLBACK_BASE: &str = "pod-item";

/// The name is only a suggestion in the dialog, but it is cleaned again here: no path separators,
/// control, format, bidirectional or zero-width characters, nothing Windows refuses or treats as a
/// device, no leading dot, and an extension from `ALLOWED_EXTENSIONS` (anything else becomes `.bin`).
pub fn clean_file_name(name: &str) -> String {
  let cleaned: String = name
    .chars()
    .map(|c| if is_unsafe(c) { ' ' } else { c })
    .collect::<String>()
    .split_whitespace()
    .collect::<Vec<_>>()
    .join(" ");
  let trimmed = cleaned.trim_start_matches(['.', ' ']).trim_end_matches(['.', ' ']);
  let (base, extension) = match trimmed.rfind('.') {
    Some(dot) if dot > 0 => {
      let extension = trimmed[dot..].to_ascii_lowercase();
      if ALLOWED_EXTENSIONS.contains(&extension.as_str()) {
        (&trimmed[..dot], extension)
      } else {
        (&trimmed[..dot], ".bin".to_string())
      }
    }
    _ => (trimmed, ".bin".to_string()),
  };
  let prefixed = is_reserved_on_windows(base).then(|| format!("{FALLBACK_BASE}-{base}"));
  let base = truncate_utf8(prefixed.as_deref().unwrap_or(base), MAX_OFFERED_NAME_BYTES - extension.len())
    .trim_end_matches(['.', ' ']);
  let base = if base.is_empty() { FALLBACK_BASE } else { base };
  format!("{base}{extension}")
}

/// Windows treats a name as a device when the part before the FIRST dot is a device name, whatever
/// follows (`NUL.foo.png`, `com1.tar.png`), including `COM¹` to `LPT³`.
fn is_reserved_on_windows(base: &str) -> bool {
  let stem = base.split('.').next().unwrap_or("").trim_end().to_lowercase();
  if matches!(stem.as_str(), "con" | "conin$" | "conout$" | "prn" | "aux" | "nul") {
    return true;
  }
  let Some(rest) = stem.strip_prefix("com").or_else(|| stem.strip_prefix("lpt")) else {
    return false;
  };
  let mut chars = rest.chars();
  matches!((chars.next(), chars.next()), (Some('0'..='9' | '¹' | '²' | '³'), None))
}

/// The longest prefix of `text` that fits in `max_bytes`, cut on a character boundary.
fn truncate_utf8(text: &str, max_bytes: usize) -> &str {
  if text.len() <= max_bytes {
    return text;
  }
  let mut end = max_bytes;
  while !text.is_char_boundary(end) {
    end -= 1;
  }
  &text[..end]
}

fn is_unsafe(c: char) -> bool {
  c.is_control() || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') || is_invisible(c)
}

/// Every format character (General_Category Cf, Unicode 16): bidirectional controls, zero-width
/// characters, the soft hyphen, word joiners, invisible operators, interlinear annotations, tag
/// characters. Also line and paragraph separators and other characters that render as nothing
/// (combining grapheme joiner, Hangul fillers, variation selectors). Matches the page's list.
fn is_invisible(c: char) -> bool {
  matches!(
    c,
    '\u{00AD}'
      | '\u{034F}'
      | '\u{0600}'..='\u{0605}'
      | '\u{061C}'
      | '\u{06DD}'
      | '\u{070F}'
      | '\u{0890}'..='\u{0891}'
      | '\u{08E2}'
      | '\u{115F}'..='\u{1160}'
      | '\u{180E}'
      | '\u{200B}'..='\u{200F}'
      | '\u{2028}'..='\u{202E}'
      | '\u{2060}'..='\u{2064}'
      | '\u{2066}'..='\u{206F}'
      | '\u{3164}'
      | '\u{FE00}'..='\u{FE0F}'
      | '\u{FEFF}'
      | '\u{FFA0}'
      | '\u{FFF9}'..='\u{FFFB}'
      | '\u{110BD}'
      | '\u{110CD}'
      | '\u{13430}'..='\u{1343F}'
      | '\u{1BCA0}'..='\u{1BCA3}'
      | '\u{1D173}'..='\u{1D17A}'
      | '\u{E0001}'
      | '\u{E0020}'..='\u{E007F}'
      | '\u{E0100}'..='\u{E01EF}'
  )
}

/// Writes to a temporary file beside the target and renames it into place, so a failed write leaves
/// neither a partial file nor a damaged earlier one.
///
/// The temporary file is always a NEW file (`create_new`: never an existing file or a symlink, which
/// would be truncated or written through), with a random name retried on a collision, so two saves
/// to the same place never share one. The rename replaces the chosen file (or a symlink there) with a
/// regular file and does not keep its permissions, extended attributes or hard links: the person
/// confirmed replacing it in the dialog.
fn write_replacing(path: &Path, bytes: &[u8]) -> io::Result<()> {
  write_replacing_with(path, bytes, rand::random::<u32>)
}

/// How many random temporary names are tried before giving up.
const PARTIAL_ATTEMPTS: usize = 16;

fn write_replacing_with(path: &Path, bytes: &[u8], mut suffix: impl FnMut() -> u32) -> io::Result<()> {
  let (partial, mut file) = create_partial(path, &mut suffix)?;
  let result = (|| {
    file.write_all(bytes)?;
    file.sync_all()?;
    drop(file);
    fs::rename(&partial, path)
  })();
  if result.is_err() {
    // Only the file this call created is removed.
    let _ = fs::remove_file(&partial);
  }
  result
}

/// Creates a short temporary name beside the target whose length does not grow with the target's, so
/// any name the person chose that the file system accepts also leaves room for the temporary file.
fn create_partial(path: &Path, suffix: &mut impl FnMut() -> u32) -> io::Result<(PathBuf, fs::File)> {
  if path.file_name().is_none() {
    return Err(io::Error::new(io::ErrorKind::InvalidInput, "no file name"));
  }
  for _ in 0..PARTIAL_ATTEMPTS {
    let partial = path.with_file_name(format!(".artcraft-{:08x}.partial", suffix()));
    match fs::OpenOptions::new().write(true).create_new(true).open(&partial) {
      Ok(file) => return Ok((partial, file)),
      Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
      Err(error) => return Err(error),
    }
  }
  Err(io::Error::new(io::ErrorKind::AlreadyExists, "no free temporary name"))
}

#[cfg(test)]
mod tests {
  use super::*;

  mod request {
    use super::*;

    #[test]
    fn decodes_the_name_header() {
      assert_eq!(suggested_name(Some(b"Sunset.png")).unwrap(), "Sunset.png");
      assert_eq!(suggested_name(Some(b"%C3%89t%C3%A9%20photo.png")).unwrap(), "\u{c9}t\u{e9} photo.png");
      // Separators sent encoded are still removed after decoding.
      assert_eq!(suggested_name(Some(b"..%2F..%2Fetc%2Fpasswd.png")).unwrap(), "etc passwd.png");
      assert_eq!(suggested_name(Some(b"a%00b.png")).unwrap(), "a b.png");
      assert_eq!(suggested_name(Some(b"caf\xc3\xa9.png")).unwrap(), "caf\u{e9}.png");
    }

    #[test]
    fn refuses_invalid_utf8_in_the_name_header() {
      assert_eq!(suggested_name(Some(b"%C0%AF")), Err(SaveError::Malformed));
      assert_eq!(suggested_name(Some(b"%ED%A0%80")), Err(SaveError::Malformed));
      assert_eq!(suggested_name(Some(b"%E2%82")), Err(SaveError::Malformed));
      assert_eq!(suggested_name(Some(b"a\xffb.png")), Err(SaveError::Malformed));
    }

    #[test]
    fn refuses_a_missing_malformed_or_overlong_name() {
      assert_eq!(suggested_name(None), Err(SaveError::Malformed));
      assert_eq!(suggested_name(Some(b"a%2")), Err(SaveError::Malformed));
      assert_eq!(suggested_name(Some(b"a%zz")), Err(SaveError::Malformed));
      assert_eq!(suggested_name(Some(b"%FF.png")), Err(SaveError::Malformed));
      assert!(suggested_name(Some("a".repeat(MAX_NAME_BYTES).as_bytes())).is_ok());
      assert_eq!(suggested_name(Some("a".repeat(MAX_NAME_BYTES + 1).as_bytes())), Err(SaveError::Malformed));
      assert!(suggested_name(Some("%61".repeat(MAX_NAME_BYTES).as_bytes())).is_ok());
      assert_eq!(suggested_name(Some("%61".repeat(MAX_NAME_BYTES + 1).as_bytes())), Err(SaveError::Malformed));
    }

    #[test]
    fn refuses_only_a_file_over_the_cap() {
      assert_eq!(check_size(&[]), Ok(()));
      assert_eq!(check_size(&vec![0; MAX_FILE_BYTES]), Ok(()));
      assert_eq!(check_size(&vec![0; MAX_FILE_BYTES + 1]), Err(SaveError::TooLarge));
    }
  }

  mod names {
    use super::*;

    #[test]
    fn leaves_no_way_to_name_another_place_or_disguise_the_name() {
      let name = clean_file_name("../../etc/pass\u{0}wd\u{202E}gnp.exe\\x:y");
      assert!(!name.contains(['/', '\\', ':', '\u{0}', '\u{202E}']), "{name}");
      assert!(!name.starts_with('.'), "{name}");
    }

    #[test]
    fn falls_back_for_an_empty_name_and_shortens_a_long_one() {
      assert_eq!(clean_file_name(" ... "), "pod-item.bin");
      assert!(clean_file_name(&"a".repeat(1000)).len() <= MAX_OFFERED_NAME_BYTES);
    }

    #[test]
    fn drops_invisible_format_characters() {
      let invisible = [
        '\u{00AD}', '\u{034F}', '\u{115F}', '\u{1160}', '\u{180E}', '\u{200B}', '\u{200D}', '\u{2060}', '\u{2064}',
        '\u{2066}', '\u{FE0F}', '\u{FEFF}', '\u{FFF9}', '\u{FFFB}', '\u{E0001}', '\u{E0041}', '\u{E007F}', '\u{2028}', '\u{3164}', '\u{FFA0}',
      ];
      for c in invisible {
        assert_eq!(clean_file_name(&format!("pho{c}to.png")), "pho to.png", "U+{:04X}", c as u32);
      }
    }

    #[test]
    fn keeps_only_an_extension_the_sniffer_could_have_named() {
      assert_eq!(clean_file_name("Sunset.png"), "Sunset.png");
      assert_eq!(clean_file_name("Sunset.PNG"), "Sunset.png");
      assert_eq!(clean_file_name("cloud.ply"), "cloud.ply");
      for name in ["rig.fbx", "chair.obj", "figure.pmx", "figure.pmd", "scan.spz", "take.aac", "take.aiff"] {
        assert_eq!(clean_file_name(name), name);
      }
      assert_eq!(clean_file_name("invoice.pdf.exe"), "invoice.pdf.bin");
      assert_eq!(clean_file_name("x.desktop"), "x.bin");
      assert_eq!(clean_file_name("x.lnk"), "x.bin");
      assert_eq!(clean_file_name("README"), "README.bin");
    }

    #[test]
    fn never_offers_a_windows_device_name() {
      for name in [
        "CON.png", "nul.foo.png", "com1.tar.png", "LPT9.bin", "COM¹.png", "aux .png", "prn",
        "CoNiN$.png", "conout$.photo.png",
      ] {
        assert!(clean_file_name(name).starts_with("pod-item-"), "{name}");
      }
      for name in ["console.png", "com10.png", "nullish.png", "lpt.png"] {
        assert!(!clean_file_name(name).starts_with("pod-item-"), "{name}");
      }
    }

    #[test]
    fn includes_the_windows_device_name_prefix_in_the_byte_limit() {
      let name = clean_file_name(&format!("NUL.{}.png", "写".repeat(100)));
      assert!(name.len() <= MAX_OFFERED_NAME_BYTES, "{}", name.len());
      let stem = name.strip_prefix("pod-item-NUL.").unwrap().strip_suffix(".png").unwrap();
      assert!(!stem.is_empty() && stem.chars().all(|c| c == '写'));
    }

    #[test]
    fn limits_the_name_in_bytes_and_never_cuts_a_character() {
      let cjk = clean_file_name(&format!("{}.png", "写".repeat(100)));
      assert!(cjk.len() <= MAX_OFFERED_NAME_BYTES, "{}", cjk.len());
      assert!(cjk.starts_with('写'));
      let emoji = clean_file_name(&"🙂".repeat(100));
      assert!(emoji.len() <= MAX_OFFERED_NAME_BYTES);
      assert!(emoji.strip_suffix(".bin").unwrap().chars().all(|c| c == '🙂'));
    }
  }

  #[tokio::test(flavor = "current_thread")]
  async fn writes_a_file_on_a_current_thread_runtime() {
    let dir = scratch_dir("current-thread");
    let target = dir.join("out.png");
    write_saved_file(target.clone(), b"bytes").await.unwrap();
    assert_eq!(fs::read(target).unwrap(), b"bytes");
    fs::remove_dir_all(&dir).unwrap();
  }

  #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
  async fn writes_through_a_temporary_file_and_leaves_nothing_else_behind() {
    let dir = scratch_dir("replace");
    let target = dir.join("out.png");
    fs::write(&target, b"old").unwrap();
    write_saved_file(target.clone(), b"new bytes").await.unwrap();
    assert_eq!(fs::read(&target).unwrap(), b"new bytes");
    assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
    fs::remove_dir_all(&dir).unwrap();
  }

  #[test]
  fn only_the_main_window_may_save() {
    assert!(allowed(MAIN_WINDOW_NAME));
    for label in ["", "login", "oauth", "main2", "Main"] {
      assert!(!allowed(label), "{label}");
    }
  }

  #[test]
  fn writes_an_empty_file() {
    let dir = scratch_dir("empty");
    let target = dir.join("empty.bin");
    write_replacing(&target, b"").unwrap();
    assert_eq!(fs::read(&target).unwrap(), b"");
    assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
    fs::remove_dir_all(&dir).unwrap();
  }

  #[test]
  fn leaves_nothing_behind_when_the_folder_does_not_exist() {
    let dir = scratch_dir("missing-folder");
    let target = dir.join("gone").join("out.png");
    assert_eq!(write_replacing(&target, b"bytes").unwrap_err().kind(), io::ErrorKind::NotFound);
    assert_eq!(fs::read_dir(&dir).unwrap().count(), 0);
    fs::remove_dir_all(&dir).unwrap();
  }

  #[test]
  fn removes_its_temporary_file_when_the_rename_fails() {
    let dir = scratch_dir("rename-fails");
    // The chosen place is a folder with something in it: the temporary file is written, the rename
    // onto the folder fails, and only the folder is left.
    let target = dir.join("taken");
    fs::create_dir_all(target.join("inside")).unwrap();
    assert!(write_replacing(&target, b"bytes").is_err());
    let left: Vec<_> = fs::read_dir(&dir).unwrap().map(|entry| entry.unwrap().file_name()).collect();
    assert_eq!(left, vec![std::ffi::OsString::from("taken")]);
    assert!(target.join("inside").is_dir());
    fs::remove_dir_all(&dir).unwrap();
  }

  #[test]
  fn writes_a_target_whose_name_is_near_the_file_system_limit() {
    let dir = scratch_dir("long-name");
    // 250 bytes: legal on ext4 and APFS, and the temporary name beside it stays short.
    let target = dir.join(format!("{}.png", "a".repeat(246)));
    write_replacing(&target, b"bytes").unwrap();
    assert_eq!(fs::read(&target).unwrap(), b"bytes");
    assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
    fs::remove_dir_all(&dir).unwrap();
  }

  #[cfg(unix)]
  #[test]
  fn never_writes_through_or_over_an_existing_temporary_name() {
    let dir = scratch_dir("existing-partial");
    let outside = scratch_dir("existing-partial-outside").join("victim");
    fs::write(&outside, b"keep me").unwrap();
    // The first two names are taken: one by a symlink to a file elsewhere, one by a regular file.
    std::os::unix::fs::symlink(&outside, dir.join(".artcraft-00000001.partial")).unwrap();
    fs::write(dir.join(".artcraft-00000002.partial"), b"someone else's").unwrap();
    let mut next = [1u32, 2, 3].into_iter();
    let target = dir.join("out.png");
    write_replacing_with(&target, b"new bytes", || next.next().unwrap()).unwrap();
    assert_eq!(fs::read(&target).unwrap(), b"new bytes");
    assert_eq!(fs::read(&outside).unwrap(), b"keep me");
    assert_eq!(fs::read(dir.join(".artcraft-00000002.partial")).unwrap(), b"someone else's");
    assert!(!dir.join(".artcraft-00000003.partial").exists());
    fs::remove_dir_all(&dir).unwrap();
    fs::remove_dir_all(outside.parent().unwrap()).unwrap();
  }

  #[test]
  fn gives_up_when_every_temporary_name_is_taken() {
    let dir = scratch_dir("all-taken");
    fs::write(dir.join(".artcraft-00000007.partial"), b"x").unwrap();
    let error = write_replacing_with(&dir.join("out.png"), b"new", || 7).unwrap_err();
    assert_eq!(error.kind(), io::ErrorKind::AlreadyExists);
    assert!(!dir.join("out.png").exists());
    fs::remove_dir_all(&dir).unwrap();
  }

  fn scratch_dir(test: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("artcraft-pod-save-{}-{}", std::process::id(), test));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
  }
}
