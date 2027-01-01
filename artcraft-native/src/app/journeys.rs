//! What people do with their pod, done in the whole app against a local ArtCraft and pod.

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use egui::accesskit::Role;
use egui_kittest::Harness;
use egui_kittest::kittest::{NodeT, Queryable};

use super::ArtcraftApp;
use crate::backend::pod::tests::World;

const PICTURE: &str = "Image: a prompt";

#[test]
fn a_small_window_keeps_my_pod_clear_of_the_account_button() {
  let mut person = Person::without_pod();
  person.app.set_size(egui::vec2(960.0, 640.0));
  person.settle();
  let page = person.app.get_by_label("My pod").rect();
  let account = person.app.get_by_label("Alice: settings").rect();
  assert!(page.bottom() <= account.top(), "clicking My pod would open settings");
  person.click("My pod");
  assert!(person.shows("Connect pod"));
}

#[test]
fn a_small_window_keeps_address_help_and_actions_together() {
  let mut person = Person::without_pod();
  person.click("My pod");
  person.app.state_mut().sidebar_open = false;
  person.app.set_size(egui::vec2(390.0, 640.0));
  person.settle();
  person.app.get_by_label("Your pod provider").focus();
  person.app.step();
  person.app.get_by_label("Your pod provider").type_text("jane@example.com");
  person.app.step();
  person.press(egui::Key::Enter);
  let error = person.app.get_by_label_contains("That looks like an e-mail address").rect();
  let connect = person.app.get_by_label("Connect pod").rect();
  assert!(connect.top() > error.bottom());
  let field = person.app.get_by_label("Your pod provider").rect();
  let header = person.app.get_by_label("Assets").rect();
  let form = person
    .app
    .output()
    .shapes
    .iter()
    .find_map(|s| match &s.shape {
      egui::Shape::Rect(r) if r.rect.contains_rect(field) && r.rect.contains_rect(error) && r.rect.top() > header.bottom() => Some(r.rect),
      _ => None,
    })
    .expect("address and advice are in the same panel");
  assert!(person.app.ctx.content_rect().contains_rect(form));
  assert!(form.contains_rect(connect), "the error pushed Connect pod through the border");
  let help = person.app.get_by_label("Get a pod");
  assert_eq!(help.accesskit_node().role(), Role::Link);
  assert!(form.contains_rect(help.rect()));
}

#[test]
fn a_narrow_empty_pod_keeps_its_message_inside_the_border() {
  let mut person = Person::with_pod();
  person.click("My pod");
  person.sees("Nothing here yet");
  person.app.state_mut().sidebar_open = false;
  person.app.set_size(egui::vec2(320.0, 600.0));
  person.settle();
  let title = person.app.get_by_label("My pod").rect();
  let message = person.app.get_by_label_contains("Nothing here yet").rect();
  let bar = person.app.get_by_label("Pod settings").rect();
  let border = person
    .app
    .output()
    .shapes
    .iter()
    .find_map(|shape| match &shape.shape {
      egui::Shape::Rect(r) if !r.stroke.is_empty() && r.rect.top() > bar.bottom() && r.rect.contains_rect(title) => Some(r.rect),
      _ => None,
    })
    .expect("the panel below the pod controls");
  assert!(person.app.ctx.content_rect().contains_rect(border));
  assert!(border.contains_rect(message), "the border cuts across the explanation");
}

#[test]
fn a_small_window_shows_the_pod_controls_when_settings_open() {
  let mut person = Person::with_pod();
  person.click("My pod");
  person.sees("Nothing here yet");
  for size in [egui::vec2(390.0, 740.0), egui::vec2(960.0, 640.0)] {
    person.app.state_mut().sidebar_open = size.x > 600.0;
    person.app.set_size(size);
    person.settle();
    person.click("Pod settings");
    for name in ["Log out", "Pause", "Disconnect"] {
      let button = person.app.get_by_label(name).rect();
      assert!(person.app.ctx.content_rect().contains_rect(button), "{name} is off screen at {size:?}");
    }
    person.press(egui::Key::Escape);
  }
}

#[test]
fn a_first_visit_says_what_a_pod_is_for_and_catches_a_wrong_address() {
  let mut person = Person::without_pod();
  person.click("My pod");
  person.sees("Keep your own copy of everything you make");
  assert!(person.app.get_by_label("Connect pod").accesskit_node().is_disabled());

  person.app.get_by_label("Your pod provider").focus();
  person.app.step();
  person.app.get_by_label("Your pod provider").type_text("jane@example.com");
  person.app.step();
  person.press(egui::Key::Enter);
  person.sees("That looks like an e-mail address");
  assert!(person.app.get_by_label("Your pod provider").is_focused(), "ready to be put right");
  person.app.get_by_label("Your pod provider").type_text("x");
  person.stops_seeing("That looks like an e-mail address");
}

/// Used to stay empty until the page was left and opened again.
#[test]
fn my_pod_fills_while_it_is_open() {
  let mut person = Person::with_pod();
  person.click("My pod");
  person.sees("Nothing here yet");
  person.world.lock().unwrap().add("a", "one");
  person.world.lock().unwrap().add_file("cube", "dimensional", "obj", b"o Cube\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n");
  person.app.state().backend.pod().nudge();
  person.sees(PICTURE);
  person.sees("3D model: a prompt");
  person.sees("2 items saved. Up to date.");

  person.click("Title of cube, 3D model: a prompt");
  person.sees("Title of cube");
  person.sees("Download");
}

#[test]
fn pictures_made_in_one_second_stay_newest_first_after_signing_in_again() {
  let mut person = Person::with_pod();
  person.click("My pod");
  person.sees("Nothing here yet");
  for (name, millis, count) in [("early", "120", 1), ("later", "460", 2), ("together", "460", 3), ("last", "910", 4)] {
    person.world.lock().unwrap().add_at(name, &format!("2026-12-20T00:00:00.{millis}Z"));
    person.app.state().backend.pod().nudge();
    person.sees_pictures(count);
  }
  person.sees("4 items saved. Up to date.");
  person.open(PICTURE, 0);
  assert!(person.shows("Title of last"), "the newest picture should come first");
  person.press(egui::Key::Escape);
  let before = person.app.state().pod_page.ordered_tokens();
  person.sign_in_as("bob");
  person.stops_seeing(PICTURE);
  person.sign_in_as("alice");
  person.sees_pictures(4);
  assert!(person.app.state().pod_page.ordered_tokens() == before, "reloading the same pictures changed their order");
  person.open(PICTURE, 3);
  person.sees("Title of early");
}

#[test]
fn a_skipped_file_is_reported_on_the_page_with_the_saved_picture() {
  let mut person = Person::with_pod();
  person.world.lock().unwrap().add_file("study", "project", "json", &[]);
  person.world.lock().unwrap().add_file("sky", "image", "png", &png([64, 85, 154]));
  person.app.state().backend.pod().nudge();
  person.click("My pod");
  person.sees(PICTURE);
  person.sees("1 item saved.");
  person.stops_seeing("Copying ");
  assert!(!person.shows("Up to date"), "the project could not be saved");
  assert!(person.app.query_all_by_label_contains("1 item skipped").any(|node| node.accesskit_node().role() == Role::Label));
  assert!(person.shows("file size or type"));
  assert!(!person.shows("Try again"), "retrying cannot change the format");
}

#[test]
fn the_viewer_explains_why_two_identical_items_have_one_pod_copy() {
  let mut person = Person::with_pod();
  for (name, color) in [("sky", [12, 60, 180]), ("dawn", [181, 90, 91]), ("echo", [181, 90, 91])] {
    person.world.lock().unwrap().add_file(name, "image", "png", &png(color));
  }
  person.app.state().backend.pod().nudge();
  person.click("My pod");
  person.sees("2 items saved. Up to date.");
  person.sees_pictures(2);
  person.open(PICTURE, 0);
  person.sees("Download");
  assert!(person.shows("ArtCraft linked 2 items to this copy."));
  person.click("Next item");
  person.sees("Title of sky");
  assert!(!person.shows("items to this copy"));
}

/// The same card stays reachable while the picture is drawn, then uses it in both layouts.
#[test]
fn a_model_gets_a_picture_on_its_card() {
  let mut person = Person::with_pod();
  let turn = person.app.state().cache.files().reading.try_acquire_owned().unwrap();
  person.world.lock().unwrap().add_file("wedge", "dimensional", "obj", b"v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n");
  person.app.state().backend.pod().nudge();
  person.click("My pod");
  let name = "Title of wedge, 3D model: a prompt";
  person.sees(name);
  person.app.get_by_label(name).focus();
  person.settle();
  assert!(person.card_picture(name).is_none(), "the reader is busy");
  drop(turn);
  let start = Instant::now();
  let picture = loop {
    person.app.step();
    if let Some(picture) = person.card_picture(name) {
      break picture;
    }
    assert!(start.elapsed() < Duration::from_secs(20), "no preview on the card");
    std::thread::sleep(Duration::from_millis(5));
  };
  assert!(person.app.get_by_label(name).is_focused());
  // Even a white preview must leave the full title legible.
  let shapes = &person.app.output().shapes;
  let (at, title) = shapes
    .iter()
    .enumerate()
    .find_map(|(at, shape)| match &shape.shape {
      egui::Shape::Text(text) if text.galley.text() == "Title of wedge" => Some((at, text)),
      _ => None,
    })
    .unwrap();
  let card = person.app.get_by_label(name).rect();
  let ink = title.visual_bounding_rect();
  let base = shapes[..at]
    .iter()
    .rev()
    .find_map(|shape| match &shape.shape {
      egui::Shape::Rect(r) if card.contains_rect(r.rect) && r.rect.contains_rect(ink) => Some(r.fill),
      _ => None,
    })
    .unwrap_or_default();
  let luminance = |color, background| {
    let [r, g, b, a] = egui::Rgba::from(color).to_array();
    0.2126 * r + 0.7152 * g + 0.0722 * b + (1.0 - a) * background
  };
  let background = luminance(base, 1.0);
  let foreground = luminance(title.galley.job.sections[0].format.color, background);
  assert!((foreground + 0.05) / (background + 0.05) >= 4.5, "the title fades into a bright preview");
  person.click("List view");
  assert_eq!(person.card_picture(name), Some(picture), "the row uses the same picture");
}

#[test]
fn a_model_card_still_has_a_readable_name_after_closing_the_viewer() {
  let mut person = Person::with_pod();
  person.world.lock().unwrap().add_file("glaze", "dimensional", "obj", b"v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n");
  person.app.state().backend.pod().nudge();
  person.click("My pod");
  let name = "Title of glaze, 3D model: a prompt";
  person.sees("1 item saved. Up to date.");
  person.sees(name);
  person.app.state_mut().sidebar_open = false;
  person.app.set_size(egui::vec2(320.0, 650.0));
  person.settle();
  // The test server has no generation catalog. Its temporary notice can cover the first card.
  person.stops_seeing("Couldn't load");
  person.settle();
  person.click(name);
  assert!(person.app.state().lightbox.is_some());
  person.sees("Title of glaze. 3D model");
  person.sees("Download");
  person.press(egui::Key::Escape);
  person.stops_seeing("Title of glaze. 3D model");
  person.app.remove_cursor();
  person.settle();
  let card = person.app.get_by_label(name).rect();
  let words = |label: &str| {
    person
      .app
      .output()
      .shapes
      .iter()
      .find_map(|shape| match &shape.shape {
        egui::Shape::Text(text) if text.galley.text() == label => Some(text.visual_bounding_rect()),
        _ => None,
      })
      .unwrap_or_else(|| panic!("missing text on model card: {label}"))
  };
  let title = words("Title of glaze");
  let last = words("LAST VIEWED");
  assert!(card.contains_rect(title) && card.contains_rect(last));
  assert!(!title.intersects(last), "the badge covers the model name");
}

#[test]
fn labels_on_a_hovered_pod_card_leave_room_for_its_actions() {
  let mut person = Person::with_pod();
  person.world.lock().unwrap().add_file("sky", "image", "png", &png([44, 85, 150]));
  person.app.state().backend.pod().nudge();
  person.click("My pod");
  person.sees("1 item saved. Up to date.");
  person.sees(PICTURE);
  person.stops_seeing("Couldn't load");
  person.app.state_mut().sidebar_open = false;
  person.app.state_mut().pod_page.feed.items[0].model_id = Some("studio".to_owned());
  for width in [1380.0, 320.0] {
    person.app.set_size(egui::vec2(width, 700.0));
    person.settle();
    let card = person.app.get_by_label(PICTURE).rect();
    person.app.get_by_label(PICTURE).hover();
    person.settle();
    let first_action = person.app.get_by_label("Recreate").rect();
    let last_action = person.app.get_by_label("Download").rect();
    assert!(card.contains_rect(first_action) && card.contains_rect(last_action));
    for label in ["Image", "Studio"] {
      let text = person.app.output().shapes.iter().find_map(|s| match &s.shape {
        egui::Shape::Text(text) if text.galley.text() == label => Some(text.visual_bounding_rect()),
        _ => None,
      });
      if width > 1000.0 {
        assert!(text.is_some(), "room to show {label}");
      }
      if let Some(text) = text {
        assert!(card.contains_rect(text) && text.right() < first_action.left(), "{label} crosses the buttons or the next card at {width}");
      }
    }
  }
}

/// Models could only be downloaded.
#[test]
fn a_3d_model_opens_and_turns() {
  let mut person = Person::with_pod();
  person.world.lock().unwrap().add_file("slab", "dimensional", "obj", b"v -9 0 -1\nv 9 0 -1\nv 9 0 1\nv -9 0 1\nv -9 .1 -1\nv 9 .1 -1\nf 1 2 3 4\nf 1 2 6 5\n");
  person.world.lock().unwrap().add_file("odd", "dimensional", "obj", b"o Odd\nv 0 0 0\nv 0 0 0\nv 0 0 0\nf 1 2 3\n");
  person.app.state().backend.pod().nudge();
  person.click("My pod");
  person.sees("2 items saved. Up to date.");
  let slab = "Title of slab. 3D model";
  let label = "Title of slab, 3D model: a prompt";
  person.sees(label);
  assert_eq!(person.app.query_all_by_label_contains("3D model: a prompt").nth(1).unwrap().accesskit_node().label().as_deref(), Some(label));
  person.click(label);
  person.sees(slab);
  person.model_stands_still();
  let first = person.model_view();

  // By keyboard: the arrows turn it instead of leading to the next item.
  person.app.get_by_label_contains(slab).focus();
  person.settle();
  person.press(egui::Key::ArrowLeft);
  person.press(egui::Key::ArrowUp);
  person.sees(slab);
  person.model_stands_still();
  let turned = person.model_view();
  assert_ne!(turned, first);
  assert!(person.app.get_by_label_contains(slab).is_focused());
  person.app.key_press_modifiers(egui::Modifiers::SHIFT, egui::Key::ArrowRight);
  person.model_stands_still();
  assert_ne!(person.model_view(), turned, "Shift moves it");
  person.press(egui::Key::Num0);
  person.model_stands_still();
  assert_eq!(person.model_view(), first);

  // By mouse.
  let middle = person.app.get_by_label_contains(slab).rect().center();
  person.app.drag_at(middle);
  person.app.step();
  person.app.hover_at(middle + egui::vec2(80.0, 0.0));
  person.app.step();
  person.app.drop_at(middle + egui::vec2(80.0, 0.0));
  person.model_stands_still();
  assert_ne!(person.model_view(), first);
  person.click("Back to the first view");
  person.model_stands_still();
  assert_eq!(person.model_view(), first);
  person.click("Zoom in");
  person.model_stands_still();
  assert_ne!(person.model_view(), first);

  // One that can't be shown says so, and the way on is still there.
  person.click("Previous item");
  person.sees("This 3D model couldn't be read");
  person.sees("Download");
  assert!(!person.shows("Try again"));
  person.click("Next item");
  person.sees(slab);
}

#[test]
fn a_point_cloud_in_my_pod_has_a_preview_and_turns_by_keyboard() {
  let mut person = Person::with_pod();
  let scan = b"ply\nformat ascii 1.0\nelement vertex 4\nproperty float x\nproperty float y\nproperty float z\nend_header\n-1 0 0\n1 0 0\n0 1 0\n0 0 .5\n";
  person.world.lock().unwrap().add_file("scan", "dimensional", "ply", scan);
  person.app.state().backend.pod().nudge();
  person.click("My pod");
  let card = "Title of scan, 3D model: a prompt";
  person.sees(card);
  let start = Instant::now();
  while person.card_picture(card).is_none() {
    assert!(start.elapsed() < Duration::from_secs(20), "no picture of the scan");
    person.app.step();
    std::thread::sleep(Duration::from_millis(5));
  }
  person.click(card);
  person.sees("point cloud");
  person.model_stands_still();
  let initial = person.model_view();
  person.app.get_by_label_contains("point cloud").focus();
  person.settle();
  person.press(egui::Key::ArrowRight);
  person.model_stands_still();
  assert!(person.model_view() != initial, "the scan turns");
  person.press(egui::Key::Num0);
  person.model_stands_still();
  assert!(person.model_view() == initial, "the scan returns to its initial view");
  person.sees("Download");
}

#[test]
fn a_generator_outage_is_distinct_from_the_model_being_viewed() {
  let mut person = Person::with_pod();
  person.click("My pod");
  person.app.state_mut().sidebar_open = false;
  person.app.set_size(egui::vec2(390.0, 720.0));
  person.world.lock().unwrap().add_file("tile", "dimensional", "obj", b"v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n");
  person.app.state().backend.pod().nudge();
  person.click("Title of tile, 3D model: a prompt");
  person.model_stands_still();
  let ctx = person.app.ctx.clone();
  let app = person.app.state_mut();
  // Clear any earlier launch notices from the stub before this particular reply.
  app.toasts = Default::default();
  app.models_retry_at = None;
  app.handle_event(&ctx, crate::backend::Event::Models(crate::backend::Modality::Image, Err("HTTP 404 Not Found".into())));
  person.settle();
  let notice = person.app.get_by_label_contains("Couldn't load");
  let text = notice.accesskit_node().label().or_else(|| notice.value()).unwrap();
  assert!(text.contains("image") && text.contains("try again"), "{text}");
  assert!(ctx.content_rect().contains_rect(notice.rect()));
  for control in ["Title of tile. 3D model", "Zoom in", "Download"] {
    assert!(!notice.rect().intersects(person.app.get_by_label_contains(control).rect()), "{control}");
  }
}

#[test]
fn a_3d_model_is_asked_for_again_when_the_pod_is_back() {
  let mut person = Person::with_pod();
  person.world.lock().unwrap().add_file("cube", "dimensional", "obj", b"o Cube\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n");
  person.app.state().backend.pod().nudge();
  person.click("My pod");
  person.sees("3D model: a prompt");
  person.world.lock().unwrap().fail("GET", ".obj", 503);
  person.click("Title of cube, 3D model: a prompt");
  person.sees("Your pod can't be reached right now.");
  person.world.lock().unwrap().recover();
  person.click("Try again");
  person.sees("Title of cube. 3D model");
}

#[test]
fn on_a_phone_the_picture_has_room_between_the_arrows_and_above_its_actions() {
  let mut person = Person::with_pod();
  for (name, color) in [("morning", [255, 0, 0]), ("noon", [0, 255, 0]), ("evening", [0, 0, 255])] {
    person.world.lock().unwrap().add_file(name, "image", "png", &png(color));
  }
  person.app.state().backend.pod().nudge();
  person.click("My pod");
  person.sees_pictures(3);
  person.app.state_mut().sidebar_open = false;
  person.app.set_size(egui::vec2(390.0, 740.0));
  person.settle();
  person.open(PICTURE, 1);
  person.sees("Title of noon");
  let previous = person.app.get_by_label("Previous item").rect();
  let next = person.app.get_by_label("Next item").rect();
  assert!(previous.right() < next.left(), "the arrow buttons are reversed");
  person.sees("Image, Title of noon");
  let image = person.app.get_by_label("Image, Title of noon");
  assert_eq!(image.accesskit_node().role(), Role::Image);
  assert!(image.rect().width() > person.app.ctx.content_rect().width() / 2.0);
  for name in ["Download", "Recreate", "Make Video"] {
    let action = person.app.get_by_label(name).rect();
    assert!(person.app.ctx.content_rect().contains_rect(action) && action.top() > image.rect().bottom(), "{name} is out of reach");
  }
  person.click("Next item");
  person.sees("Title of morning");
  person.press(egui::Key::Escape);
  person.stops_seeing("Download");
}

#[test]
fn on_a_phone_audio_controls_fit_in_both_pod_views() {
  // A sample of silence in a mono PCM WAV written here for this test.
  let silent = b"RIFF&\0\0\0WAVEfmt \x10\0\0\0\x01\0\x01\0\x40\x1f\0\0\x80\x3e\0\0\x02\0\x10\0data\x02\0\0\0\0\0";
  let mut person = Person::with_pod();
  person.world.lock().unwrap().add_file("wind", "audio", "wav", silent);
  person.app.state().backend.pod().nudge();
  person.click("My pod");
  person.sees("Volume");
  person.app.state_mut().sidebar_open = false;
  person.app.set_size(egui::vec2(390.0, 740.0));
  person.settle();
  for layout in ["Grid view", "List view"] {
    person.click(layout);
    let play = person.app.get_by_label("Play").rect();
    let volume = person.app.get_by_label("Volume").rect();
    for shape in &person.app.output().shapes {
      let egui::Shape::Text(text) = &shape.shape else {
        continue;
      };
      if text.galley.text().contains(" / ") {
        assert!(!play.intersects(text.visual_bounding_rect()), "time covers Play in {layout}");
      }
    }
    let seek = person.app.get_by_label("Seek").rect();
    assert!(play.right() < seek.left() && seek.right() < volume.left());
  }
}

#[test]
fn things_in_the_pod_are_found_by_name_and_kind() {
  let mut person = Person::with_pod();
  for name in ["harbour", "forest", "harbour-night"] {
    person.world.lock().unwrap().add(name, name);
  }
  person.world.lock().unwrap().add_file("harbour-crane", "dimensional", "obj", b"o Crane\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n");
  person.app.state().backend.pod().nudge();
  person.click("My pod");
  person.sees("4 items saved. Up to date.");
  let pictures = |person: &Person| person.app.query_all_by_label(PICTURE).count();

  person.app.key_press_modifiers(egui::Modifiers::COMMAND, egui::Key::F);
  person.settle();
  let field = person.app.get_by_label("Search my pod");
  assert!(field.is_focused(), "Ctrl+F goes to the search");
  field.type_text("HARBOUR december");
  person.sees("3 items found");
  assert_eq!(pictures(&person), 2);
  person.click("Images");
  person.sees("2 items found");
  assert!(!person.shows("3D model: a prompt"));

  // The viewer stays among what was found.
  person.open(PICTURE, 0);
  person.sees("Title of harbour-night");
  person.click("Next item");
  person.stops_seeing("harbour-night");
  assert!(!person.app.query_all_by_label("Next item").any(|_| true), "the forest isn't one of them");
  person.press(egui::Key::Escape);

  person.app.get_by_label("Search my pod").focus();
  person.settle();
  person.app.get_by_label("Search my pod").type_text(" zebra");
  person.sees("None of the images in your pod match");
  person.click("Show everything");
  person.sees("3D model: a prompt");
  assert_eq!(pictures(&person), 3);
}

#[test]
fn an_unavailable_month_keeps_its_place_while_other_creations_arrive() {
  let mut person = Person::with_pod();
  person.click("My pod");
  person.sees("Nothing here yet");
  {
    let mut world = person.world.lock().unwrap();
    world.add_earlier("older");
    world.fail("HEAD", "/2026/11/", 503);
    world.add("current", "current");
  }
  person.app.state().backend.pod().nudge();
  person.sees("1 item saved, 1 waiting.");
  person.sees(PICTURE);
  person.app.get_by_label("Search my pod").focus();
  person.settle();
  person.world.lock().unwrap().add("later", "later");
  person.app.state().backend.pod().nudge();
  person.sees("2 items saved, 1 waiting.");
  assert!(person.app.get_by_label("Search my pod").is_focused());
  person.world.lock().unwrap().recover();
  person.click("Try again");
  person.sees("3 items saved. Up to date.");
  person.sees_pictures(3);
}

#[test]
fn a_message_leaves_the_pod_controls_free_at_both_widths() {
  const NOTICE: &str = "The download finished and the file is ready to open.";
  let mut person = Person::with_pod();
  {
    let mut world = person.world.lock().unwrap();
    world.add("pending", "first");
    world.fail("GET", "/cdn/pending.png", 503);
    world.add("other", "second");
  }
  person.app.state().backend.pod().nudge();
  person.click("My pod");
  person.sees("1 item saved, 1 waiting.");
  person.sees("Search my pod");
  for width in [960.0, 390.0] {
    let size = egui::vec2(width, 740.0);
    person.app.state_mut().sidebar_open = width > 600.0;
    person.app.set_size(size);
    person.app.state_mut().toasts.success(NOTICE);
    person.settle();
    let screen = egui::Rect::from_min_size(egui::Pos2::ZERO, size);
    let message = person.app.get_by_label(NOTICE).rect();
    assert!(screen.contains_rect(message));
    for name in ["Try again", "Pod settings", "Search my pod", "Images", "3D models"] {
      let control = person.app.get_by_label(name).rect();
      assert!(screen.contains_rect(control), "{name} must stay on screen at {width}");
      assert!(control.bottom() <= message.top(), "{name} must stay clear of messages at {width}");
    }
  }
  person.world.lock().unwrap().recover();
  person.click("Try again");
  person.sees("2 items saved. Up to date.");
}

#[test]
fn a_pod_that_was_down_catches_up_when_asked() {
  let mut person = Person::with_pod();
  person.world.lock().unwrap().add("a", "one");
  person.app.state().backend.pod().nudge();
  person.click("My pod");
  person.sees("1 item saved. Up to date.");

  person.world.lock().unwrap().fail("", "/alice/", 503);
  person.world.lock().unwrap().add("b", "two");
  person.app.state().backend.pod().nudge();
  person.sees("Your pod can't be reached right now");
  assert!(person.app.query_by_label(PICTURE).is_some(), "what was there still shows");

  person.world.lock().unwrap().recover();
  person.click("Try again");
  person.sees("2 items saved. Up to date.");
}

/// The items after the first were missing under "Up to date" until the page was opened again.
#[test]
fn a_page_opened_while_the_pod_is_down_shows_everything_later() {
  let mut person = Person::with_pod();
  for n in 0..3 {
    person.world.lock().unwrap().add(&format!("i{n}"), &format!("{n}"));
  }
  person.app.state().backend.pod().nudge();
  person.sees("Your pod: 3 items saved. Up to date.");
  person.world.lock().unwrap().fail("", "/alice/", 503);
  person.click("My pod");
  person.sees("Your pod can't be reached right now.");
  person.world.lock().unwrap().add("new", "new");
  person.app.state().backend.pod().nudge();
  person.sees("Your pod can't be reached right now. Copying carries on");

  person.world.lock().unwrap().recover();
  person.click("Try again");
  person.sees("4 items saved. Up to date.");
  person.sees_pictures(4);
}

/// Other trouble with the pod than being out of reach took the page's only way to load away.
#[test]
fn a_pod_that_comes_back_shared_is_still_shown() {
  let mut person = Person::with_pod();
  person.world.lock().unwrap().add("a", "one");
  person.app.state().backend.pod().nudge();
  person.sees("Your pod: 1 item saved. Up to date.");
  person.world.lock().unwrap().fail("", "/alice/", 503);
  person.click("My pod");
  person.sees("Your pod can't be reached right now.");
  person.world.lock().unwrap().add("b", "two");
  person.app.state().backend.pod().nudge();
  person.sees("Your pod can't be reached right now. Copying carries on");

  person.world.lock().unwrap().recover();
  person.world.lock().unwrap().open = true;
  person.click("Try again");
  person.sees("Other people can see");
  person.sees(PICTURE);
}

/// With one month that can't be read, the page went blank with every item that arrived.
#[test]
fn an_arrival_does_not_start_a_page_with_pictures_over() {
  let mut person = Person::with_pod();
  person.world.lock().unwrap().add("a", "one");
  person.app.state().backend.pod().nudge();
  person.click("My pod");
  person.sees("1 item saved. Up to date.");
  person.sees(PICTURE);
  person.app.state_mut().pod_page.error = Some("A month can't be read.".into());
  let before = person.app.state().pod_page.generation;
  person.world.lock().unwrap().add("b", "two");
  person.app.state().backend.pod().nudge();
  person.sees("2 items saved. Up to date.");
  assert_eq!(person.app.state().pod_page.generation, before);
  person.sees_pictures(2);
}

#[test]
fn my_pod_waits_for_the_cards_before_saying_it_is_up_to_date() {
  let mut person = Person::with_pod();
  for name in ["day", "night"] {
    person.world.lock().unwrap().add(name, name);
  }
  person.app.state().backend.pod().nudge();
  person.sees("2 items saved. Up to date.");
  let (asked, reply) = person.world.lock().unwrap().hold_reply("GET", "-december-listing");
  person.click("My pod");
  asked.recv_timeout(Duration::from_secs(10)).unwrap();
  person.settle();
  let premature = person.shows("Up to date.");
  reply.send(()).unwrap();
  assert!(!premature, "the page was still waiting for its items");
  person.sees("2 items saved. Up to date.");
  assert_eq!(person.app.query_all_by_label(PICTURE).count(), 2);
}

#[test]
fn pod_status_keeps_the_whole_warning_visible_above_the_pictures() {
  let mut person = Person::with_pod();
  person.click("My pod");
  person.world.lock().unwrap().add("home", "rain");
  person.app.state().backend.pod().nudge();
  person.sees(PICTURE);
  person.world.lock().unwrap().open = true;
  person.world.lock().unwrap().add("away", "snow");
  person.app.state().backend.pod().nudge();
  person.sees("Other people can see");
  for width in [390.0, 960.0] {
    person.app.state_mut().sidebar_open = width > 600.0;
    person.app.set_size(egui::vec2(width, 640.0));
    person.settle();
    let (clip, message) = person
      .app
      .output()
      .shapes
      .iter()
      .find_map(|s| match &s.shape {
        egui::Shape::Text(t) if t.galley.text().contains("Other people can see") => Some((s.clip_rect, t)),
        _ => None,
      })
      .expect("sharing warning on the page");
    assert!(!message.galley.elided, "the count hides the warning at {width}");
    let text = message.visual_bounding_rect();
    assert!(clip.contains_rect(text));
    assert!(text.bottom() < person.app.get_by_label("Search my pod").rect().top());
    for button in ["Try again", "Pod settings"] {
      assert!(!text.intersects(person.app.get_by_label(button).rect()));
    }
  }
}

#[test]
fn pod_status_does_not_promise_to_copy_while_paused() {
  let mut person = Person::with_pod();
  person.click("My pod");
  person.sees("Nothing here yet");
  person.click("Pod settings");
  person.click("Pause");
  person.press(egui::Key::Escape);
  person.sees("Copying is paused.");
  assert!(!person.shows("is copied here"));
  person.click("Resume");
  person.sees("New creations will be copied here.");
}

#[test]
fn pod_status_messages_leave_the_way_out_of_the_account_clear() {
  let mut person = Person::with_pod();
  person.click("My pod");
  person.app.state_mut().sidebar_open = false;
  person.app.set_size(egui::vec2(390.0, 740.0));
  person.settle();
  person.click("Pod settings");
  let message = "A message about a download from the last page.";
  person.app.state_mut().toasts.success(message);
  person.settle();
  let notice = person.app.get_by_label(message).rect();
  for name in ["Log out", "Pause", "Disconnect"] {
    assert!(!person.app.get_by_label(name).rect().intersects(notice), "{name} covered by a notice");
  }
}

#[test]
fn each_account_sees_only_its_own_pod_when_coming_back() {
  let mut person = Person::with_pod();
  person.click("My pod");
  person.world.lock().unwrap().add("lake", "sun");
  person.app.state().backend.pod().nudge();
  person.sees(PICTURE);
  person.open(PICTURE, 0);
  person.sees("Title of lake");
  person.world.lock().unwrap().remove_creation("lake");
  person.world.lock().unwrap().connect(person.app.state().backend.pod(), "bob");
  person.sign_in_as("bob");
  person.sees("Nothing here yet");
  assert!(!person.shows("Title of lake") && !person.shows(PICTURE));
  person.world.lock().unwrap().add("moon", "night");
  person.app.state().backend.pod().nudge();
  person.sees(PICTURE);
  person.open(PICTURE, 0);
  person.sees("Title of moon");
  person.world.lock().unwrap().remove_creation("moon");
  person.sign_in_as("alice");
  person.sees(PICTURE);
  person.open(PICTURE, 0);
  person.sees("Title of lake");
  assert!(!person.shows("Title of moon") && !person.shows("Next item"));
}

#[test]
fn copying_can_be_paused_and_the_pod_let_go() {
  let mut person = Person::with_pod();
  person.world.lock().unwrap().add("a", "one");
  person.app.state().backend.pod().nudge();
  person.click("My pod");
  person.sees("1 item saved. Up to date.");
  person.click("Pod settings");
  person.click("Pause");
  person.press(egui::Key::Escape);
  person.sees("Copying is paused.");
  person.click("Resume");
  person.sees("1 item saved. Up to date.");

  person.click("Pod settings");
  person.click("Disconnect");
  person.sees("What was copied is still in your pod.");
  person.press(egui::Key::Escape);
  person.stops_seeing("Pod settings");
  let field = person.app.get_by_label("Your pod provider");
  assert!(field.value().is_some_and(|address| address.contains("/alice/")), "ready to connect again");
}

#[test]
fn the_next_account_does_not_see_whose_pod_it_was() {
  let mut person = Person::with_pod();
  person.click("My pod");
  person.app.state_mut().pod_address = "https://pod.example/alice/".into();
  let ctx = person.app.ctx.clone();
  person.app.state_mut().handle_event(&ctx, crate::backend::Event::Session(None));
  assert_eq!(person.app.state().pod_address, "");
}

/// Tab used to move through the app without showing where, and to run out of sight in the feeds.
#[test]
fn the_keyboard_is_enough_to_look_through_a_pod() {
  let mut person = Person::with_pod();
  for n in 0..24 {
    person.world.lock().unwrap().add(&format!("i{n}"), &format!("{n}"));
  }
  person.app.state().backend.pod().nudge();
  person.click("My pod");
  person.sees("24 items saved. Up to date.");
  let reach = |person: &mut Person, wanted: usize| {
    let mut met = 0;
    for _ in 0..80 {
      person.press(egui::Key::Tab);
      let focused = person.app.query_all_by_label(PICTURE).find(|item| item.is_focused()).map(|item| item.rect());
      let Some(rect) = focused else {
        continue;
      };
      met += 1;
      if met == wanted {
        return rect;
      }
    }
    panic!("only {met} items were reached");
  };
  reach(&mut person, 20);
  person.settle();
  let rect = person.focused_item().expect("the item keeps the keyboard");
  assert!(person.app.ctx.content_rect().contains_rect(rect), "it has scrolled into sight: {rect:?}");

  person.press(egui::Key::Enter);
  person.sees("Download");
  person.press(egui::Key::Escape);
  person.stops_seeing("Download");
  assert!(person.focused_item().is_some(), "closing the viewer goes back to the item it was opened from");
}

fn png(rgb: [u8; 3]) -> Vec<u8> {
  use image::ImageEncoder;

  let mut bytes = Vec::new();
  image::codecs::png::PngEncoder::new(&mut bytes).write_image(&rgb, 1, 1, image::ExtendedColorType::Rgb8).unwrap();
  bytes
}

/// Somebody using the app.
struct Person {
  app: Harness<'static, ArtcraftApp>,
  world: Arc<Mutex<World>>,
  _dir: tempfile::TempDir,
}

impl Person {
  /// The app may have looked for creations already, and looks again only after a minute: `nudge`
  /// once some are made, as the app does when one is finished.
  fn with_pod() -> Self {
    Self::start(Some("alice"))
  }

  fn without_pod() -> Self {
    Self::start(None)
  }

  fn start(pod_of: Option<&str>) -> Self {
    let world = World::start();
    let dir = tempfile::tempdir().unwrap();
    let app = Harness::builder().with_size(egui::vec2(1280.0, 800.0)).with_step_dt(1.0 / 60.0).build_eframe(|cc| {
      let backend = world.lock().unwrap().backend(cc.egui_ctx.clone(), dir.path(), pod_of);
      ArtcraftApp::with_backend(cc, backend)
    });
    let mut person = Self { app, world, _dir: dir };
    person.sees("Alice");
    person
  }

  #[track_caller]
  fn click(&mut self, label: &str) {
    self.sees(label);
    self.app.query_all_by_label(label).find(|node| matches!(node.accesskit_node().role(), Role::Button | Role::RadioButton)).unwrap_or_else(|| panic!("no {label} to click")).click();
    self.settle();
  }

  /// Opens the `nth` of the items with this name.
  #[track_caller]
  fn open(&mut self, label: &str, nth: usize) {
    self.app.query_all_by_label(label).nth(nth).unwrap_or_else(|| panic!("no {label}")).click();
    self.settle();
  }

  /// What the 3D viewer shows.
  fn model_view(&self) -> Option<Vec<egui::Color32>> {
    self.app.state().lightbox.as_ref().and_then(|lightbox| lightbox.model_picture())
  }

  /// A picture large enough to fill the card or the row's thumbnail, rather than its small icon.
  fn card_picture(&self, name: &str) -> Option<egui::TextureId> {
    let card = self.app.get_by_label(name).rect();
    let output = self.app.output();
    let shapes = self.app.ctx.tessellate(output.shapes.clone(), output.pixels_per_point);
    shapes.into_iter().find_map(|shape| {
      let egui::epaint::Primitive::Mesh(mesh) = shape.primitive else {
        return None;
      };
      let bounds = mesh.calc_bounds();
      (mesh.texture_id != egui::TextureId::default() && card.contains(bounds.center()) && bounds.height() > card.height() * 0.7).then_some(mesh.texture_id)
    })
  }

  /// Until the last, smooth picture of the model is there.
  #[track_caller]
  fn model_stands_still(&mut self) {
    let start = Instant::now();
    self.settle();
    while self.model_view().is_none() {
      assert!(start.elapsed() < Duration::from_secs(20), "{:?}", self.texts());
      std::thread::sleep(Duration::from_millis(5));
      self.app.step();
    }
  }

  /// A dialog that closes lets go of the page behind it a few frames later.
  fn press(&mut self, key: egui::Key) {
    self.app.key_press(key);
    self.settle();
  }

  fn settle(&mut self) {
    for _ in 0..10 {
      self.app.step();
    }
  }

  fn sign_in_as(&mut self, username: &str) {
    let ctx = self.app.ctx.clone();
    let user = crate::backend::wire::SessionUser { username: username.into(), display_name: username.into(), ..Default::default() };
    self.app.state_mut().handle_event(&ctx, crate::backend::Event::Session(Some(user)));
    self.settle();
  }

  fn shows(&self, text: &str) -> bool {
    self.app.query_all_by_label_contains(text).next().is_some()
  }

  #[track_caller]
  fn sees(&mut self, text: &str) {
    self.until(text, true);
  }

  #[track_caller]
  fn sees_pictures(&mut self, count: usize) {
    let start = Instant::now();
    while self.app.query_all_by_label(PICTURE).count() != count {
      assert!(start.elapsed() < Duration::from_secs(20), "{:?}", self.texts());
      self.settle();
    }
  }

  #[track_caller]
  fn stops_seeing(&mut self, text: &str) {
    self.until(text, false);
  }

  #[track_caller]
  fn until(&mut self, text: &str, shown: bool) {
    let start = Instant::now();
    while self.shows(text) != shown {
      assert!(start.elapsed() < Duration::from_secs(20), "{text:?} {}: {:?}", if shown { "never shows" } else { "stays" }, self.texts());
      std::thread::sleep(Duration::from_millis(5));
      self.app.step();
    }
  }

  /// All there is to read, for when a test fails.
  fn texts(&self) -> Vec<String> {
    self.app.query_all(egui_kittest::kittest::by()).filter_map(|node| node.accesskit_node().label().or(node.value())).collect()
  }

  fn focused_item(&self) -> Option<egui::Rect> {
    self.app.query_all_by_label(PICTURE).find(|item| item.is_focused()).map(|item| item.rect())
  }
}

#[test]
fn a_pod_start_frame_leaves_with_its_account() {
  let mut person = Person::with_pod();
  person.world.lock().unwrap().add("a", "one");
  person.app.state().backend.pod().nudge();
  person.app.state_mut().catalog.set_video(vec![crate::models::ModelInfo { id: "frames".into(), name: "Frames".into(), start_frame: true, ..Default::default() }]);
  person.click("My pod");
  person.click(PICTURE);
  person.click("Make Video");
  assert!(!person.app.state().video.refs.is_empty());
  let ctx = person.app.ctx.clone();
  person.world.lock().unwrap().delay("POST", "/v1/logout", 1200);
  person.app.state().backend.logout();
  person.app.step();
  assert!(person.app.state().video.refs.is_empty(), "signing out takes effect locally while the server is still answering");
  person.app.state_mut().handle_event(&ctx, crate::backend::Event::Session(Some(crate::backend::wire::SessionUser { username: "bob".into(), display_name: "Bob".into(), ..Default::default() })));
  person.settle();
  assert!(person.app.state().video.refs.is_empty());
}

#[test]
fn a_late_library_page_leaves_with_its_account() {
  let mut person = Person::with_pod();
  person.world.lock().unwrap().add("private", "one");
  person.app.state().backend.pod().nudge();
  person.click("My pod");
  person.sees("1 item saved. Up to date.");
  let (listed, release) = person.world.lock().unwrap().hold_reply("GET", "/user/alice?filter_media_classes=");
  person.click("Library");
  listed.recv_timeout(Duration::from_secs(10)).unwrap();
  person.click("My pod");
  person.app.state().backend.logout();
  person.app.step();
  person.world.lock().unwrap().remove_creation("private");
  person.sign_in_as("bob");
  release.send(()).unwrap();
  person.settle();
  person.click("Library");
  let start = Instant::now();
  while person.app.state().library.loading {
    assert!(start.elapsed() < Duration::from_secs(10));
    person.app.step();
  }
  assert!(person.app.state().library.items.is_empty(), "a reply from the previous account filled the new library");
  assert!(!person.shows("Title of private"));
}

#[test]
fn the_prompt_undo_history_leaves_with_its_account() {
  let mut person = Person::with_pod();
  person.world.lock().unwrap().add("private", "one");
  person.app.state().backend.pod().nudge();
  person.click("My pod");
  person.click(PICTURE);
  person.click("Recreate");
  let prompt = person.app.get_by_role(Role::MultilineTextInput);
  assert_eq!(prompt.value().as_deref(), Some("a prompt"));
  prompt.focus();
  // Leave the editor focused long enough for egui to save an undo point.
  for _ in 0..75 {
    person.app.step();
  }
  person.app.state().backend.logout();
  person.app.step();
  person.world.lock().unwrap().remove_creation("private");
  person.sign_in_as("bob");
  let prompt = person.app.get_by_role(Role::MultilineTextInput);
  assert!(prompt.value().unwrap_or_default().is_empty());
  prompt.focus();
  person.settle();
  person.app.key_press_modifiers(egui::Modifiers::COMMAND, egui::Key::Z);
  person.settle();
  assert!(person.app.state().image.settings.prompt.is_empty(), "undo restored a signed-out user's prompt");
  assert!(person.app.get_by_role(Role::MultilineTextInput).value().unwrap_or_default().is_empty());
}

#[test]
fn a_queued_reply_leaves_with_its_account() {
  let mut person = Person::with_pod();
  let (sender, _) = person.app.state().backend.pending_work();
  person.app.state().backend.logout();
  // A reply already queued behind the sign-out must disappear in the same frame.
  sender.send(crate::backend::Event::Credits(17)).unwrap();
  person.app.step();
  assert!(person.app.state().credits.is_none());
}

#[test]
fn pending_work_leaves_with_its_account() {
  use crate::backend::providers::Provider;
  use crate::backend::providers::jobs::ProviderJob;

  let mut person = Person::with_pod();
  let (_, jobs) = person.app.state().backend.pending_work();
  person.app.state().backend.logout();
  person.app.step();
  person.sign_in_as("bob");
  // A generation may have been accepted after the account switched.
  jobs.put(ProviderJob { id: "pending".into(), provider: Provider::Fal, model_id: "model".into(), prompt: "private".into(), created_at: 1, batch_count: 1, provider_job_id: "job".into(), maybe_status_url: None, maybe_response_url: None, maybe_prompt_token: None, batch_token: "batch".into(), upload_tokens: Vec::new(), uploaded: Vec::new() });
  assert!(person.app.state().backend.provider_jobs().is_empty());
  person.sign_in_as("alice");
  assert!(person.app.state().image.feed.pending.iter().any(|job| job.prompt == "private"));
  person.sign_in_as("bob");
  assert!(person.app.state().image.feed.pending.is_empty());
}

#[test]
fn make_video_does_not_upload_a_replacement_the_person_has_never_seen() {
  use crate::backend::media_cache::Lookup;

  let mut person = Person::with_pod();
  person.world.lock().unwrap().add_file("original", "image", "png", &png([255, 0, 0]));
  person.app.state().backend.pod().nudge();
  person.app.state_mut().catalog.set_video(vec![crate::models::ModelInfo { id: "frames".into(), name: "Frames".into(), start_frame: true, ..Default::default() }]);
  let open = |person: &mut Person| {
    person.click("My pod");
    person.click(PICTURE);
    let ctx = person.app.ctx.clone();
    let url = person.app.state().pod_page.feed.items[0].full_url.clone();
    let start = Instant::now();
    loop {
      person.app.step();
      if let Lookup::Ready(texture) = person.app.state_mut().cache.get(&ctx, &url) {
        return texture.id();
      }
      assert!(start.elapsed() < Duration::from_secs(10));
    }
  };
  let make_video = |person: &mut Person| {
    person.click("Make Video");
    let start = Instant::now();
    while person.app.state().video.refs.any_uploading() {
      assert!(start.elapsed() < Duration::from_secs(10));
      person.app.step();
    }
  };
  let red = open(&mut person);
  person.world.lock().unwrap().replace_picture(png([0, 0, 255]));
  make_video(&mut person);
  assert_eq!(person.world.lock().unwrap().upload_count(), 0, "the user chose red, not blue");
  assert!(person.app.state().video.refs.is_empty());
  person.sees("picture changed");
  let blue = open(&mut person);
  assert_ne!(blue, red);
  make_video(&mut person);
  assert_eq!(person.world.lock().unwrap().upload_count(), 1);
  let frame = person.app.state().video.refs.first_frame.as_ref().unwrap();
  assert!(frame.token.is_some() && frame.preview.is_some());
  assert_eq!(frame.preview, frame.full_url);
}

#[test]
fn a_late_hosted_deletion_is_remembered_only_for_the_requesting_account() {
  let mut person = Person::with_pod();
  person.world.lock().unwrap().add("old", "one");
  person.app.state().backend.pod().nudge();
  person.click("Library");
  person.sees("Your pod: 1 item saved. Up to date.");
  let (deleted, reply) = person.world.lock().unwrap().hold_reply("DELETE", "/v1/media_files/file/old");
  person.app.state().backend.delete_media("old".into());
  deleted.recv_timeout(Duration::from_secs(10)).unwrap();
  person.app.state().backend.logout();
  person.app.step();
  person.sign_in_as("bob");
  reply.send(()).unwrap();
  person.settle();
  assert!(!person.shows("File deleted."));
  assert!(person.world.lock().unwrap().has_picture());
  person.sign_in_as("alice");
  person.app.state().backend.pod().try_again();
  person.click("My pod");
  let start = Instant::now();
  while person.app.state().backend.pod().view().connected.unwrap().activity != crate::backend::pod::Activity::Idle {
    assert!(start.elapsed() < Duration::from_secs(10));
    person.app.step();
  }
  assert!(!person.world.lock().unwrap().has_picture(), "the owner lost the successful delete on sign-out");
  person.sees("Nothing here yet");
}

#[test]
fn a_negative_hosted_deletion_reply_never_authorizes_a_pod_delete() {
  let mut person = Person::with_pod();
  person.world.lock().unwrap().add("old", "one");
  person.app.state().backend.pod().nudge();
  person.click("My pod");
  person.sees("1 item saved. Up to date.");
  // The server reports success=false for a file that disappeared elsewhere.
  person.world.lock().unwrap().remove_creation("old");
  person.app.state().backend.delete_media("old".into());
  let start = Instant::now();
  while !person.shows("File deleted.") && !person.shows("Couldn't delete") {
    assert!(start.elapsed() < Duration::from_secs(10));
    person.app.step();
  }
  assert!(person.shows("Couldn't delete"));
  assert_eq!(person.app.state().backend.pod().copy_of("old"), Some(true));
  assert!(person.world.lock().unwrap().has_picture());
}

#[test]
fn a_saved_picture_can_be_shown_again_without_copying_it_twice() {
  let mut person = Person::with_pod();
  person.click("My pod");
  person.sees("Nothing here yet");
  person.world.lock().unwrap().add("first", "one");
  person.app.state().backend.pod().nudge();
  person.sees("1 item saved. Up to date.");
  person.sees_pictures(1);

  // The write succeeds. Only the read of the newly saved description fails.
  person.world.lock().unwrap().fail("GET", "-stored-description", 503);
  person.world.lock().unwrap().add("second", "two");
  person.app.state().backend.pod().nudge();
  person.sees("2 items saved. Some saved items couldn't be displayed.");
  assert!(!person.shows("Up to date."));
  assert_eq!(person.app.query_all_by_label(PICTURE).count(), 1);
  let writes = person.world.lock().unwrap().pod_writes();
  assert!(writes > 0);

  person.world.lock().unwrap().recover();
  person.click("Try again");
  person.sees("2 items saved. Up to date.");
  assert_eq!(person.app.query_all_by_label(PICTURE).count(), 2);
  assert_eq!(person.world.lock().unwrap().pod_writes(), writes);
  person.open(PICTURE, 0);
  person.sees("Title of second");
}

#[test]
fn a_new_arrival_cannot_hide_a_card_that_failed_to_load() {
  let mut person = Person::with_pod();
  person.click("My pod");
  person.sees("Nothing here yet");
  person.world.lock().unwrap().fail("GET", "-stored-description", 503);
  person.world.lock().unwrap().add("a", "one");
  person.app.state().backend.pod().nudge();
  person.sees("1 item saved. Some saved items couldn't be displayed.");
  assert!(!person.shows("Up to date."));
  person.world.lock().unwrap().recover();
  person.world.lock().unwrap().add("b", "two");
  person.app.state().backend.pod().nudge();
  person.sees("2 items saved. Up to date.");
  person.sees_pictures(2);
  person.click("Library");
  person.click("My pod");
  person.sees_pictures(2);
}

#[test]
fn opening_my_pod_during_a_delete_cannot_keep_the_old_card() {
  let mut person = Person::with_pod();
  person.world.lock().unwrap().add("old", "one");
  person.app.state().backend.pod().nudge();
  person.click("Library");
  person.sees("Your pod: 1 item saved. Up to date.");
  let (removing, release) = person.world.lock().unwrap().hold_request("DELETE", "-description");
  person.app.state().backend.delete_media("old".into());
  // Pump the app as well, since the original implementation queued the pod
  // removal when it received the hosted deletion event.
  let start = Instant::now();
  while removing.try_recv().is_err() {
    assert!(start.elapsed() < Duration::from_secs(10));
    person.app.step();
  }
  person.click("My pod");
  person.sees_pictures(1);
  release.send(()).unwrap();
  let start = Instant::now();
  while person.world.lock().unwrap().has_picture() {
    assert!(start.elapsed() < Duration::from_secs(10));
    person.app.step();
  }
  person.world.lock().unwrap().add("new", "two");
  person.app.state().backend.pod().nudge();
  person.sees("1 item saved. Up to date.");
  person.settle();
  person.click("Library");
  person.click("My pod");
  person.sees(PICTURE);
  assert_eq!(person.app.query_all_by_label(PICTURE).count(), 1);
  person.click(PICTURE);
  person.sees("Title of new");
}

#[test]
fn a_new_arrival_cannot_hide_a_completed_deletion() {
  let mut person = Person::with_pod();
  person.click("My pod");
  person.sees("Nothing here yet");
  person.world.lock().unwrap().add("a", "one");
  person.app.state().backend.pod().nudge();
  person.sees("1 item saved. Up to date.");
  person.sees_pictures(1);
  person.world.lock().unwrap().remove_creation("a");
  person.app.state().backend.pod().deleted("a");
  let start = Instant::now();
  while person.world.lock().unwrap().has_picture() {
    assert!(start.elapsed() < Duration::from_secs(20));
    std::thread::sleep(Duration::from_millis(10));
  }
  person.settle();
  person.world.lock().unwrap().add("b", "two");
  person.app.state().backend.pod().nudge();
  person.sees("1 item saved. Up to date.");
  person.settle();
  person.click("Library");
  person.click("My pod");
  person.sees_pictures(1);
  person.click(PICTURE);
  person.sees("Title of b");
}

#[test]
fn the_first_month_refused_by_the_pod_offers_a_retry() {
  let mut person = Person::with_pod();
  person.click("My pod");
  person.sees("Nothing here yet");
  {
    let mut world = person.world.lock().unwrap();
    world.add_earlier("a");
    world.add_earlier("b");
    world.fail("PUT", "/2026/11/", 403);
  }
  person.app.state().backend.pod().nudge();
  person.sees("2 items waiting.");
  assert!(person.shows("Try again") && !person.shows("Sign in again"));
  person.world.lock().unwrap().recover();
  person.click("Try again");
  person.sees("2 items saved. Up to date.");
  person.sees_pictures(2);
}

#[test]
fn two_models_with_the_same_prompt_are_named_by_their_visible_titles() {
  let mut person = Person::with_pod();
  for name in ["sail", "wing"] {
    let model = format!("o {name}\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n");
    person.world.lock().unwrap().add_file(name, "dimensional", "obj", model.as_bytes());
  }
  person.app.state().backend.pod().nudge();
  person.click("My pod");
  person.sees("2 items saved. Up to date.");
  person.sees("3D model: a prompt");
  person.settle();
  for layout in ["grid", "list"] {
    if layout == "list" {
      person.click("List view");
    }
    let names: Vec<_> = person.app.query_all_by_label_contains("3D model: a prompt").filter(|node| node.accesskit_node().role() == Role::Button).filter_map(|node| node.accesskit_node().label()).collect();
    assert_eq!(names.len(), 2);
    for title in ["Title of sail", "Title of wing"] {
      assert!(names.iter().any(|name| name.starts_with(title)), "{layout} did not name {title}");
    }
  }
}
