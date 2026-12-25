//! The three EXT_meshopt_compression streams. All storage comes from the checked destination
//! view. See the bitstream and filter appendices in the Khronos glTF extension specification.
//! https://github.com/KhronosGroup/glTF/tree/main/extensions/2.0/Vendor/EXT_meshopt_compression

use std::sync::atomic::{AtomicBool, Ordering};

pub(super) fn decode(src: &[u8], dst: &mut [u8], stride: usize, mode: &str, filter: &str, stop: &AtomicBool) -> Option<()> {
  if stop.load(Ordering::Relaxed) || dst.is_empty() || stride == 0 || !dst.len().is_multiple_of(stride) {
    return None;
  }
  let (&header, data) = src.split_first()?;
  match (mode, header) {
    ("ATTRIBUTES", 0xa0) if stride <= 256 && stride.is_multiple_of(4) => {
      attributes(data, dst, stride, stop)?;
      unfilter(dst, stride, filter, stop)
    },
    ("TRIANGLES", 0xe1) if matches!(stride, 2 | 4) && filter == "NONE" && (dst.len() / stride).is_multiple_of(3) => triangles(data, dst, stride, stop),
    ("INDICES", 0xd1) if matches!(stride, 2 | 4) && filter == "NONE" => indices(data, dst, stride, stop),
    _ => None,
  }
}

/// Each byte column in a block has its own sequence of deltas from the previous element.
fn attributes(data: &[u8], dst: &mut [u8], stride: usize, stop: &AtomicBool) -> Option<()> {
  let mut stream = data.get(..data.len().checked_sub(32.max(stride))?)?;
  let mut last = [0; 256];
  last[..stride].copy_from_slice(data.get(data.len().checked_sub(stride)?..)?);
  let elements = (8192 / stride).min(256) & !15;
  for block in dst.chunks_mut(elements * stride) {
    if stop.load(Ordering::Relaxed) {
      return None;
    }
    let groups = (block.len() / stride).div_ceil(16);
    for (column, previous) in last[..stride].iter_mut().enumerate() {
      let header = stream.split_off(..groups.div_ceil(4))?;
      for (group, rows) in block.chunks_mut(16 * stride).enumerate() {
        let mode = (header[group / 4] >> (2 * (group % 4))) & 3;
        let deltas = unpack(&mut stream, mode)?;
        for (row, delta) in rows.chunks_exact_mut(stride).zip(deltas) {
          *previous = previous.wrapping_add(unzig(u32::from(delta)) as u8);
          row[column] = *previous;
        }
      }
    }
  }
  stream.is_empty().then_some(())
}

/// A group holds 16 deltas, including padding. All-ones in a packed group escapes a full byte.
fn unpack(stream: &mut &[u8], mode: u8) -> Option<[u8; 16]> {
  let bits = match mode {
    0 => return Some([0; 16]),
    1 => 2,
    2 => 4,
    _ => return stream.split_off(..16)?.try_into().ok(),
  };
  let packed = stream.split_off(..2 * bits)?;
  let mask = (1 << bits) - 1;
  let mut deltas = [0; 16];
  for (at, delta) in deltas.iter_mut().enumerate() {
    let bit = at * bits;
    let value = (packed[bit / 8] >> (8 - bits - bit % 8)) & mask;
    *delta = if value == mask { *stream.split_off_first()? } else { value };
  }
  Some(deltas)
}

fn indices(data: &[u8], dst: &mut [u8], stride: usize, stop: &AtomicBool) -> Option<()> {
  let mut stream = data.get(..data.len().checked_sub(4)?)?;
  let mut last = [0u32; 2];
  for slot in dst.chunks_exact_mut(stride) {
    if stop.load(Ordering::Relaxed) {
      return None;
    }
    let code = varint(&mut stream)?;
    let prior = &mut last[(code & 1) as usize];
    *prior = prior.wrapping_add(unzig(code >> 1));
    store_index(slot, *prior)?;
  }
  stream.is_empty().then_some(())
}

/// Recent edges and vertices are addressed from newest to oldest. Missing entries are invalid,
/// including an edge reference in the first triangle.
fn triangles(data: &[u8], dst: &mut [u8], stride: usize, stop: &AtomicBool) -> Option<()> {
  let (body, table) = data.split_at_checked(data.len().checked_sub(16)?)?;
  if table[14..] != [0, 0] || table.iter().any(|value| value >> 4 == 15 || value & 15 == 15) {
    return None;
  }
  let (codes, mut stream) = body.split_at_checked(dst.len() / (stride * 3))?;
  let mut edges = [None; 16];
  let mut vertices = [None; 16];
  let (mut next, mut last) = (0u32, 0u32);
  for (&code, triangle) in codes.iter().zip(dst.chunks_exact_mut(stride * 3)) {
    if stop.load(Ordering::Relaxed) {
      return None;
    }
    let (hi, lo) = (usize::from(code >> 4), usize::from(code & 15));
    let [a, b, c] = if hi < 15 {
      let [a, b] = edges[hi]?;
      let c = match lo {
        0 => sequence(&mut next)?,
        1..=12 => vertices[lo]?,
        13 | 14 => {
          last = if lo == 13 { last.wrapping_sub(1) } else { last.wrapping_add(1) };
          last
        },
        _ => explicit(&mut last, &mut stream)?,
      };
      if lo == 0 || lo >= 13 {
        push(&mut vertices, c);
      }
      [a, b, c]
    } else {
      let aux = if lo < 14 {
        table[lo]
      } else {
        let byte = *stream.split_off_first()?;
        if byte == 0 {
          next = 0;
        }
        byte
      };
      let (z, w) = (usize::from(aux >> 4), usize::from(aux & 15));
      let mut vertex = |which: usize| match which {
        0 => sequence(&mut next),
        15 => explicit(&mut last, &mut stream),
        _ => vertices[which - 1],
      };
      let (a, b, c) = (vertex(if lo == 15 { 15 } else { 0 })?, vertex(z)?, vertex(w)?);
      push(&mut edges, [b, a]);
      push(&mut vertices, a);
      if matches!(z, 0 | 15) {
        push(&mut vertices, b);
      }
      if matches!(w, 0 | 15) {
        push(&mut vertices, c);
      }
      [a, b, c]
    };
    push(&mut edges, [c, b]);
    push(&mut edges, [a, c]);
    for (slot, index) in triangle.chunks_exact_mut(stride).zip([a, b, c]) {
      store_index(slot, index)?;
    }
  }
  stream.is_empty().then_some(())
}

fn explicit(last: &mut u32, stream: &mut &[u8]) -> Option<u32> {
  *last = last.wrapping_add(unzig(varint(stream)?));
  Some(*last)
}

fn sequence(next: &mut u32) -> Option<u32> {
  let index = *next;
  *next = next.checked_add(1)?;
  Some(index)
}

fn push<T>(recent: &mut [Option<T>; 16], item: T) {
  recent.rotate_right(1);
  recent[0] = Some(item);
}

fn store_index(slot: &mut [u8], index: u32) -> Option<()> {
  match slot.len() {
    2 => slot.copy_from_slice(&u16::try_from(index).ok()?.to_le_bytes()),
    4 => slot.copy_from_slice(&index.to_le_bytes()),
    _ => return None,
  }
  Some(())
}

fn varint(stream: &mut &[u8]) -> Option<u32> {
  let mut value = 0;
  for shift in (0..32).step_by(7) {
    let byte = *stream.split_off_first()?;
    if shift == 28 && byte > 15 {
      return None;
    }
    value |= u32::from(byte & 127) << shift;
    if byte < 128 {
      return Some(value);
    }
  }
  None
}

fn unzig(value: u32) -> u32 {
  (value >> 1) ^ 0u32.wrapping_sub(value & 1)
}

fn unfilter(dst: &mut [u8], stride: usize, filter: &str, stop: &AtomicBool) -> Option<()> {
  let width = match filter {
    "NONE" => return Some(()),
    "EXPONENTIAL" => 4,
    "OCTAHEDRAL" if matches!(stride, 4 | 8) => stride,
    "QUATERNION" if stride == 8 => stride,
    _ => return None,
  };
  for row in dst.chunks_exact_mut(width) {
    if stop.load(Ordering::Relaxed) {
      return None;
    }
    if filter == "EXPONENTIAL" {
      let packed = i32::from_le_bytes((&*row).try_into().ok()?);
      let exponent = packed >> 24;
      if !(-100..=100).contains(&exponent) {
        return None;
      }
      let value = ((packed << 8) >> 8) as f32 * 2.0f32.powi(exponent);
      row.copy_from_slice(&value.to_le_bytes());
      continue;
    }
    let mut raw = [0; 4];
    for (part, value) in row.chunks_exact(width / 4).zip(&mut raw) {
      *value = if width == 4 { i16::from(part[0] as i8) } else { i16::from_le_bytes(part.try_into().ok()?) };
    }
    let [x, y, z, w] = raw;
    let range = if filter == "OCTAHEDRAL" { z } else { w | 3 };
    if range <= 0 || !(range as u16 + 1).is_power_of_two() {
      return None;
    }
    let scaled = |value: i16| f32::from(value) / f32::from(range);
    if filter == "OCTAHEDRAL" {
      let (x, y) = (scaled(x), scaled(y));
      if x.abs().max(y.abs()) > 1.0 {
        return None;
      }
      let z = 1.0 - x.abs() - y.abs();
      let fold = z.min(0.0);
      let (x, y) = (x - fold.copysign(x), y - fold.copysign(y));
      let scale = if width == 4 { 127.0 } else { 32767.0 } / (x * x + y * y + z * z).sqrt();
      for (value, component) in raw.iter_mut().zip([x, y, z]) {
        *value = (component * scale).round() as i16;
      }
    } else {
      if range < 7 || [x, y, z].iter().any(|value| value.unsigned_abs() > range as u16) {
        return None;
      }
      let [x, y, z] = [x, y, z].map(|v| scaled(v) * std::f32::consts::FRAC_1_SQRT_2);
      let missing = (1.0 - x * x - y * y - z * z).max(0.0).sqrt();
      raw = [missing, x, y, z].map(|v| (v * 32767.0).round() as i16);
      raw.rotate_right((w & 3) as usize);
    }
    for (part, value) in row.chunks_exact_mut(width / 4).zip(raw) {
      part.copy_from_slice(&value.to_le_bytes()[..width / 4]);
    }
  }
  Some(())
}

#[cfg(test)]
mod tests {
  use super::*;

  static GO: AtomicBool = AtomicBool::new(false);

  #[test]
  fn all_four_delta_encodings_in_a_partial_group() {
    // Original four-element stream. Each column has a different packing. The two packed
    // columns both escape to a literal in the last row.
    let mut data = vec![0xa0, 0, 1, 0x27, 0, 0, 0, 14, 2, 0x02, 0x3f, 0, 0, 0, 0, 0, 0, 5, 3, 0, 1, 2, 4];
    data.extend([0; 12 + 28]);
    data.extend([10, 11, 12, 13]);
    let mut dst = [0; 16];
    decode(&data, &mut dst, 4, "ATTRIBUTES", "NONE", &GO).unwrap();
    assert_eq!(dst, [10, 11, 12, 13, 10, 12, 13, 12, 10, 11, 11, 13, 10, 18, 8, 15]);
    for end in 0..data.len() {
      assert!(decode(&data[..end], &mut dst, 4, "ATTRIBUTES", "NONE", &GO).is_none());
    }
  }

  #[test]
  fn the_baseline_is_carried_between_blocks_at_every_stride() {
    for stride in (4usize..=256).step_by(4) {
      let block = (8192 / stride).min(256) & !15;
      let mut data = vec![0xa0];
      for size in [block, block, 1] {
        data.resize(data.len() + size.div_ceil(64) * stride, 0);
      }
      data.resize(data.len() + 32.max(stride), 37);
      let mut dst = vec![0; (2 * block + 1) * stride];
      decode(&data, &mut dst, stride, "ATTRIBUTES", "NONE", &GO).unwrap();
      assert!(dst.iter().all(|&value| value == 37));
    }
  }

  #[test]
  fn index_deltas_use_independent_baselines_and_never_truncate() {
    let mut indices = [0; 8];
    decode(&[0xd1, 4, 9, 4, 3, 0, 0, 0, 0], &mut indices, 2, "INDICES", "NONE", &GO).unwrap();
    assert_eq!(indices, [1, 0, 2, 0, 2, 0, 1, 0]);
    let large = [0xd1, 0x80, 0x80, 0x10, 0, 0, 0, 0];
    assert!(decode(&large, &mut indices[..2], 2, "INDICES", "NONE", &GO).is_none());
    decode(&large, &mut indices[..4], 4, "INDICES", "NONE", &GO).unwrap();
    assert_eq!(indices[..4], [0, 0, 1, 0]);
    assert!(decode(&[0xd1, 0xff, 0xff, 0xff, 0xff, 16, 0, 0, 0, 0], &mut indices[..4], 4, "INDICES", "NONE", &GO).is_none());
  }

  #[test]
  fn triangles_use_recent_edges_vertices_and_explicit_indices() {
    let mut data = vec![0xe1, 0xf0, 0, 0xff, 0xf1, 0x0d, 0x0e, 0x0f, 0xfe];
    data.extend([0xff, 8, 10, 2, 4, 0]);
    data.extend([0, 0x12]);
    data.extend([0; 14]);
    let mut dst = [0; 48];
    decode(&data, &mut dst, 2, "TRIANGLES", "NONE", &GO).unwrap();
    let indices: Vec<_> = dst.as_chunks::<2>().0.iter().copied().map(u16::from_le_bytes).collect();
    assert_eq!(indices, [0, 1, 2, 0, 2, 3, 4, 9, 10, 4, 10, 9, 4, 9, 9, 4, 9, 10, 4, 10, 12, 0, 1, 2]);
    for end in 0..data.len() {
      assert!(decode(&data[..end], &mut dst, 2, "TRIANGLES", "NONE", &GO).is_none());
    }
    data[1] = 0;
    assert!(decode(&data, &mut dst, 2, "TRIANGLES", "NONE", &GO).is_none(), "no previous edge");
  }

  #[test]
  fn normals_rotations_and_exponents_keep_their_signs() {
    let mut normals = [0, 0, 7, 1, 127, 127, 127, 255];
    unfilter(&mut normals, 4, "OCTAHEDRAL", &GO).unwrap();
    assert_eq!(normals, [0, 0, 127, 1, 0, 0, (-127i8) as u8, 255]);
    let mut rotation = [0, 0, 0, 0, 0, 0, 6, 0];
    unfilter(&mut rotation, 8, "QUATERNION", &GO).unwrap();
    assert_eq!(rotation, [0, 0, 0, 0, 255, 127, 0, 0]);
    let mut word = [0xfd, 255, 255, 0xff];
    unfilter(&mut word, 4, "EXPONENTIAL", &GO).unwrap();
    assert_eq!(f32::from_le_bytes(word), -1.5);
    assert!(unfilter(&mut [0; 4], 4, "OCTAHEDRAL", &GO).is_none());
  }

  #[test]
  fn invalid_views_and_cancelled_work_never_supply_a_picture() {
    let mut data = [0; 37];
    data[0] = 0xa0;
    let mut out = [0; 4];
    for stride in [0, 1, 2, 3, 5, 260, usize::MAX] {
      assert!(decode(&data, &mut out, stride, "ATTRIBUTES", "NONE", &GO).is_none());
    }
    assert!(decode(&data, &mut out, 4, "ATTRIBUTES", "NONE", &AtomicBool::new(true)).is_none());
    assert!(decode(&data, &mut out, 4, "ATTRIBUTES", "UNKNOWN", &GO).is_none());
    assert!(decode(&data, &mut out, 4, "ATTRIBUTES", "NONE", &GO).is_some());
  }
}
