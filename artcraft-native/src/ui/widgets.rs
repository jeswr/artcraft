//! Building blocks in the webapp's brutalist style: mono HUD labels, 3 px toolbar pills, the round
//! generate button, popover menus and corner registration marks.

use std::sync::Arc;

use egui::{Align2, Color32, CornerRadius, FontId, Frame, Galley, Margin, Painter, Rect, Response, Sense, Stroke, Ui, pos2, vec2};

use crate::theme;
use crate::ui::icons::{self, Icon};

/// `text` laid out upper case in `family`, `spacing` points between letters.
pub fn caps(ui: &Ui, text: &str, size: f32, family: egui::FontFamily, spacing: f32, color: Color32) -> Arc<Galley> {
  let format = egui::TextFormat { font_id: FontId::new(size, family), color, extra_letter_spacing: spacing, ..Default::default() };
  ui.painter().layout_job(egui::text::LayoutJob::single_section(text.to_uppercase(), format))
}

/// A `.hud-label`: 11 px Geist Mono, upper case, widely spaced.
pub fn hud(ui: &mut Ui, text: &str, color: Color32) -> Response {
  let galley = caps(ui, text, theme::HUD_SIZE, theme::mono(), theme::HUD_SPACING, color);
  let (rect, resp) = ui.allocate_exact_size(galley.size(), Sense::hover());
  ui.painter().galley(rect.min, galley, color);
  resp.widget_info(|| egui::WidgetInfo::labeled(egui::WidgetType::Label, true, text));
  resp
}

/// A sidebar section or menu heading: 11 px Geist Mono 600, upper case.
pub fn section_label(ui: &mut Ui, text: &str, color: Color32) -> Response {
  let galley = caps(ui, text, theme::HUD_SIZE, theme::mono_bold(), theme::LABEL_SPACING, color);
  let (rect, resp) = ui.allocate_exact_size(vec2(ui.available_width(), 32.0), Sense::hover());
  let pos = pos2(rect.left() + 8.0, rect.center().y - galley.size().y / 2.0);
  ui.painter().galley(pos, galley, color);
  resp
}

/// A small badge after a sidebar link ("BETA", "NEW"): 9 px mono in `color` on a tinted chip.
pub fn badge(painter: &Painter, ui: &Ui, right_center: egui::Pos2, text: &str, color: Color32) {
  let galley = caps(ui, text, 9.0, theme::mono_bold(), 0.9, color);
  let size = galley.size() + vec2(10.0, 4.0);
  let rect = Rect::from_min_size(pos2(right_center.x - size.x, right_center.y - size.y / 2.0), size);
  painter.rect(rect, CornerRadius::same(2), theme::fade(color, 0.12), Stroke::new(1.0, theme::fade(color, 0.4)), egui::StrokeKind::Inside);
  painter.galley(rect.center() - galley.size() / 2.0, galley, color);
}

/// What a [`pill`] shows before its label.
pub enum Leading<'a> {
  None,
  Icon(Icon),
  /// An aspect ratio outline (`None` = the dashed "auto" frame).
  Aspect(Option<(f32, f32)>),
  /// A small caption in front of the label ("SD", "HD").
  Caption(&'a str),
  /// A model maker's logo.
  Logo(&'a egui::TextureHandle),
}

/// A toolbar pill (`bg-ui-controls border-white/15 rounded-[3px] px-3 py-1.5 text-sm font-medium`),
/// as used for the model, aspect ratio, resolution and duration pickers.
pub fn pill(ui: &mut Ui, leading: Leading<'_>, label: &str, open: bool) -> Response {
  let enabled = ui.is_enabled();
  let font = FontId::new(14.0, theme::medium());
  let galley = ui.painter().layout_no_wrap(label.to_owned(), font, theme::INK);
  let caption = match leading {
    Leading::Caption(c) => Some(caps(ui, c, 9.0, theme::mono_bold(), 0.6, theme::DIM)),
    _ => None,
  };
  let lead_w = match (&leading, &caption) {
    (Leading::None, _) => 0.0,
    (_, Some(c)) => c.size().x + 6.0,
    _ => 14.0 + 7.0,
  };
  let size = vec2(12.0 + lead_w + galley.size().x + 12.0, theme::CONTROL_H);
  let (rect, resp) = ui.allocate_exact_size(size, Sense::click());
  let hovered = resp.hovered() && enabled;
  let p = ui.painter();
  let fill = if open || hovered { blend(theme::CONTROLS, theme::WASH_HOVER) } else { theme::CONTROLS };
  let stroke = if open { theme::LINE_STRONG } else { theme::LINE };
  p.rect(rect, theme::RADIUS, fill, Stroke::new(1.0, stroke), egui::StrokeKind::Inside);
  let ink = if enabled { theme::INK } else { theme::FAINT };
  let mut x = rect.left() + 12.0;
  let lead_rect = Rect::from_center_size(pos2(x + 7.0, rect.center().y), vec2(14.0, 14.0));
  match leading {
    Leading::None => {},
    Leading::Icon(icon) => icons::paint(p, lead_rect, icon, ink),
    Leading::Aspect(ratio) => icons::paint_aspect(p, lead_rect, ratio, ink),
    Leading::Logo(texture) => {
      egui::Image::new(texture).tint(ink).paint_at(ui, lead_rect);
    },
    Leading::Caption(_) => {
      if let Some(c) = caption {
        p.galley(pos2(x, rect.center().y - c.size().y / 2.0), c, theme::DIM);
      }
    },
  }
  x += lead_w;
  p.galley_with_override_text_color(pos2(x, rect.center().y - galley.size().y / 2.0), galley, ink);
  resp.widget_info(|| egui::WidgetInfo::labeled(egui::WidgetType::Button, enabled, label));
  if enabled {
    resp.on_hover_cursor(egui::CursorIcon::PointingHand)
  } else {
    resp
  }
}

/// A transparent toolbar button with an icon and an optional trailing label
/// (`text-base-fg/50`, `hover:bg-white/5`): the count picker and clear-all.
pub fn ghost(ui: &mut Ui, icon: Icon, label: Option<&str>, tip: &str, active: bool) -> Response {
  let enabled = ui.is_enabled();
  let galley = label.map(|l| ui.painter().layout_no_wrap(l.to_owned(), FontId::new(14.0, theme::medium()), theme::INK));
  let w = match &galley {
    Some(g) => 10.0 + 15.0 + 6.0 + g.size().x + 10.0,
    None => 36.0,
  };
  let (rect, resp) = ui.allocate_exact_size(vec2(w, 36.0), Sense::click());
  let hovered = resp.hovered() && enabled;
  let p = ui.painter();
  if hovered || active {
    p.rect_filled(rect, theme::RADIUS, theme::WASH);
  }
  let ink = match (enabled, hovered || active) {
    (false, _) => theme::fade(theme::DIM, 0.5),
    (true, true) => theme::INK,
    (true, false) => theme::DIM,
  };
  match galley {
    Some(g) => {
      let icon_rect = Rect::from_center_size(pos2(rect.left() + 10.0 + 7.5, rect.center().y), vec2(15.0, 15.0));
      icons::paint(p, icon_rect, icon, ink);
      p.galley_with_override_text_color(pos2(icon_rect.right() + 6.0, rect.center().y - g.size().y / 2.0), g, ink);
    },
    None => icons::paint(p, Rect::from_center_size(rect.center(), vec2(16.0, 16.0)), icon, ink),
  }
  resp.widget_info(|| egui::WidgetInfo::labeled(egui::WidgetType::Button, enabled, tip));
  let resp = resp.on_hover_text(tip);
  if enabled {
    resp.on_hover_cursor(egui::CursorIcon::PointingHand)
  } else {
    resp
  }
}

/// A small square icon button for overlays (`h-7 w-7`, `hover:bg-white/15`).
pub fn overlay_icon(ui: &mut Ui, icon: Icon, tip: &str) -> Response {
  let (rect, resp) = ui.allocate_exact_size(vec2(28.0, 28.0), Sense::click());
  let hovered = resp.hovered();
  if hovered {
    ui.painter().rect_filled(rect, theme::RADIUS, Color32::from_white_alpha(38));
  }
  let ink = if hovered { Color32::WHITE } else { Color32::from_white_alpha(217) };
  icons::paint(ui.painter(), Rect::from_center_size(rect.center(), vec2(14.0, 14.0)), icon, ink);
  resp.widget_info(|| egui::WidgetInfo::labeled(egui::WidgetType::Button, true, tip));
  resp.on_hover_text(tip).on_hover_cursor(egui::CursorIcon::PointingHand)
}

/// The round blue generate button (`GenerateIconButton`): an up arrow, a spinner while `loading`.
pub fn generate_button(ui: &mut Ui, enabled: bool, loading: bool, tip: &str) -> Response {
  let (rect, resp) = ui.allocate_exact_size(vec2(36.0, 36.0), if enabled { Sense::click() } else { Sense::hover() });
  let hovered = resp.hovered() && enabled;
  let fill = match (enabled, hovered) {
    (false, _) => theme::fade(theme::ACCENT, 0.4),
    (true, true) => theme::ACCENT_400,
    (true, false) => theme::ACCENT,
  };
  ui.painter().circle_filled(rect.center(), 18.0, fill);
  let ink = if enabled { Color32::WHITE } else { theme::fade(Color32::WHITE, 0.5) };
  let inner = Rect::from_center_size(rect.center(), vec2(18.0, 18.0));
  if loading {
    icons::paint_spinner(ui, inner, ink);
  } else {
    icons::paint(ui.painter(), inner, Icon::ArrowUp, ink);
  }
  resp.widget_info(|| egui::WidgetInfo::labeled(egui::WidgetType::Button, enabled, "Generate"));
  let resp = resp.on_hover_text(tip);
  if enabled {
    resp.on_hover_cursor(egui::CursorIcon::PointingHand)
  } else {
    resp
  }
}

/// Which of the site's block button variants.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
  /// A white block with near-black text; fades a little on hover.
  Primary,
  /// Outlined in `base-fg/40`; inverts on hover.
  Secondary,
  /// The brand blue.
  Accent,
  /// Solid red.
  Danger,
}

/// A block button with a mono upper-case label (`SIGN UP TO CREATE`, `DOWNLOAD`), at least `width`
/// wide and `height` tall.
pub fn button(ui: &mut Ui, icon: Option<Icon>, text: &str, kind: Kind, width: f32, height: f32) -> Response {
  let enabled = ui.is_enabled();
  let galley = caps(ui, text, theme::HUD_SIZE, theme::mono_bold(), theme::LABEL_SPACING, theme::INK);
  let icon_w = if icon.is_some() { 13.0 + 8.0 } else { 0.0 };
  let size = vec2((galley.size().x + icon_w + 40.0).max(width), height);
  let (rect, resp) = ui.allocate_exact_size(size, Sense::click());
  let hovered = resp.hovered() && enabled;
  let (fill, stroke, ink) = match kind {
    Kind::Primary => (theme::fade(theme::INVERT_BG, if hovered { 0.88 } else { 1.0 }), Stroke::NONE, theme::INVERT_FG),
    Kind::Accent => (if hovered { theme::ACCENT_400 } else { theme::ACCENT }, Stroke::NONE, Color32::WHITE),
    Kind::Danger => (theme::fade(theme::DANGER, if hovered { 0.85 } else { 1.0 }), Stroke::NONE, Color32::WHITE),
    Kind::Secondary if hovered => (theme::INVERT_BG, Stroke::NONE, theme::INVERT_FG),
    Kind::Secondary => (Color32::TRANSPARENT, Stroke::new(1.0, theme::LINE_STRONG), theme::INK),
  };
  let dim = |c: Color32| if enabled { c } else { theme::fade(c, 0.5) };
  let p = ui.painter();
  p.rect(rect, theme::RADIUS, dim(fill), Stroke::new(stroke.width, dim(stroke.color)), egui::StrokeKind::Inside);
  let content_w = icon_w + galley.size().x;
  let mut x = rect.center().x - content_w / 2.0;
  if let Some(icon) = icon {
    icons::paint(p, Rect::from_center_size(pos2(x + 6.5, rect.center().y), vec2(13.0, 13.0)), icon, dim(ink));
    x += icon_w;
  }
  p.galley_with_override_text_color(pos2(x, rect.center().y - galley.size().y / 2.0), galley, dim(ink));
  resp.widget_info(|| egui::WidgetInfo::labeled(egui::WidgetType::Button, enabled, text));
  if enabled {
    resp.on_hover_cursor(egui::CursorIcon::PointingHand)
  } else {
    resp
  }
}

const FOCUS_RING: &str = "focus ring";
const FOCUS_BACK: &str = "focus back";

/// Something opened from the item `token` closes: the item gets the keyboard back if it's in use.
pub fn hand_back_focus(ctx: &egui::Context, token: &str) {
  if ctx.data(|data| data.get_temp::<bool>(egui::Id::new(FOCUS_RING))).unwrap_or_default() {
    let frame = ctx.cumulative_frame_nr();
    ctx.data_mut(|data| data.insert_temp(egui::Id::new(FOCUS_BACK), (token.to_owned(), frame)));
  }
}

/// Whether the item `token` is to take the keyboard back in this frame.
pub fn takes_focus_back(ctx: &egui::Context, token: &str) -> bool {
  let frame = ctx.cumulative_frame_nr();
  // An item that isn't there in the next frame has scrolled away or is gone.
  ctx.data(|data| data.get_temp::<(String, u64)>(egui::Id::new(FOCUS_BACK))).is_some_and(|(wanted, since)| wanted == token && frame == since + 1)
}

/// A ring around the control that has the keyboard, for people who move with Tab. A click hides it.
/// Call it last in the frame, when every control is there. Text fields show their own.
pub fn focus_ring(ctx: &egui::Context) {
  let shown = egui::Id::new(FOCUS_RING);
  let (moved, clicked) = ctx.input(|i| (i.key_pressed(egui::Key::Tab), i.pointer.any_pressed()));
  if moved || clicked {
    ctx.data_mut(|data| data.insert_temp(shown, moved));
  }
  if !ctx.data(|data| data.get_temp::<bool>(shown)).unwrap_or_default() || ctx.text_edit_focused() {
    return;
  }
  let Some(control) = ctx.memory(|memory| memory.focused()).and_then(|id| ctx.read_response(id)) else {
    return;
  };
  let painter = ctx.layer_painter(control.layer_id).with_clip_rect(control.interact_rect.expand(4.0));
  painter.rect_stroke(control.rect.expand(1.0), theme::RADIUS, Stroke::new(2.0, theme::ACCENT_400), egui::StrokeKind::Outside);
}

/// Fine registration marks at a panel's corners (the landing page's section corners).
pub fn corner_marks(painter: &Painter, rect: Rect) {
  let stroke = Stroke::new(1.0, theme::LINE_STRONG);
  for c in [rect.left_top(), rect.right_top(), rect.left_bottom(), rect.right_bottom()] {
    painter.hline(c.x - 5.5..=c.x + 5.5, c.y, stroke);
    painter.vline(c.x, c.y - 5.5..=c.y + 5.5, stroke);
  }
}

/// The frame of popovers and menus: the controls surface, a hairline and a soft shadow.
pub fn popover_frame() -> Frame {
  Frame::new().fill(theme::CONTROLS).stroke(theme::hairline()).corner_radius(theme::RADIUS).shadow(theme::shadow()).inner_margin(Margin::same(4))
}

/// A popover's heading ("SELECT MODEL", "ASPECT RATIO") with a hairline under it.
pub fn menu_header(ui: &mut Ui, text: &str) {
  let galley = caps(ui, text, theme::HUD_SIZE, theme::mono_bold(), theme::LABEL_SPACING, theme::fade(theme::INK, 0.5));
  let (rect, _) = ui.allocate_exact_size(vec2(ui.available_width(), 28.0), Sense::hover());
  ui.painter().galley(pos2(rect.left() + 8.0, rect.center().y - galley.size().y / 2.0), galley, theme::INK);
}

/// What a [`menu_row`] shows at its left.
pub enum RowLead<'a> {
  None,
  Icon(Icon),
  Aspect(Option<(f32, f32)>),
  /// A 36 px tile with a model maker's logo (white texture, tinted).
  Logo(&'a egui::TextureHandle),
  /// A logo at icon size (the provider list).
  SmallLogo(&'a egui::TextureHandle),
}

/// One option in a popover: a lead, a title, an optional muted subtitle, and a check when
/// `selected` (or a chevron when `submenu`). Highlights on hover or when `highlighted`.
pub fn menu_row(ui: &mut Ui, lead: RowLead<'_>, title: &str, subtitle: Option<&str>, selected: bool, submenu: bool, highlighted: bool) -> Response {
  let enabled = ui.is_enabled();
  let h = if subtitle.is_some() { 48.0 } else { 34.0 };
  let (rect, resp) = ui.allocate_exact_size(vec2(ui.available_width(), h), Sense::click());
  let on = (resp.hovered() && enabled) || highlighted;
  let p = ui.painter();
  if on {
    p.rect_filled(rect, theme::RADIUS, theme::WASH_HOVER);
  }
  let ink = if enabled { theme::INK } else { theme::FAINT };
  let mut x = rect.left() + 8.0;
  match lead {
    RowLead::None => {},
    RowLead::Icon(icon) => {
      icons::paint(p, Rect::from_center_size(pos2(x + 8.0, rect.center().y), vec2(15.0, 15.0)), icon, ink);
      x += 26.0;
    },
    RowLead::Aspect(ratio) => {
      icons::paint_aspect(p, Rect::from_center_size(pos2(x + 8.0, rect.center().y), vec2(16.0, 16.0)), ratio, ink);
      x += 26.0;
    },
    RowLead::Logo(texture) => {
      let tile = Rect::from_center_size(pos2(x + 18.0, rect.center().y), vec2(36.0, 36.0));
      let (fill, border) = if selected { (theme::WASH_HOVER, Color32::WHITE) } else { (theme::WASH, theme::LINE) };
      p.rect(tile, theme::RADIUS, fill, Stroke::new(1.0, border), egui::StrokeKind::Inside);
      egui::Image::new(texture).tint(ink).paint_at(ui, Rect::from_center_size(tile.center(), vec2(18.0, 18.0)));
      x += 46.0;
    },
    RowLead::SmallLogo(texture) => {
      egui::Image::new(texture).tint(ink).paint_at(ui, Rect::from_center_size(pos2(x + 8.0, rect.center().y), vec2(15.0, 15.0)));
      x += 26.0;
    },
  }
  let title_font = FontId::new(13.5, theme::medium());
  match subtitle {
    Some(sub) => {
      p.text(pos2(x, rect.center().y - 8.0), Align2::LEFT_CENTER, title, title_font, ink);
      p.text(pos2(x, rect.center().y + 8.0), Align2::LEFT_CENTER, sub, FontId::new(11.5, egui::FontFamily::Proportional), theme::MUTED);
    },
    None => {
      p.text(pos2(x, rect.center().y), Align2::LEFT_CENTER, title, title_font, ink);
    },
  }
  let trail = Rect::from_center_size(pos2(rect.right() - 14.0, rect.center().y), vec2(13.0, 13.0));
  if selected {
    icons::paint(p, trail, Icon::Check, theme::INK);
  } else if submenu {
    icons::paint(p, trail, Icon::ChevronRight, theme::DIM);
  }
  resp.widget_info(|| egui::WidgetInfo::selected(egui::WidgetType::Button, enabled, selected, title));
  if enabled {
    resp.on_hover_cursor(egui::CursorIcon::PointingHand)
  } else {
    resp
  }
}

/// Paints `fg` over `bg` (for hover fills on opaque surfaces).
pub fn blend(bg: Color32, fg: Color32) -> Color32 {
  let a = fg.a() as f32 / 255.0;
  let mix = |b: u8, f: u8| (b as f32 * (1.0 - a) + f as f32 * a).round() as u8;
  let fg = fg.to_srgba_unmultiplied();
  Color32::from_rgb(mix(bg.r(), fg[0]), mix(bg.g(), fg[1]), mix(bg.b(), fg[2]))
}

/// A thin square progress bar (`h-1 bg-white/10`, filled in `primary-400`).
pub fn progress_bar(painter: &Painter, rect: Rect, fraction: f32) {
  painter.rect_filled(rect, CornerRadius::same(2), theme::WASH_HOVER);
  let fill = Rect::from_min_size(rect.min, vec2(rect.width() * fraction.clamp(0.0, 1.0), rect.height()));
  painter.rect_filled(fill, CornerRadius::same(2), theme::ACCENT_400);
}

/// A heading in the display face (Archivo 620, tracked in like the site's `tracking-[-0.03em]`).
pub fn heading(text: &str, size: f32) -> egui::RichText {
  egui::RichText::new(text).size(size).family(theme::display()).color(theme::INK).extra_letter_spacing(-0.03 * size)
}

/// A square modal on the panel surface with a dimmed backdrop. Returns whether it asked to close
/// (backdrop click or Escape). One that opens goes in front of those already open.
pub fn modal(ctx: &egui::Context, id: egui::Id, width: f32, content: impl FnOnce(&mut Ui)) -> bool {
  let frame = Frame::new().fill(theme::PANEL).stroke(theme::hairline()).inner_margin(Margin::same(16)).shadow(theme::shadow());
  // egui raises an area when it opens. If the press on the modal below was handled in the same
  // frame, that one is raised too and the two keep their old order, so raise this one once more.
  let layer = egui::Modal::default_area(id).layer();
  let just_opened = id.with("just-opened");
  if !ctx.memory(|m| m.areas().visible_last_frame(&layer)) {
    ctx.data_mut(|d| d.insert_temp(just_opened, true));
    ctx.request_repaint();
  } else if ctx.data(|d| d.get_temp::<bool>(just_opened)).is_some() {
    ctx.move_to_top(layer);
    // A second press in this frame raises the modal below again.
    if ctx.input(|i| i.pointer.any_pressed()) {
      ctx.request_repaint();
    } else {
      ctx.data_mut(|d| d.remove_temp::<bool>(just_opened));
    }
  }
  let resp = egui::Modal::new(id).frame(frame).backdrop_color(Color32::from_black_alpha(153)).show(ctx, |ui| {
    ui.set_width(width.min(ctx.content_rect().width() - 48.0));
    content(ui);
  });
  resp.should_close()
}

/// A mono link with an ↗: muted, brighter on hover. Opens `url` in the browser.
pub fn hud_link(ui: &mut Ui, text: &str, url: &str) -> Response {
  let galley = caps(ui, &format!("{text} \u{2197}"), theme::HUD_SIZE, theme::mono(), theme::HUD_SPACING, theme::MUTED);
  let (rect, resp) = ui.allocate_exact_size(vec2(galley.size().x, galley.size().y.max(24.0)), Sense::click());
  resp.widget_info(|| egui::WidgetInfo::labeled(egui::WidgetType::Link, true, text));
  let color = if resp.hovered() { theme::INK_STRONG } else { theme::MUTED };
  ui.painter().galley_with_override_text_color(rect.center() - galley.size() * 0.5, galley, color);
  let resp = resp.on_hover_text(url).on_hover_cursor(egui::CursorIcon::PointingHand);
  if resp.clicked() {
    ui.ctx().open_url(egui::OpenUrl::new_tab(url));
  }
  resp
}

#[cfg(test)]
mod tests {
  use super::*;
  use egui_kittest::Harness;

  /// A quick tap is pressed and released within one frame. A confirmation opened that way used
  /// to come up behind the viewer it belongs to, where nothing could be pressed any more.
  #[test]
  fn a_modal_opens_in_front_of_the_one_it_came_from_every_time() {
    #[derive(Default)]
    struct Shown {
      viewer: bool,
      question: bool,
    }
    let mut harness = Harness::new_ui_state(
      |ui, shown: &mut Shown| {
        if shown.viewer {
          modal(ui.ctx(), egui::Id::new("viewer"), 400.0, |ui| {
            ui.label("Viewer");
          });
        }
        if shown.question {
          modal(ui.ctx(), egui::Id::new("question"), 200.0, |ui| {
            ui.label("Sure?");
          });
        }
      },
      Shown::default(),
    );
    let layer = |id: &str| egui::Modal::default_area(egui::Id::new(id)).layer();
    for time in 1..=3 {
      harness.state_mut().viewer = true;
      harness.run();
      // Pressing a button in the viewer raises the viewer, in the frame that opens the question.
      harness.ctx.move_to_top(layer("viewer"));
      harness.state_mut().question = true;
      harness.run();
      let order: Vec<_> = harness.ctx.memory(|m| m.layer_ids().collect());
      let place = |id: &str| order.iter().position(|l| *l == layer(id));
      assert!(place("question") > place("viewer"), "behind the viewer on opening {time}");
      *harness.state_mut() = Shown::default();
      harness.run();
    }
  }
}
