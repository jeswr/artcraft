//! Materialize required meshopt views in an ordinary in-memory GLB. The scene,
//! accessors, materials and textures still go through the same reader and limits.

use std::sync::atomic::{AtomicBool, Ordering};

use serde::de::{SeqAccess, Visitor};
use serde::{Deserialize, Deserializer};
use serde_json::{Value, json};

use super::{BROKEN, MAX_TRIANGLES, OTHER_KIND, TOO_DETAILED, meshopt};

const EXT: &str = "EXT_meshopt_compression";
const KHR: &str = "KHR_meshopt_compression";
pub(super) const MAX_JSON: usize = 4 << 20;
const MAX_DATA: usize = 64 << 20;
const MAX_VIEWS: usize = 16_384;

struct View<'a> {
  data: &'a [u8],
  layout: Option<Packing>,
  offset: usize,
  size: usize,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Packing {
  buffer: usize,
  #[serde(default)]
  byte_offset: usize,
  byte_length: usize,
  byte_stride: usize,
  count: usize,
  mode: String,
  filter: Option<String>,
}

type Result<T> = std::result::Result<T, &'static str>;

/// Check required extension names as they arrive, without keeping a copy of the list.
pub(super) fn required<'de, D: Deserializer<'de>>(input: D) -> std::result::Result<bool, D::Error> {
  struct Names;

  impl<'de> Visitor<'de> for Names {
    type Value = bool;

    fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
      formatter.write_str("a list of extension names")
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut names: A) -> std::result::Result<bool, A::Error> {
      let mut found = false;
      while let Some(name) = names.next_element::<String>()? {
        found |= name == EXT || name == KHR;
      }
      Ok(found)
    }
  }
  input.deserialize_seq(Names)
}

pub(super) fn meshopt(glb: &[u8], json: &[u8], stop: &AtomicBool) -> Result<Vec<u8>> {
  if stop.load(Ordering::Relaxed) {
    return Err(BROKEN);
  }
  let mut doc: Value = serde_json::from_slice(json).map_err(|_| BROKEN)?;
  let buffers = doc.get("buffers").and_then(Value::as_array).ok_or(BROKEN)?;
  // Embedded data plus at most one URI-less placeholder for expanded data.
  if !(1..=2).contains(&buffers.len()) || buffers.iter().any(|buffer| buffer.get("uri").is_some()) {
    return Err(OTHER_KIND);
  }
  let lengths = buffers.iter().map(|buffer| size(&buffer["byteLength"])).collect::<Result<Vec<_>>>()?;
  let bin = glb.get(20 + json.len()..).ok_or(BROKEN)?;
  let stored = lengths[0].checked_next_multiple_of(4).ok_or(BROKEN)?;
  if bin.get(4..8) != Some(b"BIN\0") || word(bin, 0)? != stored {
    return Err(BROKEN);
  }
  let data = bin.get(8..).filter(|bytes| bytes.len() == stored).and_then(|bytes| bytes.get(..lengths[0])).ok_or(BROKEN)?;
  let views = doc.get_mut("bufferViews").and_then(Value::as_array_mut).ok_or(BROKEN)?;
  if views.len() > MAX_VIEWS {
    return Err(TOO_DETAILED);
  }
  let mut plan = Vec::new();
  let mut total = 0usize;
  for view in views {
    if stop.load(Ordering::Relaxed) {
      return Err(BROKEN);
    }
    let buffer = size(&view["buffer"])?;
    let length = size(&view["byteLength"])?;
    let offset = view.get("byteOffset").map(size).transpose()?.unwrap_or_default();
    if length == 0 || offset.checked_add(length).ok_or(BROKEN)? > *lengths.get(buffer).ok_or(BROKEN)? {
      return Err(BROKEN);
    }
    let (packing, khr) = match view.get_mut("extensions").and_then(Value::as_object_mut) {
      Some(extensions) => match (extensions.remove(EXT), extensions.remove(KHR)) {
        (Some(_), Some(_)) => return Err(BROKEN),
        (None, Some(value)) => (Some(value), true),
        (value, None) => (value, false),
      },
      None => (None, false),
    };
    let packing = packing.map(Packing::deserialize).transpose().map_err(|_| BROKEN)?;
    let (start, bytes) = match &packing {
      Some(packed) => {
        if packed.buffer != 0 || packed.count.checked_mul(packed.byte_stride) != Some(length) || view.get("byteStride").map(size).transpose()?.is_some_and(|stride| stride != packed.byte_stride) {
          return Err(BROKEN);
        }
        // A version one control byte can cover four columns of 256 zero deltas.
        let v1 = packed.mode == "ATTRIBUTES" && data.get(packed.byte_offset) == Some(&0xa1);
        if !khr && (v1 || packed.filter.as_deref() == Some("COLOR")) {
          return Err(BROKEN);
        }
        if packed.count > MAX_TRIANGLES * 3 || length > packed.byte_length.saturating_mul(if v1 { 1024 } else { 64 }) {
          return Err(TOO_DETAILED);
        }
        (packed.byte_offset, packed.byte_length)
      },
      None if buffer == 0 => (offset, length),
      None => return Err(BROKEN),
    };
    let source = data.get(start..start.checked_add(bytes).ok_or(BROKEN)?).ok_or(BROKEN)?;
    // Pack only these views, never a gap or a declared size from the original buffers.
    let at = total;
    total = at.checked_add(length).filter(|end| *end <= MAX_DATA).ok_or(TOO_DETAILED)?.next_multiple_of(4);
    plan.push(View { data: source, layout: packing, offset: at, size: length });
    view["buffer"] = json!(0);
    view["byteOffset"] = json!(at);
  }
  if plan.iter().all(|view| view.layout.is_none()) {
    return Err(BROKEN);
  }
  doc["buffers"] = json!([{ "byteLength": total }]);
  for key in ["extensionsRequired", "extensionsUsed"] {
    if let Some(list) = doc.get_mut(key).and_then(Value::as_array_mut) {
      list.retain(|name| name != EXT && name != KHR);
    }
  }
  let json = serde_json::to_vec(&doc).map_err(|_| BROKEN)?;
  if json.len() > MAX_JSON {
    return Err(TOO_DETAILED);
  }
  let mut out = container(&json, total)?;
  let bin_start = out.len() - total;
  for view in plan {
    if stop.load(Ordering::Relaxed) {
      return Err(BROKEN);
    }
    let start = bin_start + view.offset;
    let dst = out.get_mut(start..start + view.size).ok_or(BROKEN)?;
    if let Some(packed) = view.layout {
      meshopt::decode(view.data, dst, packed.byte_stride, &packed.mode, packed.filter.as_deref().unwrap_or("NONE"), stop).ok_or(BROKEN)?;
    } else {
      dst.copy_from_slice(view.data);
    }
  }
  Ok(out)
}

fn size(value: &Value) -> Result<usize> {
  value.as_u64().and_then(|number| usize::try_from(number).ok()).ok_or(BROKEN)
}

fn word(data: &[u8], at: usize) -> Result<usize> {
  Ok(u32::from_le_bytes(data.get(at..at + 4).ok_or(BROKEN)?.try_into().map_err(|_| BROKEN)?) as usize)
}

/// A single JSON chunk followed by one BIN chunk. Both lengths have already been bounded.
fn container(json: &[u8], data_len: usize) -> Result<Vec<u8>> {
  let json_len = json.len().next_multiple_of(4);
  let total = 28 + json_len + data_len;
  let mut out = Vec::new();
  out.try_reserve_exact(total).map_err(|_| TOO_DETAILED)?;
  out.extend(b"glTF");
  out.extend(2u32.to_le_bytes());
  out.extend((total as u32).to_le_bytes());
  out.extend((json_len as u32).to_le_bytes());
  out.extend(b"JSON");
  out.extend(json);
  out.resize(20 + json_len, b' ');
  out.extend((data_len as u32).to_le_bytes());
  out.extend(b"BIN\0");
  out.resize(total, 0);
  Ok(out)
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::viewer3d::mesh::read;

  static GO: AtomicBool = AtomicBool::new(false);

  #[test]
  fn compressed_and_plain_views_can_share_a_file() {
    for compressed_indices in [true, false] {
      let (doc, data) = triangle(compressed_indices);
      let model = read(&file(&doc, &data), "glb", &GO).unwrap();
      assert_eq!(model.triangles.len(), 1);
      let [a, b, c] = model.triangles[0].corners.map(|i| model.vertices[i as usize].position);
      assert!(a[0] < b[0] && a[1] < c[1] && b[1] < c[1]);
    }
  }

  #[test]
  fn other_extension_names_do_not_hide_compressed_views() {
    let (mut doc, data) = triangle(true);
    doc["extensionsRequired"] = json!(["KHR_mesh_quantization", EXT]);
    doc["extensionsUsed"] = doc["extensionsRequired"].clone();
    let glb = file(&doc, &data);
    assert!(super::super::check_tree(&glb, &GO).unwrap().is_some());
    doc["extensionsRequired"] = json!([42, EXT]);
    assert!(super::super::check_tree(&file(&doc, &data), &GO).is_err());
  }

  #[test]
  fn only_khr_views_can_use_version_one() {
    let (mut doc, mut data) = triangle(false);
    // Store just the three deltas per column without padding in literal mode.
    let mut packed = vec![0xa1, 0xff, 0xff, 0xff];
    for column in data[1..].as_chunks::<17>().0.iter().take(12) {
      packed.extend_from_slice(&column[1..4]);
    }
    packed.extend([0; 24]);
    data[..packed.len()].copy_from_slice(&packed);
    let view = &mut doc["bufferViews"][0]["extensions"];
    view[EXT]["byteLength"] = json!(packed.len());
    assert!(read(&file(&doc, &data), "glb", &GO).is_err());
    doc["extensionsRequired"] = json!([KHR]);
    doc["extensionsUsed"] = json!([KHR]);
    let view = &mut doc["bufferViews"][0]["extensions"];
    view[KHR] = view[EXT].clone();
    assert!(read(&file(&doc, &data), "glb", &GO).is_err());
    doc["bufferViews"][0]["extensions"].as_object_mut().unwrap().remove(EXT);
    let model = read(&file(&doc, &data), "glb", &GO).unwrap();
    assert_eq!(model.triangles.len(), 1);
  }

  #[test]
  fn sizes_and_offsets_are_checked_before_decompression() {
    let (doc, data) = triangle(true);
    for (path, value) in [("/buffers/0/byteLength", u64::MAX), ("/buffers/1/byteLength", 35), ("/bufferViews/1/byteOffset", u64::MAX), ("/bufferViews/0/extensions/EXT_meshopt_compression/count", u64::MAX), ("/bufferViews/0/extensions/EXT_meshopt_compression/byteStride", 0), ("/bufferViews/0/extensions/EXT_meshopt_compression/byteOffset", u64::MAX), ("/bufferViews/1/extensions/EXT_meshopt_compression/buffer", 1)] {
      let mut changed = doc.clone();
      *changed.pointer_mut(path).unwrap() = json!(value);
      assert!(read(&file(&changed, &data), "glb", &GO).is_err(), "{path}");
    }
    let mut too_many = doc.clone();
    too_many["buffers"][1]["byteLength"] = json!(80_000_000);
    too_many["bufferViews"][0]["byteLength"] = json!(72_000_000);
    too_many["bufferViews"][0]["extensions"][EXT]["count"] = json!(6_000_000);
    assert_eq!(read(&file(&too_many, &data), "glb", &GO).unwrap_err(), TOO_DETAILED);
    assert!(read(&file(&doc, &data), "glb", &AtomicBool::new(true)).is_err());
  }

  #[test]
  fn glb_metadata_is_bounded_before_reading_the_document() {
    let large = container(&vec![b' '; MAX_JSON + 1], 0).unwrap();
    assert_eq!(read(&large, "glb", &GO).unwrap_err(), TOO_DETAILED);
    let (doc, data) = triangle(true);
    let mut glb = file(&doc, &data);
    for index in [0, 8, 12, 16] {
      glb[index] ^= 1;
      assert!(super::super::check_tree(&glb, &GO).is_err());
      glb[index] ^= 1;
    }
  }

  #[test]
  fn only_well_formed_scene_trees_reach_the_reader() {
    let (mut doc, data) = triangle(true);
    doc["nodes"] = json!([{"mesh":0,"children":[1]},{}]);
    doc["scenes"] = json!([{"nodes":[0]}, {"nodes":[0]}]);
    assert!(super::super::check_tree(&file(&doc, &data), &GO).is_ok(), "separate scenes can share a root");
    for roots in [json!([1]), json!([0, 0]), json!([2])] {
      doc["scenes"][0]["nodes"] = roots;
      assert!(super::super::check_tree(&file(&doc, &data), &GO).is_err());
    }
    doc["scenes"][0]["nodes"] = json!([0]);
    doc["nodes"] = json!([{"mesh":0},{"children":[2]},{"children":[1]}]);
    assert!(super::super::check_tree(&file(&doc, &data), &GO).is_err());
  }

  /// Our own unit triangle, encoded as literal byte deltas from a zero baseline.
  fn triangle(compressed_indices: bool) -> (Value, Vec<u8>) {
    let vertices: Vec<u8> = [0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0].into_iter().flat_map(f32::to_le_bytes).collect();
    let mut data = vec![0xa0];
    for column in 0..12 {
      data.push(3);
      let mut previous = 0;
      for value in vertices.iter().copied().skip(column).step_by(12) {
        let difference = value.wrapping_sub(previous) as i8;
        data.push(((difference << 1) ^ (difference >> 7)) as u8);
        previous = value;
      }
      data.extend([0; 13]);
    }
    data.extend([0; 32]);
    let length = data.len();
    data.resize(length.next_multiple_of(4), 0);
    let offset = data.len();
    let indices = if compressed_indices {
      data.extend([0xe1, 0xf0]);
      data.extend([0; 16]);
      json!({"buffer":1, "byteOffset":36, "byteLength":6, "extensions":{(EXT):{"buffer":0, "byteOffset":offset, "byteLength":18, "byteStride":2, "count":3, "mode":"TRIANGLES"}}})
    } else {
      data.extend([0, 0, 1, 0, 2, 0]);
      json!({"buffer":0, "byteOffset":offset, "byteLength":6})
    };
    let doc = json!({
      "asset":{"version":"2.0"}, "extensionsRequired":[EXT], "extensionsUsed":[EXT],
      "buffers":[{"byteLength":data.len()}, {"byteLength":42}],
      "bufferViews":[
        {"buffer":1,"byteLength":36,"extensions":{(EXT):{"buffer":0,"byteOffset":0,"byteLength":length,"byteStride":12,"count":3,"mode":"ATTRIBUTES"}}},
        indices
      ],
      "accessors":[
        {"bufferView":0,"componentType":5126,"type":"VEC3","count":3,"min":[0,0,0],"max":[1,1,0]},
        {"bufferView":1,"componentType":5123,"type":"SCALAR","count":3}
      ],
      "meshes":[{"primitives":[{"attributes":{"POSITION":0},"indices":1}]}],
      "nodes":[{"mesh":0}], "scenes":[{"nodes":[0]}], "scene":0
    });
    (doc, data)
  }

  fn file(doc: &Value, data: &[u8]) -> Vec<u8> {
    let mut out = container(&serde_json::to_vec(doc).unwrap(), data.len().next_multiple_of(4)).unwrap();
    let start = out.len() - data.len().next_multiple_of(4);
    out[start..start + data.len()].copy_from_slice(data);
    out
  }
}
