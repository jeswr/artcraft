// AUTHORED-BY Claude Opus 5.5
//! Saves a pod item to the person's computer. The page reads the file from the pod itself (Rust has
//! no pod credentials and is never asked to fetch anything) and sends the BYTES in the request body,
//! with a suggested file name. The place to save is chosen in the native save dialog this command
//! shows; the page never names a path. Only the main window may ask.
//!
//! Body: the suggested name's UTF-8 length (4 bytes, big-endian), the name, then the file.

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
use tauri::WebviewWindow;
use tauri_plugin_dialog::DialogExt;

use crate::core::windows::main_window::constants::MAIN_WINDOW_NAME;

/// The largest file saved, matching the page's `POD_SAVE_MAX_BYTES`.
pub const MAX_FILE_BYTES: usize = 50 * 1024 * 1024;
/// The longest suggested name accepted, in bytes.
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
pub async fn pod_save_file_command(window: WebviewWindow, request: Request<'_>) -> Result<SaveOutcome, String> {
  if window.label() != MAIN_WINDOW_NAME {
    return Err(SaveError::NotAllowed.as_str().to_string());
  }
  let InvokeBody::Raw(body) = request.body() else {
    return Err(SaveError::Malformed.as_str().to_string());
  };
  let (name, bytes) = split_body(body).map_err(|e| e.as_str().to_string())?;
  let bytes = bytes.to_vec();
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

  let written = tauri::async_runtime::spawn_blocking(move || write_replacing(&path, &bytes)).await;
  match written {
    Ok(Ok(())) => Ok(SaveOutcome::Saved),
    Ok(Err(error)) => {
      // The kind only: the path is the person's and stays out of the log.
      warn!("saving a pod file failed: {:?}", error.kind());
      Err(SaveError::WriteFailed.as_str().to_string())
    }
    Err(_) => Err(SaveError::WriteFailed.as_str().to_string()),
  }
}

/// Splits the body into the cleaned suggested name and the file, refusing anything over the caps.
pub fn split_body(body: &[u8]) -> Result<(String, &[u8]), SaveError> {
  let Some(header) = body.get(..4) else {
    return Err(SaveError::Malformed);
  };
  let name_len = u32::from_be_bytes([header[0], header[1], header[2], header[3]]) as usize;
  if name_len > MAX_NAME_BYTES {
    return Err(SaveError::Malformed);
  }
  let Some(name) = body.get(4..4 + name_len) else {
    return Err(SaveError::Malformed);
  };
  let file = &body[4 + name_len..];
  if file.len() > MAX_FILE_BYTES {
    return Err(SaveError::TooLarge);
  }
  let name = std::str::from_utf8(name).map_err(|_| SaveError::Malformed)?;
  Ok((clean_file_name(name), file))
}

/// The extensions a saved file may carry: the types the page's sniffer can name in the bytes, plus
/// `.bin` for anything else. The page already chooses the extension from the sniffed type; this is
/// enforced here as well, so no script in the main window can suggest `invoice.pdf.exe` or `x.desktop`.
const ALLOWED_EXTENSIONS: &[&str] = &[
  ".png", ".jpg", ".gif", ".webp", ".avif", ".heic", ".mp4", ".m4a", ".mov", ".webm", ".glb", ".mp3", ".wav",
  ".ogg", ".flac", ".bin",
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
  let base = truncate_utf8(base, MAX_OFFERED_NAME_BYTES - extension.len()).trim_end_matches(['.', ' ']);
  let base = if base.is_empty() { FALLBACK_BASE.to_string() } else { base.to_string() };
  let base = if is_reserved_on_windows(&base) { format!("{FALLBACK_BASE}-{base}") } else { base };
  format!("{base}{extension}")
}

/// Windows treats a name as a device when the part before the FIRST dot is a device name, whatever
/// follows (`NUL.foo.png`, `com1.tar.png`), including `COM¹` to `LPT³`.
fn is_reserved_on_windows(base: &str) -> bool {
  let stem = base.split('.').next().unwrap_or("").trim_end().to_lowercase();
  if matches!(stem.as_str(), "con" | "prn" | "aux" | "nul") {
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

  mod body {
    use super::*;

    #[test]
    fn splits_the_name_from_the_file() {
      let body = framed("Sunset.png", &[1, 2, 3]);
      let (name, file) = split_body(&body).unwrap();
      assert_eq!(name, "Sunset.png");
      assert_eq!(file, &[1, 2, 3]);
    }

    #[test]
    fn refuses_a_file_over_the_cap_and_malformed_bodies() {
      assert_eq!(split_body(&framed("a.bin", &vec![0; MAX_FILE_BYTES + 1])), Err(SaveError::TooLarge));
      assert_eq!(split_body(&[0, 0]), Err(SaveError::Malformed));
      assert_eq!(split_body(&[0, 0, 0, 9, b'a']), Err(SaveError::Malformed));
      assert_eq!(split_body(&[0xff, 0xff, 0xff, 0xff]), Err(SaveError::Malformed));
      let mut bad_utf8 = vec![0, 0, 0, 1, 0xff];
      bad_utf8.push(1);
      assert_eq!(split_body(&bad_utf8), Err(SaveError::Malformed));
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
      assert_eq!(clean_file_name("invoice.pdf.exe"), "invoice.pdf.bin");
      assert_eq!(clean_file_name("x.desktop"), "x.bin");
      assert_eq!(clean_file_name("x.lnk"), "x.bin");
      assert_eq!(clean_file_name("README"), "README.bin");
    }

    #[test]
    fn never_offers_a_windows_device_name() {
      for name in ["CON.png", "nul.foo.png", "com1.tar.png", "LPT9.bin", "COM¹.png", "aux .png", "prn"] {
        assert!(clean_file_name(name).starts_with("pod-item-"), "{name}");
      }
      for name in ["console.png", "com10.png", "nullish.png", "lpt.png"] {
        assert!(!clean_file_name(name).starts_with("pod-item-"), "{name}");
      }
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

  #[test]
  fn writes_through_a_temporary_file_and_leaves_nothing_else_behind() {
    let dir = scratch_dir("replace");
    let target = dir.join("out.png");
    fs::write(&target, b"old").unwrap();
    write_replacing(&target, b"new bytes").unwrap();
    assert_eq!(fs::read(&target).unwrap(), b"new bytes");
    assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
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

  fn framed(name: &str, file: &[u8]) -> Vec<u8> {
    let mut body = (name.len() as u32).to_be_bytes().to_vec();
    body.extend_from_slice(name.as_bytes());
    body.extend_from_slice(file);
    body
  }
}
