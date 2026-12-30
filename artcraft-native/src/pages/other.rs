//! The pages around the create tools: Home, the Library, and a placeholder for tools that are
//! still web-only.

use egui::{Color32, Frame, Id, Margin, Rect, Sense, Ui, Vec2, pos2, vec2};

use crate::feed::grid::{self, FeedAction, FeedView};
use crate::feed::store::FeedStore;
use crate::feed::types::MediaKind;
use crate::pages::pod_search::PodSearch;
use crate::pages::common::{AppRequest, Env, FeedKey};
use crate::shell::{Page, WEB_APP_URL};
use crate::theme;
use crate::ui::icons::{self, Icon};
use crate::ui::widgets;

/// Home: what ArtCraft does and where to start. Returns a page to open.
pub fn home(ui: &mut Ui, signed_in: bool, requests: &mut Vec<AppRequest>) -> Option<Page> {
  let mut open = None;
  let area = ui.max_rect();
  let width = (area.width() - 64.0).min(960.0);
  let mut col = ui.new_child(egui::UiBuilder::new().max_rect(Rect::from_min_size(pos2(area.center().x - width / 2.0, area.top() + 56.0), vec2(width, area.height() - 56.0))));
  let ui = &mut col;
  widgets::hud(ui, "01 / ArtCraft", theme::FAINT);
  ui.add_space(10.0);
  ui.label(widgets::heading("Capable tools for artists.", 52.0));
  ui.add_space(10.0);
  ui.label(egui::RichText::new("Generate images, videos and audio with the best models, steer them with references and keyframes, and keep everything in your library.").size(17.0).color(theme::MUTED));
  ui.add_space(28.0);
  ui.horizontal(|ui| {
    ui.spacing_mut().item_spacing.x = 16.0;
    let cards = [(Page::CreateImage, Icon::Image, "Create Image", "Describe anything. See it in seconds."), (Page::CreateVideo, Icon::Video, "Create Video", "Describe a scene. See it in motion."), (Page::CreateAudio, Icon::Music, "Create Audio", "Describe a song, a sound, or a sample.")];
    let card_w = (width - 16.0 * (cards.len() - 1) as f32) / cards.len() as f32;
    for (page, icon, title, text) in cards {
      if card(ui, card_w, icon, title, text) {
        open = Some(page);
      }
    }
  });
  if !signed_in {
    ui.add_space(24.0);
    if widgets::button(ui, Some(Icon::LogIn), "Sign in to start", widgets::Kind::Primary, 0.0, 44.0).clicked() {
      requests.push(AppRequest::SignIn);
    }
  }
  open
}

fn card(ui: &mut Ui, width: f32, icon: Icon, title: &str, text: &str) -> bool {
  let (rect, resp) = ui.allocate_exact_size(vec2(width, 180.0), Sense::click());
  let hovered = resp.hovered();
  let p = ui.painter();
  p.rect(rect, 0.0, if hovered { Color32::from_rgba_unmultiplied(242, 241, 238, 8) } else { Color32::from_rgba_unmultiplied(242, 241, 238, 4) }, egui::Stroke::new(1.0, if hovered { theme::LINE_STRONG } else { theme::LINE }), egui::StrokeKind::Inside);
  widgets::corner_marks(p, rect);
  icons::paint(p, Rect::from_min_size(rect.min + vec2(24.0, 24.0), vec2(26.0, 26.0)), icon, theme::INK);
  let body = Rect::from_min_max(pos2(rect.left() + 24.0, rect.top() + 76.0), pos2(rect.right() - 24.0, rect.bottom() - 16.0));
  let mut inner = ui.new_child(egui::UiBuilder::new().max_rect(body).layout(egui::Layout::top_down(egui::Align::Min)));
  inner.label(widgets::heading(title, 26.0));
  inner.add_space(4.0);
  inner.label(egui::RichText::new(text).size(14.0).color(theme::MUTED));
  icons::paint(ui.painter(), Rect::from_center_size(pos2(rect.right() - 28.0, rect.top() + 36.0), vec2(16.0, 16.0)), Icon::ChevronRight, if hovered { theme::INK } else { theme::FAINT });
  resp.on_hover_cursor(egui::CursorIcon::PointingHand).clicked()
}

/// The Library: everything generated, newest first.
pub fn library(ui: &mut Ui, env: &mut Env<'_>, feed: &mut FeedStore) {
  if !env.signed_in {
    placeholder(ui, "Library", "Sign in to see everything you've generated.", None);
    return;
  }
  if !feed.library_started() {
    env.requests.push(AppRequest::LoadMoreLibrary(FeedKey::Library));
  }
  if !feed.has_content() && !feed.loading {
    placeholder(ui, "Library", "Your generations will appear here.", None);
    return;
  }
  media_feed(ui, env, feed, FeedKey::Library, None);
}

/// A page-filling feed of finished media: the library's or the pod's.
pub(super) fn media_feed(ui: &mut Ui, env: &mut Env<'_>, feed: &mut FeedStore, key: FeedKey, search: Option<&PodSearch>) {
  let area = ui.max_rect();
  // Every search starts at the top, and leaves the place in the whole feed as it was.
  let id = Id::new((key.name(), "feed"));
  let id = search.filter(|search| search.active()).map_or(id, |search| id.with(search.id()));
  let view = FeedView { id, mode: env.view_mode, pending: &[], failed: &[], items: &feed.items, only: search.and_then(PodSearch::found), has_more: feed.has_more, loading: feed.loading, selecting: feed.selecting, selected: &feed.selected, last_viewed: feed.last_viewed.as_deref(), prompts: env.prompts, make_video: true, share: key == FeedKey::Library, autoplay: env.autoplay, bottom_padding: 24.0 };
  let mut child = ui.new_child(egui::UiBuilder::new().max_rect(area.shrink2(vec2(12.0, 0.0)).with_min_y(area.top() + 2.0)));
  for action in grid::show(&mut child, &view, env.cache, env.ratios, env.audio, env.catalog) {
    match action {
      FeedAction::Open(token) => {
        let kind = feed.find(&token).map_or(MediaKind::Image, |i| i.kind);
        feed.last_viewed = Some(token.clone());
        env.requests.push(AppRequest::Open { kind, token });
      },
      FeedAction::ToggleSelect(token) => {
        if !feed.selected.remove(&token) {
          feed.selected.insert(token);
        }
      },
      FeedAction::LoadMore => env.requests.push(AppRequest::LoadMoreLibrary(key)),
      FeedAction::Recreate(token) => {
        let kind = feed.find(&token).map_or(MediaKind::Image, |i| i.kind);
        env.requests.push(AppRequest::Recreate { kind, token });
      },
      FeedAction::MakeVideo(token) => env.requests.push(AppRequest::MakeVideo { token }),
      FeedAction::Share(token) => env.requests.push(AppRequest::Share(token)),
      FeedAction::Download(token) => env.requests.push(AppRequest::Download(vec![token])),
      FeedAction::CopyPrompt(text) => env.requests.push(AppRequest::CopyText(text)),
      FeedAction::DismissFailed(_) => {},
    }
  }
  if feed.selecting {
    crate::pages::common::selection_bar(ui, area, 24.0, feed, MediaKind::Image, env.requests);
  }
}

/// A tool that hasn't come to the native app yet.
pub fn coming_soon(ui: &mut Ui, page: Page) {
  placeholder(ui, page.label(), "This tool is coming to the native app. You can use it in the ArtCraft web app in the meantime.", Some(PlaceholderButton::OpenWeb(format!("{WEB_APP_URL}{}", page.web_path()))));
}

pub(super) enum PlaceholderButton {
  OpenWeb(String),
  Retry,
  CopyOlder,
}

/// The bordered, corner-marked splash used for empty and placeholder pages. Returns whether its
/// button was clicked (the web app opens by itself).
pub(super) fn placeholder(ui: &mut Ui, title: &str, text: &str, button: Option<PlaceholderButton>) -> bool {
  let height = if button.is_some() { 240.0 } else { 180.0 };
  message_panel(ui, title, vec2(768.0, height), |ui| {
    ui.label(egui::RichText::new(text).size(15.0).color(theme::MUTED));
    let Some(button) = button else {
      return false;
    };
    ui.add_space(20.0);
    let (icon, label) = match &button {
      PlaceholderButton::OpenWeb(_) => (Icon::ExternalLink, "Open in web app"),
      PlaceholderButton::Retry => (Icon::RotateCw, "Try again"),
      PlaceholderButton::CopyOlder => (Icon::Library, "Copy older items too"),
    };
    let clicked = widgets::button(ui, Some(icon), label, widgets::Kind::Primary, 0.0, 40.0).clicked();
    if let (true, PlaceholderButton::OpenWeb(url)) = (clicked, button) {
      ui.ctx().open_url(egui::OpenUrl::new_tab(url));
    }
    clicked
  })
}

/// Centre using a typical height, then fit the border to the actual content.
/// On short screens every line and control can still be reached by scrolling.
pub(super) fn message_panel<R>(ui: &mut Ui, title: &str, size: Vec2, body: impl FnOnce(&mut Ui) -> R) -> R {
  let top = ((ui.available_height() - size.y) * 0.5).max(12.0);
  egui::ScrollArea::vertical()
    .show(ui, |ui| {
      ui.add_space(top);
      let compact = ui.available_width() < 540.0;
      let width = (ui.available_width() - if compact { 24.0 } else { 64.0 }).clamp(0.0, size.x);
      let margin = if compact { Margin::same(20) } else { Margin::symmetric(40, 32) };
      let reply = ui.horizontal_top(|ui| {
        ui.add_space((ui.available_width() - width) * 0.5);
        let frame = Frame::new().inner_margin(margin).fill(theme::fade(theme::INK, 0.02)).stroke(egui::Stroke::new(1.0, theme::LINE_STRONG));
        let panel = frame.show(ui, |ui| {
          ui.set_width((width - frame.total_margin().sum().x).max(0.0));
          ui.vertical(|ui| {
            ui.label(widgets::heading(title, if compact { 34.0 } else { 44.0 }));
            ui.add_space(6.0);
            body(ui)
          })
          .inner
        });
        widgets::corner_marks(ui.painter(), panel.response.rect);
        panel.inner
      });
      ui.add_space(12.0);
      reply.inner
    })
    .inner
}
