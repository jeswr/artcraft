//! Static surfaces of PMX 2.0 and 2.1. The rig and physics after the materials aren't read.
//! Texture names and scripts are skipped as counted byte strings. Nothing is resolved or run.
//! Layout reference: https://gist.github.com/Binsk/3bfd792e2dd4aa9cd6bb45dd05c0727e

use std::sync::atomic::{AtomicBool, Ordering};

// At most 24 MB of points, 24 MB of corners and 2 MB of material ranges while converting.
const MAX_POINTS: usize = 1_000_000;
const MAX_TABLE: usize = 65_536;

pub(super) struct Geometry {
  pub points: Vec<Point>,
  pub faces: Vec<[u32; 3]>,
  pub materials: Vec<Material>,
  pub incomplete: bool,
}

pub(super) struct Point {
  pub position: [f32; 3],
  pub normal: [f32; 3],
}

pub(super) struct Material {
  pub color: [f32; 4],
  pub faces: usize,
}

#[derive(Debug, PartialEq)]
pub(super) enum Error {
  Unsupported,
  Broken,
  TooLarge,
  Stopped,
}

use Error::{Broken, Stopped, TooLarge, Unsupported};
type Result<T> = std::result::Result<T, Error>;

struct Input<'a>(&'a [u8]);

pub(super) fn read(bytes: &[u8], max_faces: usize, stop: &AtomicBool) -> Result<Geometry> {
  let running = || if stop.load(Ordering::Relaxed) { Err(Stopped) } else { Ok(()) };
  running()?;
  if bytes.len() < 17 || !bytes.starts_with(b"PMX ") {
    return Err(Unsupported);
  }
  let mut input = Input(&bytes[4..]);
  let [version] = input.floats()?;
  if !matches!(version, 2.0 | 2.1) || input.byte()? != 8 {
    return Err(Unsupported);
  }
  let (encoding, extra) = (input.byte()?, input.byte()?);
  let widths = input.take(6)?;
  if encoding > 1 || extra > 4 || !widths.iter().all(|width| matches!(width, 1 | 2 | 4)) {
    return Err(Broken);
  }
  let (vertex, texture, bone) = (usize::from(widths[0]), usize::from(widths[1]), usize::from(widths[3]));
  for _ in 0..4 {
    input.text(encoding)?;
  }

  // Even the shortest possible vertex needs a position, normal, UV, deformation tag,
  // one bone index and the outline scale. Check the real input before reserving space.
  let extra = usize::from(extra) * 16;
  let count = input.count(MAX_POINTS, 37 + extra + bone)?;
  let mut points = Vec::new();
  points.try_reserve_exact(count).map_err(|_| TooLarge)?;
  for _ in 0..count {
    running()?;
    let [x, y, z] = input.floats()?;
    let [nx, ny, nz] = input.floats()?;
    input.take(8 + extra)?;
    let deformation = match input.byte()? {
      0 => bone,                            // BDEF1
      1 => 2 * bone + 4,                    // BDEF2
      2 => 4 * bone + 16,                   // BDEF4
      3 => 2 * bone + 4 + 36,               // SDEF
      4 if version == 2.1 => 4 * bone + 16, // QDEF
      _ => return Err(Broken),
    };
    input.take(deformation + 4)?;
    // Convert from left-handed coordinates and reverse winding below.
    points.push(Point { position: [x, y, -z], normal: [nx, ny, -nz] });
  }

  let corners = input.count(max_faces.saturating_mul(3), vertex)?;
  if corners == 0 {
    return Err(Unsupported);
  }
  if !corners.is_multiple_of(3) {
    return Err(Broken);
  }
  let mut faces = Vec::new();
  faces.try_reserve_exact(corners / 3).map_err(|_| TooLarge)?;
  for _ in 0..corners / 3 {
    running()?;
    let mut face = [0; 3];
    for index in &mut face {
      *index = input.index(vertex)?;
      if *index as usize >= count {
        return Err(Broken);
      }
    }
    face.swap(1, 2);
    faces.push(face);
  }
  let textures = input.count(MAX_TABLE, 4)?;
  for _ in 0..textures {
    running()?;
    input.text(encoding)?;
  }

  let count = input.count(MAX_TABLE, 86)?;
  let mut materials = Vec::new();
  materials.try_reserve_exact(count).map_err(|_| TooLarge)?;
  let mut left = corners;
  let mut incomplete = false;
  for _ in 0..count {
    running()?;
    input.text(encoding)?;
    input.text(encoding)?;
    let color = input.floats::<4>()?.map(|value| value.clamp(0.0, 1.0));
    input.take(28)?; // Specular, strength and ambient.
    let flags = input.byte()?;
    if flags & 0xc0 != 0 {
      return Err(Unsupported); // Point or line drawing.
    }
    incomplete |= flags & 0x20 != 0;
    input.take(20)?; // Outline.
    incomplete |= input.texture(texture, textures)?;
    incomplete |= input.texture(texture, textures)?;
    if input.byte()? > 3 {
      return Err(Broken);
    }
    match input.byte()? {
      0 => incomplete |= input.texture(texture, textures)?,
      1 if input.byte()? < 10 => {},
      _ => return Err(Broken),
    }
    input.text(encoding)?;
    let used = input.length()?;
    if !used.is_multiple_of(3) {
      return Err(Broken);
    }
    left = left.checked_sub(used).ok_or(Broken)?;
    materials.push(Material { color, faces: used / 3 });
  }
  if left != 0 {
    return Err(Broken);
  }
  Ok(Geometry { points, faces, materials, incomplete })
}

impl<'a> Input<'a> {
  fn take(&mut self, n: usize) -> Result<&'a [u8]> {
    let (part, rest) = self.0.split_at_checked(n).ok_or(Broken)?;
    self.0 = rest;
    Ok(part)
  }

  fn byte(&mut self) -> Result<u8> {
    Ok(self.take(1)?[0])
  }

  fn length(&mut self) -> Result<usize> {
    let n = i32::from_le_bytes(self.take(4)?.try_into().map_err(|_| Broken)?);
    usize::try_from(n).map_err(|_| Broken)
  }

  fn count(&mut self, limit: usize, minimum: usize) -> Result<usize> {
    let count = self.length()?;
    if count > limit {
      return Err(TooLarge);
    }
    if count > self.0.len() / minimum {
      return Err(Broken);
    }
    Ok(count)
  }

  fn text(&mut self, encoding: u8) -> Result<()> {
    let size = self.length()?;
    if encoding == 0 && !size.is_multiple_of(2) {
      return Err(Broken);
    }
    self.take(size)?;
    Ok(())
  }

  fn floats<const N: usize>(&mut self) -> Result<[f32; N]> {
    let mut values = [0.0; N];
    for value in &mut values {
      *value = f32::from_le_bytes(self.take(4)?.try_into().map_err(|_| Broken)?);
      if !value.is_finite() {
        return Err(Broken);
      }
    }
    Ok(values)
  }

  fn index(&mut self, width: usize) -> Result<u32> {
    let mut bytes = [0; 4];
    bytes[..width].copy_from_slice(self.take(width)?);
    Ok(u32::from_le_bytes(bytes))
  }

  fn texture(&mut self, width: usize, count: usize) -> Result<bool> {
    let index = self.index(width)?;
    // Texture indices are signed, with all ones meaning absent.
    let last = u32::MAX >> (32 - width * 8);
    if index == last {
      return Ok(false);
    }
    if index > last / 2 || index as usize >= count {
      return Err(Broken);
    }
    Ok(true)
  }
}

/// Original test geometry, a red and blue square with a deliberately unavailable texture.
#[cfg(test)]
pub(super) fn example() -> Vec<u8> {
  square(1, false)
}

#[cfg(test)]
fn square(width: u8, newer: bool) -> Vec<u8> {
  let mut data = b"PMX ".to_vec();
  data.extend(if newer { 2.1f32 } else { 2.0f32 }.to_le_bytes());
  data.extend([8, 1, 1, width, width, 1, width, 1, 1]);
  data.extend([0; 16]); // Names and comments.
  data.extend(4i32.to_le_bytes());
  let index = |byte: u8| vec![byte; usize::from(width)];
  for (x, y, deform) in [(-1.0f32, -1.0, 0), (1.0, -1.0, 1), (1.0, 1.0, if newer { 4 } else { 2 }), (-1.0, 1.0, 3)] {
    data.extend([x, y, 0.0, 0.0, 0.0, -1.0, 0.0, 0.0].into_iter().flat_map(f32::to_le_bytes));
    data.extend([0; 16]); // Additional UV.
    data.push(deform);
    let (bones, floats) = match deform {
      0 => (1, 0),
      1 => (2, 1),
      3 => (2, 10),
      _ => (4, 4),
    };
    data.extend(index(0xff).repeat(bones));
    data.extend(vec![0; (floats + 1) * 4]);
  }
  data.extend(6i32.to_le_bytes());
  for n in [0u32, 2, 1, 0, 3, 2] {
    data.extend(&n.to_le_bytes()[..usize::from(width)]);
  }
  data.extend(1i32.to_le_bytes());
  data.extend(10i32.to_le_bytes());
  data.extend(b"../foreign");
  data.extend(2i32.to_le_bytes());
  for (color, texture) in [([1.0, 0.0, 0.0, 1.0], 0), ([0.0, 0.0, 1.0, 0.8], 0xff)] {
    data.extend([0; 8]);
    data.extend(color.into_iter().flat_map(f32::to_le_bytes));
    data.extend([0; 28 + 1 + 20]);
    data.extend(index(texture));
    data.extend(index(0xff));
    data.extend([0, 1, 0]);
    data.extend(0i32.to_le_bytes());
    data.extend(3i32.to_le_bytes());
  }
  data.extend([0; 20]); // No bones, morphs, display frames, bodies or joints.
  if newer {
    data.extend([0; 4]); // No soft bodies.
  }
  data
}

#[cfg(test)]
mod tests {
  use super::*;

  static GO: AtomicBool = AtomicBool::new(false);

  #[test]
  fn surface_ranges_and_winding_survive_different_index_and_weight_sizes() {
    for width in [1, 2, 4] {
      for newer in [false, true] {
        let geometry = read(&square(width, newer), 2, &GO).unwrap();
        assert_eq!(geometry.faces, [[0, 1, 2], [0, 2, 3]]);
        assert!(geometry.points[0].position[0] < geometry.points[1].position[0]);
        assert!(geometry.points[2].normal[2] > 0.0);
        assert_eq!(geometry.materials.iter().map(|part| part.faces).collect::<Vec<_>>(), [1, 1]);
        assert!(geometry.materials[0].color[0] > geometry.materials[1].color[0]);
        assert!(geometry.incomplete);
      }
    }
  }

  #[test]
  fn a_cut_off_table_never_supplies_part_of_a_picture() {
    let bytes = example();
    for end in 0..bytes.len() - 20 {
      assert!(read(&bytes[..end], 2, &GO).is_err(), "cut at {end}");
    }
    assert!(matches!(read(&bytes, 1, &GO), Err(TooLarge)));
    assert!(matches!(read(&bytes, 2, &AtomicBool::new(true)), Err(Stopped)));
  }

  #[test]
  fn hostile_lengths_indices_and_nonfinite_coordinates_are_rejected() {
    let bytes = example();
    let corners = 37 + (37 + 16) * 4 + 1 + 6 + 20 + 42;
    let last_count = bytes.len() - 24;
    for (at, replacement) in [(17, -1), (33, i32::MAX), (37, f32::NAN.to_bits() as i32), (corners, 5), (corners + 10, i32::MAX), (last_count, 0), (last_count, 6)] {
      let mut bad = bytes.clone();
      bad[at..at + 4].copy_from_slice(&replacement.to_le_bytes());
      assert!(read(&bad, 2, &GO).is_err(), "bad field at {at}");
    }
    for (at, value) in [(11, 0), (14, 8), (37 + 48, 9), (corners + 4, 4), (last_count - 9, 8)] {
      let mut bad = bytes.clone();
      bad[at] = value;
      assert!(read(&bad, 2, &GO).is_err(), "bad field at {at}");
    }
  }

  #[test]
  fn a_damaged_model_never_hands_the_renderer_invalid_faces() {
    let mut bytes = example();
    for at in 0..bytes.len() {
      let original = bytes[at];
      for byte in [0, 1, 0x7f, 0x80, 0xff] {
        bytes[at] = byte;
        if let Ok(geometry) = read(&bytes, 2_000_000, &GO) {
          assert!(geometry.faces.iter().flatten().all(|index| (*index as usize) < geometry.points.len()));
          assert_eq!(geometry.materials.iter().map(|material| material.faces).sum::<usize>(), geometry.faces.len());
          assert!(geometry.points.iter().all(|point| point.position.iter().chain(&point.normal).all(|x| x.is_finite())));
        }
      }
      bytes[at] = original;
    }
  }
}
