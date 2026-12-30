//! Draws a [`Model`] without a graphics card: triangles and points into rows of pixels with a depth for
//! each, some rows on every processor core.

use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Mutex, OnceLock, PoisonError};

use craft_mesh::{AlphaMode, Wrap};
use egui::{Color32, ColorImage};

use super::mesh::{Look, Model, NormalMap, Texture, Triangle, Vertex};

/// Half the angle seen from top to bottom (or side to side, if that is less), as its tangent.
pub const HALF_VIEW: f32 = 0.32;
/// Nearer than this isn't drawn.
const NEAR: f32 = 0.02;
/// Rows of the picture that are drawn in one go.
const BAND: usize = 32;
/// One triangle can touch every band. Bound the index lists before drawing starts.
const MAX_BAND_ENTRIES: usize = 2 * super::MAX_PIXELS as usize;
/// What one picture may cost, in pixels looked at: some seconds on a slow computer. A smooth one
/// may cost more, because it is given up as soon as the model is moved.
const MAX_WORK: u64 = if cfg!(test) { 30_000_000 } else { 1_500_000_000 };
const MAX_SMOOTH_WORK: u64 = MAX_WORK * 3;
/// What it costs to colour a pixel, and to look its colour up in a picture.
const COLOR_WORK: u64 = 4;
const TEXTURE_WORK: u64 = 8;
/// How much of it is done before looking whether to go on.
const WORK_BETWEEN_LOOKS: u64 = 10_000;
/// The way to the main light from the eye's side: from the upper left, a little behind the viewer.
const LIGHT: [f32; 3] = [-0.43, 0.62, 0.656];

/// Where the model is looked at from.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Camera {
  /// Turned around the upright axis, in radians.
  pub yaw: f32,
  /// Above (positive) or below, in radians.
  pub pitch: f32,
  /// From the middle of the view; the model's radius is 1.
  pub distance: f32,
  /// How far the model is moved to the right and up.
  pub shift: [f32; 2],
}

impl Default for Camera {
  fn default() -> Self {
    Self { yaw: 0.6, pitch: 0.35, distance: Self::FITTING, shift: [0.0; 2] }
  }
}

impl Camera {
  /// Shows the whole model from any side.
  const FITTING: f32 = 3.4;

  /// The right, up and backward directions of the eye.
  fn axes(&self) -> [[f32; 3]; 3] {
    let ((sy, cy), (sp, cp)) = (self.yaw.sin_cos(), self.pitch.sin_cos());
    [[cy, 0.0, -sy], [-sy * sp, cp, -cy * sp], [sy * cp, sp, cy * cp]]
  }
}

/// Where the eye has a vertex: to the right, up, and away from it.
type Seen = [f32; 3];

/// A corner on the screen, made of the three of its triangle.
#[derive(Clone, Copy, Debug, Default)]
struct Point {
  x: f32,
  y: f32,
  /// One over how far away it is.
  near: f32,
  share: [f32; 3],
}

/// Why there is no picture.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Halt {
  Stopped,
  /// The model has too many surfaces on top of each other.
  TooMuch,
}

struct Screen {
  width: usize,
  height: usize,
  /// Pixels per unit at distance 1.
  scale: f32,
  /// Rows drawn in one go.
  rows: usize,
}

#[derive(Default)]
struct Band {
  triangles: Vec<u32>,
  dots: Vec<u32>,
}

struct Dot {
  x: f32,
  y: f32,
  radius: f32,
  near: f32,
  color: [u8; 4],
}

/// Draws the model on nothing (a see-through background). `smooth` draws four times as many
/// pixels and averages them. Gives up soon after `stop` is set.
pub fn draw(model: &Model, camera: Camera, width: usize, height: usize, smooth: bool, stop: &AtomicBool) -> Result<ColorImage, Halt> {
  if stop.load(Ordering::Relaxed) {
    return Err(Halt::Stopped);
  }
  let (width, height) = (width.max(1), height.max(1));
  if width.saturating_mul(height) > super::MAX_PIXELS as usize {
    return Err(Halt::TooMuch);
  }
  let fold = if smooth { 2 } else { 1 };
  let screen = Screen { width: width * fold, height: height * fold, scale: (width.min(height) * fold) as f32 / 2.0 / HALF_VIEW, rows: BAND * fold };
  let axes = camera.axes();
  let mut seen = Vec::new();
  seen.try_reserve_exact(model.vertices.len()).map_err(|_| Halt::TooMuch)?;
  for vertices in model.vertices.chunks(4096) {
    if stop.load(Ordering::Relaxed) {
      return Err(Halt::Stopped);
    }
    seen.extend(vertices.iter().map(|vertex| see(vertex.position, &axes, &camera)));
  }
  let mut bands = sort_into_bands(model, &seen, &screen, stop)?;
  let dots = project_points(model, &axes, &camera, &screen, &mut bands, stop)?;
  let next = AtomicUsize::new(0);
  let setup = seen.len() + model.points.len() + model.triangles.len() + bands.iter().map(|band| band.triangles.len() + band.dots.len()).sum::<usize>();
  let work = AtomicU64::new(setup as u64);
  let most = if smooth { MAX_SMOOTH_WORK } else { MAX_WORK };
  let halted = || stop.load(Ordering::Relaxed) || work.load(Ordering::Relaxed) > most;
  let done: Mutex<Vec<(usize, Vec<Color32>)>> = Mutex::default();
  let threads = std::thread::available_parallelism().map_or(2, usize::from).clamp(1, 8);
  std::thread::scope(|scope| {
    for _ in 0..threads {
      scope.spawn(|| loop {
        let band = next.fetch_add(1, Ordering::Relaxed);
        let Some(rows) = bands.get(band) else {
          return;
        };
        if halted() {
          return;
        }
        let mut canvas = Canvas::new(&screen, band * screen.rows, ((band + 1) * screen.rows).min(screen.height));
        let mut spent = 0;
        let mut charge = |cost| {
          spent += cost;
          if spent >= WORK_BETWEEN_LOOKS {
            work.fetch_add(std::mem::take(&mut spent), Ordering::Relaxed);
            return halted();
          }
          false
        };
        for dot in rows.dots.iter().filter_map(|index| dots.get(*index as usize)) {
          if charge(canvas.point(dot)) {
            return;
          }
        }
        for triangle in rows.triangles.iter().filter_map(|index| model.triangles.get(*index as usize)) {
          if charge(canvas.triangle(model, &seen, &axes, triangle, &screen)) {
            return;
          }
        }
        work.fetch_add(spent, Ordering::Relaxed);
        if halted() {
          return;
        }
        let pixels = canvas.finish(fold);
        done.lock().unwrap_or_else(PoisonError::into_inner).push((band, pixels));
      });
    }
  });
  if stop.load(Ordering::Relaxed) {
    return Err(Halt::Stopped);
  }
  if halted() {
    return Err(Halt::TooMuch);
  }
  let mut done = done.into_inner().unwrap_or_else(PoisonError::into_inner);
  done.sort_unstable_by_key(|(band, _)| *band);
  let mut pixels: Vec<Color32> = done.into_iter().flat_map(|(_, pixels)| pixels).collect();
  pixels.resize(width * height, Color32::TRANSPARENT);
  Ok(ColorImage::new([width, height], pixels))
}

fn see(position: [f32; 3], axes: &[[f32; 3]; 3], camera: &Camera) -> Seen {
  let [right, up, back] = axes.map(|axis| dot(axis, position));
  [right + camera.shift[0], up + camera.shift[1], camera.distance - back]
}

/// Estimate spacing from the point count and depth. A bounded screen radius
/// keeps a single point visible and limits it to two adjacent bands even up close.
fn project_points(model: &Model, axes: &[[f32; 3]; 3], camera: &Camera, screen: &Screen, bands: &mut [Band], stop: &AtomicBool) -> Result<Vec<Dot>, Halt> {
  let mut dots = Vec::new();
  dots.try_reserve_exact(model.points.len()).map_err(|_| Halt::TooMuch)?;
  let size = 1.2 / (model.points.len().max(1) as f32).sqrt();
  let fold = (screen.rows / BAND) as f32;
  for point in &model.points {
    if stop.load(Ordering::Relaxed) {
      return Err(Halt::Stopped);
    }
    let [right, up, distance] = see(point.position, axes, camera);
    if distance < NEAR || !distance.is_finite() {
      continue;
    }
    let scale = screen.scale / distance;
    let radius = (size * scale).clamp(0.8 * fold, 4.0 * fold);
    let x = screen.width as f32 * 0.5 + right * scale;
    let y = screen.height as f32 * 0.5 - up * scale;
    if !x.is_finite() || !y.is_finite() || x + radius < 0.0 || y + radius < 0.0 || x - radius >= screen.width as f32 || y - radius >= screen.height as f32 {
      continue;
    }
    let first = (y - radius) as usize / screen.rows;
    let last = (y + radius) as usize / screen.rows;
    for band in bands.iter_mut().take(last + 1).skip(first) {
      band.dots.try_reserve(1).map_err(|_| Halt::TooMuch)?;
      band.dots.push(dots.len() as u32);
    }
    dots.push(Dot { x, y, near: distance.recip(), radius, color: point.color });
  }
  Ok(dots)
}

/// Which triangles each band of rows has to draw: solid ones first, then see-through ones from
/// back to front.
fn sort_into_bands(model: &Model, seen: &[Seen], screen: &Screen, stop: &AtomicBool) -> Result<Vec<Band>, Halt> {
  let mut bands = Vec::new();
  let count = screen.height.div_ceil(screen.rows);
  bands.try_reserve_exact(count).map_err(|_| Halt::TooMuch)?;
  bands.resize_with(count, Band::default);
  let mut left = MAX_BAND_ENTRIES;
  let mut put = |index: usize, triangle: &Triangle| -> Result<(), Halt> {
    let corners = triangle.corners.map(|corner| seen.get(corner as usize).copied().unwrap_or_default());
    let (mut low, mut high) = (f32::INFINITY, f32::NEG_INFINITY);
    if corners.iter().all(|corner| corner[2] < NEAR) {
      return Ok(());
    }
    if corners.iter().any(|corner| corner[2] < NEAR) {
      (low, high) = (0.0, screen.height as f32);
    } else {
      for corner in corners {
        let y = screen.height as f32 / 2.0 - corner[1] * screen.scale / corner[2];
        (low, high) = (low.min(y), high.max(y));
      }
    }
    if high < 0.0 || low >= screen.height as f32 {
      return Ok(());
    }
    let (first, last) = (low.max(0.0) as usize / screen.rows, (high as usize).min(screen.height - 1) / screen.rows);
    left = left.checked_sub(last.saturating_sub(first) + 1).ok_or(Halt::TooMuch)?;
    for band in bands.iter_mut().take(last + 1).skip(first) {
      if stop.load(Ordering::Relaxed) {
        return Err(Halt::Stopped);
      }
      band.triangles.try_reserve(1).map_err(|_| Halt::TooMuch)?;
      band.triangles.push(index as u32);
    }
    Ok(())
  };
  let mut glass = Vec::new();
  for (index, triangle) in model.triangles.iter().enumerate() {
    if stop.load(Ordering::Relaxed) {
      return Err(Halt::Stopped);
    }
    if model.looks.get(triangle.look as usize).is_some_and(|look| look.alpha == AlphaMode::Blend) {
      let depth: f32 = triangle.corners.iter().filter_map(|corner| seen.get(*corner as usize)).map(|corner| corner[2]).sum();
      glass.try_reserve(1).map_err(|_| Halt::TooMuch)?;
      glass.push((depth, index, triangle));
    } else {
      put(index, triangle)?;
    }
  }
  glass.sort_unstable_by(|a, b| b.0.total_cmp(&a.0));
  for (_, index, triangle) in glass {
    if stop.load(Ordering::Relaxed) {
      return Err(Halt::Stopped);
    }
    put(index, triangle)?;
  }
  Ok(bands)
}

/// Some rows of the picture. Colours are linear and count as much as the pixel is covered.
struct Canvas {
  width: usize,
  top: usize,
  bottom: usize,
  colors: Vec<[f32; 4]>,
  /// One over the distance of what is in front.
  near: Vec<f32>,
}

/// What stays the same all over a triangle.
struct Surface<'a> {
  look: &'a Look,
  corners: [&'a Vertex; 3],
  /// The direction it faces when the corners don't say.
  facing: Option<[f32; 3]>,
  /// Turns the corners' directions to the side that is seen.
  side: f32,
  texture: Option<(&'a Texture, usize)>,
  glow_texture: Option<(&'a Texture, usize)>,
  relief: Option<Relief<'a>>,
  light: [f32; 3],
  eye: [f32; 3],
  up: [f32; 3],
}

/// A normal map can use different coordinates and wrapping from the paint.
struct Relief<'a> {
  map: NormalMap,
  texture: &'a Texture,
  level: usize,
  uv: [[f32; 2]; 3],
  tangents: [[f32; 3]; 3],
  handedness: f32,
}

impl Canvas {
  fn new(screen: &Screen, top: usize, bottom: usize) -> Self {
    let count = screen.width * bottom.saturating_sub(top);
    Self { width: screen.width, top, bottom, colors: vec![[0.0; 4]; count], near: vec![0.0; count] }
  }

  /// Only the closest sample occupies a pixel. Uncovered pixels stay transparent.
  fn point(&mut self, point: &Dot) -> u64 {
    let left = (point.x - point.radius) as usize;
    let right = ((point.x + point.radius).ceil() as usize).min(self.width);
    let top = ((point.y - point.radius) as usize).max(self.top);
    let bottom = ((point.y + point.radius).ceil() as usize).min(self.bottom);
    let [red, green, blue, opacity] = point.color;
    let alpha = f32::from(opacity) / 255.0;
    let color = [from_screen(red) * alpha, from_screen(green) * alpha, from_screen(blue) * alpha, alpha];
    let mut work = COLOR_WORK;
    for y in top..bottom {
      let dy = y as f32 + 0.5 - point.y;
      work += 1 + right.saturating_sub(left) as u64;
      for x in left..right {
        let dx = x as f32 + 0.5 - point.x;
        if dx * dx + dy * dy > point.radius * point.radius {
          continue;
        }
        let index = (y - self.top) * self.width + x;
        if point.near > self.near[index] {
          self.near[index] = point.near;
          self.colors[index] = color;
          work += 1;
        }
      }
    }
    work
  }

  /// Returns what it cost, in pixels looked at.
  fn triangle(&mut self, model: &Model, seen: &[Seen], axes: &[[f32; 3]; 3], triangle: &Triangle, screen: &Screen) -> u64 {
    let [a, b, c] = triangle.corners.map(|corner| corner as usize);
    let (Some(va), Some(vb), Some(vc), Some(look)) = (model.vertices.get(a), model.vertices.get(b), model.vertices.get(c), model.looks.get(triangle.look as usize)) else {
      return 1;
    };
    let (Some(sa), Some(sb), Some(sc)) = (seen.get(a), seen.get(b), seen.get(c)) else {
      return 1;
    };
    let (points, count) = on_screen([*sa, *sb, *sc], screen);
    if count < 3 {
      return 1;
    }
    let area = doubled_area(&points[0], &points[1], &points[2]).abs() + if count == 4 { doubled_area(&points[0], &points[2], &points[3]).abs() } else { 0.0 };
    // Too narrow to cover any pixel's middle for certain, or not a triangle at all.
    if !area.is_finite() || area <= f32::EPSILON {
      return 1;
    }
    let Some(face) = unit(cross(sub(vb.position, va.position), sub(vc.position, va.position))) else {
      return 1;
    };
    // The way from the middle of the triangle to the eye.
    let middle: [f32; 3] = [0, 1, 2].map(|axis| (sa[axis] + sb[axis] + sc[axis]) / 3.0);
    let to_eye = unit([0, 1, 2].map(|axis| axes[2][axis] * middle[2] - axes[0][axis] * middle[0] - axes[1][axis] * middle[1])).unwrap_or(axes[2]);
    let given = [va, vb, vc].iter().all(|vertex| dot(vertex.normal, vertex.normal) > 0.0);
    let normal = given.then(|| add(add(va.normal, vb.normal), vc.normal));
    let towards = dot(normal.unwrap_or(face), to_eye);
    let picture = |index: Option<usize>| index.and_then(|texture| model.textures.get(texture)).map(|texture| (texture, level(texture, [va.uv, vb.uv, vc.uv], area)));
    let light = add(add(axes[0].map(|value| value * LIGHT[0]), axes[1].map(|value| value * LIGHT[1])), axes[2].map(|value| value * LIGHT[2]));
    let relief = look.normal_map.and_then(|map| Relief::new(model, map, [va, vb, vc], area, face, normal));
    let surface = Surface { look, corners: [va, vb, vc], facing: (!given).then_some(face), side: if towards < 0.0 { -1.0 } else { 1.0 }, texture: picture(look.texture), glow_texture: picture(look.glow_texture), relief, light, eye: to_eye, up: [0.0, 1.0, 0.0] };
    let setup = if look.normal_map.is_some() { COLOR_WORK } else { 0 };
    let work = setup + self.fill(&surface, &points[0], &points[1], &points[2]);
    if count == 4 {
      work + self.fill(&surface, &points[0], &points[2], &points[3])
    } else {
      work
    }
  }

  fn fill(&mut self, surface: &Surface<'_>, a: &Point, b: &Point, c: &Point) -> u64 {
    let area = doubled_area(a, b, c);
    if area == 0.0 {
      return 1;
    }
    let (left, right) = (a.x.min(b.x).min(c.x).max(0.0), a.x.max(b.x).max(c.x).min(self.width as f32));
    let mut work = 1;
    // Most triangles of a detailed model lie between the middles of the pixels.
    if (left - 0.5).ceil() > right - 0.5 || (a.y.min(b.y).min(c.y) - 0.5).ceil() > a.y.max(b.y).max(c.y) - 0.5 {
      return work;
    }
    // Each stands across from the corner it counts for.
    let edges = [Edge::new(b, c, area), Edge::new(c, a, area), Edge::new(a, b, area)];
    let top = (a.y.min(b.y).min(c.y).max(0.0) as usize).max(self.top);
    let bottom = (a.y.max(b.y).max(c.y).max(0.0).ceil() as usize).min(self.bottom);
    let solid = surface.look.alpha != AlphaMode::Blend;
    let relief_work = if surface.relief.is_some() { TEXTURE_WORK + COLOR_WORK } else { 0 };
    let color_work = COLOR_WORK + TEXTURE_WORK * [surface.texture, surface.glow_texture].iter().flatten().count() as u64 + relief_work;
    for y in top..bottom {
      let py = y as f32 + 0.5;
      let (left, right) = edges.iter().fold((left, right), |range, edge| edge.narrow(range, py));
      let (left, right) = (left.max(0.0) as usize, (right.max(0.0).ceil() as usize).min(self.width));
      work += 1 + right.saturating_sub(left) as u64;
      for x in left..right {
        let [Some(wa), Some(wb), Some(wc)] = [&edges[0], &edges[1], &edges[2]].map(|edge| edge.inside(x as f32 + 0.5, py)) else {
          continue;
        };
        // They add up to one, but not in a triangle so narrow that rounding decides about it. That
        // would show through what is in front.
        let whole = wa + wb + wc;
        let (wa, wb, wc) = (wa / whole, wb / whole, wc / whole);
        let near = wa * a.near + wb * b.near + wc * c.near;
        let at = (y - self.top) * self.width + x;
        let Some((front, color)) = self.near.get_mut(at).zip(self.colors.get_mut(at)) else {
          continue;
        };
        if !(near > *front && near.is_finite()) {
          continue;
        }
        work += color_work;
        let share = [0, 1, 2].map(|corner| (wa * a.near * a.share[corner] + wb * b.near * b.share[corner] + wc * c.near * c.share[corner]) / near);
        let Some([red, green, blue, alpha]) = surface.color(share) else {
          continue;
        };
        if solid {
          *front = near;
          *color = [red, green, blue, 1.0];
        } else {
          let rest = 1.0 - alpha;
          *color = [red * alpha + color[0] * rest, green * alpha + color[1] * rest, blue * alpha + color[2] * rest, alpha + color[3] * rest];
        }
      }
    }
    work
  }

  /// The finished pixels, averaging `fold` by `fold` of them into one.
  fn finish(&self, fold: usize) -> Vec<Color32> {
    let mut pixels = Vec::with_capacity(self.colors.len() / (fold * fold));
    let part = 1.0 / (fold * fold) as f32;
    for rows in self.colors.chunks(self.width * fold) {
      for x in 0..self.width / fold {
        let mut sum = [0.0; 4];
        for y in 0..fold {
          for color in rows.iter().skip(y * self.width + x * fold).take(fold) {
            sum.iter_mut().zip(color).for_each(|(sum, value)| *sum += value * part);
          }
        }
        let [red, green, blue, alpha] = sum;
        pixels.push(if alpha <= 0.0 {
          Color32::TRANSPARENT
        } else {
          let screen = |value: f32| to_screen(value / alpha);
          Color32::from_rgba_unmultiplied(screen(red), screen(green), screen(blue), (alpha * 255.0).round() as u8)
        });
      }
    }
    pixels
  }
}

impl Surface<'_> {
  /// The colour where the corners count this much; `None` where there is a hole.
  fn color(&self, share: [f32; 3]) -> Option<[f32; 4]> {
    let [a, b, c] = self.corners;
    let mix = |pick: fn(&Vertex) -> [f32; 4]| {
      let (a, b, c) = (pick(a), pick(b), pick(c));
      [0, 1, 2, 3].map(|at| a[at] * share[0] + b[at] * share[1] + c[at] * share[2])
    };
    let mut color = mix(|vertex| vertex.color);
    color.iter_mut().zip(self.look.color).for_each(|(value, by)| *value *= by);
    let [u, v, ..] = if self.texture.or(self.glow_texture).is_some() { mix(|vertex| [vertex.uv[0], vertex.uv[1], 0.0, 0.0]) } else { [0.0; 4] };
    let uv = [u, v];
    if let Some((texture, level)) = self.texture {
      color.iter_mut().zip(sample(texture, level, uv, self.look.wrap, from_screen)).for_each(|(value, by)| *value *= by);
    }
    match self.look.alpha {
      AlphaMode::Opaque => color[3] = 1.0,
      AlphaMode::Mask(least) if color[3] < least => return None,
      AlphaMode::Mask(_) => color[3] = 1.0,
      AlphaMode::Blend => color[3] = color[3].clamp(0.0, 1.0),
    }
    if self.look.flat {
      return Some(color);
    }
    let normal = self.facing.unwrap_or_else(|| {
      let [x, y, z, _] = mix(|vertex| [vertex.normal[0], vertex.normal[1], vertex.normal[2], 0.0]);
      unit([x, y, z]).unwrap_or(self.eye)
    });
    let normal = self.relief.as_ref().and_then(|map| map.normal(normal, share)).unwrap_or(normal);
    let normal = normal.map(|value| value * self.side);
    // Light from the sky and back from the floor, one lamp, and a little from the viewer.
    let sky = 0.42 + 0.18 * dot(normal, self.up);
    let light = sky + 0.75 * dot(normal, self.light).max(0.0) + 0.12 * dot(normal, self.eye).max(0.0);
    let half = unit(add(self.light, self.eye)).unwrap_or(self.eye);
    let gloss = self.look.shine * dot(normal, half).max(0.0).powi(40);
    let glow = match self.glow_texture {
      Some((texture, level)) if self.look.glow != [0.0; 3] => {
        let picture = sample(texture, level, uv, self.look.wrap, from_screen);
        [0, 1, 2].map(|at| self.look.glow[at] * picture[at])
      },
      _ => self.look.glow,
    };
    for (value, glow) in color.iter_mut().zip(glow) {
      *value = *value * light + gloss + glow;
    }
    Some(color)
  }
}

impl<'a> Relief<'a> {
  fn new(model: &'a Model, map: NormalMap, corners: [&Vertex; 3], area: f32, face: [f32; 3], normal: Option<[f32; 3]>) -> Option<Self> {
    let texture = model.textures.get(map.texture)?;
    let [Some(a), Some(b), Some(c)] = corners.map(|vertex| model.normal_inputs.get(vertex.normal_input as usize)) else {
      return None;
    };
    let uv = [a.uv, b.uv, c.uv];
    let level = level(texture, uv, area);
    let sign = a.tangent[3];
    let (tangents, handedness) = if normal.is_some() && sign != 0.0 && b.tangent[3] == sign && c.tangent[3] == sign {
      ([a, b, c].map(|input| [input.tangent[0], input.tangent[1], input.tangent[2]]), sign)
    } else {
      // Find the direction of increasing U on this face. A mirrored UV layout
      // reverses the bitangent. Collapsed coordinates leave the face smooth.
      let [[u, v], [s, t], [p, q]] = uv;
      let det = (s - u) * (q - v) - (p - u) * (t - v);
      if !det.is_finite() || det == 0.0 {
        return None;
      }
      let [a, b, c] = corners.map(|vertex| vertex.position);
      let (ab, ac) = (sub(b, a), sub(c, a));
      let tangent = unit([0, 1, 2].map(|i| (ab[i] * (q - v) - ac[i] * (t - v)) * det.signum()))?;
      let sign = if normal.is_some_and(|normal| dot(normal, face) < 0.0) { -det.signum() } else { det.signum() };
      ([tangent; 3], sign)
    };
    Some(Self { map, texture, level, uv, tangents, handedness })
  }

  fn normal(&self, normal: [f32; 3], share: [f32; 3]) -> Option<[f32; 3]> {
    let mix = |[a, b, c]: [f32; 3]| a * share[0] + b * share[1] + c * share[2];
    let uv = [0, 1].map(|i| mix(self.uv.map(|uv| uv[i])));
    // Normals are signed linear data. Ignore alpha and scale only X and Y.
    let [x, y, z, _] = sample(self.texture, self.level, uv, self.map.wrap, |value| f32::from(value) / 127.5 - 1.0);
    let along = [0, 1, 2].map(|i| mix(self.tangents.map(|tangent| tangent[i])));
    let projected = dot(normal, along);
    let tangent = unit(sub(along, normal.map(|v| v * projected)))?;
    let across = cross(normal, tangent);
    unit([0, 1, 2].map(|i| normal[i] * z + self.map.scale * (tangent[i] * x + across[i] * self.handedness * y)))
  }
}

/// A side of a triangle on the screen.
struct Edge {
  x: f32,
  y: f32,
  dx: f32,
  dy: f32,
  /// Turns the distance from the line into a share, positive inside.
  scale: f32,
}

impl Edge {
  /// Both triangles at a side start from the same end, so that they agree to the last digit about
  /// which of them has a pixel.
  fn new(from: &Point, to: &Point, area: f32) -> Self {
    let turned = (to.x, to.y) < (from.x, from.y);
    let (from, to) = if turned { (to, from) } else { (from, to) };
    Self { x: from.x, y: from.y, dx: to.x - from.x, dy: to.y - from.y, scale: if turned { -1.0 } else { 1.0 } / area }
  }

  /// How much the corner across counts at a pixel, `None` outside. One of the two triangles has
  /// the pixels right on their side.
  fn inside(&self, x: f32, y: f32) -> Option<f32> {
    let share = (self.dx * (y - self.y) - self.dy * (x - self.x)) * self.scale;
    (share > 0.0 || (share == 0.0 && self.scale > 0.0)).then_some(share.max(0.0))
  }

  /// The part of a row that can be inside, a pixel more on either side for rounding.
  fn narrow(&self, (left, right): (f32, f32), y: f32) -> (f32, f32) {
    let slope = -self.dy * self.scale;
    if slope == 0.0 {
      return (left, right);
    }
    let at = self.x + self.dx * (y - self.y) / self.dy;
    match at.is_finite() {
      true if slope > 0.0 => (left.max(at - 2.0), right),
      true => (left, right.min(at + 1.0)),
      false => (left, right),
    }
  }
}

/// The triangle's corners on the screen, three or four of them where a part is behind the eye.
fn on_screen(corners: [Seen; 3], screen: &Screen) -> ([Point; 4], usize) {
  let mut points = [Point::default(); 4];
  let mut count = 0;
  let mut put = |at: Seen, share: [f32; 3]| {
    if let Some(point) = points.get_mut(count) {
      let near = 1.0 / at[2];
      *point = Point { x: screen.width as f32 / 2.0 + at[0] * screen.scale * near, y: screen.height as f32 / 2.0 - at[1] * screen.scale * near, near, share };
      count += 1;
    }
  };
  for from in 0..3 {
    let to = (from + 1) % 3;
    let (here, there) = (corners[from], corners[to]);
    let mut whole = [0.0; 3];
    if here[2] >= NEAR {
      whole[from] = 1.0;
      put(here, whole);
    }
    if (here[2] >= NEAR) != (there[2] >= NEAR) {
      let along = (NEAR - here[2]) / (there[2] - here[2]);
      let mut share = [0.0; 3];
      (share[from], share[to]) = (1.0 - along, along);
      let mut at = [0, 1, 2].map(|axis| here[axis] + (there[axis] - here[axis]) * along);
      at[2] = NEAR;
      put(at, share);
    }
  }
  (points, count)
}

/// The version of the picture whose pixels are about as large as the screen's.
fn level(texture: &Texture, uvs: [[f32; 2]; 3], area: f32) -> usize {
  let Some(largest) = texture.levels.first() else {
    return 0;
  };
  let [a, b, c] = uvs;
  let covered = ((b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1])).abs() * (largest.width * largest.height) as f32;
  let level = (covered / area).max(1.0).log2() / 2.0;
  (level.round() as usize).min(texture.levels.len() - 1)
}

/// The picture's colour at a place, between the four pixels around it.
fn sample(texture: &Texture, level: usize, [u, v]: [f32; 2], wrap: [Wrap; 2], decode: impl Fn(u8) -> f32) -> [f32; 4] {
  let Some(level) = texture.levels.get(level) else {
    return [1.0; 4];
  };
  let around = |at: f32, size: usize, wrap: Wrap| {
    let at = if at.is_finite() { at } else { 0.0 };
    let at = match wrap {
      Wrap::Repeat => at.rem_euclid(1.0),
      Wrap::Clamp => at.clamp(0.0, 1.0),
      Wrap::Mirror => 1.0 - (at.rem_euclid(2.0) - 1.0).abs(),
    };
    let at = at * size as f32 - 0.5;
    let first = at.floor();
    let inside = |pixel: f32| if wrap == Wrap::Repeat { pixel.rem_euclid(size as f32) as usize % size } else { (pixel.max(0.0) as usize).min(size - 1) };
    (inside(first), inside(first + 1.0), at - first)
  };
  let (left, right, across) = around(u, level.width, wrap[0]);
  let (top, bottom, down) = around(v, level.height, wrap[1]);
  let mut color = [0.0; 4];
  for (x, y, weight) in [(left, top, (1.0 - across) * (1.0 - down)), (right, top, across * (1.0 - down)), (left, bottom, (1.0 - across) * down), (right, bottom, across * down)] {
    let pixel = level.pixel(x, y);
    for (value, part) in color.iter_mut().zip(pixel).take(3) {
      *value += decode(part) * weight;
    }
    color[3] += f32::from(pixel[3]) / 255.0 * weight;
  }
  color
}

fn from_screen(value: u8) -> f32 {
  static LINEAR: OnceLock<[f32; 256]> = OnceLock::new();
  LINEAR.get_or_init(|| std::array::from_fn(|value| craft_mesh::srgb_to_linear(value as f32 / 255.0)))[usize::from(value)]
}

fn to_screen(value: f32) -> u8 {
  static ENCODED: OnceLock<Vec<u8>> = OnceLock::new();
  let table = ENCODED.get_or_init(|| (0..4096).map(|value| (craft_mesh::linear_to_srgb(value as f32 / 4095.0) * 255.0).round() as u8).collect());
  table.get((value.clamp(0.0, 1.0) * 4095.0) as usize).copied().unwrap_or_default()
}

fn doubled_area(a: &Point, b: &Point, c: &Point) -> f32 {
  (b.x - a.x) * (c.y - a.y) - (c.x - a.x) * (b.y - a.y)
}

fn dot(a: [f32; 3], b: [f32; 3]) -> f32 {
  a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

fn add(a: [f32; 3], b: [f32; 3]) -> [f32; 3] {
  [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
}

fn sub(a: [f32; 3], b: [f32; 3]) -> [f32; 3] {
  [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}

fn cross(a: [f32; 3], b: [f32; 3]) -> [f32; 3] {
  [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
}

/// `None` when it has no direction.
fn unit(a: [f32; 3]) -> Option<[f32; 3]> {
  let length = dot(a, a).sqrt();
  (length.is_finite() && length > 0.0).then(|| a.map(|value| value / length))
}

#[cfg(test)]
mod tests {
  use super::*;

  /// A square facing the front, one half red and one half green, in front of a blue one that is
  /// twice as large.
  const TWO_SQUARES: &[u8] = b"v -1 -1 0 1 0 0\nv 1 -1 0 1 0 0\nv 1 1 0 0 1 0\nv -1 1 0 0 1 0\nv -2 -2 -1 0 0 1\nv 2 -2 -1 0 0 1\nv 2 2 -1 0 0 1\nv -2 2 -1 0 0 1\nf 1 2 3 4\nf 5 6 7 8\n";
  const FRONT: Camera = Camera { yaw: 0.0, pitch: 0.0, distance: Camera::FITTING, shift: [0.0; 2] };

  fn model(obj: &[u8]) -> Result<Model, &'static str> {
    crate::viewer3d::mesh::read(obj, "obj", &AtomicBool::new(false))
  }

  fn picture(model: &Model, camera: Camera, width: usize, height: usize, smooth: bool) -> ColorImage {
    draw(model, camera, width, height, smooth, &AtomicBool::new(false)).unwrap()
  }

  fn strongest(image: &ColorImage, x: usize, y: usize) -> Option<usize> {
    let [red, green, blue, alpha] = image.pixels[y * image.size[0] + x].to_srgba_unmultiplied();
    (alpha > 0).then(|| [red, green, blue].iter().enumerate().max_by_key(|(_, value)| **value).map_or(0, |(at, _)| at))
  }

  #[test]
  fn a_coloured_scan_has_depth_from_both_sides_and_does_not_fill_in_the_gaps() {
    let points = b"ply\nformat ascii 1.0\nelement vertex 4\nproperty double x\nproperty double y\nproperty double z\nproperty uchar red\nproperty uchar green\nproperty uchar blue\nelement face 0\nproperty list uchar int vertex_indices\nend_header\n-1 -1 0 0 255 0\n1 1 0 0 255 0\n0 0 .5 240 0 0\n0 0 -.5 0 0 240\n";
    let scan = crate::viewer3d::mesh::read(points, "ply", &AtomicBool::new(false)).unwrap();
    for smooth in [true, false] {
      let image = picture(&scan, FRONT, 97, 97, smooth);
      assert_eq!(strongest(&image, 48, 48), Some(0));
      assert!(image.pixels.iter().any(|p| p.g() > p.r() && p.g() > p.b()));
      assert!(image.pixels.iter().filter(|p| p.a() == 0).count() > image.pixels.len() / 2);
      let back = picture(&scan, Camera { yaw: std::f32::consts::PI, ..FRONT }, 97, 97, smooth);
      assert_eq!(strongest(&back, 48, 48), Some(2));
      let inside = picture(&scan, Camera { distance: 0.0, ..FRONT }, 97, 97, smooth);
      assert_eq!(strongest(&inside, 48, 48), Some(2));
    }
  }

  #[test]
  fn dense_point_clouds_stop_on_cancellation_or_too_much_overdraw() {
    let scan = b"ply\nformat ascii 1.0\nelement vertex 3\nproperty float x\nproperty float y\nproperty float z\nend_header\n0 0 0\n-1 0 0\n1 0 0\n";
    let mut model = crate::viewer3d::mesh::read(scan, "ply", &AtomicBool::new(false)).unwrap();
    model.points.resize(500_000, model.points[0]);
    let close = Camera { distance: 0.025, ..FRONT };
    let stop = AtomicBool::new(true);
    assert_eq!(draw(&model, close, 300, 300, false, &stop), Err(Halt::Stopped));
    stop.store(false, Ordering::Relaxed);
    assert_eq!(draw(&model, close, 300, 300, false, &stop), Err(Halt::TooMuch));
    assert!(draw(&model, FRONT, 300, 300, false, &stop).is_ok());
  }

  #[test]
  fn the_work_limit_also_bounds_preparing_triangles_that_span_the_whole_view() {
    let mut model = model(TWO_SQUARES).unwrap();
    model.triangles.resize(70_000, model.triangles[0]);
    let screen = Screen { width: 400, height: 4096, rows: BAND, scale: 600.0 };
    let seen = [[0.0, -1.0, 0.2], [0.0, 1.0, 0.2], [0.2, 0.0, 0.2]];
    assert!(matches!(sort_into_bands(&model, &seen, &screen, &AtomicBool::new(false)), Err(Halt::TooMuch)));
  }

  #[test]
  fn what_is_in_front_hides_what_is_behind_from_either_side() {
    let model = model(TWO_SQUARES).unwrap();
    for smooth in [false, true] {
      let front = picture(&model, FRONT, 90, 90, smooth);
      assert_eq!(front.size, [90, 90]);
      assert_eq!(strongest(&front, 45, 55), Some(0), "red is at the bottom");
      assert_eq!(strongest(&front, 45, 35), Some(1), "green is at the top");
      assert_eq!(strongest(&front, 45, 20), Some(2), "the blue one looks out");
      assert_eq!(strongest(&front, 1, 1), None, "nothing around it");
      let back = picture(&model, Camera { yaw: std::f32::consts::PI, ..FRONT }, 90, 90, smooth);
      assert_eq!(strongest(&back, 45, 55), Some(2), "only the blue one from behind");
    }
  }

  #[test]
  fn the_whole_model_is_in_sight_from_every_side() {
    let model = model(TWO_SQUARES).unwrap();
    for turn in 0..12 {
      let image = picture(&model, Camera { yaw: turn as f32 * 0.55, pitch: turn as f32 * 0.25 - 1.5, ..Camera::default() }, 80, 60, false);
      let edge = (0..80).flat_map(|x| [(x, 0), (x, 59)]).chain((0..60).flat_map(|y| [(0, y), (79, y)]));
      assert!(edge.into_iter().all(|(x, y)| strongest(&image, x, y).is_none()), "cut off at turn {turn}");
      assert!(image.pixels.iter().any(|pixel| pixel.a() > 0), "nothing to see at turn {turn}");
    }
  }

  #[test]
  fn inside_the_model_only_what_is_ahead_shows() {
    let model = model(TWO_SQUARES).unwrap();
    let image = picture(&model, Camera { distance: 0.0, ..FRONT }, 60, 60, false);
    assert_eq!(strongest(&image, 30, 30), Some(2));
  }

  /// The side that two see-through triangles share used to be drawn twice.
  #[test]
  fn glass_has_no_seams() {
    let mut glass = model(b"v -1 -1 0\nv 1 -1 0\nv 1 1 0\nv -1 1 0\nf 1 2 3 4\n").unwrap();
    glass.looks.iter_mut().for_each(|look| (look.alpha, look.color, look.flat) = (AlphaMode::Blend, [1.0, 1.0, 1.0, 0.5], true));
    for size in [60, 61, 90, 97] {
      let image = picture(&glass, FRONT, size, size, false);
      let shades = || image.pixels.iter().map(|pixel| pixel.a()).filter(|alpha| *alpha > 0);
      let (low, high) = (shades().min().unwrap(), shades().max().unwrap());
      assert!(high - low <= 1, "{low} to {high} at {size}");
    }
  }

  #[test]
  fn holes_are_left_open() {
    let mut mask = model(TWO_SQUARES).unwrap();
    mask.vertices.iter_mut().take(4).for_each(|vertex| vertex.color[3] = if vertex.position[1] > 0.0 { 1.0 } else { 0.0 });
    mask.looks.iter_mut().for_each(|look| look.alpha = AlphaMode::Mask(0.5));
    let image = picture(&mask, FRONT, 90, 90, false);
    assert_eq!(strongest(&image, 45, 35), Some(1));
    assert_eq!(strongest(&image, 45, 55), Some(2), "the one behind looks through");
  }

  /// Such a file of a few kilobytes kept every processor core busy for minutes.
  #[test]
  fn a_model_that_takes_too_long_is_given_up() {
    let mut wall = String::from("v -1 -1 0\nv 1 -1 0\nv 0 1 0\n");
    (0..20_000).for_each(|_| wall.push_str("f 1 2 3\n"));
    let wall = model(wall.as_bytes()).unwrap();
    let near = Camera { distance: 0.4, ..FRONT };
    assert_eq!(draw(&wall, near, 700, 700, false, &AtomicBool::new(true)), Err(Halt::Stopped));
    assert_eq!(draw(&wall, near, 700, 700, false, &AtomicBool::new(false)), Err(Halt::TooMuch));
  }

  /// Colouring a pixel takes far longer than finding it hidden, so glass is given up earlier.
  #[test]
  fn glass_costs_more_than_a_wall() {
    let mut layers = String::from("v -1 -1 0\nv 1 -1 0\nv 0 1 0\n");
    (0..400).for_each(|_| layers.push_str("f 1 2 3\n"));
    let mut layers = model(layers.as_bytes()).unwrap();
    assert!(draw(&layers, FRONT, 300, 300, false, &AtomicBool::new(false)).is_ok());
    layers.looks.iter_mut().for_each(|look| look.alpha = AlphaMode::Blend);
    assert_eq!(draw(&layers, FRONT, 300, 300, false, &AtomicBool::new(false)), Err(Halt::TooMuch));
  }

  /// Rounding put some of them in front of everything.
  #[test]
  fn the_thinnest_triangles_stay_behind_a_wall() {
    let mut obj = String::from("v -1 -1 0 0 1 0\nv 1 -1 0 0 1 0\nv 1 1 0 0 1 0\nv -1 1 0 0 1 0\nf 1 2 3 4\n");
    for at in 0..3000 {
      let x = f64::from(at) / 3000.0 * 0.2;
      obj.push_str(&format!("v {} -.9 -.5 1 0 0\nv {} .9 -.5 1 0 0\nv {} .9000001 -.5 1 0 0\n", x - 0.9, x + 0.7, x + 0.7));
      obj.push_str(&format!("f {} {} {}\n", at * 3 + 5, at * 3 + 6, at * 3 + 7));
    }
    let image = picture(&model(obj.as_bytes()).unwrap(), FRONT, 1400, 1400, false);
    assert!((0..1400).all(|y| (0..1400).all(|x| strongest(&image, x, y) != Some(0))));
  }
}
