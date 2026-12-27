//! 3D formats that the shared sniffer doesn't know: MikuMikuDance models, OBJ, and FBX written as
//! text. The rules are the ones ArtCraft's desktop app goes by, so that both apps take the same files.

/// How far into a file these checks look.
const WINDOW: usize = 4096;

/// The extension of a file whose first bytes tell what it is.
pub(crate) fn by_signature(bytes: &[u8]) -> Option<&'static str> {
  if is_pmx(bytes) {
    Some(".pmx")
  } else if is_pmd(bytes) {
    Some(".pmd")
  } else {
    None
  }
}

/// The extension of a text format, which is only looked for in a file that was called that.
pub(crate) fn by_name(bytes: &[u8], declared_extension: Option<&str>) -> Option<&'static str> {
  let declared = declared_extension?.trim_start_matches('.');
  let (head, whole) = (bytes.get(..WINDOW).unwrap_or(bytes), bytes.len() < WINDOW);
  if declared.eq_ignore_ascii_case("obj") {
    is_obj(head, whole).then_some(".obj")
  } else if declared.eq_ignore_ascii_case("fbx") {
    is_text_fbx(head, whole).then_some(".fbx")
  } else {
    None
  }
}

fn part<const N: usize>(bytes: &[u8], at: usize) -> Option<[u8; N]> {
  bytes.get(at..at.checked_add(N)?)?.try_into().ok()
}

fn is_pmx(head: &[u8]) -> bool {
  let Some(version) = head.strip_prefix(b"PMX ").and_then(|rest| part(rest, 0)).map(f32::from_le_bytes) else {
    return false;
  };
  let (Some([settings, encoding, extra, sizes @ ..]), Some(name)) = (part::<9>(head, 8), part(head, 17).map(i32::from_le_bytes)) else {
    return false;
  };
  (version == 2.0 || version == 2.1) && settings == 8 && encoding <= 1 && extra <= 4 && sizes.iter().all(|size| matches!(size, 1 | 2 | 4)) && name >= 0
}

fn is_pmd(head: &[u8]) -> bool {
  let Some(version) = head.strip_prefix(b"Pmd").and_then(|rest| part(rest, 0)).map(f32::from_le_bytes) else {
    return false;
  };
  version == 1.0 && part(head, 283).map(u32::from_le_bytes).is_some_and(|vertices| (1..=0x10000).contains(&vertices))
}

/// The complete lines of plain text, or nothing for anything else, markup included.
fn plain_lines(head: &[u8], whole: bool) -> Option<Vec<&str>> {
  let text = match str::from_utf8(head) {
    Ok(text) => text,
    // Only the last character may be cut off, and only where the window ends.
    Err(error) if !whole && error.error_len().is_none() => str::from_utf8(head.get(..error.valid_up_to())?).ok()?,
    Err(_) => return None,
  };
  let text = text.strip_prefix('\u{feff}').unwrap_or(text);
  let mut lines: Vec<&str> = text.split('\n').collect();
  let last = if whole { None } else { lines.pop() };
  let clean = |line: &str| !line.contains(|c: char| (c.is_control() && c != '\t') || c == '<');
  let ends = |line: &'_ str| -> bool { clean(line.strip_suffix('\r').unwrap_or(line)) };
  (lines.iter().all(|line| ends(line)) && last.is_none_or(ends)).then(|| lines.into_iter().map(|line| line.trim_matches([' ', '\t', '\r'])).collect())
}

/// OBJ has no signature: every line has to be a statement of one, with at least a face's corners.
fn is_obj(head: &[u8], whole: bool) -> bool {
  const WITH_TEXT: [&str; 13] = ["o", "g", "usemtl", "mtllib", "usemap", "maplib", "mg", "lod", "bevel", "c_interp", "d_interp", "shadow_obj", "trace_obj"];
  let Some(lines) = plain_lines(head, whole) else {
    return false;
  };
  let (mut corners, mut shapes) = (0, 0);
  for line in lines {
    if line.is_empty() || line.starts_with('#') {
      continue;
    }
    let mut words = line.split([' ', '\t']).filter(|word| !word.is_empty());
    let statement = words.next().unwrap_or_default();
    let rest: Vec<&str> = words.collect();
    let numbers = rest.iter().all(|word| is_number(word));
    let references = rest.iter().all(|word| is_reference(word));
    let fits = match statement {
      "v" => {
        corners += 1;
        numbers && matches!(rest.len(), 3 | 4 | 6 | 7)
      },
      "f" | "l" | "p" => {
        shapes += 1;
        references
          && rest.len()
            >= if statement == "f" {
              3
            } else if statement == "l" {
              2
            } else {
              1
            }
      },
      "vn" => numbers && rest.len() == 3,
      "vt" | "vp" => numbers && (1..=3).contains(&rest.len()),
      "s" => matches!(rest.as_slice(), [group] if matches!(*group, "on" | "off") || group.bytes().all(|byte| byte.is_ascii_digit())),
      other => WITH_TEXT.contains(&other),
    };
    if !fits {
      return false;
    }
  }
  corners >= 3 && (!whole || shapes > 0)
}

/// `parse` also takes words such as `inf`, which aren't numbers in any of these files.
fn is_number(word: &str) -> bool {
  word.bytes().all(|byte| byte.is_ascii_digit() || matches!(byte, b'+' | b'-' | b'.' | b'e' | b'E')) && word.parse::<f64>().is_ok()
}

/// `1`, `1/2`, `1//3` or `1/2/3`; counted from 1, or from the end when negative.
fn is_reference(word: &str) -> bool {
  let index = |text: &str| {
    let digits = text.strip_prefix('-').unwrap_or(text);
    !digits.is_empty() && !digits.starts_with('0') && digits.bytes().all(|byte| byte.is_ascii_digit())
  };
  let parts: Vec<&str> = word.split('/').collect();
  match parts.as_slice() {
    [corner] => index(corner),
    [corner, texture] => index(corner) && (texture.is_empty() || index(texture)),
    [corner, texture, normal] => index(corner) && (texture.is_empty() || index(texture)) && index(normal),
    _ => false,
  }
}

/// The exporter's opening comment, the header node, and a version there is.
fn is_text_fbx(head: &[u8], whole: bool) -> bool {
  let Some(lines) = plain_lines(head, whole) else {
    return false;
  };
  let opening = lines.first().and_then(|line| line.strip_prefix("; FBX ")).and_then(|line| line.strip_suffix(" project file"));
  let digits = |text: &str| !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit());
  let version = opening.is_some_and(|version| matches!(version.split('.').collect::<Vec<_>>().as_slice(), ["6" | "7", minor, patch] if digits(minor) && digits(patch)));
  let mut statements = lines.iter().filter(|line| !line.is_empty() && !line.starts_with(';'));
  let header = statements.next().and_then(|line| line.strip_prefix("FBXHeaderExtension:")).is_some_and(|rest| rest.trim() == "{");
  version && header && statements.any(|line| line.strip_prefix("FBXVersion:").map(str::trim).is_some_and(|version| version.len() == 4 && version.starts_with(['6', '7']) && digits(version)))
}

#[cfg(test)]
mod tests {
  use super::*;

  fn pmx() -> Vec<u8> {
    [b"PMX ".as_slice(), &2.1f32.to_le_bytes(), &[8, 0, 0, 1, 1, 1, 1, 1, 1], &4i32.to_le_bytes()].concat()
  }

  fn pmd() -> Vec<u8> {
    [b"Pmd".as_slice(), &1f32.to_le_bytes(), &[0; 276], &300u32.to_le_bytes()].concat()
  }

  const CUBE: &str = "# a corner\r\nmtllib cube.mtl\r\no Cube\r\nv 0 0 0\r\nv 1.5 -2e3 .5\r\nv 0 1 0 1\r\nvt 0 1\r\nvn 0 0 1\r\ns off\r\nf 1/1/1 2//1 -1\r\n";
  const TEXT_FBX: &str = "; FBX 7.4.0 project file\n; comment\n\nFBXHeaderExtension:  {\n\tFBXHeaderVersion: 1003\n\tFBXVersion: 7400\n}\n";

  #[test]
  fn models_are_known_by_their_bytes() {
    for (bytes, extension) in [(pmx(), ".pmx"), (pmd(), ".pmd")] {
      assert_eq!(by_signature(&bytes), Some(extension));
      for length in 0..bytes.len() {
        assert_eq!(by_signature(&bytes[..length]), None, "{extension} cut off at {length}");
      }
    }
  }

  #[test]
  fn text_formats_need_their_name_and_their_grammar() {
    assert_eq!(by_name(CUBE.as_bytes(), Some("OBJ")), Some(".obj"));
    assert_eq!(by_name(TEXT_FBX.as_bytes(), Some(".fbx")), Some(".fbx"));
    for (text, name) in [(CUBE, None), (CUBE, Some("fbx")), (TEXT_FBX, Some("obj")), ("just some words\n", Some("obj")), ("v 0 0 0\nv 1 0 0\nv 0 1 0\n", Some("obj")), ("v 0 0 0\nv 1 0 0\nv 0 1 inf\nf 1 2 3\n", Some("obj")), ("v 0 0 0\nv 1 0 0\nv 0 1 0\nf 0 1 2\n", Some("obj"))] {
      assert_eq!(by_name(text.as_bytes(), name), None, "{name:?} {text}");
    }
    let long = CUBE.repeat(100);
    assert_eq!(by_name(long.as_bytes(), Some("obj")), Some(".obj"), "the window can end in the middle of a line");
  }

  /// A browser that is shown such a file must not find a page in it.
  #[test]
  fn markup_is_refused() {
    let model = CUBE.replace("a corner", "<script>alert(1)</script>");
    assert_eq!(by_name(model.as_bytes(), Some("obj")), None);
  }
}
