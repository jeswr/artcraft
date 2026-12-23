//! The Solid pod part of Settings: connect a pod, see what is copied, sort out trouble.

use egui::{Rect, Sense, Ui, vec2};

use crate::backend::pod::{Activity, Connected, Connecting, PodView, Trouble};
use crate::overlays::account::text_field;
use crate::theme;
use crate::ui::icons::Icon;
use crate::ui::widgets;

const ABOUT_URL: &str = "https://solidproject.org/get_a_pod";

#[derive(Debug, PartialEq)]
pub enum PodAction {
  Connect,
  CancelConnect,
  /// Signs in to the same pod again.
  Reconnect(String),
  Disconnect,
  CopyWholeLibrary,
  SetPaused(bool),
  TryAgain,
  AcceptUnknown,
}

/// `address` is what the person is typing.
pub fn pod_section(ui: &mut Ui, view: &PodView, address: &mut String) -> Option<PodAction> {
  if let Some(connecting) = &view.connecting {
    return waiting(ui, connecting);
  }
  let action = match &view.connected {
    Some(connected) => status(ui, connected),
    None => connect(ui, address),
  };
  if let Some(error) = &view.error {
    ui.add_space(6.0);
    ui.label(egui::RichText::new(error).size(12.5).color(theme::BAD));
  }
  action
}

fn note(ui: &mut Ui, text: &str) {
  ui.label(egui::RichText::new(text).size(12.5).color(theme::MUTED));
}

fn small_button(ui: &mut Ui, icon: Option<Icon>, text: &str, kind: widgets::Kind) -> bool {
  widgets::button(ui, icon, text, kind, 0.0, theme::CONTROL_H).clicked()
}

fn connect(ui: &mut Ui, address: &mut String) -> Option<PodAction> {
  note(ui, "Keep your own copy of everything you make, in storage you choose and control. New creations are copied to your pod as they finish.");
  ui.add_space(8.0);
  let field = text_field(ui, address, false, "Your pod provider, like solidcommunity.net");
  field.widget_info(|| egui::WidgetInfo::labeled(egui::WidgetType::TextEdit, true, "Your pod provider"));
  let submitted = field.lost_focus() && ui.input(|i| i.key_pressed(egui::Key::Enter));
  let ready = !address.trim().is_empty();
  let mut action = None;
  ui.add_space(8.0);
  ui.horizontal(|ui| {
    let clicked = ui.add_enabled_ui(ready, |ui| small_button(ui, Some(Icon::Cloud), "Connect pod", widgets::Kind::Primary)).inner;
    if ready && (clicked || submitted) {
      action = Some(PodAction::Connect);
    }
    ui.add_space(6.0);
    widgets::hud_link(ui, "Get a pod", ABOUT_URL);
  });
  action
}

fn waiting(ui: &mut Ui, connecting: &Connecting) -> Option<PodAction> {
  let mut action = None;
  note(ui, if connecting.page.is_some() { "Sign in on the page that opened in your browser, then come back here." } else { "Finding your pod\u{2026}" });
  ui.add_space(8.0);
  ui.horizontal(|ui| {
    if let Some(page) = &connecting.page {
      if small_button(ui, Some(Icon::ExternalLink), "Open page again", widgets::Kind::Secondary) {
        ui.ctx().open_url(egui::OpenUrl::new_tab(page));
      }
    }
    if small_button(ui, None, "Cancel", widgets::Kind::Secondary) {
      action = Some(PodAction::CancelConnect);
    }
  });
  action
}

fn status(ui: &mut Ui, pod: &Connected) -> Option<PodAction> {
  let mut action = None;
  ui.label(egui::RichText::new(format!("Connected to {}", pod.label)).size(14.0));
  let color = if pod.trouble.is_some() { theme::BADGE_BETA } else { theme::MUTED };
  ui.label(egui::RichText::new(status_text(pod)).size(12.5).color(color));
  if let (Activity::Copying { done, total }, None) = (pod.activity, pod.trouble) {
    let (bar, _) = ui.allocate_exact_size(vec2(ui.available_width(), 4.0), Sense::hover());
    widgets::progress_bar(ui.painter(), Rect::from_min_size(bar.min, bar.size()), done as f32 / total.max(1) as f32);
  }
  if pod.failed > 0 && pod.trouble.is_none() {
    ui.label(egui::RichText::new(format!("{} couldn't be copied.", items(pod.failed))).size(12.5).color(theme::BADGE_BETA));
  }
  if pod.undeleted > 0 && pod.trouble.is_none() {
    ui.label(egui::RichText::new(format!("{} you deleted couldn't be removed from your pod yet. ArtCraft keeps trying.", items(pod.undeleted))).size(12.5).color(theme::BADGE_BETA));
  }
  if pod.skipped > 0 {
    note(ui, &format!("{} not copied: too large, or not a kind of file that goes in a pod library.", items(pod.skipped)));
  }
  if !pod.lasting && pod.trouble != Some(Trouble::SignedOut) {
    note(ui, "This sign-in ends when you close ArtCraft, so you'll need to connect again next time.");
  }
  ui.add_space(8.0);
  ui.horizontal_wrapped(|ui| {
    ui.spacing_mut().item_spacing = vec2(8.0, 8.0);
    let mut offer = |ui: &mut Ui, icon, text, kind, wanted: PodAction| {
      if small_button(ui, icon, text, kind) {
        action = Some(wanted);
      }
    };
    use widgets::Kind::{Primary, Secondary};
    match pod.trouble {
      Some(Trouble::SignedOut | Trouble::Refused) => offer(ui, Some(Icon::LogIn), "Sign in again", Primary, PodAction::Reconnect(pod.address.clone())),
      Some(Trouble::MaybeShared) => offer(ui, None, "Copy anyway", Primary, PodAction::AcceptUnknown),
      Some(Trouble::Offline | Trouble::Full | Trouble::Shared | Trouble::Failing | Trouble::ArtCraft) => offer(ui, Some(Icon::RotateCw), "Try again", Primary, PodAction::TryAgain),
      None if pod.failed + pod.undeleted > 0 => offer(ui, Some(Icon::RotateCw), "Try again", Primary, PodAction::TryAgain),
      None => {},
    }
    if !matches!(pod.trouble, Some(Trouble::SignedOut | Trouble::Refused)) {
      if !pod.whole_library {
        offer(ui, Some(Icon::Library), "Copy older items too", Secondary, PodAction::CopyWholeLibrary);
      }
      match pod.paused {
        true => offer(ui, Some(Icon::Play), "Resume", Secondary, PodAction::SetPaused(false)),
        false => offer(ui, Some(Icon::Pause), "Pause", Secondary, PodAction::SetPaused(true)),
      }
    }
    offer(ui, Some(Icon::LogOut), "Disconnect", Secondary, PodAction::Disconnect);
  });
  action
}

fn items(count: usize) -> String {
  format!("{count} item{}", if count == 1 { "" } else { "s" })
}

/// One line on how the pod is doing (Settings, and the title bar's tooltip).
pub fn status_text(pod: &Connected) -> String {
  let saved = match (pod.saved, pod.waiting) {
    (0, 0) => String::new(),
    (count, 0) => format!("{} saved. ", items(count)),
    (0, waiting) => format!("{} waiting. ", items(waiting)),
    (count, waiting) => format!("{} saved, {waiting} waiting. ", items(count)),
  };
  let now = match (pod.trouble, pod.paused, pod.activity) {
    (Some(Trouble::Offline), ..) => "Your pod can't be reached right now. Copying carries on when it's back.",
    (Some(Trouble::SignedOut), ..) => "Sign in to your pod again to carry on copying.",
    (Some(Trouble::Full), ..) => "Your pod is full. Make some room and copying carries on.",
    (Some(Trouble::Refused), ..) => "Your pod won't let ArtCraft save there.",
    (Some(Trouble::Shared), ..) => "Other people can see the creative-assets folder in your pod, so copying is on hold. Make the folder private to carry on.",
    (Some(Trouble::MaybeShared), ..) => "ArtCraft can't tell who can see the creative-assets folder in your pod. Copy only if you know it's private.",
    (Some(Trouble::Failing), ..) => "Your pod answers but isn't storing anything right now. Copying carries on when it does.",
    (Some(Trouble::ArtCraft), ..) => "ArtCraft can't be reached right now. Copying carries on when it's back.",
    (None, true, _) => "Copying is paused.",
    (None, false, Activity::Opening) => "Opening your pod\u{2026}",
    (None, false, Activity::Copying { done, total }) => return format!("{}Copying {} of {total}\u{2026}", if pod.saved == 0 { String::new() } else { format!("{} saved. ", items(pod.saved)) }, done + 1),
    (None, false, Activity::Idle) if pod.waiting > 0 => "ArtCraft tries again in a while.",
    (None, false, Activity::Idle) if pod.failed + pod.undeleted > 0 => "",
    (None, false, Activity::Idle) if pod.saved == 0 => "New creations will be copied here.",
    (None, false, Activity::Idle) => "Up to date.",
  };
  format!("{saved}{now}").trim_end().to_owned()
}

#[cfg(test)]
mod tests {
  use super::*;
  use egui_kittest::Harness;
  use egui_kittest::kittest::Queryable;

  fn connected() -> Connected {
    Connected { label: "Alice".into(), address: "https://pod.example/me#me".into(), saved: 3, waiting: 0, failed: 0, skipped: 0, undeleted: 0, activity: Activity::Idle, trouble: None, whole_library: false, paused: false, lasting: true }
  }

  struct Shown {
    view: PodView,
    address: String,
    action: Option<PodAction>,
    fonts_ready: bool,
  }

  fn show(view: PodView, address: &str) -> Harness<'static, Shown> {
    let shown = Shown { view, address: address.into(), action: None, fonts_ready: false };
    let mut harness = Harness::builder().with_size(vec2(520.0, 400.0)).build_ui_state(
      |ui, s: &mut Shown| {
        if !std::mem::replace(&mut s.fonts_ready, true) {
          crate::theme::apply(ui.ctx());
          return;
        }
        if let Some(action) = pod_section(ui, &s.view, &mut s.address) {
          s.action = Some(action);
        }
      },
      shown,
    );
    harness.run();
    harness
  }

  fn click(view: PodView, address: &str, button: &str) -> Option<PodAction> {
    let mut harness = show(view, address);
    harness.get_by_label(button).click();
    harness.run();
    harness.state_mut().action.take()
  }

  #[test]
  fn connecting_needs_an_address() {
    assert_eq!(click(PodView::default(), "  ", "Connect pod"), None);
    assert_eq!(click(PodView::default(), "pod.example", "Connect pod"), Some(PodAction::Connect));
    assert_eq!(click(PodView { connecting: Some(Connecting { page: Some("https://idp.example".into()) }), ..Default::default() }, "", "Cancel"), Some(PodAction::CancelConnect));
  }

  #[test]
  fn each_trouble_offers_its_own_way_out() {
    let trouble = |trouble| PodView { connected: Some(Connected { trouble: Some(trouble), ..connected() }), ..Default::default() };
    assert_eq!(click(trouble(Trouble::SignedOut), "", "Sign in again"), Some(PodAction::Reconnect("https://pod.example/me#me".into())));
    assert_eq!(click(trouble(Trouble::MaybeShared), "", "Copy anyway"), Some(PodAction::AcceptUnknown));
    assert_eq!(click(trouble(Trouble::Shared), "", "Try again"), Some(PodAction::TryAgain));
    assert!(show(trouble(Trouble::Shared), "").query_by_label("Copy anyway").is_none(), "a shared folder can't be waved through");
  }

  #[test]
  fn a_healthy_pod_can_be_paused_filled_and_disconnected() {
    let healthy = || PodView { connected: Some(connected()), ..Default::default() };
    assert_eq!(click(healthy(), "", "Copy older items too"), Some(PodAction::CopyWholeLibrary));
    assert_eq!(click(healthy(), "", "Pause"), Some(PodAction::SetPaused(true)));
    assert_eq!(click(healthy(), "", "Disconnect"), Some(PodAction::Disconnect));
    let whole = PodView { connected: Some(Connected { whole_library: true, paused: true, ..connected() }), ..Default::default() };
    assert!(show(whole.clone(), "").query_by_label("Copy older items too").is_none());
    assert_eq!(click(whole, "", "Resume"), Some(PodAction::SetPaused(false)));
  }

  #[test]
  fn the_status_says_what_is_going_on() {
    assert_eq!(status_text(&connected()), "3 items saved. Up to date.");
    assert_eq!(status_text(&Connected { saved: 1, activity: Activity::Copying { done: 1, total: 4 }, ..connected() }), "1 item saved. Copying 2 of 4\u{2026}");
    assert_eq!(status_text(&Connected { saved: 0, ..connected() }), "New creations will be copied here.");
    for unfinished in [Connected { waiting: 2, ..connected() }, Connected { failed: 1, ..connected() }, Connected { undeleted: 1, ..connected() }, Connected { trouble: Some(Trouble::ArtCraft), ..connected() }] {
      assert!(!status_text(&unfinished).contains("Up to date"), "{unfinished:?}");
    }
    assert!(status_text(&Connected { trouble: Some(Trouble::Offline), paused: true, ..connected() }).contains("can't be reached"));
  }
}
