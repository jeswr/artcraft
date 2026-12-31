//! "Pick from library" (`GalleryModal mode="select"`): the user's images, videos or audio in a
//! grid, choosing up to the free reference slots. With a Solid pod connected, what is in the pod
//! can be picked too.

use std::collections::HashSet;

use egui::{Align2, Color32, FontId, Id, Rect, Sense, Stroke, pos2, vec2};

use crate::backend::media_cache::{Lookup, MediaCache};
use crate::backend::pod::shelf::is_pod;
use crate::backend::wire::MediaFile;
use crate::feed::types::{FeedItem, MediaKind};
use crate::prompt_box::deck::cover_uv;
use crate::prompt_box::refs::{ImageSlot, RefKind, RefMedia};
use crate::theme;
use crate::ui::icons::{self, Icon};
use crate::ui::widgets;

const TILE_GAP: f32 = 8.0;
const COLUMNS: usize = 5;

pub struct LibraryPicker {
  pub kind: RefKind,
  pub slot: ImageSlot,
  /// Which page asked (the picked media goes back there).
  pub page: MediaKind,
  pub max: usize,
  pub items: Vec<MediaFile>,
  pub loading: bool,
  pub has_more: bool,
  pub next_page: u32,
  /// Already attached: shown but not selectable.
  pub attached: HashSet<String>,
  /// Kept whole, because the pod's list is read again when the pod changes.
  selected: Vec<Choice>,
  /// Showing the pod instead of ArtCraft's library.
  in_pod: bool,
}

/// What is known of the pod's library: the My pod page's items, of every kind.
#[derive(Clone, Copy)]
pub struct PodShelf<'a> {
  pub items: &'a [FeedItem],
  pub loading: bool,
  pub has_more: bool,
  pub error: Option<&'a str>,
}

#[derive(Debug)]
pub enum PickerAction {
  Close,
  Confirm(Vec<RefMedia>),
  LoadMore,
  /// The pod is shown from now on.
  ShowPod,
  LoadMorePod,
}

/// One thing to pick, from either place.
#[derive(Clone)]
struct Choice {
  token: String,
  thumbnail: Option<String>,
  full_url: String,
  duration_secs: Option<f32>,
}

impl LibraryPicker {
  pub fn new(kind: RefKind, slot: ImageSlot, page: MediaKind, max: usize, attached: HashSet<String>) -> Self {
    Self { kind, slot, page, max: max.max(1), items: Vec::new(), loading: false, has_more: true, next_page: 0, attached, selected: Vec::new(), in_pod: false }
  }

  /// The library's media class filter for this picker.
  pub fn media_class(&self) -> &'static str {
    match self.kind {
      RefKind::Image => "image",
      RefKind::Video => "video",
      RefKind::Audio => "audio",
    }
  }

  pub fn apply_page(&mut self, page: u32, files: Vec<MediaFile>, total_pages: u32) {
    self.loading = false;
    if page != self.next_page {
      return;
    }
    for f in files {
      if !self.items.iter().any(|i| i.token == f.token) {
        self.items.push(f);
      }
    }
    self.next_page = page + 1;
    self.has_more = self.next_page < total_pages;
  }

  pub fn show(&mut self, ctx: &egui::Context, cache: &mut MediaCache, pod: Option<PodShelf<'_>>) -> Vec<PickerAction> {
    let mut actions = Vec::new();
    let screen = ctx.content_rect();
    let width = (screen.width() - 80.0).min(960.0);
    let height = (screen.height() - 120.0).min(680.0);
    let noun = match self.kind {
      RefKind::Image => "images",
      RefKind::Video => "videos",
      RefKind::Audio => "audio",
    };
    // The pod can be disconnected meanwhile.
    self.in_pod &= pod.is_some();
    self.selected.retain(|choice| pod.is_some() || !is_pod(&choice.token));
    let in_pod = pod.filter(|_| self.in_pod);
    let choices = self.choices(in_pod);
    let (loading, has_more) = in_pod.map_or((self.loading, self.has_more), |pod| (pod.loading, pod.has_more && pod.error.is_none()));
    let close = widgets::modal(ctx, Id::new("library-picker"), width, |ui| {
      ui.horizontal(|ui| {
        ui.label(widgets::heading("Pick from library", 22.0));
        ui.add_space(8.0);
        widgets::hud(ui, noun, theme::MUTED);
        if pod.is_some() {
          ui.add_space(8.0);
          if widgets::ghost(ui, Icon::Library, Some("ArtCraft"), "Show my ArtCraft library", !self.in_pod).clicked() {
            self.in_pod = false;
          }
          if widgets::ghost(ui, Icon::Cloud, Some("My pod"), "Show what is in my pod", self.in_pod).clicked() && !std::mem::replace(&mut self.in_pod, true) {
            actions.push(PickerAction::ShowPod);
          }
        }
        ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
          if widgets::ghost(ui, Icon::X, None, "Close", false).clicked() {
            actions.push(PickerAction::Close);
          }
        });
      });
      ui.add_space(10.0);
      let grid_h = height - 120.0;
      egui::ScrollArea::vertical().max_height(grid_h).min_scrolled_height(grid_h).auto_shrink([false, false]).show_viewport(ui, |ui, viewport| {
        let w = ui.available_width();
        let tile = (w - TILE_GAP * (COLUMNS - 1) as f32) / COLUMNS as f32;
        let rows = choices.len().div_ceil(COLUMNS);
        let total = rows as f32 * (tile + TILE_GAP);
        let origin = ui.min_rect().min;
        ui.allocate_exact_size(vec2(w, total + 48.0), Sense::hover());
        let mut toggled = None;
        for (i, item) in choices.iter().enumerate() {
          let local = Rect::from_min_size(pos2((i % COLUMNS) as f32 * (tile + TILE_GAP), (i / COLUMNS) as f32 * (tile + TILE_GAP)), vec2(tile, tile));
          if !local.intersects(viewport.expand(tile)) {
            continue;
          }
          let rect = local.translate(origin.to_vec2());
          let attached = self.attached.contains(&item.token);
          let order = self.selected.iter().position(|choice| choice.token == item.token);
          if tile_ui(ui, rect, item, self.kind, attached, order, cache) {
            toggled = Some(item.clone());
          }
        }
        if let Some(choice) = toggled {
          self.toggle(choice);
        }
        if choices.is_empty() && !loading && !has_more {
          let text = in_pod.and_then(|pod| pod.error).map_or_else(|| format!("No {noun} in your {} yet", if in_pod.is_some() { "pod" } else { "library" }), str::to_owned);
          ui.painter().text(origin + vec2(w / 2.0, 80.0), Align2::CENTER_CENTER, text, FontId::new(14.0, egui::FontFamily::Proportional), theme::MUTED);
        }
        if loading {
          icons::paint_spinner(ui, Rect::from_center_size(origin + vec2(w / 2.0, total + 24.0), vec2(24.0, 24.0)), theme::MUTED);
        } else if has_more && viewport.max.y + 300.0 >= total {
          actions.push(if in_pod.is_some() { PickerAction::LoadMorePod } else { PickerAction::LoadMore });
        }
      });
      ui.add_space(12.0);
      ui.horizontal(|ui| {
        widgets::hud(ui, &format!("{}/{} selected", self.selected.len(), self.max), theme::MUTED);
        if let Some(pod) = in_pod {
          let error = pod.error.filter(|_| !choices.is_empty());
          ui.label(egui::RichText::new(error.unwrap_or("What you use is uploaded to ArtCraft.")).size(12.5).color(theme::MUTED));
        }
        ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
          let any = !self.selected.is_empty();
          if ui.add_enabled_ui(any, |ui| widgets::button(ui, None, "Use selected", widgets::Kind::Primary, 0.0, theme::CONTROL_H)).inner.clicked() {
            actions.push(PickerAction::Confirm(self.picks()));
          }
          if ui.add_enabled_ui(any, |ui| widgets::button(ui, None, "Deselect all", widgets::Kind::Secondary, 0.0, theme::CONTROL_H)).inner.clicked() {
            self.selected.clear();
          }
        });
      });
    });
    if close {
      actions.push(PickerAction::Close);
    }
    actions
  }

  fn toggle(&mut self, choice: Choice) {
    if let Some(i) = self.selected.iter().position(|other| other.token == choice.token) {
      self.selected.remove(i);
    } else if self.max == 1 {
      self.selected = vec![choice];
    } else if self.selected.len() < self.max {
      self.selected.push(choice);
    }
  }

  /// What can be picked in ArtCraft's library, or in `pod`.
  fn choices(&self, pod: Option<PodShelf<'_>>) -> Vec<Choice> {
    let Some(pod) = pod else {
      return self.items.iter().map(|f| Choice { token: f.token.clone(), thumbnail: f.thumbnail(256), full_url: f.media_links.cdn_url.clone(), duration_secs: f.maybe_duration_millis.map(|ms| ms as f32 / 1000.0) }).collect();
    };
    let wanted = match self.kind {
      RefKind::Image => MediaKind::Image,
      RefKind::Video => MediaKind::Video,
      RefKind::Audio => MediaKind::Audio,
    };
    let mut items: Vec<&FeedItem> = pod.items.iter().filter(|item| item.kind == wanted).collect();
    items.sort_by_key(|item| std::cmp::Reverse(item.created_at));
    items.into_iter().map(|item| Choice { token: item.token.clone(), thumbnail: item.thumbnail.clone(), full_url: item.full_url.clone(), duration_secs: item.duration_secs }).collect()
  }

  fn picks(&self) -> Vec<RefMedia> {
    self.selected.iter().map(|c| RefMedia::from_library(self.kind, c.token.clone(), c.thumbnail.clone(), Some(c.full_url.clone()), c.duration_secs.unwrap_or(0.0))).collect()
  }
}

/// One square tile; returns whether it was clicked (and is selectable).
fn tile_ui(ui: &mut egui::Ui, rect: Rect, item: &Choice, kind: RefKind, attached: bool, order: Option<usize>, cache: &mut MediaCache) -> bool {
  let resp = ui.interact(rect, Id::new(("picker-tile", &item.token)), if attached { Sense::hover() } else { Sense::click() });
  let p = ui.painter();
  p.rect_filled(rect, 0.0, theme::fade(theme::CONTROLS, 0.6));
  match item.thumbnail.as_ref().map(|u| cache.get(ui.ctx(), u)) {
    Some(Lookup::Ready(t)) => {
      let image = egui::Image::new(&t).uv(cover_uv(t.size_vec2()));
      let image = if attached { image.tint(Color32::from_gray(90)) } else { image };
      image.paint_at(ui, rect);
    },
    _ => {
      let icon = match kind {
        RefKind::Image => Icon::Image,
        RefKind::Video => Icon::Video,
        RefKind::Audio => Icon::Music,
      };
      icons::paint(ui.painter(), Rect::from_center_size(rect.center(), vec2(26.0, 26.0)), icon, theme::FAINT);
    },
  }
  if let Some(secs) = item.duration_secs.filter(|_| kind != RefKind::Image) {
    let strip = Rect::from_min_max(pos2(rect.left(), rect.bottom() - 18.0), rect.max);
    ui.painter().rect_filled(strip, 0.0, Color32::from_black_alpha(178));
    ui.painter().text(strip.center(), Align2::CENTER_CENTER, format!("{secs:.0}s"), FontId::new(11.0, theme::semibold()), Color32::WHITE);
  }
  let p = ui.painter();
  if attached {
    p.text(rect.center(), Align2::CENTER_CENTER, "Attached", FontId::new(11.0, theme::semibold()), theme::fade(Color32::WHITE, 0.7));
  } else if let Some(i) = order {
    p.rect_stroke(rect, 0.0, Stroke::new(2.0, theme::ACCENT_400), egui::StrokeKind::Inside);
    let chip = Rect::from_min_size(rect.min + vec2(8.0, 8.0), vec2(22.0, 22.0));
    p.rect_filled(chip, theme::RADIUS, theme::ACCENT_400);
    p.text(chip.center(), Align2::CENTER_CENTER, (i + 1).to_string(), FontId::new(11.0, theme::semibold()), Color32::WHITE);
  } else if resp.hovered() {
    p.rect_stroke(rect, 0.0, Stroke::new(2.0, theme::fade(theme::ACCENT_400, 0.6)), egui::StrokeKind::Inside);
  }
  !attached && resp.on_hover_cursor(egui::CursorIcon::PointingHand).clicked()
}

#[cfg(test)]
mod tests {
  use super::*;
  use egui_kittest::Harness;
  use egui_kittest::kittest::Queryable;

  fn item(name: &str, kind: MediaKind, created_at: i64) -> FeedItem {
    let token = format!("pod:https://pod.example/{name}");
    FeedItem { full_url: format!("{token}.png"), token, kind, title: None, thumbnail: None, created_at, created_subsec_millis: 0, model_id: None, prompt_token: None, batch_token: None, duration_secs: None, animated: None }
  }

  fn picker() -> LibraryPicker {
    let file = MediaFile { token: "m_1".into(), ..MediaFile::default() };
    LibraryPicker { items: vec![file], has_more: false, ..LibraryPicker::new(RefKind::Image, ImageSlot::Reference, MediaKind::Image, 3, HashSet::new()) }
  }

  #[test]
  fn both_places_can_be_picked_from_at_once() {
    let items = [item("old", MediaKind::Image, 1), item("film", MediaKind::Video, 2), item("new", MediaKind::Image, 3)];
    let shelf = PodShelf { items: &items, loading: false, has_more: false, error: None };
    let mut picker = picker();
    let shown: Vec<String> = picker.choices(Some(shelf)).into_iter().map(|choice| choice.token).collect();
    assert_eq!(shown, [items[2].token.clone(), items[0].token.clone()], "newest first, and no videos");
    let old = picker.choices(Some(shelf)).pop().unwrap();
    picker.toggle(old);
    let hosted = picker.choices(None).pop().unwrap();
    picker.toggle(hosted);
    let picked: Vec<Option<String>> = picker.picks().into_iter().map(|pick| pick.token).collect();
    assert_eq!(picked, [Some(items[0].token.clone()), Some("m_1".into())]);
  }

  #[test]
  fn the_pod_is_offered_only_when_there_is_one() {
    struct Shown {
      picker: LibraryPicker,
      cache: Option<MediaCache>,
      pod: bool,
      actions: Vec<PickerAction>,
      ready: bool,
    }
    let rt = tokio::runtime::Runtime::new().unwrap();
    let cache = MediaCache::new(rt.handle().clone(), reqwest::Client::new());
    let show = |ui: &mut egui::Ui, s: &mut Shown| {
      if !std::mem::replace(&mut s.ready, true) {
        return theme::apply(ui.ctx());
      }
      let pod = s.pod.then_some(PodShelf { items: &[], loading: false, has_more: true, error: None });
      if let Some(cache) = &mut s.cache {
        s.actions.extend(s.picker.show(ui.ctx(), cache, pod));
      }
    };
    let mut harness = Harness::builder().with_size(vec2(1000.0, 700.0)).build_ui_state(show, Shown { picker: picker(), cache: Some(cache), pod: false, actions: Vec::new(), ready: false });
    harness.run();
    assert!(harness.query_by_label("Show what is in my pod").is_none());
    harness.state_mut().pod = true;
    harness.run();
    harness.get_by_label("Show what is in my pod").click();
    harness.run();
    // The list is empty while it is read again; that must not lose what was picked from it.
    let picked = item("picked", MediaKind::Image, 1);
    let choice = Choice { token: picked.token, thumbnail: None, full_url: picked.full_url, duration_secs: None };
    harness.state_mut().picker.toggle(choice);
    harness.run();
    assert_eq!(harness.state().picker.picks().len(), 1);
    let actions = std::mem::take(&mut harness.state_mut().actions);
    assert!(matches!(actions.as_slice(), [PickerAction::ShowPod, PickerAction::LoadMorePod, ..]), "{actions:?}");
    // Disconnected while the picker is open.
    harness.state_mut().pod = false;
    harness.run();
    assert!(!harness.state().picker.in_pod);
    assert!(harness.state().picker.picks().is_empty(), "it can't be used without the pod");
  }
}
