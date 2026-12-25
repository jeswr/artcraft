//! Finds things in "My pod" by what they are called, what they were made from and when.

use std::collections::{HashMap, HashSet};

use chrono::TimeZone;
use egui::{Id, Key, Modifiers, Ui, vec2};

use crate::feed::grid::ModelNames;
use crate::feed::store::FeedStore;
use crate::feed::types::{FeedItem, MediaKind};
use crate::overlays::account::text_field;
use crate::theme;
use crate::ui::icons::Icon;
use crate::ui::toast::announce;
use crate::ui::widgets;

const FIELD: &str = "pod-search";
const FIELD_WIDTH: f32 = 280.0;
/// Leave room for the clear button even before the first letter is typed.
const CLEAR_SPACE: f32 = 44.0;
const HEIGHT: f32 = 48.0;
const KINDS: [(Option<MediaKind>, Icon, &str); 5] = [(None, Icon::LayoutGrid, "All"), (Some(MediaKind::Image), Icon::Image, "Images"), (Some(MediaKind::Video), Icon::Video, "Videos"), (Some(MediaKind::Audio), Icon::Music, "Audio"), (Some(MediaKind::Model), Icon::Box, "3D models")];

#[derive(Default)]
pub struct PodSearch {
  text: String,
  kind: Option<MediaKind>,
  found: HashSet<String>,
  /// What `found` was worked out from.
  known: Option<Known>,
}

#[derive(PartialEq)]
struct Known {
  text: String,
  kind: Option<MediaKind>,
  items: usize,
  generation: u64,
}

impl PodSearch {
  /// Whether anything is left out.
  pub fn active(&self) -> bool {
    self.kind.is_some() || !self.text.trim().is_empty()
  }

  /// The items to show; `None` for all.
  pub fn found(&self) -> Option<&HashSet<String>> {
    self.active().then_some(&self.found)
  }

  /// Tells one search from another.
  pub fn id(&self) -> Id {
    Id::new((self.text.trim(), self.kind))
  }

  pub fn clear(&mut self) {
    *self = Self::default();
  }

  /// The row above the items. `failed` when some of the pod couldn't be read; `generation` changes
  /// when the feed starts over.
  pub fn ui(&mut self, ui: &mut Ui, feed: &FeedStore, prompts: &HashMap<String, String>, names: &dyn ModelNames, failed: bool, generation: u64) {
    let frame = egui::Frame::NONE.inner_margin(egui::Margin::symmetric(16, 6));
    let stacked = ui.available_width() < 620.0;
    let height = if stacked { 2.0 * HEIGHT } else { HEIGHT };
    egui::Panel::top("pod-search-row").exact_size(height).resizable(false).show_separator_line(false).frame(frame).show(ui, |ui| {
      let wide = ui.available_width() > 940.0;
      let (mut field, mut kinds) = (ui.max_rect(), ui.max_rect());
      if stacked {
        field.max.y -= HEIGHT;
        kinds.min.y += HEIGHT;
      } else {
        field.max.x = field.min.x + FIELD_WIDTH + CLEAR_SPACE;
        kinds.min.x = field.right() + 8.0;
      }
      // Separate child UIs keep the filters' IDs when the clear button comes and goes.
      let row = |rect| egui::UiBuilder::new().max_rect(rect).layout(egui::Layout::left_to_right(egui::Align::Center));
      self.field(&mut ui.new_child(row(field)));
      ui.scope_builder(row(kinds), |ui| {
        ui.spacing_mut().item_spacing.x = 2.0;
        for (kind, icon, label) in KINDS {
          let chosen = self.kind == kind;
          let button = widgets::ghost(ui, icon, wide.then_some(label), label, chosen);
          button.widget_info(|| egui::WidgetInfo::selected(egui::WidgetType::RadioButton, true, chosen, label));
          if button.clicked() {
            self.kind = kind;
          }
        }
        self.look_through(&feed.items, prompts, names, generation);
        if self.active() {
          ui.add_space(8.0);
          let line = ui.add(egui::Label::new(egui::RichText::new(self.count(feed, failed)).size(12.5).color(theme::MUTED)).truncate());
          if !feed.loading {
            announce(&line);
          }
        }
      });
    });
  }

  fn field(&mut self, ui: &mut Ui) {
    let wanted = ui.memory(|memory| memory.top_modal_layer().is_none()) && ui.input_mut(|i| i.consume_key(Modifiers::COMMAND, Key::F));
    let field = ui.push_id(FIELD, |ui| {
      ui.set_max_width((ui.available_width() - CLEAR_SPACE).clamp(1.0, FIELD_WIDTH));
      text_field(ui, &mut self.text, false, "Search name, prompt, model, month")
    });
    let field = field.inner;
    field.widget_info(|| egui::WidgetInfo::labeled(egui::WidgetType::TextEdit, true, "Search my pod"));
    if wanted {
      field.request_focus();
    }
    if field.lost_focus() && ui.input(|i| i.key_pressed(Key::Escape)) {
      self.text.clear();
    }
    if !self.text.is_empty() && widgets::ghost(ui, Icon::X, None, "Clear search", false).clicked() {
      self.text.clear();
      field.request_focus();
    }
  }

  fn look_through(&mut self, items: &[FeedItem], prompts: &HashMap<String, String>, names: &dyn ModelNames, generation: u64) {
    let now = Known { text: self.text.trim().to_lowercase(), kind: self.kind, items: items.len(), generation };
    if self.known.as_ref() == Some(&now) {
      return;
    }
    let words: Vec<&str> = now.text.split_whitespace().collect();
    let wanted = |item: &&FeedItem| now.kind.is_none_or(|kind| item.kind == kind) && (words.is_empty() || matches(item, &words, prompts, names));
    self.found = items.iter().filter(wanted).map(|item| item.token.clone()).collect();
    self.known = Some(now);
  }

  fn count(&self, feed: &FeedStore, failed: bool) -> String {
    let found = match self.found.len() {
      0 => "Nothing found".to_owned(),
      1 => "1 item found".to_owned(),
      count => format!("{count} items found"),
    };
    if feed.loading {
      return if self.found.is_empty() { "Searching\u{2026}".to_owned() } else { format!("{found}, still searching\u{2026}") };
    }
    match (failed, feed.has_more) {
      (true, _) => format!("{found}, but part of your pod couldn't be read"),
      (false, true) => format!("{found} so far. Scroll down for older ones"),
      (false, false) => found,
    }
  }

  /// Fills the page when nothing fits. Returns whether to read the pod again.
  pub fn nothing(&mut self, ui: &mut Ui, failed: bool) -> bool {
    let mut again = false;
    let area = egui::Rect::from_center_size(ui.max_rect().center(), vec2(ui.max_rect().width().min(480.0), 120.0));
    let mut child = ui.new_child(egui::UiBuilder::new().max_rect(area).layout(egui::Layout::top_down(egui::Align::Center)));
    let text = match (self.text.trim(), self.kind) {
      ("", Some(kind)) => format!("There are no {} in your pod yet.", kind.plural()),
      (text, Some(kind)) => format!("None of the {} in your pod match \u{201c}{text}\u{201d}.", kind.plural()),
      (text, None) => format!("Nothing in your pod matches \u{201c}{text}\u{201d}."),
    };
    let text = if failed { "Nothing found, but part of your pod couldn't be read.".to_owned() } else { text };
    child.label(egui::RichText::new(text).size(15.0).color(theme::MUTED));
    child.add_space(14.0);
    if failed && widgets::button(&mut child, Some(Icon::RotateCw), "Read it again", widgets::Kind::Primary, 0.0, theme::CONTROL_H).clicked() {
      again = true;
    }
    if widgets::button(&mut child, None, "Show everything", widgets::Kind::Secondary, 0.0, theme::CONTROL_H).clicked() {
      self.clear();
    }
    again
  }
}

/// Whether every word is somewhere in what is known about the item.
fn matches(item: &FeedItem, words: &[&str], prompts: &HashMap<String, String>, names: &dyn ModelNames) -> bool {
  let mut about = item.title.clone().unwrap_or_default();
  let mut add = |text: &str| {
    about.push('\n');
    about.push_str(text);
  };
  if let Some(prompt) = item.prompt_token.as_ref().and_then(|token| prompts.get(token)) {
    add(prompt);
  }
  if let Some(model) = &item.model_id {
    add(&names.display_name(model));
  }
  if let Some(created) = chrono::Local.timestamp_opt(item.created_at, 0).single() {
    add(&created.format("%-d %B %Y").to_string());
  }
  let about = about.to_lowercase();
  words.iter().all(|word| about.contains(word))
}
