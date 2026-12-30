//! "My pod": what the person's own pod holds, whichever app saved it there.

use egui::{Frame, Margin, Ui};

use crate::backend::pod::{Activity, Connected, PodView, Trouble};
use crate::feed::store::FeedStore;
use crate::overlays::pod::{PodAction, pod_bar, pod_section};
use crate::pages::common::{AppRequest, Env, FeedKey};
use crate::pages::other;
use crate::pages::pod_search::PodSearch;
use crate::theme;
use crate::ui::icons::Icon;
use crate::ui::toast::announce;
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
    let top = ((ui.available_height() - 360.0) * 0.5).max(12.0);
    egui::ScrollArea::vertical().show(ui, |ui| {
      ui.add_space(top);
      let compact = ui.available_width() < 540.0;
      let width = (ui.available_width() - if compact { 24.0 } else { 64.0 }).clamp(0.0, 620.0);
      let margin = if compact { Margin::same(20) } else { Margin::symmetric(40, 32) };
      ui.horizontal_top(|ui| {
        ui.add_space((ui.available_width() - width) * 0.5);
        let frame = Frame::new().inner_margin(margin).fill(theme::fade(theme::INK, 0.02)).stroke(egui::Stroke::new(1.0, theme::LINE_STRONG));
        let panel = frame.show(ui, |ui| {
          ui.set_width((width - frame.total_margin().sum().x).max(0.0));
          ui.vertical(|ui| {
            ui.label(widgets::heading("My pod", if compact { 34.0 } else { 44.0 }));
            ui.add_space(6.0);
            if !env.signed_in {
              ui.label(egui::RichText::new("A Solid pod is online storage you choose. Sign in to ArtCraft to save copies of your creations there.").color(theme::MUTED));
              ui.add_space(8.0);
              if widgets::button(ui, Some(Icon::LogIn), "Sign in to ArtCraft", widgets::Kind::Primary, 0.0, theme::CONTROL_H).clicked() {
                env.requests.push(AppRequest::SignIn);
              }
            } else if let Some(action) = pod_section(ui, view, address) {
              env.requests.push(AppRequest::Pod(action));
            }
          });
        });
        widgets::corner_marks(ui.painter(), panel.response.rect);
      });
      ui.add_space(12.0);
    });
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
        let (text, button) = match connected.activity {
          _ if connected.paused => ("Nothing here yet. Resume copying to save new creations.", None),
          _ if connected.trouble.is_some() => ("Nothing here yet. When copying resumes, your creations will appear here.", None),
          Activity::Checking | Activity::Opening => ("Checking for saved creations…", None),
          Activity::Copying { .. } => ("Your first items are on their way. They show up here as they arrive.", None),
          Activity::Idle if !connected.whole_library => ("Nothing here yet. You can also copy earlier creations from your library.", Some(other::PlaceholderButton::CopyOlder)),
          Activity::Idle => ("Nothing here yet. Your creations will appear here as they arrive.", None),
        };
        if other::placeholder(ui, area, "My pod", text, button) {
          env.requests.push(AppRequest::Pod(PodAction::CopyWholeLibrary));
        }
        return;
      }
      // Also when a whole month held nothing this app can show.
      env.requests.push(AppRequest::LoadMoreLibrary(FeedKey::Pod));
      ui.centered_and_justified(|ui| announce(&ui.label(egui::RichText::new("Loading your creations…").color(theme::MUTED))));
      return;
    }
    if self.feed.has_content() {
      // An arrival may be on screen before the first page has even been requested.
      if !self.feed.library_started() {
        env.requests.push(AppRequest::LoadMoreLibrary(FeedKey::Pod));
      }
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
