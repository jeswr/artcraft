//! The Solid pod part of Settings: connect a pod, see what is copied, sort out trouble.

use egui::{Rect, Sense, Ui, vec2};
use solid_pod::library::MAX_FILE;

use crate::backend::pod::{Activity, Connected, Connecting, PodView, Trouble};
use crate::overlays::account::text_field;
use crate::theme;
use crate::ui::icons::Icon;
use crate::ui::toast::announce;
use crate::ui::widgets;

/// Set while a sign-in is under way.
const WAITING: &str = "pod-sign-in-waiting";
/// What was wrong with the address when Connect was pressed.
const COMPLAINT: &str = "pod-address-complaint";
const ABOUT_URL: &str = "https://solidproject.org/get_a_pod";
const FILE_LIMIT_MB: usize = MAX_FILE / (1024 * 1024);
const HIDDEN_RULES: &str = "ArtCraft checked the folder rules. The server blocked two read checks, one here while signed out and one outside your pod while signed in. Hidden server-wide rules could still let another person or app read or write here.";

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
  OpenSettings,
}

/// `address` is what the person is typing.
pub fn pod_section(ui: &mut Ui, view: &PodView, address: &mut String) -> Option<PodAction> {
  match (&view.connecting, &view.connected) {
    (Some(connecting), _) => ui.vertical(|ui| waiting(ui, connecting)).inner,
    (None, Some(connected)) => {
      let action = status(ui, connected);
      if let Some(error) = &view.error {
        ui.add_space(6.0);
        problem(ui, error);
      }
      action
    },
    (None, None) => {
      note(ui, "A Solid pod is online storage you choose. Keep your own copy of everything you make in supported formats.");
      note(ui, &format!("ArtCraft saves new files up to {FILE_LIMIT_MB} MB and their prompts. Deleting a library item can also remove its copy."));
      ui.add_space(8.0);
      connect(ui, view.error.as_deref(), address)
    },
  }
}

const BAR_HEIGHT: f32 = 44.0;

/// How copying is going and what to do next. A privacy warning must be readable in full
/// even when the count and the buttons together take up more than a line.
pub fn pod_bar(ui: &mut Ui, view: &PodView) -> Option<PodAction> {
  let pod = view.connected.as_ref()?;
  let frame = egui::Frame::NONE.inner_margin(egui::Margin::symmetric(16, 4));
  if let Some(connecting) = &view.connecting {
    let stacked = ui.available_width() < 760.0;
    let height = if stacked { 2.0 * BAR_HEIGHT } else { BAR_HEIGHT };
    return egui::Panel::top("pod-bar").exact_size(height).resizable(false).show_separator_line(false).frame(frame).show(ui, |ui| if stacked { ui.vertical(|ui| waiting(ui, connecting)).inner } else { ui.with_layout(egui::Layout::left_to_right(egui::Align::Center), |ui| waiting(ui, connecting)).inner }).inner;
  }
  let (text, color) = match &view.error {
    Some(error) if matches!(pod.trouble, Some(Trouble::MaybeShared | Trouble::Shared)) => (format!("{error} {}", status_line(pod)), theme::BAD),
    Some(error) => (error.clone(), theme::BAD),
    None => (status_line(pod), if needs_attention(pod) { theme::BADGE_BETA } else { theme::MUTED }),
  };
  let remedy = way_out(pod);
  let has_button = remedy.is_some() || pod.paused;
  let stacked = pod.trouble == Some(Trouble::MaybeShared) || (has_button && ui.available_width() < 600.0);
  let message = |ui: &mut Ui| {
    let line = ui.add(egui::Label::new(egui::RichText::new(text).size(12.5).color(color)).wrap());
    // Counting every item aloud would be too much.
    if view.error.is_some() || !matches!(pod.activity, Activity::Copying { .. }) {
      announce(&line);
    }
  };
  frame
    .show(ui, |ui| {
      if stacked {
        message(ui);
        ui.horizontal_wrapped(|ui| bar_actions(ui, pod, remedy)).inner
      } else {
        ui.horizontal(|ui| {
          let buttons = if has_button { 220.0 } else { 56.0 };
          ui.scope(|ui| {
            ui.set_max_width((ui.available_width() - buttons).max(0.0));
            message(ui);
          });
          ui.add_space(8.0);
          bar_actions(ui, pod, remedy)
        })
        .inner
      }
    })
    .inner
}

fn bar_actions(ui: &mut Ui, pod: &Connected, remedy: Option<(Option<Icon>, &'static str, PodAction)>) -> Option<PodAction> {
  let mut action = None;
  // Keep the settings button's id when a retry appears or goes away.
  ui.scope(|ui| {
    if let Some((icon, text, wanted)) = remedy {
      action = remedy_buttons(ui, icon, text, wanted);
    } else if pod.paused && small_button(ui, Some(Icon::Play), "Resume", widgets::Kind::Secondary) {
      action = Some(PodAction::SetPaused(false));
    }
  });
  if widgets::ghost(ui, Icon::Settings, None, "Pod settings", false).clicked() {
    action = Some(PodAction::OpenSettings);
  }
  action
}

/// Checking again must not amount to agreeing to copy to an unverified folder.
fn remedy_buttons(ui: &mut Ui, icon: Option<Icon>, text: &str, wanted: PodAction) -> Option<PodAction> {
  ui.push_id(text, |ui| {
    let confirm = wanted == PodAction::AcceptUnknown;
    if confirm && small_button(ui, None, "Check again", widgets::Kind::Primary) {
      return Some(PodAction::TryAgain);
    }
    let kind = if confirm { widgets::Kind::Secondary } else { widgets::Kind::Primary };
    small_button(ui, icon, text, kind).then_some(wanted)
  })
  .inner
}

/// Whether there is something the person may want to do about the pod.
pub fn needs_attention(pod: &Connected) -> bool {
  pod.trouble.is_some() || pod.server_rules_hidden || pod.failed + pod.undeleted + pod.kept_thumbnails + pod.skipped > 0
}

/// The button that helps with what is wrong, if anything is.
fn way_out(pod: &Connected) -> Option<(Option<Icon>, &'static str, PodAction)> {
  Some(match pod.trouble {
    Some(Trouble::SignedOut | Trouble::Refused) => (Some(Icon::LogIn), "Sign in again", PodAction::Reconnect(pod.address.clone())),
    Some(Trouble::MaybeShared) => (None, "Copy anyway", PodAction::AcceptUnknown),
    Some(Trouble::Offline | Trouble::Full | Trouble::Shared | Trouble::Failing | Trouble::Month | Trouble::Listing | Trouble::ArtCraft) => (Some(Icon::RotateCw), "Try again", PodAction::TryAgain),
    None if pod.failed + pod.undeleted > 0 || (pod.waiting > 0 && pod.activity == Activity::Idle && !pod.paused) => (Some(Icon::RotateCw), "Try again", PodAction::TryAgain),
    None => return None,
  })
}

fn problem(ui: &mut Ui, text: &str) {
  announce(&ui.label(egui::RichText::new(text).size(12.5).color(theme::BAD)));
}

fn note(ui: &mut Ui, text: &str) {
  ui.label(egui::RichText::new(text).size(12.5).color(theme::MUTED));
}

fn small_button(ui: &mut Ui, icon: Option<Icon>, text: &str, kind: widgets::Kind) -> bool {
  widgets::button(ui, icon, text, kind, 0.0, theme::CONTROL_H).clicked()
}

fn connect(ui: &mut Ui, error: Option<&str>, address: &mut String) -> Option<PodAction> {
  ui.label(egui::RichText::new("Pod provider address").size(14.0).family(theme::medium()));
  let field = text_field(ui, address, false, "solidcommunity.net");
  field.widget_info(|| egui::WidgetInfo::labeled(egui::WidgetType::TextEdit, true, "Your pod provider"));
  let submitted = field.lost_focus() && ui.input(|i| i.key_pressed(egui::Key::Enter));
  if field.changed() {
    ui.data_mut(|data| data.remove_temp::<String>(egui::Id::new(COMPLAINT)));
  }
  let ready = !address.trim().is_empty();
  let mut action = None;
  // What was typed is what needs changing, so the cursor goes back there.
  let came_back = ui.data_mut(|data| data.remove_temp::<()>(egui::Id::new(WAITING))).is_some();
  if came_back && error.is_some() {
    field.request_focus();
  }
  let complaint = ui.data(|data| data.get_temp::<String>(egui::Id::new(COMPLAINT)));
  if let Some(text) = complaint.as_deref().or(error) {
    ui.add_space(6.0);
    problem(ui, text);
  }
  ui.add_space(8.0);
  ui.horizontal_wrapped(|ui| {
    let clicked = ui.add_enabled_ui(ready, |ui| small_button(ui, Some(Icon::Cloud), "Connect pod", widgets::Kind::Primary)).inner;
    if ready && (clicked || submitted) {
      match mistyped(address.trim()) {
        Some(text) => {
          ui.data_mut(|data| data.insert_temp(egui::Id::new(COMPLAINT), text.to_owned()));
          field.request_focus();
        },
        None => action = Some(PodAction::Connect),
      }
    }
    ui.add_space(6.0);
    widgets::hud_link(ui, "Get a pod", ABOUT_URL);
  });
  action
}

/// What is wrong with an address that can't be one, before anything is asked over the network.
fn mistyped(address: &str) -> Option<&'static str> {
  if address.contains('@') && !address.contains('/') {
    return Some("That looks like an e-mail address. Type the address of your pod provider, like solidcommunity.net.");
  }
  let known_here = address.starts_with("localhost") || address.contains("://");
  (address.contains(char::is_whitespace) || !(known_here || address.contains(['.', ':']))).then_some("That isn't an address. Type your pod provider's, like solidcommunity.net.")
}

/// In a row where the layout is one.
fn waiting(ui: &mut Ui, connecting: &Connecting) -> Option<PodAction> {
  let mut action = None;
  ui.data_mut(|data| data.insert_temp(egui::Id::new(WAITING), ()));
  note(ui, if connecting.page.is_some() { "Sign in on the page that opened in your browser, then come back here." } else { "Finding your pod\u{2026}" });
  ui.add_space(8.0);
  ui.horizontal_wrapped(|ui| {
    // Keep Cancel's id when the browser link becomes available.
    ui.scope(|ui| {
      if let Some(page) = &connecting.page {
        if small_button(ui, Some(Icon::ExternalLink), "Open page again", widgets::Kind::Secondary) {
          ui.ctx().open_url(egui::OpenUrl::new_tab(page));
        }
      }
    });
    if small_button(ui, None, "Cancel", widgets::Kind::Secondary) {
      action = Some(PodAction::CancelConnect);
    }
  });
  action
}

fn status(ui: &mut Ui, pod: &Connected) -> Option<PodAction> {
  let mut action = None;
  // New lines of progress must not change which action has the keyboard.
  ui.scope(|ui| status_details(ui, pod));
  ui.add_space(8.0);
  ui.horizontal_wrapped(|ui| {
    ui.spacing_mut().item_spacing = vec2(8.0, 8.0);
    // Give each optional button one ID even when absent. Distinguish "Copy anyway"
    // from the other remedies so it can never inherit focus from "Try again".
    if let Some((icon, text, wanted)) = way_out(pod) {
      action = remedy_buttons(ui, icon, text, wanted);
    } else {
      ui.skip_ahead_auto_ids(1);
    }
    let can_copy = !matches!(pod.trouble, Some(Trouble::SignedOut | Trouble::Refused));
    if can_copy && !pod.whole_library && !pod.paused && pod.trouble.is_none() {
      if small_button(ui, Some(Icon::Library), "Copy older items too", widgets::Kind::Secondary) {
        action = Some(PodAction::CopyWholeLibrary);
      }
    } else {
      ui.skip_ahead_auto_ids(1);
    }
    if can_copy {
      let (icon, label) = if pod.paused { (Icon::Play, "Resume") } else { (Icon::Pause, "Pause") };
      if small_button(ui, Some(icon), label, widgets::Kind::Secondary) {
        action = Some(PodAction::SetPaused(!pod.paused));
      }
    } else {
      ui.skip_ahead_auto_ids(1);
    }
    if small_button(ui, Some(Icon::LogOut), "Disconnect", widgets::Kind::Secondary) {
      action = Some(PodAction::Disconnect);
    }
  });
  action
}

fn status_details(ui: &mut Ui, pod: &Connected) {
  ui.label(egui::RichText::new(format!("Pod · {}", pod.label)).size(14.0));
  let color = if needs_attention(pod) { theme::BADGE_BETA } else { theme::MUTED };
  announce(&ui.label(egui::RichText::new(status_text(pod)).size(12.5).color(color)));
  if pod.server_rules_hidden && pod.trouble != Some(Trouble::MaybeShared) {
    note(ui, HIDDEN_RULES);
  }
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
    note(ui, &format!("ArtCraft copies supported images, videos, audio and 3D models up to {FILE_LIMIT_MB} MB per file."));
  }
  if !pod.lasting && pod.trouble != Some(Trouble::SignedOut) {
    note(ui, "This sign-in ends when you close ArtCraft, so you'll need to connect again next time.");
  }
}

fn items(count: usize) -> String {
  format!("{count} item{}", if count == 1 { "" } else { "s" })
}

/// The same with what went wrong with single items, where there is one line for all of it.
pub fn status_line(pod: &Connected) -> String {
  let mut line = status_text(pod);
  if pod.server_rules_hidden && pod.trouble != Some(Trouble::MaybeShared) {
    line.push_str(" ArtCraft can't check server-wide rules.");
  }
  if pod.trouble.is_none() {
    for (count, what) in [(pod.failed, "couldn't be copied."), (pod.undeleted, "couldn't be removed.")] {
      if count > 0 {
        line = format!("{line} {} {what}", items(count)).trim_start().to_owned();
      }
    }
  }
  line
}

/// One line on how the pod is doing.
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
    (Some(Trouble::Shared), ..) => "Other people can see or change files here, or another app has access. Make the folder private to copy here.",
    (Some(Trouble::MaybeShared), ..) if pod.server_rules_hidden => return format!("{saved}{HIDDEN_RULES} Check with your provider before copying."),
    (Some(Trouble::MaybeShared), ..) => "ArtCraft can't tell who can see a folder in your pod. Copy only if you know it's private.",
    (Some(Trouble::Month), ..) => "A month folder isn't accepting files. Copying continues for other months.",
    (Some(Trouble::Failing), ..) => "Your pod answers but isn't storing anything right now. Copying carries on when it does.",
    (Some(Trouble::Listing), ..) => "Some saved items couldn't be displayed.",
    (Some(Trouble::ArtCraft), ..) => "ArtCraft can't be reached right now. Copying carries on when it's back.",
    (None, true, _) => "Copying is paused.",
    (None, false, Activity::Opening) => "Opening your pod\u{2026}",
    (None, false, Activity::Checking) => "Checking your pod\u{2026}",
    (None, false, Activity::Copying { done, total }) => return format!("{}Copying {} of {total}\u{2026}", if pod.saved == 0 { String::new() } else { format!("{} saved. ", items(pod.saved)) }, done + 1),
    (None, false, Activity::Idle) if pod.waiting > 0 => "ArtCraft tries again in a while.",
    (None, false, Activity::Idle) if pod.failed + pod.undeleted + pod.kept_thumbnails + pod.skipped > 0 => "",
    (None, false, Activity::Idle) if pod.saved == 0 => "New creations will be copied here.",
    (None, false, Activity::Idle) => "Up to date.",
  };
  let kept = match pod.kept_thumbnails {
    0 => "",
    1 => "An older thumbnail stayed in your pod because ArtCraft couldn't verify it.",
    _ => "Older thumbnails stayed in your pod because ArtCraft couldn't verify them.",
  };
  let skipped = if pod.skipped > 0 { format!("{} skipped because of file size or type.", items(pod.skipped)) } else { String::new() };
  [saved.trim_end(), now, kept, &skipped].into_iter().filter(|part| !part.is_empty()).collect::<Vec<_>>().join(" ")
}

#[cfg(test)]
mod tests {
  use super::*;
  use egui_kittest::Harness;
  use egui_kittest::kittest::Queryable;

  fn connected() -> Connected {
    Connected { label: "Alice".into(), address: "https://pod.example/me#me".into(), saved: 3, waiting: 0, failed: 0, skipped: 0, undeleted: 0, kept_thumbnails: 0, activity: Activity::Idle, trouble: None, server_rules_hidden: false, whole_library: false, paused: false, lasting: true }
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
  fn a_failed_sign_in_leaves_the_address_ready_to_change() {
    let mut harness = show(PodView { connecting: Some(Connecting { page: None }), ..Default::default() }, "pod.example");
    harness.state_mut().view = PodView { error: Some("Couldn't reach that address.".into()), ..Default::default() };
    harness.run();
    harness.get_by_label("Couldn't reach that address.");
    assert!(harness.get_by_label("Your pod provider").is_focused());
  }

  /// The buttons were cut off below the edge of the bar.
  #[test]
  fn a_sign_in_can_be_cancelled_from_the_bar() {
    let view = PodView { connected: Some(connected()), connecting: Some(Connecting { page: Some("https://idp.example".into()) }), ..Default::default() };
    let mut harness = Harness::builder().with_size(vec2(1000.0, 400.0)).build_ui_state(
      |ui, top: &mut Option<f32>| {
        if top.replace(ui.max_rect().top()).is_none() {
          return crate::theme::apply(ui.ctx());
        }
        pod_bar(ui, &view);
      },
      None,
    );
    harness.run();
    let bar = harness.state().unwrap()..=harness.state().unwrap() + BAR_HEIGHT;
    for button in ["Open page again", "Cancel"] {
      let place = harness.get_by_label(button).rect();
      assert!(bar.contains(&place.top()) && bar.contains(&place.bottom()), "{button} {place:?}");
    }
  }

  #[test]
  fn cancel_keeps_focus_when_the_provider_is_ready() {
    for width in [960.0, 390.0] {
      let mut harness = reconnecting(width);
      harness.get_by_label("Cancel").focus();
      harness.run();
      assert!(harness.get_by_label("Cancel").is_focused());
      harness.state_mut().view.connecting.as_mut().unwrap().page = Some("https://idp.example".into());
      harness.run();
      assert!(harness.get_by_label("Cancel").is_focused());
      harness.key_press(egui::Key::Enter);
      harness.run();
      assert_eq!(harness.state().action, Some(PodAction::CancelConnect));
    }
  }

  #[test]
  fn reconnect_actions_fit_on_a_phone() {
    let mut harness = reconnecting(390.0);
    harness.state_mut().view.connecting.as_mut().unwrap().page = Some("https://idp.example".into());
    harness.run();
    let screen = harness.ctx.content_rect();
    let open = harness.get_by_label("Open page again").rect();
    let cancel = harness.get_by_label("Cancel").rect();
    assert!(screen.contains_rect(open) && screen.contains_rect(cancel), "{open:?}, {cancel:?}");
    assert!(!open.intersects(cancel));
    harness.get_by_label("Cancel").click();
    harness.run();
    assert_eq!(harness.state().action, Some(PodAction::CancelConnect));
  }

  fn reconnecting(width: f32) -> Harness<'static, Shown> {
    let view = PodView { connected: Some(connected()), connecting: Some(Connecting { page: None }), ..Default::default() };
    let mut harness = Harness::builder().with_size(vec2(width, 400.0)).build_ui_state(
      |ui, s: &mut Shown| {
        if !std::mem::replace(&mut s.fonts_ready, true) {
          return crate::theme::apply(ui.ctx());
        }
        if let Some(action) = pod_bar(ui, &s.view) {
          s.action = Some(action);
        }
      },
      Shown { view, address: String::new(), action: None, fonts_ready: false },
    );
    harness.run();
    harness
  }

  #[test]
  fn only_what_cannot_be_an_address_is_turned_down() {
    for address in ["solidcommunity.net", "https://alice.example/profile/card#me", "localhost:3000", "http://localhost/", "pod:8443", "https://pod.example/@alice/card#me"] {
      assert_eq!(mistyped(address), None, "{address}");
    }
    for typo in ["alice@example.com", "my pod", "solidcommunity"] {
      assert!(mistyped(typo).is_some(), "{typo}");
    }
  }

  #[test]
  fn a_failed_connection_message_cannot_hide_what_copy_anyway_means() {
    let mut bar = reconnecting(390.0);
    bar.state_mut().view = PodView { error: Some("Sign-in timed out.".into()), connected: Some(Connected { server_rules_hidden: true, trouble: Some(Trouble::MaybeShared), ..connected() }), ..Default::default() };
    bar.run();
    assert!(bar.query_by_label_contains("server-wide rules").is_some());
    bar.get_by_label("Check again").click();
    bar.run();
    assert_eq!(bar.state().action, Some(PodAction::TryAgain));
  }

  #[test]
  fn hidden_server_rules_are_explained_before_and_after_consent() {
    let mut bar = reconnecting(390.0);
    bar.state_mut().view = PodView { connected: Some(Connected { server_rules_hidden: true, trouble: Some(Trouble::MaybeShared), ..connected() }), ..Default::default() };
    bar.run();
    let warning = bar.get_by_label_contains("server-wide rules");
    assert!(warning.value().is_some_and(|text| text.contains("read or write")));
    let explanation = warning.value().unwrap();
    for limit in ["read checks", "signed out", "outside your pod", "signed in"] {
      assert!(explanation.contains(limit), "the two checks should be clear before consent: {limit}");
    }
    assert!(warning.rect().bottom() < bar.get_by_label("Copy anyway").rect().top());
    bar.get_by_label("Copy anyway").click();
    bar.run();
    assert_eq!(bar.state().action, Some(PodAction::AcceptUnknown));
    bar.state_mut().view.connected.as_mut().unwrap().trouble = None;
    bar.run();
    bar.get_by_label_contains("server-wide rules");
    assert!(bar.query_by_label("Copy anyway").is_none());
    let settings = show(bar.state().view.clone(), "");
    settings.get_by_label_contains("read or write");
  }

  #[test]
  fn each_trouble_offers_its_own_way_out() {
    let trouble = |trouble| PodView { connected: Some(Connected { trouble: Some(trouble), ..connected() }), ..Default::default() };
    assert_eq!(click(trouble(Trouble::SignedOut), "", "Sign in again"), Some(PodAction::Reconnect("https://pod.example/me#me".into())));
    assert_eq!(click(trouble(Trouble::MaybeShared), "", "Copy anyway"), Some(PodAction::AcceptUnknown));
    assert_eq!(click(trouble(Trouble::Shared), "", "Try again"), Some(PodAction::TryAgain));
    assert!(show(trouble(Trouble::Shared), "").query_by_label("Copy anyway").is_none(), "a shared folder can't be waved through");
    let waiting = PodView { connected: Some(Connected { waiting: 1, ..connected() }), ..Default::default() };
    assert_eq!(click(waiting, "", "Try again"), Some(PodAction::TryAgain));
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
  fn a_retry_appearing_or_clearing_keeps_focus_on_the_chosen_setting() {
    let mut harness = show(PodView { connected: Some(connected()), ..Default::default() }, "");
    harness.get_by_label("Pause").focus();
    harness.run();
    for change in [Connected { waiting: 1, ..connected() }, Connected { activity: Activity::Copying { done: 0, total: 1 }, ..connected() }, Connected { trouble: Some(Trouble::Month), whole_library: true, ..connected() }, connected()] {
      harness.state_mut().view.connected = Some(change);
      harness.run();
      assert!(harness.get_by_label("Pause").is_focused());
    }
    harness.key_press(egui::Key::Enter);
    harness.run();
    assert_eq!(harness.state().action, Some(PodAction::SetPaused(true)));
  }

  #[test]
  fn retry_focus_is_never_consent_to_copy_to_an_unverified_folder() {
    let view = PodView { connected: Some(Connected { waiting: 1, ..connected() }), ..Default::default() };
    let mut harness = show(view, "");
    harness.get_by_label("Try again").focus();
    harness.run();
    assert!(harness.get_by_label("Try again").is_focused());
    harness.state_mut().view.connected.as_mut().unwrap().trouble = Some(Trouble::MaybeShared);
    harness.run();
    assert!(!harness.get_by_label("Copy anyway").is_focused());
    harness.key_press(egui::Key::Enter);
    harness.run();
    assert_eq!(harness.state().action, None);
  }

  #[test]
  fn a_skipped_first_file_is_not_mistaken_for_an_empty_library() {
    let pod = Connected { saved: 0, skipped: 1, ..connected() };
    let line = status_line(&pod);
    assert!(line.contains("1 item skipped") && line.contains("file size or type"), "{line}");
    assert!(needs_attention(&pod));
    let harness = show(PodView { connected: Some(pod), ..PodView::default() }, "");
    assert!(harness.query_by_label_contains(" MB per file").is_some());
    assert!(harness.query_by_label("Try again").is_none());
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
