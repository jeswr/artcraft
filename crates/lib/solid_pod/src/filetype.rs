//! Which files the library holds, decided from their bytes.

use craft_sniff::Kind as Sniffed;

use crate::asset::Kind;
use crate::formats;

/// A kind of file the library keeps.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FileType {
  pub kind: Kind,
  pub mime: &'static str,
  /// Lower case, with the leading dot.
  pub extension: &'static str,
}

/// Names a file from its first bytes. `None` for anything the library doesn't keep, whatever the
/// file was called. `declared_extension` only matters for the formats that have no signature of
/// their own: Gaussian splats (`.spz`), OBJ, and FBX written as text.
pub fn identify(bytes: &[u8], declared_extension: Option<&str>) -> Option<FileType> {
  let file = |kind, mime, extension| Some(FileType { kind, mime, extension });
  match craft_sniff::identify(bytes) {
    Some(Sniffed::Png) => file(Kind::Image, "image/png", ".png"),
    Some(Sniffed::Jpeg) => file(Kind::Image, "image/jpeg", ".jpg"),
    Some(Sniffed::Gif) => file(Kind::Image, "image/gif", ".gif"),
    Some(Sniffed::WebP) => file(Kind::Image, "image/webp", ".webp"),
    Some(Sniffed::Avif) => file(Kind::Image, "image/avif", ".avif"),
    Some(Sniffed::Heif) => file(Kind::Image, "image/heic", ".heic"),
    Some(Sniffed::Mp4) => file(Kind::Video, "video/mp4", ".mp4"),
    Some(Sniffed::QuickTime) => file(Kind::Video, "video/quicktime", ".mov"),
    Some(Sniffed::WebM) => file(Kind::Video, "video/webm", ".webm"),
    Some(Sniffed::M4a) => file(Kind::Audio, "audio/mp4", ".m4a"),
    Some(Sniffed::Wav) => file(Kind::Audio, "audio/wav", ".wav"),
    Some(Sniffed::Ogg | Sniffed::Opus) => file(Kind::Audio, "audio/ogg", ".ogg"),
    Some(Sniffed::Flac) => file(Kind::Audio, "audio/flac", ".flac"),
    Some(Sniffed::Mp3) => file(Kind::Audio, "audio/mpeg", ".mp3"),
    Some(Sniffed::Aac) => file(Kind::Audio, "audio/aac", ".aac"),
    Some(Sniffed::Aiff) => file(Kind::Audio, "audio/aiff", ".aiff"),
    Some(Sniffed::Fbx) => file(Kind::Model3d, "application/octet-stream", ".fbx"),
    Some(Sniffed::Glb) => file(Kind::Model3d, "model/gltf-binary", ".glb"),
    Some(Sniffed::Ply) => file(Kind::Model3d, "application/octet-stream", ".ply"),
    Some(Sniffed::Gzip) if is_spz_name(declared_extension) => file(Kind::Model3d, "application/octet-stream", ".spz"),
    None if is_spz_name(declared_extension) && bytes.starts_with(b"NGSP") && bytes.len() >= 32 => file(Kind::Model3d, "application/octet-stream", ".spz"),
    None => {
      let extension = formats::by_signature(bytes).or_else(|| formats::by_name(bytes, declared_extension))?;
      file(Kind::Model3d, if extension == ".obj" { "model/obj" } else { "application/octet-stream" }, extension)
    },
    _ => None,
  }
}

fn is_spz_name(extension: Option<&str>) -> bool {
  extension.is_some_and(|extension| extension.trim_start_matches('.').eq_ignore_ascii_case("spz"))
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn files_are_named_by_their_bytes() {
    let png = identify(b"\x89PNG\r\n\x1a\n....", Some("jpg")).unwrap();
    assert_eq!((png.kind, png.mime, png.extension), (Kind::Image, "image/png", ".png"));
    assert_eq!(identify(b"glTF\x02\0\0\0\x40\0\0\0", None).unwrap().extension, ".glb");
    assert_eq!(identify(b"\xff\xf1\x50\x80\x0b\x5f\xfc", None).unwrap().extension, ".aac");
    assert_eq!(identify(b"v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n", Some("obj")).unwrap().mime, "model/obj");
    assert_eq!(identify(b"<svg xmlns='http://www.w3.org/2000/svg'/>", Some("png")), None);
    assert_eq!(identify(b"%PDF-1.7", None), None);
  }

  #[test]
  fn splats_need_their_declared_name() {
    let gzip = b"\x1f\x8b\x08\0\0\0\0\0\0\0\0\0";
    assert_eq!(identify(gzip, None), None);
    assert_eq!(identify(gzip, Some(".SPZ")).unwrap().extension, ".spz");
  }
}
