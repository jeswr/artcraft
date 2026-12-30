//! Shows a 3D model that can be turned around, by mouse and by keyboard.
//!
//! The file is fetched and read off the UI thread, and so is each picture of it. While the model
//! moves the pictures are drawn quickly; the last one is drawn smoothly.

mod mesh;
mod previews;
mod raster;

pub use mesh::OTHER_KIND;
pub(crate) use previews::Previews;

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, TryRecvError, channel};

use egui::{Color32, ColorImage, EventFilter, FontId, Id, Key, Rect, Sense, TextureHandle, TextureOptions, Ui, pos2, vec2};
use tokio::runtime::Handle;
use tokio::task::JoinHandle;

use crate::backend::media_cache::MediaFiles;
use crate::backend::pod::shelf::ReadError;
use crate::theme;
use crate::ui::icons::{self, Icon};
use crate::ui::toast::announce;
use crate::ui::widgets;
use mesh::Model;
use raster::{Camera, Halt, draw};

/// Radians per point the mouse moves, and per press of an arrow key.
const TURN: f32 = 0.01;
const KEY_TURN: f32 = 0.2;
/// Part of half the view that a press of Shift and an arrow key moves the model.
const KEY_SHIFT: f32 = 0.2;
const ZOOM_STEP: f32 = 1.2;
const DISTANCE: std::ops::RangeInclusive<f32> = 0.3..=12.0;
/// As steep as it can be looked at without turning over.
const STEEPEST: f32 = 1.55;
/// Most pixels of a picture: while the model moves, and once it stands still.
const MOVING_PIXELS: f32 = 400_000.0;
const MAX_PIXELS: f32 = 4_000_000.0;

pub struct ModelView {
  url: String,
  rt: Handle,
  state: State,
  camera: Camera,
  /// The picture on screen, and what it shows.
  shown: Option<(TextureHandle, Shot)>,
  drawing: Option<Drawing>,
  /// The last picture that was too much work.
  too_much: Option<Shot>,
  fetching: JoinHandle<()>,
  #[cfg(test)]
  pixels: Vec<Color32>,
  /// Ends the reading of the file.
  closed: Arc<AtomicBool>,
}

/// Going through many models doesn't fetch them all to the end.
impl Drop for ModelView {
  fn drop(&mut self) {
    self.fetching.abort();
    self.closed.store(true, Ordering::Relaxed);
  }
}

enum State {
  Loading(Receiver<Result<Model, ReadError>>),
  Ready(Arc<Model>),
  Failed(ReadError),
}

/// A picture on its way. It is given up when nobody waits for it any more.
struct Drawing {
  shot: Shot,
  picture: Receiver<Result<ColorImage, Halt>>,
  stop: Arc<AtomicBool>,
}

impl Drop for Drawing {
  fn drop(&mut self) {
    self.stop.store(true, Ordering::Relaxed);
  }
}

/// One picture to draw.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Shot {
  camera: Camera,
  size: [usize; 2],
  smooth: bool,
}

/// Both the viewer and its small pictures use the same reader. Keep its permit in the
/// blocking job until even a cancelled read has finished. Only the result leaves that job.
async fn load<T: Send + 'static>(files: MediaFiles, address: String, stop: Arc<AtomicBool>, finish: impl FnOnce(Model, &AtomicBool) -> Result<T, &'static str> + Send + 'static) -> Result<T, ReadError> {
  let failed = |message| ReadError { message, retry: false };
  let turn = files.reading.clone().acquire_owned().await.map_err(|_| failed(mesh::BROKEN))?;
  let (bytes, extension) = files.model(&address).await?;
  let read = move || {
    let _turn = turn;
    if stop.load(Ordering::Relaxed) {
      return Err(mesh::BROKEN);
    }
    let model = mesh::read(&bytes, extension, &stop)?;
    drop(bytes);
    if stop.load(Ordering::Relaxed) {
      return Err(mesh::BROKEN);
    }
    finish(model, &stop)
  };
  tokio::task::spawn_blocking(read).await.unwrap_or(Err(mesh::BROKEN)).map_err(failed)
}

impl ModelView {
  pub fn new(ctx: &egui::Context, files: MediaFiles, url: &str) -> Self {
    let (tx, rx) = channel();
    let (ctx, address) = (ctx.clone(), url.to_owned());
    let rt = files.rt.clone();
    let closed = Arc::new(AtomicBool::new(false));
    let stop = closed.clone();
    let fetching = rt.spawn(async move {
      let model = load(files, address, stop, |model, _| Ok(model)).await;
      let _ = tx.send(model);
      ctx.request_repaint();
    });
    Self {
      url: url.to_owned(),
      rt,
      state: State::Loading(rx),
      camera: Camera::default(),
      shown: None,
      drawing: None,
      too_much: None,
      fetching,
      closed,
      #[cfg(test)]
      pixels: Vec::new(),
    }
  }

  pub fn url(&self) -> &str {
    &self.url
  }

  /// The finished picture, once the model stands still.
  #[cfg(test)]
  pub fn picture(&self) -> Option<Vec<Color32>> {
    self.shown.as_ref().filter(|(_, shot)| shot.smooth && shot.camera == self.camera).map(|_| self.pixels.clone())
  }

  /// `title` is what the model is called; `poster` a picture to show until the model is there.
  /// Returns whether to try again to open it.
  pub fn ui(&mut self, ui: &mut Ui, rect: Rect, title: &str, poster: Option<&TextureHandle>) -> bool {
    self.poll(ui.ctx());
    ui.painter().rect_filled(rect, 0.0, Color32::BLACK);
    match &self.state {
      State::Ready(model) => {
        let model = model.clone();
        self.stage(ui, rect, title, &model);
        false
      },
      State::Loading(_) => {
        still(ui, rect, poster, Color32::from_gray(150));
        icons::paint_spinner(ui, Rect::from_center_size(rect.center(), vec2(32.0, 32.0)), Color32::WHITE);
        ui.interact(rect, Id::new(("model-loading", &self.url)), Sense::hover()).widget_info(|| egui::WidgetInfo::labeled(egui::WidgetType::ProgressIndicator, true, "Opening the 3D model"));
        false
      },
      State::Failed(ReadError { message, retry }) => {
        still(ui, rect, poster, Color32::WHITE);
        if poster.is_none() {
          icons::paint(ui.painter(), Rect::from_center_size(rect.center() - vec2(0.0, 40.0), vec2(72.0, 72.0)), Icon::Box, theme::FAINT);
        }
        let area = Rect::from_min_max(pos2(rect.left() + 56.0, rect.bottom() - 110.0), pos2(rect.right() - 56.0, rect.bottom() - 16.0));
        let mut child = ui.new_child(egui::UiBuilder::new().max_rect(area).layout(egui::Layout::top_down(egui::Align::Center)));
        announce(&child.label(egui::RichText::new(*message).size(14.0).color(theme::MUTED)));
        child.add_space(8.0);
        *retry && widgets::button(&mut child, Some(Icon::RotateCw), "Try again", widgets::Kind::Secondary, 0.0, theme::CONTROL_H).clicked()
      },
    }
  }

  fn poll(&mut self, ctx: &egui::Context) {
    if let State::Loading(rx) = &self.state {
      if let Ok(result) = rx.try_recv() {
        self.state = match result {
          Ok(model) => State::Ready(Arc::new(model)),
          Err(err) => State::Failed(err),
        };
      }
    }
    let Some((shot, drawn)) = self.drawing.as_ref().map(|drawing| (drawing.shot, drawing.picture.try_recv())) else {
      return;
    };
    if matches!(drawn, Err(TryRecvError::Empty)) {
      return;
    }
    self.drawing = None;
    match drawn {
      Ok(Ok(image)) => {
        #[cfg(test)]
        (self.pixels = image.pixels.clone());
        let texture = match self.shown.take() {
          Some((mut texture, _)) => {
            texture.set(image, TextureOptions::LINEAR);
            texture
          },
          None => ctx.load_texture("model-view", image, TextureOptions::LINEAR),
        };
        self.shown = Some((texture, shot));
      },
      Ok(Err(Halt::Stopped)) => {},
      Ok(Err(Halt::TooMuch)) if self.shown.is_none() => self.state = State::Failed(ReadError { message: mesh::TOO_DETAILED, retry: false }),
      Ok(Err(Halt::TooMuch)) => self.too_much = Some(shot),
      Err(_) => self.state = State::Failed(ReadError { message: mesh::BROKEN, retry: false }),
    }
  }

  fn stage(&mut self, ui: &mut Ui, rect: Rect, title: &str, model: &Arc<Model>) {
    let surface = ui.interact(rect, Id::new(("model-view", &self.url)), Sense::click_and_drag());
    self.steer(ui, &surface);
    surface.widget_info(|| {
      let kind = if model.points.is_empty() { "3D model" } else { "3D point cloud" };
      egui::WidgetInfo::labeled(egui::WidgetType::Image, true, format!("{title}. {kind}. Arrow keys turn it, Shift and arrows move it, plus and minus zoom, 0 resets the view."))
    });
    let picture = surface.on_hover_cursor(egui::CursorIcon::Grab);
    if picture.dragged() {
      ui.ctx().set_cursor_icon(egui::CursorIcon::Grabbing);
    }

    let scale = ui.ctx().pixels_per_point();
    let size = |most: f32| {
      let shrink = (most / (rect.width() * rect.height() * scale * scale).max(1.0)).sqrt().min(1.0) * scale;
      [rect.width(), rect.height()].map(|side| ((side * shrink) as usize).max(1))
    };
    let rough = Shot { camera: self.camera, size: size(MOVING_PIXELS), smooth: false };
    let smooth = Shot { size: size(MAX_PIXELS), smooth: true, ..rough };
    let now = self.shown.as_ref().map(|(_, shot)| *shot);
    if self.drawing.as_ref().is_some_and(|drawing| drawing.shot.smooth && drawing.shot != smooth) {
      self.drawing = None;
    }
    // Quickly while it moves, then smoothly once it stands still.
    let next = if now == Some(rough) { smooth } else { rough };
    if self.drawing.is_none() && now != Some(smooth) && self.too_much != Some(next) {
      self.draw(ui.ctx(), model, next);
    }
    if let Some((texture, _)) = &self.shown {
      egui::Image::new(texture).paint_at(ui, rect);
    } else {
      icons::paint_spinner(ui, Rect::from_center_size(rect.center(), vec2(32.0, 32.0)), Color32::WHITE);
    }
    let too_much = match self.too_much {
      Some(shot) if shot == rough => Some("Showing the last view. It's too detailed to show from here. Try zooming out."),
      Some(shot) if shot == smooth => Some("Too detailed to smooth this view."),
      _ => None,
    };
    let missing = model.incomplete.then_some("Some colours or textures are missing.");
    // Made also without lines: what comes after it would lose the keyboard focus when they change.
    let area = rect.shrink(8.0);
    let mut child = ui.new_child(egui::UiBuilder::new().max_rect(area).layout(egui::Layout::top_down(egui::Align::Min)));
    child.spacing_mut().item_spacing.y = 2.0;
    for text in [missing, too_much].into_iter().flatten() {
      egui::Frame::new().corner_radius(theme::RADIUS).fill(theme::fade(theme::PANEL, 0.92)).inner_margin(egui::Margin::symmetric(7, 4)).show(&mut child, |ui| {
        announce(&ui.add(egui::Label::new(egui::RichText::new(text).size(12.0).color(theme::INK)).wrap()));
      });
    }
    self.buttons(ui, rect);
  }

  fn draw(&mut self, ctx: &egui::Context, model: &Arc<Model>, shot: Shot) {
    let (tx, rx) = channel();
    let (ctx, model) = (ctx.clone(), model.clone());
    let stop = Arc::new(AtomicBool::new(false));
    let stopped = stop.clone();
    self.rt.spawn_blocking(move || {
      let _ = tx.send(draw(&model, shot.camera, shot.size[0], shot.size[1], shot.smooth, &stopped));
      ctx.request_repaint();
    });
    self.drawing = Some(Drawing { shot, picture: rx, stop });
  }

  fn steer(&mut self, ui: &Ui, surface: &egui::Response) {
    let shifted = ui.input(|i| i.modifiers.shift);
    let moved = surface.drag_delta();
    if surface.dragged_by(egui::PointerButton::Primary) && !shifted {
      self.turn(-moved.x * TURN, moved.y * TURN);
    } else if surface.dragged() {
      // Stays under the pointer, as far as the middle of the model goes.
      let per_point = self.camera.distance * raster::HALF_VIEW * 2.0 / surface.rect.width().min(surface.rect.height());
      self.shift(moved.x * per_point, -moved.y * per_point);
    }
    if surface.double_clicked() {
      self.camera = Camera::default();
    }
    if surface.clicked() || surface.drag_started() {
      surface.request_focus();
    }
    if ui.rect_contains_pointer(surface.rect) {
      let (scrolled, pinched) = ui.input(|i| (i.smooth_scroll_delta().y, i.zoom_delta()));
      self.zoom((scrolled * 0.004).exp() * pinched);
    }
    if !surface.has_focus() {
      return;
    }
    // The arrows would move on to the next control or item.
    ui.memory_mut(|memory| memory.set_focus_lock_filter(surface.id, EventFilter { horizontal_arrows: true, vertical_arrows: true, ..Default::default() }));
    // With Ctrl or Cmd these are the whole app's.
    if ui.input(|i| i.modifiers.command) {
      return;
    }
    let presses = |key: Key| ui.input(|i| i.num_presses(key)) as f32;
    let (right, up) = (presses(Key::ArrowRight) - presses(Key::ArrowLeft), presses(Key::ArrowUp) - presses(Key::ArrowDown));
    if shifted {
      let step = self.camera.distance * raster::HALF_VIEW * KEY_SHIFT;
      self.shift(right * step, up * step);
    } else {
      self.turn(right * KEY_TURN, up * KEY_TURN);
    }
    self.zoom(ZOOM_STEP.powf(presses(Key::Plus) + presses(Key::Equals) - presses(Key::Minus)));
    if presses(Key::Num0) > 0.0 {
      self.camera = Camera::default();
    }
  }

  /// Moves the model to the right and up.
  fn shift(&mut self, right: f32, up: f32) {
    let [x, y] = self.camera.shift;
    self.camera.shift = [x + right, y + up].map(|value| value.clamp(-1.5, 1.5));
  }

  fn turn(&mut self, around: f32, over: f32) {
    self.camera.yaw = (self.camera.yaw + around).rem_euclid(std::f32::consts::TAU);
    self.camera.pitch = (self.camera.pitch + over).clamp(-STEEPEST, STEEPEST);
  }

  /// Nearer by this factor.
  fn zoom(&mut self, factor: f32) {
    self.camera.distance = (self.camera.distance / factor).clamp(*DISTANCE.start(), *DISTANCE.end());
  }

  fn buttons(&mut self, ui: &mut Ui, rect: Rect) {
    let bar = Rect::from_center_size(pos2(rect.center().x, rect.bottom() - 30.0), vec2(28.0 * 3.0 + 8.0, 36.0));
    ui.painter().rect_filled(bar, theme::RADIUS, Color32::from_black_alpha(153));
    let mut child = ui.new_child(egui::UiBuilder::new().max_rect(bar.shrink(4.0)).layout(egui::Layout::left_to_right(egui::Align::Center)));
    child.spacing_mut().item_spacing.x = 0.0;
    if widgets::overlay_icon(&mut child, Icon::Minus, "Zoom out").clicked() {
      self.zoom(1.0 / ZOOM_STEP);
    }
    if widgets::overlay_icon(&mut child, Icon::Plus, "Zoom in").clicked() {
      self.zoom(ZOOM_STEP);
    }
    if widgets::overlay_icon(&mut child, Icon::RotateCw, "Back to the first view").clicked() {
      self.camera = Camera::default();
    }
    if self.camera == Camera::default() {
      let hint = ui.painter().layout_no_wrap("Drag to turn, scroll to zoom".to_owned(), FontId::new(12.0, egui::FontFamily::Proportional), theme::INK);
      let place = Rect::from_center_size(bar.center_top() - vec2(0.0, 20.0), hint.size() + vec2(16.0, 8.0));
      ui.painter().rect_filled(place, theme::RADIUS, Color32::from_black_alpha(190));
      ui.painter().galley(place.min + vec2(8.0, 4.0), hint, theme::INK);
    }
  }
}

fn still(ui: &mut Ui, rect: Rect, poster: Option<&TextureHandle>, tint: Color32) {
  if let Some(poster) = poster {
    let fit = crate::overlays::lightbox::fit_inside(poster.size_vec2(), rect.shrink(8.0).size());
    egui::Image::new(poster).tint(tint).paint_at(ui, Rect::from_center_size(rect.center(), fit));
  }
}

#[cfg(test)]
mod tests {
  use std::time::Duration;

  use egui_kittest::Harness;
  use egui_kittest::kittest::Queryable;

  use super::*;

  #[test]
  fn a_narrow_view_shows_the_whole_missing_texture_notice() {
    let rt = tokio::runtime::Runtime::new().unwrap();
    let mut model = layers(rt.handle().clone(), 1);
    let State::Ready(loaded) = &mut model.state else {
      panic!("expected a loaded model")
    };
    Arc::get_mut(loaded).unwrap().incomplete = true;
    let stage = Rect::from_min_size(pos2(10.0, 10.0), vec2(220.0, 200.0));
    let mut view = Harness::builder().with_size(vec2(240.0, 220.0)).build_ui_state(
      |ui, view: &mut ModelView| {
        view.ui(ui, stage, "Clay", None);
      },
      model,
    );
    view.run_steps(2);
    let notice = view.get_by_label_contains("missing");
    assert!(stage.contains_rect(notice.rect()));
    assert!(notice.rect().bottom() < view.get_by_label("Zoom in").rect().top());
    let label = view
      .output()
      .shapes
      .iter()
      .find_map(|shape| match &shape.shape {
        egui::Shape::Text(text) if text.galley.text().contains("missing") => Some(text),
        _ => None,
      })
      .unwrap();
    assert!(!label.galley.elided && stage.contains_rect(label.visual_bounding_rect()));
  }

  /// One close look at a dense place used to take the model away for good.
  #[test]
  fn a_place_that_is_too_detailed_keeps_the_view_there_was() {
    let rt = tokio::runtime::Runtime::new().unwrap();
    let mut view = Harness::builder().with_size(vec2(300.0, 300.0)).build_ui_state(
      |ui, view: &mut ModelView| {
        view.ui(ui, Rect::from_min_size(pos2(0.0, 0.0), vec2(300.0, 300.0)), "Layers", None);
      },
      layers(rt.handle().clone(), 1200),
    );
    view.run_steps(2);
    view.get_by_label("Zoom in").focus();
    let mut until = |distance: f32, done: fn(&Harness<ModelView>) -> bool| {
      view.state_mut().camera.distance = distance;
      let waiting = std::time::Instant::now();
      while !done(&view) {
        assert!(waiting.elapsed() < Duration::from_secs(60));
        std::thread::sleep(Duration::from_millis(5));
        view.step();
      }
    };
    until(12.0, |view| view.state().picture().is_some());
    until(0.5, |view| view.query_by_label_contains("too detailed to show from here").is_some() && view.get_by_label("Zoom in").is_focused());
    until(12.0, |view| view.state().picture().is_some() && view.query_by_label_contains("too detailed").is_none());
  }

  fn layers(rt: Handle, count: usize) -> ModelView {
    let obj = String::from("v -1 -1 0\nv 1 -1 0\nv 0 1 0\n") + &"f 1 2 3\n".repeat(count);
    let closed = Arc::new(AtomicBool::new(false));
    let model = mesh::read(obj.as_bytes(), "obj", &closed).unwrap();
    let camera = Camera { yaw: 0.0, pitch: 0.0, distance: 12.0, ..Camera::default() };
    let fetching = rt.spawn(async {});
    ModelView { url: String::new(), rt, state: State::Ready(Arc::new(model)), camera, shown: None, drawing: None, too_much: None, fetching, pixels: Vec::new(), closed }
  }
}
