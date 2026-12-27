//! Images shown in the UI: CDN thumbnails, animated video previews and local previews, as GPU
//! textures.
//!
//! Downloads run on the tokio runtime (a few at a time) and decode off the UI thread; the UI
//! uploads finished images in [`MediaCache::poll`]. Textures nobody has drawn for a while are
//! dropped once the cache grows past its budget, so long feeds don't hold every image forever.

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::mpsc::{Receiver, Sender, channel};
use std::time::{Duration, Instant};

use craft_image_codecs::{ChannelLayout, DecodeOptions, Format, Image, Limits, SampleType};
use egui::{ColorImage, TextureHandle, TextureOptions};
use log::warn;
use sha2::{Digest, Sha256};
use tokio::runtime::Handle;
use tokio::sync::Semaphore;

use super::pod::shelf::{PodFiles, RETRY_AFTER, ReadError, is_pod};
use crate::viewer3d::Previews;

#[cfg(test)]
mod tests;

/// How many images may download at once.
const MAX_CONCURRENT_DOWNLOADS: usize = 6;
/// Longest side of a decoded image; larger ones are downscaled before upload.
const MAX_DECODED_SIDE: u32 = 2048;
/// Animated previews: longest side and frame budget (each frame is its own texture).
const ANIMATED_SIDE: u32 = 320;
const ANIMATED_MAX_FRAMES: usize = 48;
/// Textures kept even when unused (roughly two screens of thumbnails).
const SOFT_CAPACITY: usize = 160;
/// Frames an image may go undrawn before it can be evicted (animations go sooner: they're heavy).
const EVICT_AFTER_FRAMES: u64 = 600;
const EVICT_ANIMATED_AFTER_FRAMES: u64 = 120;

/// Largest 3D model that is fetched to be shown, as much as a pod file may have.
const MAX_MODEL_BYTES: usize = 100 * 1024 * 1024;
/// Most pixels of a picture inside a 3D model.
const MAX_TEXTURE_PIXELS: u64 = 8192 * 8192;

pub struct MediaCache {
  rt: Handle,
  http: reqwest::Client,
  /// Opens `pod:` addresses.
  pod: Option<PodFiles>,
  limiter: Arc<Semaphore>,
  reading: Arc<Semaphore>,
  tx: Sender<Loaded>,
  rx: Receiver<Loaded>,
  entries: HashMap<String, Entry>,
  previews: Previews,
  frame: u64,
}

/// Fetches whole files for a viewer of their own. Cheap to clone.
#[derive(Clone)]
pub struct MediaFiles {
  pub rt: Handle,
  http: reqwest::Client,
  pod: Option<PodFiles>,
  /// Lets one 3D model be read at a time: each can take a lot of memory.
  pub reading: Arc<Semaphore>,
}

/// What [`MediaCache::get`] knows about an image.
pub enum Lookup {
  Loading,
  Ready(TextureHandle),
  Failed,
}

enum Entry {
  Loading {
    last_used: u64,
  },
  Ready {
    texture: TextureHandle,
    pod_digest: Option<[u8; 32]>,
    last_used: u64,
  },
  /// Frames with how long each shows (seconds), and their total.
  Animated {
    frames: Vec<(TextureHandle, f32)>,
    total: f32,
    last_used: u64,
  },
  Failed {
    /// When a pod that may be back by then is asked again.
    retry_at: Option<Instant>,
  },
}

struct Loaded {
  key: String,
  decoded: Option<Decoded>,
  /// The pod holding it didn't answer.
  retry: bool,
}

enum Decoded {
  Still(ColorImage, Option<[u8; 32]>),
  Frames(Vec<(ColorImage, f32)>),
}

impl MediaCache {
  pub fn new(rt: Handle, http: reqwest::Client) -> Self {
    let (tx, rx) = channel();
    Self { rt, http, pod: None, limiter: Arc::new(Semaphore::new(MAX_CONCURRENT_DOWNLOADS)), reading: Arc::new(Semaphore::new(1)), tx, rx, entries: HashMap::new(), previews: Previews::default(), frame: 0 }
  }

  pub fn with_pod(self, pod: PodFiles) -> Self {
    Self { pod: Some(pod), ..self }
  }

  pub fn files(&self) -> MediaFiles {
    MediaFiles { rt: self.rt.clone(), http: self.http.clone(), pod: self.pod.clone(), reading: self.reading.clone() }
  }

  /// The texture for `url`, starting its download the first time it's asked for.
  pub fn get(&mut self, ctx: &egui::Context, url: &str) -> Lookup {
    self.lookup(ctx, url, url, false)
  }

  /// Bind a choice to the bytes that were shown. Reopening the picture after
  /// a change must fetch the new version, even at the same address.
  pub fn take_pod_digest(&mut self, url: &str) -> Option<[u8; 32]> {
    let Entry::Ready { pod_digest: Some(digest), .. } = *self.entries.get(url)? else {
      return None;
    };
    self.entries.remove(url);
    Some(digest)
  }

  /// Only a visible pod card can ask to have its model downloaded automatically.
  pub fn model_preview(&mut self, url: &str) -> Option<TextureHandle> {
    if self.pod.is_some() && is_pod(url) {
      self.previews.get(url)
    } else {
      None
    }
  }

  pub fn finish_previews(&mut self, ctx: &egui::Context, visible: bool) {
    self.previews.finish_frame(ctx, visible.then(|| self.files()));
  }

  /// The current frame of an animated image (a video's animated preview); still images come
  /// back as they are.
  pub fn get_animated(&mut self, ctx: &egui::Context, url: &str) -> Lookup {
    self.lookup(ctx, &format!("anim:{url}"), url, true)
  }

  /// Decodes `bytes` off the UI thread and registers the result under `key`.
  pub fn insert_bytes(&mut self, ctx: &egui::Context, key: &str, bytes: Arc<[u8]>) {
    if self.entries.contains_key(key) {
      return;
    }
    self.entries.insert(key.to_owned(), Entry::Loading { last_used: self.frame });
    let (tx, ctx, key) = (self.tx.clone(), ctx.clone(), key.to_owned());
    self.rt.spawn_blocking(move || {
      let decoded = decode(&bytes).map(|image| Decoded::Still(image, None));
      let _ = tx.send(Loaded { key, decoded, retry: false });
      ctx.request_repaint();
    });
  }

  /// Uploads finished downloads and evicts stale textures. Call once per frame.
  pub fn poll(&mut self, ctx: &egui::Context) {
    self.frame += 1;
    let epoch = self.pod.as_ref().map_or(0, PodFiles::epoch);
    if self.previews.epoch() != epoch {
      // A new account can supply the same URL. Drop late answers along with the textures.
      self.entries.clear();
      (self.tx, self.rx) = channel();
    }
    self.previews.poll(ctx, epoch, self.frame);
    while let Ok(Loaded { key, decoded, retry }) = self.rx.try_recv() {
      // Dropped while loading (evicted): don't resurrect it.
      let Some(entry) = self.entries.get_mut(&key) else {
        continue;
      };
      *entry = match decoded {
        Some(Decoded::Still(image, pod_digest)) => Entry::Ready { texture: ctx.load_texture(&key, image, TextureOptions::LINEAR), pod_digest, last_used: self.frame },
        Some(Decoded::Frames(frames)) => {
          let total = frames.iter().map(|(_, d)| d).sum();
          let frames = frames.into_iter().enumerate().map(|(i, (img, d))| (ctx.load_texture(format!("{key}#{i}"), img, TextureOptions::LINEAR), d)).collect();
          Entry::Animated { frames, total, last_used: self.frame }
        },
        None => {
          let retry_at = retry.then(|| Instant::now() + RETRY_AFTER);
          if retry_at.is_some() {
            ctx.request_repaint_after(RETRY_AFTER);
          }
          Entry::Failed { retry_at }
        },
      };
    }
    let frame = self.frame;
    let crowded = self.entries.len() > SOFT_CAPACITY;
    self.entries.retain(|_, e| match e {
      Entry::Animated { last_used, .. } => frame.saturating_sub(*last_used) < EVICT_ANIMATED_AFTER_FRAMES,
      Entry::Ready { last_used, .. } | Entry::Loading { last_used } => !crowded || frame.saturating_sub(*last_used) < EVICT_AFTER_FRAMES,
      Entry::Failed { retry_at } => retry_at.is_none_or(|at| at > Instant::now()),
    });
  }

  fn lookup(&mut self, ctx: &egui::Context, key: &str, url: &str, animated: bool) -> Lookup {
    let frame = self.frame;
    match self.entries.get_mut(key) {
      Some(Entry::Ready { texture, last_used, .. }) => {
        *last_used = frame;
        Lookup::Ready(texture.clone())
      },
      Some(Entry::Animated { frames, total, last_used }) => {
        *last_used = frame;
        let t = (ctx.input(|i| i.time) as f32).rem_euclid(total.max(0.01));
        let (mut acc, mut index) = (0.0, frames.len() - 1);
        for (i, (_, d)) in frames.iter().enumerate() {
          acc += d;
          if t < acc {
            index = i;
            break;
          }
        }
        ctx.request_repaint_after(Duration::from_secs_f32((acc - t).max(0.01)));
        Lookup::Ready(frames[index].0.clone())
      },
      Some(Entry::Loading { last_used }) => {
        *last_used = frame;
        Lookup::Loading
      },
      Some(Entry::Failed { .. }) => Lookup::Failed,
      None => {
        self.entries.insert(key.to_owned(), Entry::Loading { last_used: frame });
        self.spawn_download(ctx, key.to_owned(), url.to_owned(), animated);
        Lookup::Loading
      },
    }
  }

  fn spawn_download(&self, ctx: &egui::Context, key: String, url: String, animated: bool) {
    let (http, pod, limiter, tx, ctx) = (self.http.clone(), self.pod.clone(), self.limiter.clone(), self.tx.clone(), ctx.clone());
    self.rt.spawn(async move {
      let mut retry = false;
      let decoded = match limiter.acquire_owned().await {
        Ok(_permit) => match download(&http, pod.as_ref(), &url, &mut retry).await {
          Some(bytes) => tokio::task::spawn_blocking(move || {
            if animated {
              if let Some(frames) = decode_frames(&bytes) {
                return Some(Decoded::Frames(frames));
              }
            }
            decode(&bytes).map(|image| Decoded::Still(image, is_pod(&url).then(|| Sha256::digest(&bytes).into())))
          })
          .await
          .ok()
          .flatten(),
          None => None,
        },
        Err(_) => None,
      };
      let _ = tx.send(Loaded { key, decoded, retry });
      ctx.request_repaint();
    });
  }
}

impl MediaFiles {
  /// A 3D model's bytes, with the extension (no dot) that belongs to them.
  pub async fn model(&self, address: &str) -> Result<(Vec<u8>, &'static str), ReadError> {
    let bytes = match &self.pod {
      Some(pod) if is_pod(address) => pod.read(address).await?,
      _ => self.hosted_model(address).await?,
    };
    // Some 3D formats can't be told without their name.
    let named = address.split(['?', '#']).next().and_then(|path| path.rsplit_once('.')).map(|(_, extension)| extension);
    let found = solid_pod::identify(&bytes, named).filter(|found| found.kind == solid_pod::asset::Kind::Model3d);
    let extension = found.ok_or(ReadError { message: crate::viewer3d::OTHER_KIND, retry: false })?.extension;
    Ok((bytes, extension.trim_start_matches('.')))
  }

  async fn hosted_model(&self, address: &str) -> Result<Vec<u8>, ReadError> {
    let failed = |err: reqwest::Error| {
      warn!("3D model download failed: {}", err.without_url());
      ReadError { message: "This 3D model couldn't be downloaded.", retry: true }
    };
    let mut response = self.http.get(address).send().await.and_then(|response| response.error_for_status()).map_err(failed)?;
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(failed)? {
      if bytes.len() + chunk.len() > MAX_MODEL_BYTES {
        return Err(ReadError { message: "This 3D model is too large to show here.", retry: false });
      }
      bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
  }
}

/// Sets `retry` when a pod may have the file later.
async fn download(http: &reqwest::Client, pod: Option<&PodFiles>, url: &str, retry: &mut bool) -> Option<Vec<u8>> {
  if is_pod(url) {
    // The pod reports its own trouble; its addresses stay out of the log.
    return pod?.read(url).await.map_err(|err| *retry = err.retry).ok();
  }
  let response = match http.get(url).send().await.and_then(|r| r.error_for_status()) {
    Ok(response) => response,
    Err(err) => {
      warn!("Image download failed: {}", err.without_url());
      return None;
    },
  };
  response.bytes().await.ok().map(Into::into)
}

fn decode(bytes: &[u8]) -> Option<ColorImage> {
  let image = match craft_image_codecs::decode(bytes) {
    Ok(image) => image,
    Err(err) => {
      warn!("Image decode failed: {err}");
      return None;
    },
  };
  image_to_color_image(image, MAX_DECODED_SIDE)
}

/// The frames of an animated GIF or WebP (subsampled to the budget), or `None` when it isn't
/// animated.
fn decode_frames(bytes: &[u8]) -> Option<Vec<(ColorImage, f32)>> {
  let opts = DecodeOptions::default();
  let frames = match craft_image_codecs::detect(bytes)? {
    Format::Gif => craft_image_codecs::decode_gif_frames(bytes, &opts).ok()?,
    Format::WebP => {
      if !craft_image_codecs::webp_is_animated(bytes) {
        return None;
      }
      craft_image_codecs::decode_webp_frames(bytes, &opts).ok()?
    },
    _ => return None,
  };
  if frames.len() < 2 {
    return None;
  }
  // Keep every n-th frame, folding the skipped frames' time into the kept one.
  let step = frames.len().div_ceil(ANIMATED_MAX_FRAMES);
  let mut out = Vec::with_capacity(frames.len() / step + 1);
  let mut iter = frames.into_iter();
  while let Some(first) = iter.next() {
    let mut count = 1usize;
    let mut delay_ms = u64::from(first.delay_ms);
    for skipped in iter.by_ref().take(step - 1) {
      delay_ms = delay_ms.saturating_add(u64::from(skipped.delay_ms));
      count += 1;
    }
    let secs = delay_ms as f32 / 1000.0;
    // Some encoders write 0 ms delays; browsers treat those as ~100 ms.
    let delay = if secs < 0.02 { 0.1 * count as f32 } else { secs };
    out.push((image_to_color_image(first.image, ANIMATED_SIDE)?, delay));
  }
  Some(out)
}

fn image_to_color_image(image: Image, max_side: u32) -> Option<ColorImage> {
  to_rgba(image, max_side).map(to_color_image)
}

/// A picture no larger than `max_side`, or `None` when it can't be read or is far too large. For
/// pictures inside other files.
pub(crate) fn decode_to(bytes: &[u8], max_side: u32) -> Option<image::RgbaImage> {
  let limits = Limits { max_pixels: MAX_TEXTURE_PIXELS, max_alloc: MAX_TEXTURE_PIXELS * 8, ..Limits::default() };
  to_rgba(craft_image_codecs::decode_with(bytes, &DecodeOptions { limits, ..DecodeOptions::default() }).ok()?, max_side)
}

fn to_rgba(mut image: Image, max_side: u32) -> Option<image::RgbaImage> {
  if image.width().max(image.height()) > max_side && image.sample_type() == SampleType::U16 && matches!(image.layout(), ChannelLayout::Gray | ChannelLayout::GrayA | ChannelLayout::Rgb | ChannelLayout::Rgba) {
    image = thumbnail_u16(&image, max_side)?;
  }
  let (w, h) = image.dimensions();
  let rgba_bytes = if image.layout() == ChannelLayout::Rgba && image.sample_type() == SampleType::U8 { image.into_data() } else { image.to_rgba8() };
  let rgba = image::RgbaImage::from_raw(w, h, rgba_bytes)?;
  Some(if w.max(h) > max_side { image::DynamicImage::ImageRgba8(rgba).thumbnail(max_side, max_side).into_rgba8() } else { rgba })
}

/// Keep the original 16-bit sample precision while averaging each source rectangle.
/// Wide sums also cover reductions whose 16-bit samples would overflow a U32 sum.
fn thumbnail_u16(image: &Image, max_side: u32) -> Option<Image> {
  let (w, h) = image.dimensions();
  if w == 0 || h == 0 || max_side == 0 {
    return None;
  }
  let ratio = (f64::from(max_side) / f64::from(w)).min(f64::from(max_side) / f64::from(h));
  let nw = (f64::from(w) * ratio).round().max(1.0) as u32;
  let nh = (f64::from(h) * ratio).round().max(1.0) as u32;

  let layout = image.layout();
  let channels = layout.channels();
  let pixel_bytes = channels * 2;
  let row_bytes = (w as usize).checked_mul(pixel_bytes)?;
  let output_bytes = (nw as usize).checked_mul(nh as usize)?.checked_mul(pixel_bytes)?;
  let mut data = Vec::new();
  data.try_reserve_exact(output_bytes).ok()?;
  let rows = image.data().chunks_exact(row_bytes);
  let x_ratio = w as f32 / nw as f32;
  let y_ratio = h as f32 / nh as f32;

  // Use the same floating-point box boundaries as the earlier thumbnail path.
  let source_span = |index: u32, input: u32, ratio: f32| {
    let offset = index as f32 * ratio;
    let start = (offset.ceil() as u32).min(input - 1);
    let end = ((offset + ratio).ceil() as u32).clamp(start + 1, input);
    start as usize..end as usize
  };
  for y in 0..nh {
    let y_span = source_span(y, h, y_ratio);
    let band = rows.clone().skip(y_span.start).take(y_span.len());
    for x in 0..nw {
      let x_span = source_span(x, w, x_ratio);
      let bytes = x_span.start * pixel_bytes..x_span.end * pixel_bytes;
      let count = x_span.len() as u64 * y_span.len() as u64;
      let mut sums = [0_u64; 4];
      for row in band.clone() {
        for pixel in row.get(bytes.clone())?.chunks_exact(pixel_bytes) {
          for (sum, &sample) in sums.iter_mut().zip(pixel.as_chunks::<2>().0) {
            *sum += u64::from(u16::from_ne_bytes(sample));
          }
        }
      }
      for sum in sums.iter().take(channels) {
        let sample = ((sum + count / 2) / count) as u16;
        data.extend_from_slice(&sample.to_ne_bytes());
      }
    }
  }
  Image::from_raw(nw, nh, layout, SampleType::U16, data).ok()
}

fn to_color_image(rgba: image::RgbaImage) -> ColorImage {
  let size = [rgba.width() as usize, rgba.height() as usize];
  ColorImage::from_rgba_unmultiplied(size, rgba.as_raw())
}
