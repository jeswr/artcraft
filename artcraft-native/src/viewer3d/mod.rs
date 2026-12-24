//! Shows a 3D model that can be turned around, by mouse and by keyboard.
//!
//! The file is fetched and read off the UI thread, and so is each picture of it. While the model
//! moves the pictures are drawn quickly; the last one is drawn smoothly.

mod mesh;
mod raster;

use std::sync::Arc;
use std::sync::mpsc::{Receiver, TryRecvError, channel};

use egui::{Color32, ColorImage, EventFilter, FontId, Id, Key, Rect, Sense, TextureHandle, TextureOptions, Ui, pos2, vec2};
use tokio::runtime::Handle;
use tokio::task::JoinHandle;

use crate::backend::media_cache::MediaFiles;
use crate::backend::pod::shelf::ReadError;
use crate::theme;
use crate::ui::icons::{self, Icon};
use crate::ui::widgets;
use mesh::Model;
use raster::{Camera, draw};

/// Radians per point the mouse moves, and per press of an arrow key.
const TURN: f32 = 0.01;
const KEY_TURN: f32 = 0.2;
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
  drawing: Option<Receiver<(ColorImage, Shot)>>,
  fetching: JoinHandle<()>,
}

/// Going through many models doesn't fetch them all to the end.
impl Drop for ModelView {
  fn drop(&mut self) {
    self.fetching.abort();
  }
}

enum State {
  Loading(Receiver<Result<Model, ReadError>>),
  Ready(Arc<Model>),
  Failed(ReadError),
}

/// One picture to draw.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Shot {
  camera: Camera,
  size: [usize; 2],
  smooth: bool,
}

impl ModelView {
  pub fn new(ctx: &egui::Context, files: MediaFiles, url: &str) -> Self {
    let (tx, rx) = channel();
    let (ctx, address) = (ctx.clone(), url.to_owned());
    let rt = files.rt.clone();
    let fetching = rt.spawn(async move {
      let model = match files.model(&address).await {
        Ok((bytes, extension)) => tokio::task::spawn_blocking(move || mesh::read(&bytes, extension)).await.unwrap_or(Err(mesh::BROKEN)).map_err(|message| ReadError { message, retry: false }),
        Err(err) => Err(err),
      };
      let _ = tx.send(model);
      ctx.request_repaint();
    });
    Self { url: url.to_owned(), rt, state: State::Loading(rx), camera: Camera::default(), shown: None, drawing: None, fetching }
  }

  pub fn url(&self) -> &str {
    &self.url
  }

  /// Tells one finished picture from another, once the model stands still.
  #[cfg(test)]
  pub fn picture(&self) -> Option<String> {
    self.shown.as_ref().filter(|(_, shot)| shot.smooth && shot.camera == self.camera).map(|(_, shot)| format!("{:?}", shot.camera))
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
        child.label(egui::RichText::new(*message).size(14.0).color(theme::MUTED));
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
    let drawn = self.drawing.as_ref().map(|drawing| drawing.try_recv());
    if let Some(Err(TryRecvError::Disconnected)) = drawn {
      (self.drawing, self.state) = (None, State::Failed(ReadError { message: mesh::BROKEN, retry: false }));
    }
    if let Some(Ok((image, shot))) = drawn {
      self.drawing = None;
      let texture = match self.shown.take() {
        Some((mut texture, _)) => {
          texture.set(image, TextureOptions::LINEAR);
          texture
        },
        None => ctx.load_texture("model-view", image, TextureOptions::LINEAR),
      };
      self.shown = Some((texture, shot));
    }
  }

  fn stage(&mut self, ui: &mut Ui, rect: Rect, title: &str, model: &Arc<Model>) {
    let surface = ui.interact(rect, Id::new(("model-view", &self.url)), Sense::click_and_drag());
    self.steer(ui, &surface);
    surface.widget_info(|| egui::WidgetInfo::labeled(egui::WidgetType::Image, true, format!("{title}. 3D model: the arrow keys turn it, plus and minus zoom, 0 shows it as at first")));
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
    if self.drawing.is_none() && now != Some(smooth) {
      // Quickly while it moves, then smoothly once it stands still.
      self.draw(ui.ctx(), model, if now == Some(rough) { smooth } else { rough });
    }
    if let Some((texture, _)) = &self.shown {
      egui::Image::new(texture).paint_at(ui, rect);
    } else {
      icons::paint_spinner(ui, Rect::from_center_size(rect.center(), vec2(32.0, 32.0)), Color32::WHITE);
    }
    self.buttons(ui, rect);
  }

  fn draw(&mut self, ctx: &egui::Context, model: &Arc<Model>, shot: Shot) {
    let (tx, rx) = channel();
    let (ctx, model) = (ctx.clone(), model.clone());
    self.rt.spawn_blocking(move || {
      let _ = tx.send((draw(&model, shot.camera, shot.size[0], shot.size[1], shot.smooth), shot));
      ctx.request_repaint();
    });
    self.drawing = Some(rx);
  }

  fn steer(&mut self, ui: &Ui, surface: &egui::Response) {
    let shifted = ui.input(|i| i.modifiers.shift);
    let moved = surface.drag_delta();
    if surface.dragged_by(egui::PointerButton::Primary) && !shifted {
      self.turn(-moved.x * TURN, moved.y * TURN);
    } else if surface.dragged() {
      // Stays under the pointer, as far as the middle of the model goes.
      let per_point = self.camera.distance * raster::HALF_VIEW * 2.0 / surface.rect.width().min(surface.rect.height());
      let shift = &mut self.camera.shift;
      *shift = [shift[0] + moved.x * per_point, shift[1] - moved.y * per_point].map(|value| value.clamp(-1.5, 1.5));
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
    let presses = |key: Key| ui.input(|i| i.num_presses(key)) as f32;
    self.turn((presses(Key::ArrowRight) - presses(Key::ArrowLeft)) * KEY_TURN, (presses(Key::ArrowUp) - presses(Key::ArrowDown)) * KEY_TURN);
    self.zoom(ZOOM_STEP.powf(presses(Key::Plus) + presses(Key::Equals) - presses(Key::Minus)));
    if presses(Key::Num0) > 0.0 {
      self.camera = Camera::default();
    }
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
