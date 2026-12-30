//! Reads a 3D file into triangles or points ready to be drawn: placed, turned upright, centred on
//! the origin and scaled to fit a ball of radius 1.

mod expand;
mod meshopt;
mod pmx;
mod points;

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};

use craft_mesh::{AlphaMode, Corner, Error, Limits, Mat4, Material, NONE, Scene, TextureRef, Wrap, is_mirror, mat_mul, transform_normal, transform_point};
use serde::Deserialize;

/// More than this takes too long to turn around without a graphics card.
const MAX_TRIANGLES: usize = 2_000_000;
const MAX_TEXTURES: usize = 256;
/// Most pixels of all its pictures together, as stored.
const MAX_SOURCE_PIXELS: u64 = 16 * 4096 * 4096;

pub const TOO_DETAILED: &str = "This 3D model is too detailed to show here. Download it to open it in a 3D program.";
pub const OTHER_KIND: &str = "This kind of 3D model can't be shown here. Download it to open it in a 3D program.";
pub const BROKEN: &str = "This 3D model couldn't be read. Download it to try it in a 3D program.";

#[derive(Debug, Default)]
pub struct Model {
  pub vertices: Vec<Vertex>,
  pub triangles: Vec<Triangle>,
  pub points: Vec<CloudPoint>,
  pub looks: Vec<Look>,
  pub textures: Vec<Texture>,
  /// Only vertices with a normal map need a second set of coordinates and a tangent.
  pub normal_inputs: Vec<NormalInput>,
  /// Whether colours or pictures are left out: they are in another file, or can't be read or shown.
  pub incomplete: bool,
}

#[derive(Clone, Copy, Debug)]
pub struct CloudPoint {
  pub position: [f32; 3],
  /// sRGB and opacity. Keeping four bytes per point matters for large scans.
  pub color: [u8; 4],
}

struct Frame {
  middle: [f64; 3],
  radius: f64,
}

#[derive(Clone, Copy, Debug)]
pub struct Vertex {
  pub position: [f32; 3],
  /// Zero when the file has none; the face's own is used then.
  pub normal: [f32; 3],
  pub uv: [f32; 2],
  /// Index into `normal_inputs`, or `NONE`.
  pub normal_input: u32,
  /// Linear, with alpha.
  pub color: [f32; 4],
}

#[derive(Clone, Copy, Debug)]
pub struct Triangle {
  pub corners: [u32; 3],
  /// Index into [`Model::looks`].
  pub look: u32,
}

/// What a surface looks like. Colours are linear.
#[derive(Clone, Debug)]
pub struct Look {
  pub color: [f32; 4],
  pub glow: [f32; 3],
  pub shine: f32,
  pub alpha: AlphaMode,
  /// Shown as it is, without light.
  pub flat: bool,
  /// Index into [`Model::textures`].
  pub texture: Option<usize>,
  /// The same for what makes parts of it glow.
  pub glow_texture: Option<usize>,
  pub normal_map: Option<NormalMap>,
  pub wrap: [Wrap; 2],
}

#[derive(Clone, Copy, Debug)]
pub struct NormalMap {
  pub texture: usize,
  pub scale: f32,
  pub wrap: [Wrap; 2],
}

#[derive(Clone, Copy, Debug)]
pub struct NormalInput {
  pub uv: [f32; 2],
  /// XYZ and handedness. Zero means to use the direction of the texture coordinates.
  pub tangent: [f32; 4],
}

/// A picture and its halved versions, the smallest last. The slot that uses
/// the picture decides whether it contains sRGB colours or linear data.
#[derive(Debug)]
pub struct Texture {
  pub levels: Vec<Level>,
}

#[derive(Debug)]
pub struct Level {
  pub width: usize,
  pub height: usize,
  pub pixels: Vec<[u8; 4]>,
}

/// `extension` (no dot) is what the bytes were found to be. The error is fit to show. Gives up soon
/// after `stop` is set.
pub fn read(bytes: &[u8], extension: &str, stop: &AtomicBool) -> Result<Model, &'static str> {
  if stop.load(Ordering::Relaxed) {
    return Err(BROKEN);
  }
  if extension == "pmx" {
    return pmx_model(bytes, stop);
  }
  let limits = Limits { max_vertices: MAX_TRIANGLES * 3, max_triangles: MAX_TRIANGLES, max_data_bytes: 256 << 20, ..Limits::default() };
  let mut upright = craft_mesh::IDENTITY;
  // Other files a model names, such as an OBJ's materials, aren't kept with it.
  let mut incomplete = false;
  let mut elsewhere = |_: &str| {
    incomplete = true;
    None
  };
  let scene = match extension {
    "glb" => {
      let expanded = check_tree(bytes, stop)?.map(|json| expand::meshopt(bytes, json, stop)).transpose()?;
      if stop.load(Ordering::Relaxed) {
        return Err(BROKEN);
      }
      craft_mesh::gltf::read(expanded.as_deref().unwrap_or(bytes), &limits, &mut elsewhere)
    },
    "obj" => craft_mesh::obj::read(bytes, &limits, &mut elsewhere),
    "ply" => match points::ply(bytes, stop)? {
      Some(cloud) => return Ok(cloud),
      None => craft_mesh::ply::read(bytes, &limits),
    },
    "fbx" => craft_mesh::fbx::read_document(bytes, &limits).and_then(|document| {
      upright = document.axes_to_y_up();
      document.scene(&limits, &mut elsewhere)
    }),
    _ => return Err(OTHER_KIND),
  };
  let mut scene = scene.map_err(|err| match err {
    Error::TooLarge(_) => TOO_DETAILED,
    Error::Unsupported(_) | Error::Missing(_) => OTHER_KIND,
    Error::Malformed(_) => BROKEN,
  })?;
  if matches!(extension, "obj" | "ply") {
    // These have the colours as a screen shows them.
    for color in scene.meshes.iter_mut().flat_map(|mesh| &mut mesh.colors) {
      color.iter_mut().take(3).for_each(|value| *value = craft_mesh::srgb_to_linear(*value));
    }
  }
  let mut model = Model { looks: looks(&scene), incomplete, ..Model::default() };
  let positions = place(&scene, &upright, &limits, &mut model, stop)?;
  if model.triangles.is_empty() {
    return Err(OTHER_KIND);
  }
  fit(&mut model, &positions, stop)?;
  add_textures(&scene, &mut model, stop);
  if stop.load(Ordering::Relaxed) {
    return Err(BROKEN);
  }
  Ok(model)
}

/// Use the same framing, lighting and transparency as the other static models. A PMX has no
/// embedded texture pixels, so there are no texture coordinates to pass to the renderer.
fn pmx_model(bytes: &[u8], stop: &AtomicBool) -> Result<Model, &'static str> {
  let geometry = pmx::read(bytes, MAX_TRIANGLES, stop).map_err(|err| match err {
    pmx::Error::TooLarge => TOO_DETAILED,
    pmx::Error::Unsupported => OTHER_KIND,
    pmx::Error::Stopped | pmx::Error::Broken => BROKEN,
  })?;
  let mut model = Model { incomplete: geometry.incomplete, ..Model::default() };
  let mut positions = Vec::new();
  positions.try_reserve_exact(geometry.points.len()).map_err(|_| TOO_DETAILED)?;
  model.vertices.try_reserve_exact(geometry.points.len()).map_err(|_| TOO_DETAILED)?;
  for point in geometry.points {
    if stop.load(Ordering::Relaxed) {
      return Err(BROKEN);
    }
    positions.push(point.position.map(f64::from));
    model.vertices.push(Vertex { position: [0.0; 3], normal: point.normal, uv: [0.0; 2], normal_input: NONE, color: [1.0; 4] });
  }
  model.triangles.try_reserve_exact(geometry.faces.len()).map_err(|_| TOO_DETAILED)?;
  let mut faces = geometry.faces.into_iter();
  for part in geometry.materials {
    let index = model.looks.len() as u32;
    let mut surface = look(&Material::plain("", part.color));
    if part.color[3] < 1.0 {
      surface.alpha = AlphaMode::Blend;
    }
    model.looks.push(surface);
    for corners in faces.by_ref().take(part.faces) {
      if stop.load(Ordering::Relaxed) {
        return Err(BROKEN);
      }
      model.triangles.push(Triangle { corners, look: index });
    }
  }
  fit(&mut model, &positions, stop)?;
  Ok(model)
}

/// Refuses a GLB whose nodes don't form a tree. `craft_mesh` lists all children again each time it
/// meets a node, which takes all memory when one names itself a million times.
fn check_tree<'a>(glb: &'a [u8], stop: &AtomicBool) -> Result<Option<&'a [u8]>, &'static str> {
  #[derive(Deserialize)]
  struct Document {
    #[serde(default)]
    nodes: Vec<Children>,
    #[serde(default)]
    scenes: Vec<SceneRoots>,
    #[serde(default, rename = "extensionsRequired", deserialize_with = "expand::required")]
    compressed: bool,
  }
  #[derive(Deserialize)]
  struct Children {
    #[serde(default)]
    children: Vec<usize>,
  }
  #[derive(Deserialize)]
  struct SceneRoots {
    #[serde(default)]
    nodes: Vec<usize>,
  }
  let json = glb_metadata(glb)?;
  let document: Document = serde_json::from_slice(json).map_err(|_| BROKEN)?;
  let mut taken = vec![false; document.nodes.len()];
  for child in document.nodes.iter().flat_map(|node| &node.children) {
    if stop.load(Ordering::Relaxed) || std::mem::replace(taken.get_mut(*child).ok_or(BROKEN)?, true) {
      return Err(BROKEN);
    }
  }
  // A root can be used once per scene and cannot have a parent.
  for scene in &document.scenes {
    for root in &scene.nodes {
      if stop.load(Ordering::Relaxed) || std::mem::replace(taken.get_mut(*root).ok_or(BROKEN)?, true) {
        return Err(BROKEN);
      }
    }
    for root in &scene.nodes {
      taken[*root] = false;
    }
  }
  // Visit each tree iteratively. All nodes must belong to a tree, including unused nodes.
  let mut open: Vec<_> = taken.iter().enumerate().filter_map(|(i, child)| (!child).then_some((i, 0))).collect();
  let mut visited = 0;
  let max_depth = Limits::default().max_depth;
  while let Some((i, depth)) = open.pop() {
    if stop.load(Ordering::Relaxed) {
      return Err(BROKEN);
    }
    if depth > max_depth {
      return Err(TOO_DETAILED);
    }
    visited += 1;
    open.extend(document.nodes[i].children.iter().map(|child| (*child, depth + 1)));
  }
  if visited != document.nodes.len() {
    return Err(BROKEN);
  }
  Ok(document.compressed.then_some(json))
}

/// Bound the JSON chunk before either reader builds a document from it.
fn glb_metadata(glb: &[u8]) -> Result<&[u8], &'static str> {
  let word = |at: usize| glb.get(at..at + 4).and_then(|word| word.try_into().ok()).map(u32::from_le_bytes).ok_or(BROKEN);
  if word(4)? != 2 {
    return Err(OTHER_KIND);
  }
  let length = word(12)? as usize;
  if !glb.starts_with(b"glTF") || word(8)? as usize != glb.len() || !length.is_multiple_of(4) || word(16)? != u32::from_le_bytes(*b"JSON") {
    return Err(BROKEN);
  }
  if length > expand::MAX_JSON {
    return Err(TOO_DETAILED);
  }
  glb.get(20..20 + length).ok_or(BROKEN)
}

/// One for each material, then those of faces without one: with colours of their own, and plain.
fn looks(scene: &Scene) -> Vec<Look> {
  let plain = |grey: f32| look(&Material::plain("", [grey, grey, grey, 1.0]));
  scene.materials.iter().map(look).chain([plain(1.0), plain(0.6)]).collect()
}

fn look(material: &Material) -> Look {
  Look { color: material.base_color, glow: material.emissive, shine: (1.0 - material.roughness.clamp(0.0, 1.0)) * 0.6, alpha: material.alpha_mode, flat: material.unlit, texture: None, glow_texture: None, normal_map: None, wrap: [Wrap::Repeat; 2] }
}

/// A mesh in its place, or what moves each of its vertices when it hangs on a skeleton.
struct Placed {
  mesh: usize,
  world: Mat4,
  skin: Option<usize>,
}

/// Adds everything that stands somewhere, and returns where the vertices are. They stay in double
/// precision until they are centred, because some files count from the middle of the Earth.
fn place(scene: &Scene, upright: &Mat4, limits: &Limits, model: &mut Model, stop: &AtomicBool) -> Result<Vec<[f64; 3]>, &'static str> {
  let mut worlds: Vec<Option<Mat4>> = vec![None; scene.nodes.len()];
  let mut placed = Vec::new();
  let mut open: Vec<(usize, Mat4, usize)> = scene.roots.iter().rev().map(|root| (*root, *upright, 0)).collect();
  while let Some((index, parent, depth)) = open.pop() {
    if stop.load(Ordering::Relaxed) {
      return Err(BROKEN);
    }
    let node = scene.nodes.get(index).ok_or(BROKEN)?;
    if depth > limits.max_depth {
      return Err(TOO_DETAILED);
    }
    // A node has one place. One that is named again could contain itself, or be named a million times.
    if worlds[index].is_some() {
      continue;
    }
    let world = mat_mul(&parent, &node.transform);
    worlds[index] = Some(world);
    if let Some(mesh) = node.mesh.filter(|mesh| *mesh < scene.meshes.len()) {
      placed.push(Placed { mesh, world, skin: node.skin });
    }
    open.extend(node.children.iter().rev().map(|child| (*child, world, depth + 1)));
  }
  let costs: Vec<(usize, usize)> = scene.meshes.iter().map(|mesh| (mesh.triangle_count(), mesh.parts.len())).collect();
  let (triangles, parts) = placed.iter().filter_map(|placed| costs.get(placed.mesh)).fold((0usize, 0usize), |sum, cost| (sum.0.saturating_add(cost.0), sum.1.saturating_add(cost.1)));
  if triangles.max(parts) > MAX_TRIANGLES {
    return Err(TOO_DETAILED);
  }
  let mut skeletons: HashMap<usize, Vec<Mat4>> = HashMap::new();
  let mut positions = Vec::new();
  for placed in &placed {
    if stop.load(Ordering::Relaxed) {
      return Err(BROKEN);
    }
    let bones = placed.skin.and_then(|index| Some((index, scene.skins.get(index)?))).map(|(index, skin)| {
      let bone = |(at, joint): (usize, &usize)| {
        let world = worlds.get(*joint).copied().flatten().unwrap_or(*upright);
        skin.inverse_bind.get(at).map_or(world, |inverse| mat_mul(&world, inverse))
      };
      // A vertex can't name more of them than this.
      &*skeletons.entry(index).or_insert_with(|| skin.joints.iter().take(usize::from(u16::MAX) + 1).enumerate().map(bone).collect())
    });
    add_mesh(scene, placed, bones.map(Vec::as_slice), model, &mut positions, stop)?;
  }
  Ok(positions)
}

fn add_mesh(scene: &Scene, placed: &Placed, bones: Option<&[Mat4]>, model: &mut Model, positions: &mut Vec<[f64; 3]>, stop: &AtomicBool) -> Result<(), &'static str> {
  let Some(mesh) = scene.meshes.get(placed.mesh) else {
    return Ok(());
  };
  let plain = scene.materials.len() + usize::from(mesh.colors.is_empty());
  for part in &mesh.parts {
    let look = part.material.filter(|material| *material < scene.materials.len()).unwrap_or(plain);
    let texture = scene.materials.get(look).and_then(|material| material.base_color_texture.or(material.emissive_texture));
    let relief = scene.materials.get(look).and_then(normal_texture);
    let mut known: HashMap<Corner, u32> = HashMap::new();
    for corners in part.triangles_in(&mesh.positions) {
      if stop.load(Ordering::Relaxed) {
        return Err(BROKEN);
      }
      let mut triangle = Triangle { corners: [0; 3], look: look as u32 };
      let mut whole = true;
      for (slot, corner) in triangle.corners.iter_mut().zip(corners) {
        if let Some(index) = known.get(&corner) {
          *slot = *index;
          continue;
        }
        let at = corner.position as usize;
        let Some(position) = mesh.positions.get(at) else {
          whole = false;
          break;
        };
        let normal = if corner.normal == NONE { None } else { mesh.normals.get(corner.normal as usize) };
        let matrix = placement(mesh.joints.get(at).zip(mesh.weights.get(at)), bones, &placed.world);
        let normal = normal.map(|normal| transform_normal(&matrix, *normal).map(|value| value as f32)).filter(|normal| normal.iter().all(|value| value.is_finite())).unwrap_or_default();
        let coordinates = |texture: TextureRef| {
          let uv = *mesh.uv_sets.get(texture.uv_set as usize)?.get(corner.uv as usize)?;
          let uv = texture.transform.map_or(uv, |transform| transform.apply(uv));
          uv.into_iter().all(f32::is_finite).then_some(uv)
        };
        let uv = texture.and_then(coordinates).unwrap_or_default();
        let mut normal_input = NONE;
        if let Some(map) = relief {
          if let Some(uv) = coordinates(map) {
            let tangent = mesh.tangents.get(at).filter(|_| part.has_tangents).map(|tangent| moved_tangent(&matrix, *tangent)).unwrap_or_default();
            normal_input = model.normal_inputs.len() as u32;
            model.normal_inputs.try_reserve(1).map_err(|_| TOO_DETAILED)?;
            model.normal_inputs.push(NormalInput { uv, tangent });
          } else {
            model.incomplete = true;
          }
        }
        *slot = model.vertices.len() as u32;
        known.insert(corner, *slot);
        positions.push(transform_point(&matrix, *position));
        model.vertices.push(Vertex { position: [0.0; 3], normal, uv, normal_input, color: mesh.colors.get(at).copied().unwrap_or([1.0; 4]) });
      }
      if whole {
        model.triangles.push(triangle);
      }
    }
  }
  Ok(())
}

fn placement(skin: Option<(&[u16; 4], &[f32; 4])>, bones: Option<&[Mat4]>, world: &Mat4) -> Mat4 {
  match (skin, bones) {
    (Some((joints, weights)), Some(bones)) => {
      let (mut sum, mut total) = ([0.0; 16], 0.0);
      for (joint, weight) in joints.iter().zip(weights) {
        if let Some(bone) = bones.get(usize::from(*joint)).filter(|_| *weight > 0.0) {
          total += f64::from(*weight);
          sum.iter_mut().zip(bone).for_each(|(sum, value)| *sum += value * f64::from(*weight));
        }
      }
      if total > 0.0 {
        sum.map(|value| value / total)
      } else {
        *world
      }
    },
    _ => *world,
  }
}

fn normal_texture(material: &Material) -> Option<TextureRef> {
  material.normal_texture.filter(|_| !material.unlit && material.normal_scale != 0.0)
}

/// The tangent follows the surface, including nonuniform scale and skinning.
/// Reflection changes which way the bitangent points.
fn moved_tangent(matrix: &Mat4, [x, y, z, sign]: [f64; 4]) -> [f32; 4] {
  let direction = [0, 1, 2].map(|axis| matrix[axis] * x + matrix[axis + 4] * y + matrix[axis + 8] * z);
  let length = direction.iter().map(|v| v * v).sum::<f64>().sqrt();
  if !length.is_finite() || length == 0.0 || sign.abs() != 1.0 {
    return [0.0; 4];
  }
  let [x, y, z] = direction.map(|value| (value / length) as f32);
  [x, y, z, if is_mirror(matrix) { -sign } else { sign } as f32]
}

/// Centres the model and scales it to a radius of 1.
fn fit(model: &mut Model, positions: &[[f64; 3]], stop: &AtomicBool) -> Result<(), &'static str> {
  model.triangles.retain(|triangle| triangle.corners.iter().all(|corner| positions.get(*corner as usize).is_some_and(|position| position.iter().all(|value| value.is_finite()))));
  let used = model.triangles.iter().flat_map(|triangle| triangle.corners).filter_map(|corner| positions.get(corner as usize));
  let frame = frame(used, stop)?;
  for (vertex, position) in model.vertices.iter_mut().zip(positions) {
    if stop.load(Ordering::Relaxed) {
      return Err(BROKEN);
    }
    vertex.position = frame.apply(*position);
  }
  Ok(())
}

/// Only points and corners actually drawn influence the view.
fn frame<'a>(used: impl Iterator<Item = &'a [f64; 3]> + Clone, stop: &AtomicBool) -> Result<Frame, &'static str> {
  let (mut low, mut high) = ([f64::INFINITY; 3], [f64::NEG_INFINITY; 3]);
  for position in used.clone() {
    if stop.load(Ordering::Relaxed) {
      return Err(BROKEN);
    }
    for axis in 0..3 {
      low[axis] = low[axis].min(position[axis]);
      high[axis] = high[axis].max(position[axis]);
    }
  }
  let middle = [0, 1, 2].map(|axis| low[axis].midpoint(high[axis]));
  let mut radius_squared = 0.0f64;
  for position in used {
    if stop.load(Ordering::Relaxed) {
      return Err(BROKEN);
    }
    radius_squared = radius_squared.max((0..3).map(|axis| (position[axis] - middle[axis]).powi(2)).sum());
  }
  let radius = radius_squared.sqrt();
  if !radius.is_finite() || radius <= 0.0 {
    return Err(BROKEN);
  }
  Ok(Frame { middle, radius })
}

impl Frame {
  fn apply(&self, position: [f64; 3]) -> [f32; 3] {
    [0, 1, 2].map(|axis| ((position[axis] - self.middle[axis]) / self.radius) as f32)
  }
}

/// Decodes the pictures that are used, smaller the more there are.
fn add_textures(scene: &Scene, model: &mut Model, stop: &AtomicBool) {
  let mut seen = vec![false; model.looks.len()];
  for triangle in &model.triangles {
    if stop.load(Ordering::Relaxed) {
      return;
    }
    if let Some(seen) = seen.get_mut(triangle.look as usize) {
      *seen = true;
    }
  }
  let mut images = Vec::new();
  let used = |at: &usize| seen.get(*at).copied().unwrap_or_default();
  for material in scene.materials.iter().enumerate().filter(|(at, _)| used(at)).map(|(_, material)| material) {
    images.extend([material.base_color_texture, material.emissive_texture, normal_texture(material)].into_iter().flatten().map(|texture| texture.image));
  }
  images.sort_unstable();
  images.dedup();
  let side = match images.len() {
    0..=4 => 2048,
    5..=16 => 1024,
    _ => 512,
  };
  let mut known: HashMap<usize, usize> = HashMap::new();
  let mut pixels = MAX_SOURCE_PIXELS;
  if images.len() > MAX_TEXTURES {
    model.incomplete = true;
  }
  for image in images.into_iter().take(MAX_TEXTURES) {
    if stop.load(Ordering::Relaxed) {
      return;
    }
    let data = scene.images.get(image).and_then(|image| image.data.as_deref());
    let size = data.and_then(|data| craft_image_codecs::probe_size(data).ok()).map_or(u64::MAX, |(width, height)| u64::from(width) * u64::from(height));
    // A decoder may have done the work even if the last part is damaged.
    let texture = data
      .filter(|_| size <= pixels)
      .and_then(|data| {
        pixels -= size;
        crate::backend::media_cache::decode_to(data, side)
      })
      .and_then(|image| Texture::new(image, stop));
    let Some(texture) = texture else {
      model.incomplete = true;
      continue;
    };
    known.insert(image, model.textures.len());
    model.textures.push(texture);
  }
  for (at, material) in scene.materials.iter().enumerate().filter(|(at, _)| used(at)) {
    let Some(look) = model.looks.get_mut(at) else {
      continue;
    };
    let (base, glow) = (material.base_color_texture, material.emissive_texture);
    if let Some(texture) = base.or(glow) {
      look.wrap = texture.wrap;
    }
    look.texture = base.and_then(|texture| known.get(&texture.image).copied());
    if let Some(map) = normal_texture(material) {
      look.normal_map = known.get(&map.image).filter(|_| material.normal_scale.is_finite()).map(|texture| NormalMap { texture: *texture, scale: material.normal_scale, wrap: map.wrap });
      model.incomplete |= look.normal_map.is_none();
    }
    // Vertices have one place on a picture, so the light needs to be laid out like the colours.
    look.glow_texture = glow.filter(|glow| base.is_none_or(|base| (base.uv_set, base.transform) == (glow.uv_set, glow.transform))).and_then(|texture| known.get(&texture.image).copied());
    if glow.is_some() && look.glow_texture.is_none() {
      // Glowing all over would hide everything else.
      model.incomplete |= look.glow != [0.0; 3];
      look.glow = [0.0; 3];
    }
  }
}

impl Texture {
  fn new(image: image::RgbaImage, stop: &AtomicBool) -> Option<Texture> {
    let (width, height) = (image.width() as usize, image.height() as usize);
    if width == 0 || height == 0 {
      return None;
    }
    let mut pixels = Vec::new();
    pixels.try_reserve_exact(width.checked_mul(height)?).ok()?;
    for row in image.rows() {
      if stop.load(Ordering::Relaxed) {
        return None;
      }
      pixels.extend(row.map(|pixel| pixel.0));
    }
    let mut levels = vec![Level { width, height, pixels }];
    while let Some(level) = levels.last().and_then(|level| level.halved(stop)) {
      levels.push(level);
    }
    Some(Texture { levels })
  }
}

impl Level {
  fn halved(&self, stop: &AtomicBool) -> Option<Level> {
    if self.width == 1 && self.height == 1 {
      return None;
    }
    let (width, height) = ((self.width / 2).max(1), (self.height / 2).max(1));
    let mut pixels = Vec::with_capacity(width * height);
    for y in 0..height {
      if stop.load(Ordering::Relaxed) {
        return None;
      }
      for x in 0..width {
        let mut sum = [0u32; 4];
        for (dx, dy) in [(0, 0), (1, 0), (0, 1), (1, 1)] {
          let from = self.pixel((x * 2 + dx).min(self.width - 1), (y * 2 + dy).min(self.height - 1));
          sum.iter_mut().zip(from).for_each(|(sum, value)| *sum += u32::from(value));
        }
        pixels.push(sum.map(|sum| (sum / 4) as u8));
      }
    }
    Some(Level { width, height, pixels })
  }

  pub fn pixel(&self, x: usize, y: usize) -> [u8; 4] {
    self.pixels.get(y * self.width + x).copied().unwrap_or([255; 4])
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  use craft_mesh::{Image, Mesh, Node, Part, Skin, TextureRef};

  static GO: AtomicBool = AtomicBool::new(false);

  fn square(size: f64) -> Mesh {
    let positions = vec![[0.0, 0.0, 0.0], [size, 0.0, 0.0], [size, size, 0.0], [0.0, size, 0.0]];
    let part = Part { corners: vec![Corner::at(0), Corner::at(1), Corner::at(2), Corner::at(3)], face_sizes: vec![4], material: Some(0), ..Part::default() };
    Mesh { positions, parts: vec![part], ..Mesh::default() }
  }

  fn at(x: f64) -> Mat4 {
    let mut place = craft_mesh::IDENTITY;
    place[12] = x;
    place
  }

  /// What a generator hands out: a mesh with a picture on it, in one file.
  #[test]
  fn a_picture_in_the_file_is_put_on_the_model() {
    let mut png = Vec::new();
    image::RgbaImage::from_fn(8, 8, |x, _| image::Rgba(if x < 4 { [255, 0, 0, 255] } else { [0, 0, 255, 255] })).write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png).unwrap();
    let mut mesh = square(1.0);
    mesh.uv_sets = vec![vec![[0.0, 1.0], [1.0, 1.0], [1.0, 0.0], [0.0, 0.0]]];
    mesh.parts[0].corners.iter_mut().for_each(|corner| corner.uv = corner.position);
    let material = Material { base_color_texture: Some(TextureRef::default()), ..Material::plain("", [1.0; 4]) };
    let mut scene = Scene::from_meshes(vec![mesh], vec![material]);
    scene.images = vec![Image { mime_type: Some("image/png".into()), data: Some(png), ..Image::default() }];
    let glb = craft_mesh::gltf::write_glb(&scene, &Limits::default()).unwrap();

    let model = read(&glb, "glb", &GO).unwrap();
    let front = crate::viewer3d::raster::Camera { yaw: 0.0, pitch: 0.0, ..Default::default() };
    let image = crate::viewer3d::raster::draw(&model, front, 60, 60, false, &GO).unwrap();
    let (left, right) = (image.pixels[30 * 60 + 22], image.pixels[30 * 60 + 38]);
    assert!(left.r() > left.b() && right.b() > right.r(), "{left:?} {right:?}");
  }

  #[test]
  fn an_embedded_normal_map_uses_its_own_coordinates_and_scale() {
    let shades = |scale, pixels| {
      let scene = relief(scale, pixels);
      let glb = craft_mesh::gltf::write_glb(&scene, &Limits::default()).unwrap();
      let model = read(&glb, "glb", &GO).unwrap();
      assert!(!model.incomplete);
      lit_pair(&model)
    };
    let ridge = [[48, 128, 227], [207, 128, 227]];
    let (left, right) = shades(1.0, ridge);
    let (flat, flat_right) = shades(0.0, ridge);
    assert!(left > flat && flat_right > right, "the left half should face the light");
    let (neutral, _) = shades(1.0, [[128, 128, 255]; 2]);
    assert!(neutral.abs_diff(flat) < 2, "normal channels are linear");
  }

  #[test]
  fn authored_handedness_and_mirrored_nodes_turn_the_normal_map_with_the_surface() {
    let shade = |sign, mirror| {
      let mut scene = relief(1.0, [[128, 235, 197]; 2]);
      let mesh = &mut scene.meshes[0];
      mesh.normals = vec![[0.0, 0.0, 1.0]; 4];
      mesh.parts[0].corners.iter_mut().for_each(|corner| corner.normal = corner.position);
      mesh.tangents = vec![[1.0, 0.0, 0.0, sign]; 4];
      mesh.parts[0].has_tangents = true;
      scene.nodes[0].transform[0] = mirror;
      let mut model = Model { looks: looks(&scene), ..Model::default() };
      let positions = place(&scene, &craft_mesh::IDENTITY, &Limits::default(), &mut model, &GO).unwrap();
      fit(&mut model, &positions, &GO).unwrap();
      add_textures(&scene, &mut model, &GO);
      lit_pair(&model).0
    };
    for mirror in [-1.0, 1.0] {
      assert!(shade(1.0, mirror) > shade(-1.0, mirror));
    }
  }

  #[test]
  fn a_normal_map_without_its_coordinates_is_reported_and_ignored() {
    let mut scene = relief(1.0, [[230, 128, 201]; 2]);
    scene.meshes[0].uv_sets.pop();
    let model = read(&craft_mesh::gltf::write_glb(&scene, &Limits::default()).unwrap(), "glb", &GO).unwrap();
    assert!(model.incomplete);
    scene.materials[0].normal_texture = None;
    let plain = read(&craft_mesh::gltf::write_glb(&scene, &Limits::default()).unwrap(), "glb", &GO).unwrap();
    assert_eq!(lit_pair(&model), lit_pair(&plain));
  }

  #[test]
  fn normal_maps_spend_the_render_budget_and_can_be_cancelled() {
    use crate::viewer3d::raster::{Camera, Halt, draw};

    let glb = craft_mesh::gltf::write_glb(&relief(1.0, [[48, 128, 227]; 2]), &Limits::default()).unwrap();
    let mut model = read(&glb, "glb", &GO).unwrap();
    let front = Camera { yaw: 0.0, pitch: 0.0, ..Default::default() };
    model.looks[0].alpha = AlphaMode::Blend;
    model.triangles = model.triangles.repeat(40);
    assert_eq!(draw(&model, front, 300, 300, false, &AtomicBool::new(true)), Err(Halt::Stopped));
    assert_eq!(draw(&model, front, 300, 300, false, &GO), Err(Halt::TooMuch));
    model.looks[0].normal_map = None;
    assert!(draw(&model, front, 300, 300, false, &GO).is_ok());
  }

  #[test]
  fn every_piece_stands_where_the_file_puts_it() {
    let mut scene = Scene::from_meshes(vec![square(1.0)], vec![Material::default()]);
    scene.nodes.push(Node { transform: at(9.0), mesh: Some(0), ..Node::default() });
    scene.roots.push(1);
    let model = read(&craft_mesh::gltf::write_glb(&scene, &Limits::default()).unwrap(), "glb", &GO).unwrap();
    assert_eq!(model.triangles.len(), 4);
    let xs = || model.vertices.iter().map(|vertex| vertex.position[0]);
    assert!(xs().fold(0.0, f32::min) < -0.9 && xs().fold(0.0, f32::max) > 0.9, "ten wide and one high, around the middle");
  }

  #[test]
  fn a_figure_stands_as_its_skeleton_does() {
    let mut mesh = square(1.0);
    mesh.joints = vec![[0, 0, 0, 0], [1, 0, 0, 0], [1, 0, 0, 0], [0, 0, 0, 0]];
    mesh.weights = vec![[1.0, 0.0, 0.0, 0.0]; 4];
    let mut scene = Scene::from_meshes(vec![mesh], vec![]);
    scene.nodes[0].skin = Some(0);
    scene.nodes.extend([Node::default(), Node { transform: at(5.0), ..Node::default() }]);
    scene.roots.extend([1, 2]);
    scene.skins = vec![Skin { joints: vec![1, 2], ..Skin::default() }];
    let mut model = Model { looks: looks(&scene), ..Model::default() };
    let positions = place(&scene, &craft_mesh::IDENTITY, &Limits::default(), &mut model, &GO).unwrap();
    let widest = positions.iter().map(|position| position[0]).fold(0.0, f64::max);
    assert_eq!(widest, 6.0, "the second bone carries its side away");
  }

  #[test]
  fn pmx_materials_reach_the_viewer_and_preview() {
    let bytes = pmx::example();
    assert_eq!(solid_pod::identify(&bytes, None).unwrap().extension, ".pmx");
    let model = read(&bytes, "pmx", &GO).unwrap();
    assert!(model.incomplete, "external pictures stay outside the viewer");
    let picture = crate::viewer3d::raster::draw(&model, Default::default(), 128, 128, false, &GO).unwrap();
    assert!(picture.pixels.iter().any(|pixel| pixel.r() > pixel.b()));
    assert!(picture.pixels.iter().any(|pixel| pixel.b() > pixel.r()));
  }

  #[test]
  fn what_cannot_be_shown_says_so() {
    assert_eq!(read(b"PMX ", "pmx", &GO).unwrap_err(), OTHER_KIND);
    assert_eq!(read(b"glTF\x02\0\0\0\x18\0\0\0\x04\0\0\0JSON{{{{", "glb", &GO).unwrap_err(), BROKEN);
    assert_eq!(read(b"ply\nformat ascii 1.0\nelement vertex 2\nproperty float x\nproperty float y\nproperty float z\nend_header\n0 0 0\n1 1 1\n", "ply", &GO).unwrap_err(), OTHER_KIND, "points only");
    assert!(read(b"v 1 1 1\nv 1 1 1\nv 1 1 1\nf 1 2 3\n", "obj", &GO).is_err(), "no size at all");
  }

  /// A file of two megabytes, with a node that names itself a million times, took all memory.
  #[test]
  fn a_node_that_contains_itself_stands_once() {
    let mut loops = Scene::from_meshes(vec![square(1.0)], vec![Material::default()]);
    loops.nodes[0].children = vec![0; 1_000_000];
    let mut model = Model { looks: looks(&loops), ..Model::default() };
    place(&loops, &craft_mesh::IDENTITY, &Limits::default(), &mut model, &GO).unwrap();
    assert_eq!(model.triangles.len(), 2);

    loops.nodes[0].children.clear();
    let glb = craft_mesh::gltf::write_glb(&loops, &Limits::default()).unwrap();
    let size = u32::from_le_bytes(glb[12..16].try_into().unwrap()) as usize;
    let json = std::str::from_utf8(&glb[20..20 + size]).unwrap().replacen("\"nodes\":[{", &format!("\"nodes\":[{{\"children\":[0{}],", ",0".repeat(1_000_000)), 1);
    let json = json.clone() + &" ".repeat(json.len().next_multiple_of(4) - json.len());
    let all = [&glb[..8], &((20 + json.len() + glb.len() - 20 - size) as u32).to_le_bytes(), &(json.len() as u32).to_le_bytes(), b"JSON", json.as_bytes(), &glb[20 + size..]].concat();
    assert_eq!(read(&all, "glb", &GO).unwrap_err(), BROKEN);
  }

  /// Usual in models from generators: the factor is white and the picture mostly black. They came
  /// out white all over.
  #[test]
  fn only_what_glows_in_the_picture_glows() {
    let glowing = |factor: f32| {
      let mut png = Vec::new();
      image::RgbaImage::from_fn(8, 8, |x, _| image::Rgba(if x < 4 { [0, 0, 0, 255] } else { [0, 255, 0, 255] })).write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png).unwrap();
      let mut mesh = square(1.0);
      mesh.uv_sets = vec![vec![[0.0, 1.0], [1.0, 1.0], [1.0, 0.0], [0.0, 0.0]]];
      mesh.parts[0].corners.iter_mut().for_each(|corner| corner.uv = corner.position);
      let material = Material { emissive: [factor; 3], emissive_texture: Some(TextureRef::default()), ..Material::plain("", [0.3, 0.0, 0.0, 1.0]) };
      let mut scene = Scene::from_meshes(vec![mesh], vec![material]);
      scene.images = vec![Image { mime_type: Some("image/png".into()), data: Some(png), ..Image::default() }];
      let model = read(&craft_mesh::gltf::write_glb(&scene, &Limits::default()).unwrap(), "glb", &GO).unwrap();
      let front = crate::viewer3d::raster::Camera { yaw: 0.0, pitch: 0.0, ..Default::default() };
      let image = crate::viewer3d::raster::draw(&model, front, 60, 60, false, &GO).unwrap();
      (image.pixels[30 * 60 + 22], image.pixels[30 * 60 + 38])
    };
    let ((dark, unlit), (left, right)) = (glowing(0.0), glowing(1.0));
    assert_eq!(left, dark);
    assert!(right.g() > 200 && unlit.g() < 50, "{right:?} {unlit:?}");
  }

  #[test]
  fn both_binary_point_orders_keep_small_details_in_large_map_coordinates() {
    use crate::viewer3d::raster::{Camera, draw};

    let front = Camera { yaw: 0.0, pitch: 0.0, ..Default::default() };
    for order in ["little", "big"] {
      let mut bytes = format!("ply\nformat binary_{order}_endian 1.0\nelement vertex 3\nproperty uchar blue\nproperty double y\nproperty double x\nproperty double z\nproperty uchar red\nproperty uchar green\nend_header\n").into_bytes();
      for (i, rgb) in [[236, 0, 0], [0, 205, 0], [0, 0, 227]].into_iter().enumerate() {
        bytes.push(rgb[2]);
        for value in [0.0, 5_000_000.0 + 0.001 * i as f64, 0.0] {
          bytes.extend(if order == "little" { value.to_le_bytes() } else { value.to_be_bytes() });
        }
        bytes.extend_from_slice(&rgb[..2]);
      }
      let scan = read(&bytes, "ply", &GO).unwrap();
      let image = draw(&scan, front, 120, 80, false, &GO).unwrap();
      let row = &image.pixels[40 * 120..41 * 120];
      let brightest = |pick: fn(&egui::Color32) -> u8| row.iter().enumerate().max_by_key(|(_, color)| pick(color)).unwrap().0;
      assert!(brightest(|c| c.r()) < brightest(|c| c.g()) && brightest(|c| c.g()) < brightest(|c| c.b()));
      assert!(read(&bytes[..bytes.len() - 1], "ply", &GO).is_err());
    }
  }

  #[test]
  fn colours_of_a_scan_are_those_a_screen_shows() {
    let ply = b"ply\nformat ascii 1.0\nelement vertex 3\nproperty float x\nproperty float y\nproperty float z\nproperty uchar red\nproperty uchar green\nproperty uchar blue\nelement face 1\nproperty list uchar int vertex_indices\nend_header\n0 0 0 64 64 64\n1 0 0 64 64 64\n0 1 0 64 64 64\n3 0 1 2\n";
    let mut model = read(ply, "ply", &GO).unwrap();
    model.looks.iter_mut().for_each(|look| look.flat = true);
    let front = crate::viewer3d::raster::Camera { yaw: 0.0, pitch: 0.0, ..Default::default() };
    let image = crate::viewer3d::raster::draw(&model, front, 60, 60, false, &GO).unwrap();
    let shown = image.pixels.iter().find(|pixel| pixel.a() > 0).unwrap();
    assert!(shown.r().abs_diff(64) <= 2, "{shown:?}");
  }

  /// Scans count from far away, in map coordinates; their points fell together.
  #[test]
  fn a_model_far_from_the_middle_keeps_its_shape() {
    let near = read(b"v 0 0 0\nv 1 0 0\nv 1 1 0\nv .03 .04 1\nf 1 2 3\nf 1 2 4\n", "obj", &GO).unwrap();
    let far = read(b"v 500000 4649776 0\nv 500001 4649776 0\nv 500001 4649777 0\nv 500000.03 4649776.04 1\nf 1 2 3\nf 1 2 4\n", "obj", &GO).unwrap();
    for (near, far) in near.vertices.iter().zip(&far.vertices) {
      assert!(near.position.iter().zip(far.position).all(|(near, far)| (near - far).abs() < 1e-4), "{near:?} {far:?}");
    }
  }

  #[test]
  fn what_is_left_out_is_known() {
    let plain = "v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n";
    assert!(!read(plain.as_bytes(), "obj", &GO).unwrap().incomplete);
    assert!(read(format!("mtllib other.mtl\nusemtl red\n{plain}").as_bytes(), "obj", &GO).unwrap().incomplete);
  }

  /// Original test tile. The paint is sampled at a single coordinate, the relief
  /// covers the whole tile. Only the normal map can make the two halves differ.
  fn relief(scale: f32, halves: [[u8; 3]; 2]) -> Scene {
    let mut mesh = square(1.0);
    mesh.uv_sets = vec![vec![[0.25, 0.5]; 4], vec![[0.0, 1.0], [1.0, 1.0], [1.0, 0.0], [0.0, 0.0]]];
    mesh.parts[0].corners.iter_mut().for_each(|corner| corner.uv = corner.position);
    let normal = TextureRef { image: 1, uv_set: 1, ..TextureRef::default() };
    let material = Material { roughness: 1.0, base_color_texture: Some(TextureRef::default()), normal_texture: Some(normal), normal_scale: scale, ..Material::plain("", [1.0; 4]) };
    let mut scene = Scene::from_meshes(vec![mesh], vec![material]);
    for colors in [[[152; 3]; 2], halves] {
      let mut png = Vec::new();
      image::RgbImage::from_fn(8, 8, |x, _| image::Rgb(colors[usize::from(x >= 4)])).write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png).unwrap();
      scene.images.push(Image { mime_type: Some("image/png".into()), data: Some(png), ..Image::default() });
    }
    scene
  }

  fn lit_pair(model: &Model) -> (u8, u8) {
    let front = crate::viewer3d::raster::Camera { yaw: 0.0, pitch: 0.0, ..Default::default() };
    let image = crate::viewer3d::raster::draw(model, front, 80, 80, true, &GO).unwrap();
    (image.pixels[40 * 80 + 28].r(), image.pixels[40 * 80 + 52].r())
  }
}
