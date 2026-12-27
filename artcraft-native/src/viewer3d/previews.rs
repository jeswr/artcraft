//! One visible card at a time, with no backlog of model downloads when the page scrolls.

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, TryRecvError, channel};
use std::time::Instant;

use egui::{ColorImage, Context, TextureHandle, TextureOptions};
use tokio::task::JoinHandle;

use super::{Camera, Model, draw, load, mesh};
use crate::backend::media_cache::MediaFiles;
use crate::backend::pod::shelf::{RETRY_AFTER, ReadError};

/// At most 16 MiB of RGBA pictures. Undrawable files count towards the same limit.
const SIDE: usize = 256;
const CAPACITY: usize = 64;

#[derive(Default)]
pub(crate) struct Previews {
  entries: HashMap<String, Entry>,
  job: Option<Job>,
  /// The first visible card that still needs a picture.
  next: Option<String>,
  epoch: u64,
  frame: u64,
}

struct Entry {
  texture: Option<TextureHandle>,
  retry_at: Option<Instant>,
  last_used: u64,
}

struct Job {
  address: String,
  visible: bool,
  result: Receiver<Result<ColorImage, ReadError>>,
  task: JoinHandle<()>,
  stop: Arc<AtomicBool>,
}

impl Drop for Job {
  fn drop(&mut self) {
    self.stop.store(true, Ordering::Relaxed);
    self.task.abort();
  }
}

impl Previews {
  pub fn epoch(&self) -> u64 {
    self.epoch
  }

  /// Called before painting. Dropping a job also drops its receiver, so a late picture can
  /// never be mistaken for a new request at the same address.
  pub fn poll(&mut self, ctx: &Context, epoch: u64, frame: u64) {
    if epoch != self.epoch {
      *self = Self { epoch, ..Default::default() };
    }
    self.frame = frame;
    let Some(job) = &mut self.job else {
      return;
    };
    job.visible = false;
    let (texture, retry_at) = match job.result.try_recv() {
      Err(TryRecvError::Empty) => return,
      Ok(Ok(image)) => (Some(ctx.load_texture("model-preview", image, TextureOptions::LINEAR)), None),
      Ok(Err(err)) if err.retry => {
        ctx.request_repaint_after(RETRY_AFTER);
        (None, Some(Instant::now() + RETRY_AFTER))
      },
      _ => (None, None),
    };
    self.entries.insert(job.address.clone(), Entry { texture, retry_at, last_used: frame });
    self.job = None;
  }

  pub fn get(&mut self, address: &str) -> Option<TextureHandle> {
    if let Some(entry) = self.entries.get_mut(address) {
      if entry.retry_at.is_none_or(|at| at > Instant::now()) {
        entry.last_used = self.frame;
        return entry.texture.clone();
      }
      self.entries.remove(address);
    }
    if let Some(job) = self.job.as_mut().filter(|job| job.address == address) {
      job.visible = true;
    } else if self.next.is_none() {
      self.next = Some(address.to_owned());
    }
    None
  }

  /// Only start work once the visible cards are known. The open viewer has priority.
  pub fn finish_frame(&mut self, ctx: &Context, files: Option<MediaFiles>) {
    let next = self.next.take();
    if self.job.as_ref().is_some_and(|job| !job.visible || files.is_none()) {
      self.job = None;
    }
    let (Some(address), Some(files)) = (next, files) else {
      return;
    };
    if self.job.is_some() || !self.make_room() {
      return;
    }
    let (send, result) = channel();
    let (ctx, url) = (ctx.clone(), address.clone());
    let stop = Arc::new(AtomicBool::new(false));
    let stopped = stop.clone();
    let task = files.rt.clone().spawn(async move {
      let picture = load(files, url, stopped, picture).await;
      let _ = send.send(picture);
      ctx.request_repaint();
    });
    self.job = Some(Job { address, visible: true, result, task, stop });
  }

  fn make_room(&mut self) -> bool {
    if self.entries.len() < CAPACITY {
      return true;
    }
    let oldest = self.entries.iter().min_by_key(|(_, entry)| entry.last_used);
    let Some((address, _)) = oldest.filter(|(_, entry)| entry.last_used < self.frame) else {
      // Even a very tall screen must not evict and re-fetch the same pictures every frame.
      return false;
    };
    self.entries.remove(&address.clone());
    true
  }
}

fn picture(model: Model, stop: &AtomicBool) -> Result<ColorImage, &'static str> {
  let image = draw(&model, Camera::default(), SIDE, SIDE, false, stop).map_err(|_| mesh::TOO_DETAILED)?;
  if image.pixels.iter().any(|pixel| pixel.a() > 0) {
    Ok(image)
  } else {
    Err(mesh::BROKEN)
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::backend::media_cache::MediaCache;

  #[test]
  fn a_blank_or_unaffordable_picture_leaves_the_card_plain() {
    let go = AtomicBool::new(false);
    let blank = mesh::read(b"v 0 0 0\nv 1 0 0\nv 2 0 0\nf 1 2 3\n", "obj", &go).unwrap();
    assert!(picture(blank, &go).is_err());
    let obj = "v -1 -1 0\nv 1 -1 0\nv 0 1 0\n".to_owned() + &"f 1 2 3\n".repeat(6000);
    let layers = mesh::read(obj.as_bytes(), "obj", &go).unwrap();
    assert_eq!(picture(layers, &go).unwrap_err(), mesh::TOO_DETAILED);
  }

  #[test]
  fn a_visible_card_keeps_its_place_and_a_bad_model_is_not_read_every_frame() {
    let ctx = Context::default();
    let mut previews = Previews::default();
    for i in 0..CAPACITY {
      previews.entries.insert(i.to_string(), Entry { texture: None, retry_at: None, last_used: i as u64 });
    }
    previews.poll(&ctx, 0, CAPACITY as u64);
    previews.get("0");
    assert!(previews.next.is_none(), "the failure is remembered");
    assert!(previews.make_room());
    assert!(previews.entries.contains_key("0") && !previews.entries.contains_key("1"));
    previews.poll(&ctx, 1, CAPACITY as u64 + 1);
    assert!(previews.entries.is_empty(), "a new connection starts fresh");
  }

  #[test]
  fn a_picture_ready_from_the_last_pod_is_discarded_before_upload() {
    let runtime = tokio::runtime::Runtime::new().unwrap();
    let (send, result) = channel();
    let stop = Arc::new(AtomicBool::new(false));
    let job = Job { address: "model".into(), visible: true, result, task: runtime.spawn(std::future::pending()), stop: stop.clone() };
    let mut previews = Previews { epoch: 1, job: Some(job), ..Default::default() };
    send.send(Ok(ColorImage::new([1, 1], vec![egui::Color32::WHITE]))).unwrap();
    previews.poll(&Context::default(), 2, 1);
    assert!(stop.load(Ordering::Relaxed));
    assert!(previews.get("model").is_none());
    assert_eq!(previews.next.as_deref(), Some("model"), "the new pod needs its own read");
  }

  #[test]
  fn a_screen_full_of_pictures_does_not_cause_an_eviction_loop() {
    let mut previews = Previews::default();
    let ctx = Context::default();
    previews.poll(&ctx, 0, 1);
    for i in 0..CAPACITY {
      previews.entries.insert(i.to_string(), Entry { texture: None, retry_at: None, last_used: 1 });
    }
    assert!(!previews.make_room());
    previews.poll(&ctx, 0, 2);
    for i in 1..CAPACITY {
      previews.get(&i.to_string());
    }
    assert!(previews.make_room());
    assert!(!previews.entries.contains_key("0"), "only the card that left the screen can go");
  }

  #[test]
  fn scrolling_away_stops_even_a_job_waiting_for_the_reader() {
    let runtime = tokio::runtime::Runtime::new().unwrap();
    let cache = MediaCache::new(runtime.handle().clone(), reqwest::Client::new());
    let _busy = cache.files().reading.try_acquire_owned().unwrap();
    let ctx = Context::default();
    let mut previews = Previews::default();
    previews.poll(&ctx, 1, 1);
    previews.get("first");
    previews.get("second");
    previews.finish_frame(&ctx, Some(cache.files()));
    let first = previews.job.as_ref().unwrap().stop.clone();
    previews.poll(&ctx, 1, 2);
    previews.get("second");
    previews.finish_frame(&ctx, Some(cache.files()));
    assert!(first.load(Ordering::Relaxed));
    let second = previews.job.as_ref().unwrap().stop.clone();
    previews.poll(&ctx, 1, 3);
    previews.get("second");
    previews.finish_frame(&ctx, None);
    assert!(second.load(Ordering::Relaxed), "the open viewer gets the reader");
  }
}
