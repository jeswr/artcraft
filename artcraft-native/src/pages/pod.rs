//! "My pod": what the person's own pod holds, whichever app saved it there.

use egui::{Rect, Ui, vec2};

use crate::backend::pod::{Activity, Connected, PodView, Trouble};
use crate::feed::store::FeedStore;
use crate::overlays::pod::{PodAction, pod_bar, pod_section};
use crate::pages::common::{AppRequest, Env, FeedKey};
use crate::pages::other;
use crate::pages::pod_search::PodSearch;
use crate::theme;
use crate::ui::widgets;

#[derive(Default)]
pub struct PodPage {
  pub feed: FeedStore,
  /// Why the last read stopped.
  pub error: Option<String>,
  /// Counts the times the page started over; results of an earlier time are dropped.
  pub generation: u64,
  /// The pod, and how many items this app had saved there, when the page started over.
  pub shows: Option<(String, usize)>,
  /// Whether the pod could be read when last looked at.
  pub readable: bool,
  search: PodSearch,
}

impl PodPage {
  /// Starts over, for another pod or because there is more in this one.
  pub fn reset(&mut self, shows: Option<(String, usize)>) {
    self.feed.reset();
    if self.address() != shows.as_ref().map(|(address, _)| address) {
      self.search.clear();
    }
    self.error = None;
    self.generation += 1;
    self.shows = shows;
  }

  fn address(&self) -> Option<&String> {
    self.shows.as_ref().map(|(address, _)| address)
  }

  /// The items on the page, newest first.
  pub fn ordered_tokens(&self) -> Vec<String> {
    let mut tokens = self.feed.ordered_tokens();
    if let Some(found) = self.search.found() {
      tokens.retain(|token| found.contains(token));
    }
    tokens
  }

  /// `address` is what the person is typing to connect a pod.
  pub fn ui(&mut self, ui: &mut Ui, env: &mut Env<'_>, view: &PodView, address: &mut String) {
    let Some(connected) = &view.connected else {
      self.connect(ui, env, view, address);
      return;
    };
    if let Some(action) = pod_bar(ui, view) {
      env.requests.push(AppRequest::Pod(action));
    }
    env.toasts.below(ui.available_rect_before_wrap().top());
    egui::CentralPanel::default().frame(egui::Frame::NONE).show(ui, |ui| self.shelf(ui, env, connected));
  }

  /// Where a person first hears of pods, so it says what one is for and lets them start.
  fn connect(&mut self, ui: &mut Ui, env: &mut Env<'_>, view: &PodView, address: &mut String) {
    let area = ui.max_rect();
    if !env.signed_in {
      other::placeholder(ui, area, "My pod", "Sign in to ArtCraft to keep your own copy of what you make in a Solid pod.", None);
      return;
    }
    let section = Rect::from_center_size(area.center(), vec2((area.width() - 64.0).min(620.0), 300.0));
    ui.painter().rect(section, 0.0, theme::fade(theme::INK, 0.02), egui::Stroke::new(1.0, theme::LINE_STRONG), egui::StrokeKind::Inside);
    widgets::corner_marks(ui.painter(), section);
    let mut child = ui.new_child(egui::UiBuilder::new().max_rect(section.shrink2(vec2(40.0, 36.0))));
    child.label(widgets::heading("My pod", 44.0));
    child.add_space(10.0);
    if let Some(action) = pod_section(&mut child, view, address) {
      env.requests.push(AppRequest::Pod(action));
    }
  }

  fn shelf(&mut self, ui: &mut Ui, env: &mut Env<'_>, connected: &Connected) {
    let area = ui.max_rect();
    if !self.feed.has_content() {
      if let Some(error) = &self.error {
        // When the pod is out of reach, the bar has the button that helps, and the page is read again after that.
        let button = (!connected.trouble.is_some_and(Trouble::hides_the_pod)).then_some(other::PlaceholderButton::Retry);
        if other::placeholder(ui, area, "My pod", error, button) {
          self.reset(self.shows.clone());
        }
        return;
      }
      if self.feed.library_started() && !self.feed.loading && !self.feed.has_more {
        let busy = matches!(connected.activity, Activity::Copying { .. } | Activity::Opening);
        let (text, button) = match (busy, connected.whole_library) {
          (true, _) => ("Your first items are on their way. They show up here as they arrive.", None),
          (false, false) => ("Nothing here yet. What you make from now on is copied here.", Some(other::PlaceholderButton::CopyOlder)),
          (false, true) => ("Nothing here yet. What you make is copied here.", None),
        };
        if other::placeholder(ui, area, "My pod", text, button) {
          env.requests.push(AppRequest::Pod(PodAction::CopyWholeLibrary));
        }
        return;
      }
      // Also when a whole month held nothing this app can show.
      env.requests.push(AppRequest::LoadMoreLibrary(FeedKey::Pod));
    }
    if self.feed.has_content() {
      self.search.ui(ui, &self.feed, env.prompts, env.catalog, self.error.is_some(), self.generation);
      env.toasts.below(ui.available_rect_before_wrap().top());
      if self.search.found().is_some_and(|found| found.is_empty()) && !self.feed.loading && !self.feed.has_more {
        let mut rest = ui.new_child(egui::UiBuilder::new().max_rect(ui.available_rect_before_wrap()));
        if self.search.nothing(&mut rest, self.error.is_some()) {
          self.reset(self.shows.clone());
        }
        return;
      }
    }
    let rest = ui.available_rect_before_wrap();
    let mut rest = ui.new_child(egui::UiBuilder::new().max_rect(rest));
    other::media_feed(&mut rest, env, &mut self.feed, FeedKey::Pod, Some(&self.search));
  }
}
