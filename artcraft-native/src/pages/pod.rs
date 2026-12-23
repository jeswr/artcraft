//! "My pod": what the person's own pod holds, whichever app saved it there.

use egui::Ui;

use crate::feed::store::FeedStore;
use crate::pages::common::{AppRequest, Env, FeedKey};
use crate::pages::other;

#[derive(Default)]
pub struct PodPage {
  pub feed: FeedStore,
  /// Why the last read stopped.
  pub error: Option<String>,
  /// Counts the times the page started over; results of an earlier time are dropped.
  pub generation: u64,
  /// The pod, and how many items this app had saved there, when the page started over.
  pub shows: Option<(String, usize)>,
}

impl PodPage {
  /// Starts over, for another pod or because there is more in this one.
  pub fn reset(&mut self, shows: Option<(String, usize)>) {
    self.feed.reset();
    self.error = None;
    self.generation += 1;
    self.shows = shows;
  }

  pub fn ui(&mut self, ui: &mut Ui, env: &mut Env<'_>, connected: bool) {
    let area = ui.max_rect();
    if !connected {
      other::placeholder(ui, area, "My pod", "Connect a Solid pod in Settings to keep your own copy of what you make, and see it here.", None);
      return;
    }
    if !self.feed.has_content() {
      if let Some(error) = &self.error {
        if other::placeholder(ui, area, "My pod", error, Some(other::PlaceholderButton::Retry)) {
          let shows = self.shows.take();
          self.reset(shows);
        }
        return;
      }
      if self.feed.library_started() && !self.feed.loading && !self.feed.has_more {
        other::placeholder(ui, area, "My pod", "What you make from now on is copied here.", None);
        return;
      }
      // Also when a whole month held nothing this app can show.
      env.requests.push(AppRequest::LoadMoreLibrary(FeedKey::Pod));
    }
    other::media_feed(ui, env, &mut self.feed, FeedKey::Pod);
  }
}
