//! Point clouds are drawn directly. No neighbourhood search, surface reconstruction
//! or expansion into triangles. A scan uses the same placement limit as a mesh.

use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};

use craft_mesh::ply::{self, Encoding, Kind, Rows, Scalar};
use craft_mesh::Error;

use super::{BROKEN, CloudPoint, MAX_TRIANGLES, Model, OTHER_KIND, TOO_DETAILED, frame};

const MAX_POINTS: usize = MAX_TRIANGLES;
/// Include unused properties in the cost of reading a row.
const MAX_VALUES: usize = MAX_POINTS * 12;

struct Sample {
  position: [f64; 3],
  color: [u8; 4],
}

type Result<T> = std::result::Result<T, &'static str>;

/// Leave a file that declares faces to the mesh reader. A bad mesh must not
/// silently become a successful preview of just its vertices.
pub(super) fn ply(bytes: &[u8], stop: &AtomicBool) -> Result<Option<Model>> {
  if stop.load(Ordering::Relaxed) {
    return Err(BROKEN);
  }
  let header = ply::parse_header(bytes).map_err(|error| match error {
    Error::TooLarge(_) => TOO_DETAILED,
    _ => BROKEN,
  })?;
  if header.elements.iter().any(|element| element.name == "face" && element.count > 0) {
    return Ok(None);
  }
  let mut vertices = header.elements.iter().filter(|element| element.name == "vertex");
  let vertex = vertices.next().ok_or(BROKEN)?;
  if vertices.next().is_some() {
    return Err(BROKEN);
  }
  if header.elements.iter().any(|element| element.name != "vertex" && element.count > 0) || vertex.row_size().is_none() {
    return Err(OTHER_KIND);
  }
  let count = usize::try_from(vertex.count).map_err(|_| TOO_DETAILED)?;
  if count > MAX_POINTS || count.saturating_mul(vertex.properties.len()) > MAX_VALUES {
    return Err(TOO_DETAILED);
  }
  if count < 3 {
    return Err(OTHER_KIND);
  }
  // The shared reader looks up field names without regard to ASCII case.
  let mut names = HashSet::new();
  if vertex.properties.iter().any(|property| !names.insert(property.name.to_ascii_lowercase())) {
    return Err(BROKEN);
  }
  let mut rows = Rows::new(&header, bytes);
  rows.check(vertex).map_err(|_| BROKEN)?;
  if header.encoding == Encoding::Ascii {
    check_text(bytes.get(header.body..).ok_or(BROKEN)?, count * vertex.properties.len(), stop)?;
  }
  let [Some(x), Some(y), Some(z)] = ["x", "y", "z"].map(|name| vertex.find(&[name]).map(|(index, _)| index)) else {
    return Err(BROKEN);
  };
  let rgb = match [vertex.find(&["red", "r", "diffuse_red"]), vertex.find(&["green", "g", "diffuse_green"]), vertex.find(&["blue", "b", "diffuse_blue"])] {
    [Some(r), Some(g), Some(b)] => Some([r, g, b]),
    [None, None, None] => vertex.find(&["intensity"]).map(|channel| [channel; 3]),
    _ => return Err(BROKEN),
  };
  let alpha = vertex.find(&["alpha", "a"]);
  let mut samples = Vec::new();
  samples.try_reserve_exact(count).map_err(|_| TOO_DETAILED)?;
  let mut values = vec![0.0; vertex.properties.len()];
  for _ in 0..count {
    if stop.load(Ordering::Relaxed) {
      return Err(BROKEN);
    }
    for (property, value) in vertex.properties.iter().zip(&mut values) {
      let Kind::Scalar(kind) = property.kind else {
        return Err(OTHER_KIND);
      };
      *value = rows.value(kind).map_err(|_| BROKEN)?;
      if !value.is_finite() {
        return Err(BROKEN);
      }
    }
    let channel = |(index, kind): (usize, Scalar)| (kind.unit(values[index]) * 255.0).round() as u8;
    let [r, g, b] = rgb.map_or([210; 3], |rgb| rgb.map(channel));
    let color = [r, g, b, alpha.map_or(255, channel)];
    if color[3] != 0 {
      samples.push(Sample { position: [values[x], values[y], values[z]], color });
    }
  }
  cloud(samples, stop).map(Some)
}

/// Bound a single numeric token and the whitespace the row reader can cross
/// between stop checks. Check the actual number of fields before reserving.
fn check_text(bytes: &[u8], expected: usize, stop: &AtomicBool) -> Result<()> {
  let (mut count, mut run, mut space) = (0, 0, true);
  for chunk in bytes.chunks(4096) {
    if stop.load(Ordering::Relaxed) {
      return Err(BROKEN);
    }
    for byte in chunk {
      if byte.is_ascii_whitespace() != space {
        space = !space;
        count += usize::from(!space);
        run = 0;
      }
      run += 1;
      if run > 4096 {
        return Err(TOO_DETAILED);
      }
    }
  }
  if count != expected {
    return Err(BROKEN);
  }
  Ok(())
}

fn cloud(samples: Vec<Sample>, stop: &AtomicBool) -> Result<Model> {
  let frame = frame(samples.iter().map(|sample| &sample.position), stop)?;
  let mut model = Model::default();
  model.points.try_reserve_exact(samples.len()).map_err(|_| TOO_DETAILED)?;
  for sample in samples {
    if stop.load(Ordering::Relaxed) {
      return Err(BROKEN);
    }
    model.points.push(CloudPoint { position: frame.apply(sample.position), color: sample.color });
  }
  Ok(model)
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::viewer3d::mesh::read;

  static GO: AtomicBool = AtomicBool::new(false);
  const HEADER: &str = "ply\nformat ascii 1.0\nelement vertex 3\nproperty double x\nproperty float y\nproperty float z\n";
  const DATA: &str = "end_header\n0 0 0\n1 0 0\n0 1 0\n";

  #[test]
  fn scan_colours_and_opacity_follow_the_same_fields_as_ply_surfaces() {
    let scan = format!("{HEADER}property uchar diffuse_red\nproperty uchar diffuse_green\nproperty uchar diffuse_blue\nproperty uchar a\nend_header\n0 0 0 200 50 6 255\n1 1 0 10 70 110 200\n1000 0 0 255 255 255 0\n");
    let model = read(scan.as_bytes(), "ply", &GO).unwrap();
    let points = model.points;
    assert!(points[0].color[0] > points[0].color[1] && points[1].color[2] > points[1].color[0]);
    assert!(points[0].color[3] > points[1].color[3]);
    assert_eq!(points.len(), 2);
    assert!(points[0].position[0] < 0.0 && points[1].position[0] > 0.0, "the invisible point should not affect the view");

    let grayscale = format!("{HEADER}property ushort intensity\nend_header\n0 0 0 128\n1 1 0 12000\n2 0 0 55000\n");
    let gray = read(grayscale.as_bytes(), "ply", &GO).unwrap().points;
    assert!(gray.windows(2).all(|pair| pair[0].color[0] < pair[1].color[0]));
    assert!(gray.iter().all(|p| p.color[0] == p.color[1] && p.color[1] == p.color[2]));
  }

  #[test]
  fn hostile_scan_counts_are_checked_before_reserving_memory() {
    for count in [u64::MAX, MAX_POINTS as u64 + 1] {
      let header = HEADER.replace("vertex 3", &format!("vertex {count}"));
      assert_eq!(read(format!("{header}{DATA}").as_bytes(), "ply", &GO).unwrap_err(), TOO_DETAILED);
    }
    let wide = HEADER.replace("vertex 3", &format!("vertex {MAX_POINTS}")) + &"property uchar extra\n".repeat(16);
    assert_eq!(read(format!("{wide}{DATA}").as_bytes(), "ply", &GO).unwrap_err(), TOO_DETAILED);
    let long = DATA.replace("0 0 0", &format!("{} 0 0", "0".repeat(8192)));
    assert!(read(format!("{HEADER}{long}").as_bytes(), "ply", &GO).is_err());
  }

  #[test]
  fn a_damaged_or_ambiguous_cloud_is_not_shown_as_a_complete_scan() {
    let scan = format!("{HEADER}{DATA}");
    for cut in 0..scan.trim_end().len() {
      assert!(read(&scan.as_bytes()[..cut], "ply", &GO).is_err());
    }
    for input in [scan.replace("1 0 0", "NaN 0 0"), scan.replace("0 1 0", "0 1e9999 0"), scan.replace("1 0 0", "1e308 0 0"), scan.replace("property float y", "property float x"), scan.replace("end_header", "element vertex 8\nproperty float z\nend_header"), scan.replace("end_header", "element face 1\nproperty list uchar int vertex_indices\nend_header"), format!("{HEADER}property list uint int faces\nend_header\n0 0 0 4294967295\n"), format!("{HEADER}property float x\nend_header\n0 0 0 4\n1 0 0 5\n0 1 0 6\n"), format!("{HEADER}property float X\nend_header\n0 0 0 4\n1 0 0 5\n0 1 0 6\n")] {
      assert!(read(input.as_bytes(), "ply", &GO).is_err(), "{input}");
    }
    let stop = AtomicBool::new(true);
    assert!(ply(scan.as_bytes(), &stop).is_err());
  }
}
