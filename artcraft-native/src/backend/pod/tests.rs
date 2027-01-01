//! The copier against an in-process ArtCraft and a pod, both on one local server.

use std::collections::{BTreeMap, BTreeSet};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::mpsc::{Receiver, Sender, channel};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use sha2::Digest;
use solid_pod::auth::{Account, Secrets};
use url::Url;

use super::shelf::LocalFile;
use super::*;
use crate::overlays::pod::status_text;
use crate::prompt_box::refs::RefKind;

#[test]
fn pod_status_waits_for_the_first_listing_after_browser_sign_in() {
  let rig = Rig::start();
  rig.add("lake", "day");
  rig.sign_in("alice");
  rig.until("up to date", |rig| rig.pod.view().connected.is_some_and(|pod| pod.saved == 1 && pod.activity == Activity::Idle));
  let (asked, reply) = rig.world.lock().unwrap().hold_reply("GET", "/user/alice?");
  // Browser sign-in provides an open library. The first pass still has to find new work.
  {
    let _entered = rig.rt.enter();
    rig.pod.inner.start_sync(&mut rig.pod.inner.lock());
  }
  asked.recv_timeout(Duration::from_secs(10)).unwrap();
  let line = status_text(&rig.pod.view().connected.unwrap());
  reply.send(()).unwrap();
  assert!(!line.contains("Up to date"), "{line}");
}

#[test]
fn a_new_item_is_copied_with_its_prompt_and_deleted_again() {
  let rig = Rig::start();
  rig.add("a", "one");
  rig.sign_in("alice");
  rig.until("copied", |rig| rig.state("a") == Some(CopyState::Saved));
  assert_eq!(rig.pod.copy_of("a"), Some(true), "deleting it takes the copy along");
  assert!(rig.world.lock().unwrap().files.values().any(|body| String::from_utf8_lossy(body).contains("a prompt")));

  rig.delete("a");
  rig.until("gone", |rig| rig.state("a") == Some(CopyState::Deleted));
  assert_eq!(rig.pictures(), 0);
}

#[test]
fn an_open_page_gets_items_as_they_are_copied() {
  let rig = Rig::start();
  rig.world.lock().unwrap().add_file("cube", "dimensional", "obj", b"o Cube\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n");
  rig.sign_in("alice");
  assert!(rig.pod.arrivals(true).1.unwrap().is_empty());
  rig.until("copied", |rig| rig.view().saved == 1);
  let mut shown = Vec::new();
  let shown_too = Mutex::new(&mut shown);
  rig.until("shown", |rig| {
    let mut shown = shown_too.lock().unwrap();
    shown.extend(rig.pod.arrivals(true).1.unwrap());
    !shown.is_empty()
  });
  let (item, _) = &shown[0];
  assert_eq!((item.kind, item.title.as_deref()), (crate::feed::types::MediaKind::Model, Some("Title of cube")));
  let (_, extension) = rig.rt.block_on(rig.pod.files().read_media(&item.full_url)).unwrap();
  assert_eq!(extension, "obj", "it can be downloaded as what it is");

  // Nobody is looking any more.
  rig.pod.arrivals(false).1.unwrap();
  rig.add("a", "one");
  rig.pod.nudge();
  rig.until("copied", |rig| rig.state("a") == Some(CopyState::Saved));
  assert!(rig.pod.arrivals(false).1.unwrap().is_empty());
}

/// It stayed in the bar for good, over what was going on by then.
#[test]
fn a_failed_sign_in_is_no_news_once_the_pod_works_again() {
  let rig = Rig::start();
  rig.fail("GET", "/alice/", 403);
  rig.sign_in("alice");
  rig.until("refused", |rig| rig.trouble() == Some(Trouble::Refused));
  rig.pod.inner.lock().view.error = Some("The sign-in took too long.".into());
  rig.recover();
  rig.pod.nudge();
  rig.until("works", |rig| rig.trouble().is_none() && rig.view().activity == Activity::Idle);
  assert_eq!(rig.pod.view().error, None);

  rig.pod.inner.lock().view.error = Some("The sign-in took too long.".into());
  rig.add("a", "one");
  rig.add("b", "two");
  rig.slow("PUT", "-description", 500);
  rig.pod.nudge();
  rig.until("halfway", |rig| matches!(rig.view().activity, Activity::Copying { done: 1, .. }));
  assert_eq!(rig.pod.view().error, None, "progress shows");
}

#[test]
fn an_item_that_arrives_late_is_not_shown_to_the_next_account() {
  let rig = Rig::start();
  rig.connect_too("bob");
  rig.add("a", "one");
  rig.slow("GET", "-description", 400);
  rig.sign_in("alice");
  rig.pod.arrivals(true).1.unwrap();
  let description = format!("/creative-assets/2026/12/{}", rig.digest("a"));
  rig.until("being read", |rig| {
    let requests = &rig.world.lock().unwrap().requests;
    let written = requests.iter().position(|request| *request == format!("PUT {description}"));
    written.is_some_and(|at| requests[at..].contains(&format!("GET {description}")))
  });
  rig.sign_in("bob");
  rig.pod.arrivals(true).1.unwrap();
  std::thread::sleep(Duration::from_millis(700));
  assert!(rig.pod.arrivals(true).1.unwrap().iter().all(|(item, _)| !item.full_url.contains("/alice/")));
}

/// The answer that others can see the folder was relied on for a minute, so that "Try again" did
/// nothing for people who had just made it private.
#[test]
fn a_folder_made_private_again_is_used_at_once() {
  let rig = Rig::start();
  rig.world.lock().unwrap().open = true;
  rig.add("a", "one");
  rig.sign_in("alice");
  rig.until("noticed", |rig| rig.trouble() == Some(Trouble::Shared));
  assert_eq!(rig.pictures(), 0);

  rig.world.lock().unwrap().open = false;
  rig.slow("GET", "/alice/.acl", 1000);
  rig.pod.try_again();
  assert_eq!(status_text(&rig.view()), "Checking your pod\u{2026}");
  rig.until("copied", |rig| rig.state("a") == Some(CopyState::Saved));
}

#[test]
fn a_full_pod_does_not_make_the_app_download_again() {
  let rig = Rig::start();
  rig.add("a", "one");
  rig.fail("PUT", ".png", 507);
  rig.sign_in("alice");
  rig.until("full", |rig| rig.trouble() == Some(Trouble::Full));
  for _ in 0..3 {
    let tries = rig.hits("PUT /creative-assets");
    rig.pod.try_again();
    rig.until("tried again", |rig| rig.hits("PUT /creative-assets") > tries);
  }
  let uploads = rig.hits("PUT /creative-assets");
  rig.pod.nudge();
  std::thread::sleep(Duration::from_millis(300));
  assert_eq!(rig.hits("PUT /creative-assets"), uploads, "another new item is no reason to upload this one again");
  assert_eq!(rig.hits("/cdn/a.png"), 1);
  assert_eq!(rig.view().waiting, 1);

  rig.recover();
  rig.pod.try_again();
  rig.until("copied", |rig| rig.state("a") == Some(CopyState::Saved));
}

#[test]
fn deleting_an_item_keeps_the_file_an_identical_one_uses() {
  let rig = Rig::start();
  rig.add("a", "same");
  rig.sign_in("alice");
  rig.until("copied", |rig| rig.state("a") == Some(CopyState::Saved));
  // `a` goes while `b` is still waiting its turn behind a slow item.
  rig.slow("GET", "/cdn/slow", 500);
  rig.add("slow", "other");
  rig.add("b", "same");
  rig.pod.nudge();
  rig.until("busy", |rig| rig.hits("/cdn/slow.png") > 0);
  rig.delete("a");
  rig.until("both done", |rig| rig.state("a") == Some(CopyState::Deleted) && rig.state("b") == Some(CopyState::Saved));
  let file = rig.copy("b").unwrap().saved.unwrap().file;
  assert!(rig.has(file.path()));

  rig.delete("b");
  rig.until("gone", |rig| rig.state("b") == Some(CopyState::Deleted));
  assert!(!rig.has(file.path()), "the last one takes the file along");
}

#[test]
fn another_month_and_another_computer_still_share_one_copy() {
  let first = Rig::start();
  first.add("original", "same");
  first.sign_in("alice");
  first.until("copied", |rig| rig.state("original") == Some(CopyState::Saved));
  first.pod.set_user(None);

  let second = Rig::with_world(first.world.clone(), Duration::ZERO);
  second.add("upload", "same");
  second.world.lock().unwrap().items[1]["created_at"] = json!("2027-01-01T00:00:00Z");
  second.sign_in("alice");
  second.until("found both", |rig| rig.state("original") == Some(CopyState::Saved) && rig.state("upload") == Some(CopyState::Saved));
  assert_eq!(second.copy("original").unwrap().saved, second.copy("upload").unwrap().saved);
  assert_eq!((second.view().saved, second.pictures()), (1, 1));
  assert_eq!(second.pod.copy_of("upload"), Some(false));
  second.delete("upload");
  second.delete("original");
  second.until("settled", |rig| rig.state("upload") == Some(CopyState::Deleted) && rig.state("original") == Some(CopyState::Deleted));
  assert_eq!(second.pictures(), 1, "neither was written by this computer");
}

#[test]
fn an_artcraft_outage_costs_nothing() {
  let rig = Rig::start();
  for token in ["a", "b", "c"] {
    rig.add(token, token);
  }
  rig.fail("GET", "/v1/prompts", 503);
  rig.sign_in("alice");
  rig.until("noticed", |rig| rig.trouble() == Some(Trouble::ArtCraft));
  assert_eq!(rig.view().waiting, 3);
  assert!(rig.copy("a").is_none_or(|copy| copy.attempts == 0));

  rig.recover();
  rig.pod.nudge();
  rig.until("copied", |rig| rig.view().saved == 3);
  let described = rig.world.lock().unwrap().files.values().filter(|body| String::from_utf8_lossy(body).contains("a prompt")).count();
  assert_eq!(described, 3, "no item lost its prompt");
}

#[test]
fn a_broken_item_holds_up_nobody_and_is_not_called_done() {
  let rig = Rig::start();
  rig.add("a", "one");
  rig.add("b", "two");
  rig.fail("GET", "/cdn/a.png", 500);
  rig.sign_in("alice");
  rig.until("moved on", |rig| rig.state("b") == Some(CopyState::Saved) && rig.view().activity == Activity::Idle);
  assert_eq!((rig.state("a"), rig.view().waiting), (Some(CopyState::Failed), 1));
  assert!(!status_text(&rig.view()).contains("Up to date"));
}

#[test]
fn an_item_on_a_dead_server_holds_up_nobody() {
  let rig = Rig::start();
  rig.add("a", "one");
  rig.add("b", "two");
  rig.world.lock().unwrap().items[0]["media_links"]["cdn_url"] = json!("http://localhost:1/a.png");
  rig.sign_in("alice");
  rig.until("moved on", |rig| rig.state("b") == Some(CopyState::Saved) && rig.view().activity == Activity::Idle);
  assert_eq!((rig.state("a"), rig.trouble()), (Some(CopyState::Failed), None));
}

#[test]
fn trouble_at_the_media_servers_costs_no_item_its_tries() {
  let rig = Rig::start();
  rig.add("a", "one");
  rig.add("gone", "two");
  rig.fail("GET", "/cdn/a.png", 502);
  rig.fail("GET", "/cdn/gone.png", 403);
  rig.sign_in("alice");
  rig.until("looked", |rig| rig.state("gone") == Some(CopyState::Failed) && rig.view().activity == Activity::Idle);
  assert_eq!((rig.copy("a").unwrap().attempts, rig.copy("gone").unwrap().attempts), (0, 1), "only a refusal is about the item");
  let downloads = rig.hits("/cdn/a.png");
  rig.pod.nudge();
  std::thread::sleep(Duration::from_millis(200));
  assert_eq!(rig.hits("/cdn/a.png"), downloads, "but it rests before the next one");
  rig.recover();
  rig.pod.try_again();
  rig.until("copied", |rig| rig.state("a") == Some(CopyState::Saved));
}

#[test]
fn a_retry_requested_during_a_download_survives_its_late_failure() {
  let rig = Rig::start();
  rig.add("slow", "one");
  rig.fail("GET", "/cdn/slow.png", 503);
  rig.slow("GET", "/cdn/slow.png", 300);
  rig.sign_in("alice");
  rig.until("downloading", |rig| rig.hits("/cdn/slow.png") > 0);
  rig.pod.try_again();
  rig.until("retried", |rig| rig.hits("/cdn/slow.png") > 1);
  rig.until("resting again", |rig| rig.copy("slow").is_some_and(|copy| copy.waits == 2 && copy.retry_after.is_some()));
}

#[test]
fn a_persistent_server_failure_rests_across_restarts_until_asked() {
  let rig = Rig::start();
  rig.add("stuck", "not available yet");
  rig.fail("GET", "/cdn/stuck.png", 503);
  rig.sign_in("alice");
  for failures in 1..=6 {
    if failures > 1 {
      rig.pod.try_again();
    }
    rig.until("waiting", |rig| rig.copy("stuck").is_some_and(|copy| copy.waits == failures) && rig.view().activity == Activity::Idle);
  }
  let attempts = rig.hits("/cdn/stuck.png");
  rig.pod.set_user(None);
  rig.pod.inner.lock().copies = state::Copies::load(rig._dir.path());
  rig.recover();
  rig.add("fresh", "ready");
  rig.sign_in("alice");
  rig.until("another item copied", |rig| rig.state("fresh") == Some(CopyState::Saved) && rig.view().activity == Activity::Idle);
  assert_eq!(rig.hits("/cdn/stuck.png"), attempts);
  assert_eq!((rig.view().waiting, rig.copy("stuck").unwrap().attempts), (1, 0));
  rig.pod.try_again();
  rig.until("recovered", |rig| rig.view().saved == 2 && rig.view().waiting == 0);
}

#[test]
fn a_server_error_looking_up_an_older_file_does_not_stop_new_files() {
  for code in [500, 503] {
    let rig = Rig::start();
    rig.add("old", "old");
    rig.fail("GET", "/cdn/old.png", 502);
    rig.sign_in("alice");
    rig.until("deferred", |rig| rig.state("old") == Some(CopyState::Failed) && rig.view().activity == Activity::Idle);
    rig.recover();
    // The old file is no longer on a page the worker sees.
    let previous = rig.world.lock().unwrap().items.pop().unwrap();
    rig.fail("GET", "/v1/media_files/file/old", code);
    rig.add("new", "new");
    rig.pod.try_again();
    rig.until("moved on", |rig| rig.state("new") == Some(CopyState::Saved) && rig.view().activity == Activity::Idle);
    let old = rig.copy("old").unwrap();
    assert!(old.retry_after.is_some());
    assert_eq!((old.attempts, rig.view().waiting), (0, 1));
    let asked = rig.hits("/v1/media_files/file/old");
    rig.add("another", "another");
    rig.pod.nudge();
    rig.until("saved another", |rig| rig.state("another") == Some(CopyState::Saved));
    assert_eq!(rig.hits("/v1/media_files/file/old"), asked);
    rig.recover();
    rig.world.lock().unwrap().items.push(previous);
    rig.pod.try_again();
    rig.until("caught up", |rig| rig.view().saved == 3 && rig.view().waiting == 0);
  }
}

#[test]
fn a_thumbnail_is_never_worth_a_second_download_of_the_item() {
  let rig = Rig::start();
  rig.add("a", "one");
  {
    let mut world = rig.world.lock().unwrap();
    let port = world.port;
    world.items[0]["media_links"]["maybe_thumbnail_template"] = json!(format!("http://localhost:{port}/cdn/small-{{WIDTH}}.png"));
  }
  rig.fail("GET", "/cdn/small", 500);
  rig.sign_in("alice");
  rig.until("looked", |rig| rig.state("a") == Some(CopyState::Failed) && rig.view().activity == Activity::Idle);
  assert_eq!((rig.copy("a").unwrap().attempts, rig.hits("/cdn/small") > 0, rig.hits("/cdn/a.png")), (0, true, 0));
  // Not there at all: the item goes without.
  rig.recover();
  rig.fail("GET", "/cdn/small", 404);
  rig.pod.try_again();
  rig.until("copied", |rig| rig.state("a") == Some(CopyState::Saved));
  assert_eq!(rig.hits("/cdn/a.png"), 1);
}

#[test]
fn a_pod_that_stores_nothing_stops_the_queue_and_costs_no_item_its_tries() {
  let rig = Rig::start();
  let tokens: Vec<String> = (0..8).map(|n| format!("i{n}")).collect();
  for token in &tokens {
    rig.add(token, token);
  }
  rig.fail("PUT", ".png", 500);
  rig.sign_in("alice");
  rig.until("noticed", |rig| rig.trouble() == Some(Trouble::Failing));
  for _ in 0..3 {
    rig.pod.nudge();
    std::thread::sleep(Duration::from_millis(100));
  }
  assert!(rig.hits("/cdn/i") <= 2, "the rest isn't downloaded for nothing");
  rig.recover();
  rig.pod.try_again();
  rig.until("copied", |rig| rig.view().saved == tokens.len());
}

#[test]
fn a_failed_month_holds_only_its_own_items() {
  for (method, status) in [("HEAD", 503), ("HEAD", 403), ("PUT", 500), ("PUT", 403)] {
    let rig = Rig::start();
    for token in ["old1", "old2", "old3"] {
      rig.world.lock().unwrap().add_earlier(token);
    }
    rig.add("next", "in December");
    rig.fail(method, "/2026/11/", status);
    rig.sign_in("alice");
    rig.until("carried on", |rig| rig.state("next") == Some(CopyState::Saved) && rig.view().activity == Activity::Idle);
    let downloads = rig.hits("/cdn/old");
    assert!(downloads <= if method == "HEAD" { 0 } else { 2 });
    assert_eq!((rig.view().waiting, rig.pictures()), (3, 1));
    assert!(!rig.trouble().is_some_and(Trouble::hides_the_pod));
    rig.add("later", "also December");
    rig.pod.nudge();
    rig.until("new item saved", |rig| rig.state("later") == Some(CopyState::Saved));
    assert_eq!(rig.hits("/cdn/old"), downloads, "a new creation doesn't restart a broken month");
    rig.recover();
    rig.pod.try_again();
    rig.until("caught up", |rig| rig.view().saved == 5 && rig.view().waiting == 0 && rig.trouble().is_none());
  }
}

#[test]
fn a_month_that_failed_before_a_new_creation_does_not_hold_it_up() {
  let rig = Rig::start();
  rig.world.lock().unwrap().add_earlier("old");
  rig.fail("HEAD", "/2026/11/", 503);
  rig.sign_in("alice");
  rig.until("failed", |rig| rig.trouble().is_some());
  let checks = rig.hits("HEAD /creative-assets/2026/11/");
  rig.add("new", "later");
  rig.pod.nudge();
  rig.until("carried on", |rig| rig.state("new") == Some(CopyState::Saved));
  assert_eq!(rig.hits("HEAD /creative-assets/2026/11/"), checks);
  assert_eq!(rig.hits("/cdn/old"), 0);
}

#[test]
fn items_the_pod_will_not_take_hold_up_no_others() {
  for status in [500, 403] {
    let rig = Rig::start();
    for token in ["bad1", "bad2", "good"] {
      rig.add(token, token);
    }
    for token in ["bad1", "bad2"] {
      rig.fail("PUT", &rig.digest(token), status);
    }
    rig.sign_in("alice");
    rig.until("noticed", |rig| rig.trouble().is_some());
    rig.pod.try_again();
    rig.until("copied the good one", |rig| rig.state("good") == Some(CopyState::Saved));
  }
}

#[test]
fn an_item_that_stops_the_queue_before_anything_is_sent_counts_its_tries() {
  let rig = Rig::start();
  for token in ["bad1", "bad2"] {
    rig.add(token, token);
    rig.fail("GET", &format!("12/{}", rig.digest(token)), 403);
  }
  rig.sign_in("alice");
  rig.until("noticed", |rig| rig.trouble() == Some(Trouble::Refused));
  assert!(["bad1", "bad2"].iter().all(|token| rig.copy(token).is_some_and(|copy| copy.attempts == 1)));
}

#[test]
fn another_account_on_the_same_pod_leaves_unfinished_items_alone() {
  let rig = Rig::start();
  rig.add("a", "one");
  rig.fail("GET", "/cdn/a.png", 500);
  rig.sign_in("alice");
  rig.until("failed", |rig| rig.state("a") == Some(CopyState::Failed));
  let connection = rig.pod.inner.lock().connections.get("alice").cloned();
  rig.pod.inner.lock().connections.set("carol", connection);
  rig.world.lock().unwrap().items.clear();
  rig.sign_in("carol");
  rig.until("looked", |rig| rig.hits("/v1/media_files/list/user/carol") > 0 && rig.view().activity == Activity::Idle);
  assert_eq!((rig.state("a"), rig.view().waiting), (Some(CopyState::Failed), 0));
}

#[test]
fn a_delete_during_a_copy_that_halts_is_remembered() {
  let rig = Rig::start();
  rig.add("a", "one");
  rig.slow("PUT", "-description", 400);
  rig.sign_in("alice");
  rig.until("half copied", |rig| rig.pictures() > 0 && rig.hits("PUT /creative-assets/2026/12/") == 2);
  rig.fail("PUT", "-description", 507);
  rig.delete("a");
  rig.until("full", |rig| rig.trouble() == Some(Trouble::Full) || rig.state("a") == Some(CopyState::Deleted));
  rig.recover();
  rig.pod.nudge();
  rig.until("gone", |rig| rig.state("a") == Some(CopyState::Deleted));
  assert_eq!(rig.pictures(), 0);
}

#[test]
fn an_interrupted_copy_is_still_this_apps() {
  let rig = Rig::start();
  rig.add("a", "one");
  rig.slow("PUT", "-description", 300);
  rig.sign_in("alice");
  rig.until("half copied", |rig| rig.pictures() > 0);
  rig.pod.set_user(None);
  rig.recover();
  rig.sign_in("alice");
  rig.until("copied", |rig| rig.state("a") == Some(CopyState::Saved));
  rig.delete("a");
  rig.until("gone", |rig| rig.state("a") == Some(CopyState::Deleted));
  assert_eq!(rig.pictures(), 0);
}

#[test]
fn a_delete_the_pod_refuses_is_not_forgotten() {
  let rig = Rig::start();
  rig.add("a", "one");
  rig.sign_in("alice");
  rig.until("copied", |rig| rig.state("a") == Some(CopyState::Saved));
  rig.fail("DELETE", "", 500);
  rig.delete("a");
  rig.until("said so", |rig| rig.view().undeleted == 1);
  for _ in 0..8 {
    let tries = rig.hits("DELETE");
    rig.pod.try_again();
    rig.until("tried again", |rig| rig.hits("DELETE") > tries);
  }
  rig.recover();
  rig.pod.try_again();
  rig.until("gone", |rig| rig.state("a") == Some(CopyState::Deleted) && rig.view().undeleted == 0);
  assert_eq!(rig.pictures(), 0);
}

#[test]
fn an_unavailable_file_waits_across_restarts_even_halfway_through_a_delete() {
  let rig = Rig::start();
  rig.add("a", "one");
  rig.sign_in("alice");
  rig.until("copied", |rig| rig.state("a") == Some(CopyState::Saved));
  let saved = rig.copy("a").unwrap().saved.unwrap();
  rig.fail("DELETE", ".png", 503);
  rig.delete("a");
  rig.until("deferred", |rig| rig.view().undeleted == 1);
  let failed = rig.copy("a").unwrap();
  assert!(failed.retry_after.is_some());
  assert!(!failed.made.contains(&saved.description) && failed.made.contains(&saved.file));
  let tries = rig.hits("DELETE ");
  rig.pod.set_user(None);
  rig.pod.inner.lock().copies = state::Copies::load(rig._dir.path());
  rig.recover();
  rig.add("fresh", "two");
  rig.sign_in("alice");
  rig.until("another item copied", |rig| rig.state("fresh") == Some(CopyState::Saved));
  assert_eq!(rig.hits("DELETE "), tries);
  assert!(rig.has(saved.file.path()));
  rig.pod.try_again();
  rig.until("removed", |rig| rig.state("a") == Some(CopyState::Deleted));
  assert!(!rig.has(saved.file.path()));
}

#[test]
fn an_item_deleted_elsewhere_is_not_a_failure() {
  let rig = Rig::start();
  rig.add("a", "one");
  rig.fail("GET", "/cdn/a.png", 500);
  rig.sign_in("alice");
  rig.until("failed", |rig| rig.state("a") == Some(CopyState::Failed));
  rig.world.lock().unwrap().items.clear();
  rig.pod.try_again();
  rig.until("dropped", |rig| rig.state("a") == Some(CopyState::Deleted));
}

#[test]
fn one_accounts_items_never_go_to_anothers_pod() {
  let rig = Rig::start();
  rig.connect_too("bob");
  // Alice's pod is still being opened when Bob signs in.
  rig.slow("GET", "/alice/card", 600);
  rig.sign_in("alice");
  let files = rig.pod.files();
  rig.rt.spawn(async move { files.month(0, |_| {}).await });
  rig.until("opening", |rig| rig.hits("GET /alice/card") > 0);
  rig.recover();
  rig.sign_in("bob");
  std::thread::sleep(Duration::from_millis(900));
  rig.add("bobs", "private");
  rig.pod.nudge();
  let storage = rig.storage("bob");
  rig.until("copied", |rig| rig.pod.inner.lock().copies.get(&storage, "bobs").is_some_and(|copy| copy.state == CopyState::Saved));
  let files = rig.world.lock().unwrap().files.keys().cloned().collect::<Vec<_>>();
  assert!(files.iter().filter(|path| path.ends_with(".png")).all(|path| path.starts_with("/bob/")), "{files:?}");
}

#[test]
fn my_pod_waits_for_the_keychain() {
  let rig = Rig::with_keychain_delay(Duration::from_millis(200));
  rig.sign_in("alice");
  let files = rig.pod.files();
  assert_eq!(rig.rt.block_on(files.month(0, |_| {})), Ok(false));
}

#[test]
fn a_program_posing_as_a_video_is_never_handed_to_the_computer() {
  let rig = Rig::start();
  rig.put("/alice/evil.exe", b"MZ\x90\0");
  rig.put("/alice/evil.mp4", b"MZ\x90\0");
  rig.put("/alice/holiday.exe", b"\0\0\0\x18ftypisom\0\0\0\0isommp42");
  rig.sign_in("alice");
  assert_eq!(rig.local("evil.exe"), LocalFile::Failed);
  assert_eq!(rig.local("evil.mp4"), LocalFile::Failed);
  let LocalFile::Ready(path) = rig.local("holiday.exe") else {
    panic!("a real video opens")
  };
  assert_eq!(path.extension().unwrap(), "mp4", "whatever it was called");
}

#[test]
fn a_copied_item_is_used_without_uploading_it() {
  let rig = Rig::start();
  rig.add("a", "one");
  rig.sign_in("alice");
  rig.until("copied", |rig| rig.state("a") == Some(CopyState::Saved));
  let item = format!("creative-assets/2026/12/{}", rig.digest("a"));
  assert_eq!(rig.bring(&item, RefKind::Image), Ok("a".into()));
  assert_eq!(rig.hits("/v1/media_files/upload"), 0);

  // Deleted in ArtCraft on another computer, so only the pod has it.
  rig.world.lock().unwrap().items.clear();
  // It is uploaded once, whichever of the two items the app looks at first.
  for _ in 0..8 {
    assert_eq!(rig.bring(&item, RefKind::Image), Ok("upload0".into()));
  }
  // No answer is not the same as gone.
  rig.fail("GET", "/v1/media_files/file/", 500);
  assert!(rig.bring(&item, RefKind::Image).is_err());
  assert_eq!(rig.hits("/v1/media_files/upload"), 1);
}

#[test]
fn a_second_computer_can_use_an_original_before_it_starts_copying() {
  let first = Rig::start();
  first.add("original", "sky");
  // ArtCraft can give a time more precise than the milliseconds in a pod description.
  first.world.lock().unwrap().items[0]["created_at"] = json!("2026-12-01T03:24:56.123456Z");
  first.sign_in("alice");
  first.until("copied", |rig| rig.state("original") == Some(CopyState::Saved));
  let path = format!("creative-assets/2026/12/{}", first.digest("original"));
  first.pod.set_user(None);

  let second = Rig::with_world(first.world.clone(), Duration::ZERO);
  second.sign_in_paused();
  assert_eq!(second.bring(&path, RefKind::Image), Ok("original".to_owned()));
  assert_eq!(second.hits("/v1/media_files/upload"), 0);
  assert_eq!(second.pod.copy_of("original"), Some(false));
}

#[test]
fn a_visible_reference_can_be_reused_even_when_the_server_ignores_request_ids() {
  let first = Rig::start();
  let path = first.put_picture("uploaded");
  first.sign_in_paused();
  first.interrupt_upload(&path);
  first.pod.set_user(None);
  {
    let mut world = first.world.lock().unwrap();
    world.upload_keys.clear();
    world.late.clear();
  }
  let second = Rig::with_world(first.world.clone(), Duration::ZERO);
  second.sign_in_paused();
  assert_eq!(second.bring(&path, RefKind::Image), Ok("upload0".to_owned()));
  assert_eq!(second.hits("/v1/media_files/upload"), 1);
  // A filename alone proves nothing. The bytes in the hosted library must still match.
  let third = Rig::with_world(first.world.clone(), Duration::ZERO);
  third.world.lock().unwrap().cdn.insert("/cdn/upload0.png".into(), b"something else".to_vec());
  third.sign_in_paused();
  assert_ne!(third.bring(&path, RefKind::Image).unwrap(), "upload0");
}

#[test]
fn two_prompts_asking_for_the_same_reference_send_it_only_once() {
  let rig = Rig::start();
  let item = rig.put_picture("sunset");
  rig.sign_in("alice");
  rig.slow_answer("POST", "/v1/media_files/upload", 200);
  std::thread::scope(|scope| {
    let first = scope.spawn(|| rig.bring(&item, RefKind::Image));
    rig.until("stored", |rig| !rig.world.lock().unwrap().uploads.is_empty());
    let second = rig.bring(&item, RefKind::Image);
    assert_eq!(second, Ok("upload0".to_owned()));
    assert_eq!(first.join().unwrap(), second);
  });
  assert_eq!(rig.hits("/v1/media_files/upload"), 1);
}

#[test]
fn an_unconfirmed_reference_warns_about_duplicates_without_sending_people_to_library() {
  let rig = Rig::start();
  let item = rig.put_picture("sunset");
  rig.sign_in_paused();
  rig.fail("POST", "/v1/media_files/upload", 503);
  let message = rig.bring(&item, RefKind::Image).unwrap_err().to_lowercase();
  assert_eq!(rig.hits("POST /v1/media_files/upload"), 1);
  assert!(message.contains("duplicate") && !message.contains("library"));
}

#[test]
fn a_lost_upload_reply_can_be_retried_from_another_computer() {
  let first = Rig::start();
  let item = first.put_picture("sunset");
  first.sign_in_paused();
  first.interrupt_upload(&item);
  assert_eq!(first.state("upload0"), None);
  first.pod.set_user(None);

  let second = Rig::with_world(first.world.clone(), Duration::ZERO);
  // An intermediate reference doesn't appear in the library listing.
  second.world.lock().unwrap().late.clear();
  second.world.lock().unwrap().hide_uploads = true;
  second.sign_in_paused();
  assert_eq!(second.bring(&item, RefKind::Image), Ok("upload0".to_owned()));
  assert_eq!(second.world.lock().unwrap().uploads.len(), 1);
  assert_eq!(second.pod.copy_of("upload0"), Some(false));
  let other = second.put_picture("another");
  assert_ne!(second.bring(&other, RefKind::Image).unwrap(), "upload0");
  let world = second.world.lock().unwrap();
  assert_eq!(world.uploads.len(), 2);
  assert!(world.uploads.iter().all(|body| !String::from_utf8_lossy(body).contains("creative-assets")));
}

#[test]
fn the_next_listing_joins_late_uploads_without_writing_or_deleting_any_files() {
  for hidden in [true, false] {
    let (rig, path) = Rig::duplicate_uploads(hidden);
    let writes = rig.hits("PUT /creative-assets/");
    rig.pod.set_paused(false);
    rig.until("both known", |rig| rig.state("upload0") == Some(CopyState::Saved));
    assert!(rig.copy("upload0").unwrap().saved == rig.copy("upload1").unwrap().saved);
    assert_eq!(rig.view().saved, 1);
    assert_eq!(rig.hits("PUT /creative-assets/"), writes);
    assert_eq!(rig.hits("DELETE "), 0);
    assert_eq!(rig.world.lock().unwrap().items.len(), 2);
    for token in ["upload0", "upload1"] {
      assert_eq!(rig.pod.copy_of(token), Some(false));
    }

    // Either hosted file can now supply the same reference without another list or POST.
    rig.world.lock().unwrap().remove_creation("upload1");
    rig.fail("GET", "/v1/media_files/list", 503);
    assert_eq!(rig.bring(&path, RefKind::Image), Ok("upload0".into()));
    assert_eq!(rig.hits("POST /v1/media_files/upload"), 2);
  }
}

#[test]
fn a_late_match_can_supply_a_reference_when_the_known_copy_is_down() {
  let (rig, path) = Rig::duplicate_uploads(true);
  // Copying is still paused. A new listing is the first chance to learn about
  // the upload that got no reply, and only that one is available now.
  rig.fail("GET", "/v1/media_files/file/upload1", 503);
  let writes = rig.hits("PUT /creative-assets/");
  assert_eq!(rig.bring(&path, RefKind::Image), Ok("upload0".into()));
  assert_eq!(rig.hits("POST /v1/media_files/upload"), 2);
  assert!(rig.copy("upload0").unwrap().saved == rig.copy("upload1").unwrap().saved);
  assert_eq!(rig.view().saved, 1);
  assert_eq!(rig.hits("PUT /creative-assets/"), writes);
  assert_eq!(rig.hits("DELETE "), 0);
}

#[test]
fn an_outage_of_both_known_copies_does_not_authorize_a_third_upload() {
  let (rig, path) = Rig::duplicate_uploads(true);
  rig.pod.set_paused(false);
  rig.until("joined", |rig| rig.state("upload0") == Some(CopyState::Saved) && rig.view().activity == Activity::Idle);
  rig.world.lock().unwrap().upload_keys.clear();
  rig.fail("GET", "/cdn/upload", 404);
  assert!(rig.bring(&path, RefKind::Image).is_err());
  assert_eq!(rig.hits("POST /v1/media_files/upload"), 2);
  rig.world.lock().unwrap().recover();
  assert!(rig.bring(&path, RefKind::Image).is_ok());
  assert_eq!(rig.world.lock().unwrap().uploads.len(), 2);
}

#[test]
fn a_late_upload_reply_stays_with_the_account_that_sent_it() {
  for (method, part) in [("POST", "/v1/media_files/upload/"), ("GET", "/v1/media_files/file/upload0")] {
    let rig = Rig::start();
    let path = rig.put_picture("sunset");
    rig.sign_in_paused();
    let (ready, release) = rig.world.lock().unwrap().hold_reply(method, part);
    let files = rig.pod.files();
    let epoch = files.epoch();
    let address = format!("pod:{}{path}", rig.storage("alice"));
    let result = std::thread::scope(|scope| {
      let sending = scope.spawn(|| rig.rt.block_on(files.prompt_reference(epoch, &rig.pod.inner.api(), &address, RefKind::Image, None)));
      ready.recv_timeout(Duration::from_secs(10)).unwrap();
      rig.sign_in("bob");
      release.send(()).unwrap();
      sending.join().unwrap()
    });
    assert!(result.is_none(), "the new prompt must receive neither a reference nor an error from the previous account");
    if method == "POST" {
      assert_eq!(rig.hits("/v1/media_files/file/upload0"), 0);
    }
    assert_eq!(rig.copy("upload0").unwrap().owner.as_deref(), Some("alice"));
    rig.sign_in("alice");
    assert_eq!(rig.bring(&path, RefKind::Image), Ok("upload0".into()));
    assert_eq!(rig.hits("POST /v1/media_files/upload"), 1);
  }
}

#[test]
fn switching_accounts_ends_the_search_for_late_uploads() {
  let (previous, path) = Rig::duplicate_uploads(true);
  previous.pod.set_user(None);
  let rig = Rig::with_world(previous.world.clone(), Duration::ZERO);
  rig.world.lock().unwrap().page_size = Some(1);
  rig.sign_in_paused();
  let (ready, release) = rig.world.lock().unwrap().hold_reply("GET", "/user/alice?");
  let before = rig.hits("/cdn/upload0.png");
  std::thread::scope(|scope| {
    let sending = scope.spawn(|| rig.bring(&path, RefKind::Image));
    ready.recv_timeout(Duration::from_secs(10)).unwrap();
    rig.sign_in("bob");
    release.send(()).unwrap();
    assert!(sending.join().unwrap().is_err());
  });
  assert_eq!(rig.hits("/cdn/upload0.png"), before);
  assert_eq!(rig.hits("page_index=1"), 0);
}

#[test]
fn a_fresh_paused_client_finds_both_matching_uploads_and_ignores_a_lookalike() {
  let (second, path) = Rig::duplicate_uploads(true);
  second.pod.set_user(None);
  let third = Rig::with_world(second.world.clone(), Duration::ZERO);
  {
    let mut world = third.world.lock().unwrap();
    world.add("other", "not the same");
    world.items[2]["origin_category"] = json!("upload");
    world.items[2]["maybe_original_filename"] = world.items[1]["maybe_original_filename"].clone();
    world.page_size = Some(1);
  }
  third.sign_in_paused();
  assert!(third.bring(&path, RefKind::Image).is_ok());
  assert_eq!(third.pod.copy_of("upload0"), Some(false));
  assert_eq!(third.pod.copy_of("upload1"), Some(false));
  assert_eq!(third.pod.copy_of("other"), None);
  assert_eq!(third.hits("POST /v1/media_files/upload"), 2);
  assert_eq!(third.hits("DELETE "), 0);
}

#[test]
fn an_interrupted_upload_of_another_apps_file_is_recognised_after_restart() {
  let rig = Rig::start();
  let path = rig.put_picture("sunset");
  rig.sign_in_paused();
  rig.interrupt_upload(&path);
  rig.pod.set_user(None);
  rig.pod.inner.lock().copies = state::Copies::load(rig._dir.path());
  let writes = rig.hits("PUT /creative-assets/");
  rig.sign_in("alice");
  rig.pod.set_paused(false);
  rig.until("found", |rig| rig.state("upload0") == Some(CopyState::Saved));
  assert_eq!(rig.hits("PUT /creative-assets/"), writes);
  assert_eq!(rig.pod.copy_of("upload0"), Some(false));
  assert!(rig.copy("upload0").unwrap().saved.unwrap().description == rig.storage("alice").join(&path).unwrap());
}

#[test]
fn a_late_upload_cannot_use_a_changed_source_or_another_accounts_reference() {
  for change_account in [false, true] {
    let (rig, path) = Rig::duplicate_uploads(true);
    if change_account {
      let mut connection = rig.pod.inner.lock().connections.get("alice").unwrap().clone();
      connection.paused = false;
      rig.pod.inner.lock().connections.set("carol", Some(connection));
      rig.sign_in("carol");
    } else {
      rig.put(&format!("/alice/{path}.png"), b"\x89PNG\r\n\x1a\nreplacement");
      rig.pod.set_paused(false);
    }
    rig.until("copied separately", |rig| rig.state("upload0") == Some(CopyState::Saved));
    assert!(rig.copy("upload0").unwrap().saved != rig.copy("upload1").unwrap().saved);
    assert_eq!(rig.pictures(), 2);
    assert_eq!(rig.hits("DELETE "), 0);
  }
}

#[test]
fn a_late_upload_waits_if_someone_shared_its_source_folder() {
  let (rig, _) = Rig::duplicate_uploads(true);
  let rules = "/alice/creative-assets/2026/11/.acl";
  rig.put(rules, b"@prefix acl: <http://www.w3.org/ns/auth/acl#>. <#p> a acl:Authorization; acl:agentClass <http://xmlns.com/foaf/0.1/Agent>; acl:default <./>; acl:mode acl:Read.");
  let writes = rig.hits("PUT /creative-assets/");
  rig.pod.set_paused(false);
  rig.until("checked", |rig| rig.state("upload0").is_some() && rig.view().activity == Activity::Idle);
  assert_eq!(rig.trouble(), Some(Trouble::Shared));
  assert_eq!(rig.state("upload0"), Some(CopyState::Failed));
  rig.world.lock().unwrap().files.remove(rules);
  rig.pod.try_again();
  rig.until("joined", |rig| rig.state("upload0") == Some(CopyState::Saved));
  assert_eq!(rig.hits("PUT /creative-assets/"), writes);
  assert_eq!(rig.hits("DELETE "), 0);
}

#[test]
fn an_upload_listed_after_the_app_closed_is_not_copied_back() {
  let first = Rig::start();
  // The upload in this world has the bytes of this original.
  first.add("original", "uploaded");
  first.sign_in("alice");
  first.until("copied", |rig| rig.state("original") == Some(CopyState::Saved));
  let original = first.copy("original").unwrap().saved.unwrap();
  let path = format!("creative-assets/2026/12/{}", first.digest("original"));
  first.world.lock().unwrap().items.clear();
  first.interrupt_upload(&path);
  first.pod.set_user(None);

  let second = Rig::with_world(first.world.clone(), Duration::ZERO);
  let writes = second.hits("PUT /creative-assets/");
  second.sign_in("alice");
  second.until("found", |rig| rig.state("upload0") == Some(CopyState::Saved));
  assert_eq!(second.copy("upload0").unwrap().saved, Some(original));
  assert_eq!((second.hits("PUT /creative-assets/"), second.pictures()), (writes, 1));
  assert_eq!(second.bring(&path, RefKind::Image), Ok("upload0".to_owned()));
  assert_eq!(second.hits("/v1/media_files/upload"), 1);
}

#[test]
fn an_upload_is_known_for_what_it_is_before_anything_can_copy_it_back() {
  let rig = Rig::start();
  let item = rig.put_picture("sunset");
  rig.sign_in("alice");
  rig.slow_answer("POST", "/v1/media_files/upload", 400);
  std::thread::scope(|scope| {
    let bringing = scope.spawn(|| rig.bring(&item, RefKind::Image));
    rig.until("stored", |rig| !rig.world.lock().unwrap().uploads.is_empty());
    rig.pod.nudge();
    // Somebody else signs in before the answer arrives, too.
    std::thread::sleep(Duration::from_millis(200));
    rig.sign_in("bob");
    assert_eq!(bringing.join().unwrap(), Ok("upload0".into()));
  });
  rig.sign_in("alice");
  rig.add("later", "one");
  rig.pod.nudge();
  rig.until("copied", |rig| rig.state("later") == Some(CopyState::Saved));
  assert_eq!((rig.pictures(), rig.pod.copy_of("upload0")), (2, Some(false)));
}

#[test]
fn a_slow_upload_holds_up_no_item_that_was_listed_before_it() {
  let rig = Rig::start();
  let item = rig.put_picture("sunset");
  rig.add("slow", "one");
  rig.add("next", "two");
  rig.slow("GET", "/cdn/slow", 300);
  rig.slow_answer("POST", "/v1/media_files/upload", 1500);
  rig.sign_in("alice");
  rig.until("busy", |rig| rig.hits("/cdn/slow") > 0);
  std::thread::scope(|scope| {
    let bringing = scope.spawn(|| rig.bring(&item, RefKind::Image));
    rig.until("stored", |rig| !rig.world.lock().unwrap().uploads.is_empty());
    rig.until("copied", |rig| rig.state("next") == Some(CopyState::Saved));
    assert_eq!(rig.state("upload0"), None, "while the upload is still going");
    assert!(bringing.join().unwrap().is_ok());
  });
}

#[test]
fn a_file_stays_when_its_deleted_item_is_being_used_again() {
  let rig = Rig::start();
  rig.add("a", "one");
  rig.sign_in("alice");
  rig.until("copied", |rig| rig.state("a") == Some(CopyState::Saved));
  let item = format!("creative-assets/2026/12/{}", rig.digest("a"));
  rig.slow_answer("POST", "/v1/media_files/upload", 300);
  rig.world.lock().unwrap().items.clear();
  std::thread::scope(|scope| {
    let bringing = scope.spawn(|| rig.bring(&item, RefKind::Image));
    rig.until("stored", |rig| !rig.world.lock().unwrap().uploads.is_empty());
    rig.delete("a");
    assert!(bringing.join().unwrap().is_ok());
  });
  rig.until("settled", |rig| rig.state("a") == Some(CopyState::Deleted));
  std::thread::sleep(Duration::from_millis(200));
  assert_eq!((rig.pictures(), rig.pod.copy_of("upload0")), (1, Some(true)));
}

#[test]
fn an_outage_of_the_media_servers_is_not_tried_item_by_item() {
  let rig = Rig::start();
  for n in 0..8 {
    rig.add(&format!("i{n}"), &format!("{n}"));
  }
  rig.fail("GET", "/cdn/", 503);
  rig.sign_in("alice");
  rig.until("noticed", |rig| rig.trouble() == Some(Trouble::ArtCraft));
  assert_eq!(rig.hits("/cdn/"), 3);
  assert_eq!((0..8).filter(|n| rig.copy(&format!("i{n}")).is_some_and(|copy| copy.waits == 1)).count(), 3, "all three rest");
}

#[test]
fn another_apps_item_is_uploaded_once_and_never_copied_back_or_deleted() {
  let rig = Rig::start();
  let item = rig.put_picture("sunset");
  rig.sign_in("alice");
  let token = rig.bring(&item, RefKind::Image).unwrap();
  assert!(rig.world.lock().unwrap().uploads[0].windows(6).any(|part| part == b"sunset"), "the pod's file is what was sent");
  assert_eq!(rig.bring(&item, RefKind::Image), Ok(token.clone()));
  assert_eq!(rig.hits("/v1/media_files/upload"), 1);

  rig.pod.nudge();
  rig.add("later", "one");
  rig.until("copied", |rig| rig.state("later") == Some(CopyState::Saved));
  assert_eq!((rig.pictures(), rig.view().saved), (2, 2), "the upload is not a new item");
  assert_eq!(rig.pod.copy_of(&token), Some(false));
  rig.delete(&token);
  rig.until("settled", |rig| rig.state(&token) == Some(CopyState::Deleted));
  assert!(rig.has("/alice/creative-assets/2026/11/sunset.png"));
}

#[test]
fn only_the_kind_that_was_asked_for_is_uploaded() {
  let rig = Rig::start();
  let item = rig.put_picture("sunset");
  let fake = rig.put_picture("fake");
  rig.put("/alice/creative-assets/2026/11/fake.png", b"MZ a program");
  rig.sign_in("alice");
  assert!(rig.bring(&item, RefKind::Video).unwrap_err().contains("isn't a video"));
  assert!(rig.bring(&fake, RefKind::Image).is_err());
  assert!(rig.bring("creative-assets/2026/11/gone", RefKind::Image).unwrap_err().contains("any more"));
  assert_eq!(rig.hits("/v1/media_files/upload"), 0);
}

/// ArtCraft and the pods. Pods are `/alice/` and `/bob/`.
#[derive(Default)]
pub(crate) struct World {
  port: u16,
  /// What is in the pods.
  files: BTreeMap<String, Vec<u8>>,
  cdn: BTreeMap<String, Vec<u8>>,
  items: Vec<Value>,
  uploads: Vec<Vec<u8>>,
  upload_keys: BTreeMap<String, String>,
  hide_uploads: bool,
  page_size: Option<usize>,
  requests: Vec<String>,
  /// Method (or nothing for all), part of the path, and the status or the milliseconds.
  failing: Vec<(String, String, u16)>,
  slow: Vec<(String, String, u64)>,
  /// The same for answers that take long after the work is done.
  late: Vec<(String, String, u64)>,
  held: Option<Pause>,
  /// Whether anybody can read the pods.
  pub(crate) open: bool,
}

/// Pause one request or reply until the client changes state.
struct Pause {
  before: bool,
  method: String,
  part: String,
  ready: Sender<()>,
  resume: Receiver<()>,
}

impl Pause {
  fn wait(self) {
    let _ = self.ready.send(());
    let _ = self.resume.recv_timeout(Duration::from_secs(30));
  }
}

impl World {
  /// Puts ArtCraft and the pods on a local server of their own.
  pub(crate) fn start() -> Arc<Mutex<Self>> {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let world = Arc::new(Mutex::new(World { port, ..Default::default() }));
    // Windows tries `localhost` over IPv6 first and takes two seconds to notice that nobody answers.
    for listener in [Some(listener), TcpListener::bind(("::1", port)).ok()].into_iter().flatten() {
      let served = world.clone();
      std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
          let world = served.clone();
          std::thread::spawn(move || serve(&world, stream));
        }
      });
    }
    world
  }

  /// The app's backend talking to this world, for tests of the whole app. `owner` has a pod.
  pub(crate) fn backend(&self, ctx: egui::Context, dir: &Path, owner: Option<&str>) -> crate::backend::Backend {
    crate::backend::session::save(dir, &Credentials { session: "s".into(), visitor: None });
    let backend = crate::backend::Backend::with_pod(ctx, dir.to_owned(), ApiHost::Localhost { port: self.port.into() }, |rt, ctx, host, creds, http, root| Pod::with_secrets(rt, ctx, host, creds, http, root, Arc::new(SlowKeychain(Duration::ZERO))));
    if let Some(owner) = owner {
      self.connect(&backend.pod, owner);
    }
    backend
  }

  fn storage(&self, owner: &str) -> Url {
    Url::parse(&format!("http://localhost:{}/{owner}/", self.port)).unwrap()
  }

  pub(crate) fn connect(&self, pod: &Pod, owner: &str) {
    let storage = self.storage(owner);
    let at = |path: &str| storage.join(path).unwrap().to_string();
    let account = Account { web_id: at("card#me"), issuer: at("/"), token_endpoint: at("/token"), revocation_endpoint: None, client_id: "c".into(), client_auth: Default::default() };
    pod.inner.lock().connections.set(owner, Some(Connection { account, storage, name: None, start: None, done_until: None, accept_unknown: false, paused: false }));
  }

  /// Adds a picture to ArtCraft's library. Items with the same `content` are the same file.
  pub(crate) fn add(&mut self, token: &str, content: &str) {
    self.add_file(token, "image", "png", &[b"\x89PNG\r\n\x1a\n", content.as_bytes()].concat());
  }

  pub(crate) fn add_earlier(&mut self, token: &str) {
    self.add_at(token, "2026-11-10T00:00:00Z");
  }

  pub(crate) fn add_at(&mut self, token: &str, created: &str) {
    self.add(token, token);
    self.items.last_mut().unwrap()["created_at"] = json!(created);
  }

  pub(crate) fn add_file(&mut self, token: &str, class: &str, kind: &str, bytes: &[u8]) {
    self.cdn.insert(format!("/cdn/{token}.{kind}"), bytes.into());
    let item = json!({ "token": token, "media_class": class, "media_type": kind, "maybe_title": format!("Title of {token}"), "created_at": format!("2026-12-20T00:00:{:02}Z", self.items.len()), "maybe_prompt_token": "p", "media_links": { "cdn_url": format!("http://localhost:{}/cdn/{token}.{kind}", self.port) } });
    self.items.push(item);
  }

  pub(crate) fn remove_creation(&mut self, token: &str) {
    self.items.retain(|item| item["token"] != token);
  }

  pub(crate) fn has_picture(&self) -> bool {
    self.files.keys().any(|path| path.ends_with(".png"))
  }

  pub(crate) fn replace_picture(&mut self, picture: Vec<u8>) {
    *self.files.iter_mut().find(|(path, _)| path.ends_with(".png")).unwrap().1 = picture;
  }

  pub(crate) fn pod_writes(&self) -> usize {
    self.requests.iter().filter(|request| request.starts_with("PUT /creative-assets/")).count()
  }

  pub(crate) fn upload_count(&self) -> usize {
    self.uploads.len()
  }

  pub(crate) fn delay(&mut self, method: &str, part: &str, millis: u64) {
    self.slow.push((method.into(), part.into(), millis));
  }

  pub(crate) fn hold_reply(&mut self, method: &str, part: &str) -> (Receiver<()>, Sender<()>) {
    self.pause(method, part, false)
  }

  pub(crate) fn hold_request(&mut self, method: &str, part: &str) -> (Receiver<()>, Sender<()>) {
    self.pause(method, part, true)
  }

  fn pause(&mut self, method: &str, part: &str, before: bool) -> (Receiver<()>, Sender<()>) {
    let (ready, waiting) = channel();
    let (release, resume) = channel();
    self.held = Some(Pause { before, method: method.into(), part: part.into(), ready, resume });
    (waiting, release)
  }

  pub(crate) fn fail(&mut self, method: &str, part: &str, status: u16) {
    self.failing.push((method.into(), part.into(), status));
  }

  pub(crate) fn recover(&mut self) {
    self.failing.clear();
    self.slow.clear();
  }

  fn answer(&mut self, method: &str, path: &str, body: Vec<u8>) -> (u16, &'static str, Vec<u8>) {
    const TURTLE: &str = "text/turtle";
    let json = |value: Value| (200, "application/json", value.to_string().into_bytes());
    let failed = |part: &str| match part {
      "-stored-description" => matches(path, "-description") && self.files.contains_key(path),
      _ => matches(path, part),
    };
    if let Some((_, _, status)) = self.failing.iter().find(|(on, part, _)| (on.is_empty() || on == method) && failed(part)) {
      return (*status, "text/plain", Vec::new());
    }
    if path == "/v1/session" {
      return json(json!({ "success": true, "logged_in": true, "user": { "username": "alice", "display_name": "Alice" } }));
    }
    if path == "/token" {
      return json(json!({ "access_token": "a", "expires_in": 3600 }));
    }
    if path.starts_with("/v1/media_files/list") {
      let listed: Vec<_> = self.items.iter().filter(|item| item["is_intermediate_system_file"] != true && (!self.hide_uploads || item["origin_category"] != "upload")).collect();
      let size = self.page_size.unwrap_or(listed.len()).max(1);
      let page: usize = path.split_once("page_index=").and_then(|(_, value)| value.split('&').next()?.parse().ok()).unwrap_or(0);
      let items = listed.chunks(size).nth(page).unwrap_or_default();
      return json(json!({ "success": true, "results": items, "pagination": { "current": page, "total_page_count": listed.len().div_ceil(size).max(1) } }));
    }
    if path.starts_with("/v1/media_files/upload/") {
      let token = format!("upload{}", self.items.len());
      if let Some(key) = String::from_utf8_lossy(&body).split_once("name=\"uuid_idempotency_token\"\r\n\r\n").and_then(|(_, rest)| rest.lines().next()) {
        if let Some(earlier) = self.upload_keys.get(key).filter(|earlier| self.items.iter().any(|item| item["token"] == earlier.as_str())) {
          return json(json!({ "success": true, "media_file_token": earlier }));
        }
        self.upload_keys.insert(key.to_owned(), token.clone());
      }
      // As on the API bench, intermediate images never appear in library listings.
      let fields = String::from_utf8_lossy(&body);
      let intermediate = fields.contains("name=\"is_intermediate_system_file\"\r\n\r\ntrue");
      let filename = fields.split_once("filename=\"").and_then(|(_, rest)| rest.split_once('"')).map(|(name, _)| name.to_owned());
      let part = &body[fields.find("filename=").unwrap()..];
      let file = &part[part.windows(4).position(|window| window == b"\r\n\r\n").unwrap() + 4..];
      let bytes = file[..file.windows(4).position(|window| window == b"\r\n--").unwrap()].to_vec();
      self.cdn.insert(format!("/cdn/{token}.png"), bytes);
      self.uploads.push(body);
      self.items.push(json!({ "token": token, "media_class": "image", "media_type": "png", "origin_category": "upload", "is_intermediate_system_file": intermediate, "maybe_original_filename": filename, "created_at": "2027-01-05T00:00:00Z", "media_links": { "cdn_url": format!("http://localhost:{}/cdn/{token}.png", self.port) } }));
      return json(json!({ "success": true, "media_file_token": token }));
    }
    if path.starts_with("/v1/prompts/") {
      return json(json!({ "success": true, "prompt": { "token": "p", "maybe_positive_prompt": "a prompt" } }));
    }
    if let Some(token) = path.strip_prefix("/v1/media_files/file/") {
      if method == "DELETE" {
        let before = self.items.len();
        self.remove_creation(token);
        return json(json!({ "success": self.items.len() < before }));
      }
      let item = self.items.iter().find(|item| item["token"] == token);
      return item.map_or((404, "text/plain", Vec::new()), |item| json(json!({ "success": true, "media_file": item })));
    }
    if let Some(bytes) = self.cdn.get(path) {
      return (200, "image/png", bytes.clone());
    }
    let owner = path.split('/').nth(1).unwrap_or_default();
    if path == format!("/{owner}/card") {
      return (200, TURTLE, format!("<#me> <http://www.w3.org/ns/pim/space#storage> </{owner}/>.").into_bytes());
    }
    if path == format!("/{owner}/.acl") {
      let public = if self.open { format!("<#p> a acl:Authorization; acl:agentClass <http://xmlns.com/foaf/0.1/Agent>; acl:default </{owner}/>; acl:mode acl:Read.") } else { String::new() };
      return (200, TURTLE, format!("@prefix acl: <http://www.w3.org/ns/auth/acl#>. {public} <#o> a acl:Authorization; acl:agent </{owner}/card#me>; acl:accessTo </{owner}/>; acl:default </{owner}/>; acl:mode acl:Read, acl:Write.").into_bytes());
    }
    match method {
      "PUT" if self.files.contains_key(path) => (412, TURTLE, Vec::new()),
      "PUT" => {
        self.files.insert(path.into(), body);
        (201, TURTLE, Vec::new())
      },
      "DELETE" => (if self.files.remove(path).is_some() { 200 } else { 404 }, TURTLE, Vec::new()),
      "PATCH" => (200, TURTLE, Vec::new()),
      _ if path == format!("/{owner}/") => (200, TURTLE, Vec::new()),
      _ => match self.files.get(path) {
        found if path.ends_with('/') && (found.is_some() || self.files.keys().any(|file| file.starts_with(path))) => {
          let within = |file: &String| file.strip_prefix(path)?.split_inclusive('/').next().map(str::to_owned);
          let names: BTreeSet<String> = self.files.keys().filter_map(within).collect();
          (200, TURTLE, names.iter().map(|name| format!("<{path}> <http://www.w3.org/ns/ldp#contains> <{path}{name}>.\n")).collect::<String>().into_bytes())
        },
        Some(bytes) => (200, TURTLE, bytes.clone()),
        None => (404, TURTLE, Vec::new()),
      },
    }
  }
}

/// `-description` stands for any item's description, whose name is only its digest.
fn matches(path: &str, part: &str) -> bool {
  match part {
    "-description" => path.rsplit('/').next().is_some_and(|name| name.len() == 64),
    "-december-listing" => path == "/alice/creative-assets/2026/12/",
    _ => path.contains(part),
  }
}

fn etag(bytes: &[u8]) -> String {
  let hex: String = sha2::Sha256::digest(bytes).iter().map(|byte| format!("{byte:02x}")).collect();
  format!(r#""{hex}""#)
}

fn serve(world: &Mutex<World>, mut stream: TcpStream) -> std::io::Result<()> {
  let mut reader = BufReader::new(stream.try_clone()?);
  let mut line = String::new();
  reader.read_line(&mut line)?;
  let mut words = line.split(' ');
  let (method, path) = (words.next().unwrap_or_default().to_owned(), words.next().unwrap_or_default().to_owned());
  let mut length = 0;
  let mut condition = None;
  loop {
    let mut header = String::new();
    reader.read_line(&mut header)?;
    if header.trim().is_empty() {
      break;
    }
    if let Some(value) = header.to_ascii_lowercase().strip_prefix("if-match:") {
      condition = Some(value.trim().to_owned());
    }
    if let Some(value) = header.to_ascii_lowercase().strip_prefix("content-length:") {
      length = value.trim().parse().unwrap();
    }
  }
  let mut body = vec![0; length];
  reader.read_exact(&mut body)?;
  let (wait, mut held) = {
    let mut world = world.lock().unwrap();
    world.requests.push(format!("{method} {}", path.replace("/alice/creative-assets", "/creative-assets")));
    let wait = world.slow.iter().find(|(on, part, _)| *on == method && matches(&path, part)).map(|(_, _, millis)| *millis);
    (wait, world.held.take_if(|held| held.method == method && matches(&path, &held.part)))
  };
  if let Some(pause) = held.take_if(|pause| pause.before) {
    pause.wait();
  }
  if let Some(millis) = wait {
    std::thread::sleep(Duration::from_millis(millis));
  }
  let ((status, kind, answer), wait) = {
    let mut world = world.lock().unwrap();
    let wait = world.late.iter().find(|(on, part, _)| *on == method && matches(&path, part)).map(|(_, _, millis)| *millis);
    let changed = world.files.get(&path).is_some_and(|bytes| condition.as_deref() != Some(etag(bytes).as_str()));
    let answer = if method == "DELETE" && changed { (412, "text/plain", Vec::new()) } else { world.answer(&method, &path, body) };
    (answer, wait)
  };
  if let Some(held) = held {
    held.wait();
  }
  std::thread::sleep(Duration::from_millis(wait.unwrap_or_default()));
  write!(stream, "HTTP/1.1 {status} X\r\nConnection: close\r\nContent-Length: {}\r\nContent-Type: {kind}\r\nETag: {}\r\nWAC-Allow: user=\"read write\",public=\"\"\r\nLink: <{path}.acl>; rel=\"acl\"\r\n\r\n", answer.len(), etag(&answer))?;
  if method != "HEAD" {
    stream.write_all(&answer)?;
  }
  Ok(())
}

/// A keychain that holds a session for everybody, and takes its time.
struct SlowKeychain(Duration);

impl SecretStore for SlowKeychain {
  fn get(&self, _: &str) -> Result<Option<Secrets>, String> {
    std::thread::sleep(self.0);
    Ok(Some(Secrets { refresh_token: Some("r".into()), key: "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE".into(), client_secret: None }))
  }

  fn put(&self, _: &str, _: &Secrets) -> Result<(), String> {
    Ok(())
  }

  fn remove(&self, _: &str) -> Result<(), String> {
    Ok(())
  }
}

struct Rig {
  pod: Pod,
  world: Arc<Mutex<World>>,
  rt: tokio::runtime::Runtime,
  _dir: tempfile::TempDir,
}

impl Rig {
  fn start() -> Self {
    Self::with_keychain_delay(Duration::ZERO)
  }

  /// The app with Alice's pod connected, before she signs in to ArtCraft.
  fn with_keychain_delay(delay: Duration) -> Self {
    Self::with_world(World::start(), delay)
  }

  fn with_world(world: Arc<Mutex<World>>, delay: Duration) -> Self {
    let port = world.lock().unwrap().port;
    let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let pod = Pod::with_secrets(rt.handle().clone(), egui::Context::default(), ApiHost::Localhost { port: port.into() }, Arc::default(), reqwest::Client::new(), dir.path(), Arc::new(SlowKeychain(delay)));
    let rig = Self { pod, world, rt, _dir: dir };
    rig.connect_too("alice");
    rig
  }

  fn storage(&self, owner: &str) -> Url {
    self.world.lock().unwrap().storage(owner)
  }

  fn connect_too(&self, owner: &str) {
    self.world.lock().unwrap().connect(&self.pod, owner);
  }

  fn sign_in(&self, username: &str) {
    self.pod.set_user(Some(username));
  }

  fn sign_in_paused(&self) {
    {
      let mut state = self.pod.inner.lock();
      let mut connection = state.connections.get("alice").unwrap().clone();
      connection.paused = true;
      state.connections.set("alice", Some(connection));
    }
    self.sign_in("alice");
  }

  /// Adds an item to ArtCraft's library. Items with the same `content` are the same file.
  fn add(&self, token: &str, content: &str) {
    self.world.lock().unwrap().add(token, content);
  }

  /// What the pod's files for an item are called.
  fn digest(&self, token: &str) -> String {
    sha2::Sha256::digest(&self.world.lock().unwrap().cdn[&format!("/cdn/{token}.png")]).iter().map(|byte| format!("{byte:02x}")).collect()
  }

  /// Deletes an item in ArtCraft, as the Library page does.
  fn delete(&self, token: &str) {
    self.world.lock().unwrap().remove_creation(token);
    self.pod.deleted(token);
  }

  /// Uses the item described at `path` in Alice's pod as a reference of `kind`.
  fn bring(&self, path: &str, kind: RefKind) -> Result<String, String> {
    let address = format!("pod:{}{path}", self.storage("alice"));
    let files = self.pod.files();
    self.rt.block_on(files.bring(files.epoch(), &self.pod.inner.api(), &address, kind, None)).map(|media| media.token)
  }

  /// A server stores the whole upload, but the app never receives its reply.
  fn interrupt_upload(&self, path: &str) {
    self.slow_answer("POST", "/v1/media_files/upload", 1500);
    let files = self.pod.files();
    let api = self.pod.inner.api();
    let address = format!("pod:{}{path}", self.storage("alice"));
    let epoch = files.epoch();
    let sending = self.rt.spawn(async move { files.bring(epoch, &api, &address, RefKind::Image, None).await });
    self.until("stored", |rig| !rig.world.lock().unwrap().uploads.is_empty());
    sending.abort();
    assert!(self.rt.block_on(sending).is_err());
  }

  /// The first POST succeeded but was invisible to a second computer when the
  /// artist retried. This server ignores the request ID. Both files are now visible.
  fn duplicate_uploads(hidden: bool) -> (Self, String) {
    let first = Self::start();
    let path = first.put_picture("sunset");
    first.sign_in_paused();
    first.interrupt_upload(&path);
    first.pod.set_user(None);
    {
      let mut world = first.world.lock().unwrap();
      world.upload_keys.clear();
      world.late.clear();
      world.hide_uploads = hidden;
      if !hidden {
        world.fail("GET", "/cdn/upload0.png", 404);
      }
    }
    let second = Self::with_world(first.world.clone(), Duration::ZERO);
    second.sign_in_paused();
    assert_eq!(second.bring(&path, RefKind::Image), Ok("upload1".into()));
    {
      let mut world = second.world.lock().unwrap();
      world.recover();
      world.hide_uploads = false;
      world.items[0]["maybe_original_filename"] = json!("renamed.png");
    }
    (second, path)
  }

  /// Puts a picture in Alice's pod as another app would; returns where it is described.
  fn put_picture(&self, name: &str) -> String {
    let path = format!("creative-assets/2026/11/{name}");
    self.put(&format!("/alice/{path}.png"), &[b"\x89PNG\r\n\x1a\n", name.as_bytes()].concat());
    let description = format!("<#it> a <https://schema.org/ImageObject>; <https://schema.org/contentUrl> <{name}.png>.");
    self.put(&format!("/alice/{path}"), description.as_bytes());
    path
  }

  fn put(&self, path: &str, body: &[u8]) {
    self.world.lock().unwrap().files.insert(path.into(), body.into());
  }

  fn has(&self, path: &str) -> bool {
    self.world.lock().unwrap().files.contains_key(path)
  }

  fn pictures(&self) -> usize {
    self.world.lock().unwrap().files.keys().filter(|path| path.ends_with(".png")).count()
  }

  fn fail(&self, method: &str, part: &str, status: u16) {
    self.world.lock().unwrap().fail(method, part, status);
  }

  fn slow_answer(&self, method: &str, part: &str, millis: u64) {
    self.world.lock().unwrap().late.push((method.into(), part.into(), millis));
  }

  fn slow(&self, method: &str, part: &str, millis: u64) {
    self.world.lock().unwrap().delay(method, part, millis);
  }

  fn recover(&self) {
    self.world.lock().unwrap().recover();
  }

  /// How many requests so far contain `part`.
  fn hits(&self, part: &str) -> usize {
    self.world.lock().unwrap().requests.iter().filter(|request| request.contains(part)).count()
  }

  fn copy(&self, token: &str) -> Option<state::Copy> {
    let storage = self.storage("alice");
    self.pod.inner.lock().copies.get(&storage, token).cloned()
  }

  fn state(&self, token: &str) -> Option<CopyState> {
    self.copy(token).map(|copy| copy.state)
  }

  fn view(&self) -> Connected {
    self.pod.view().connected.unwrap()
  }

  fn trouble(&self) -> Option<Trouble> {
    self.view().trouble
  }

  /// Fetches a file in Alice's pod for playing.
  fn local(&self, name: &str) -> LocalFile {
    let (files, address) = (self.pod.files(), format!("pod:{}{name}", self.storage("alice")));
    self.until("fetched", |rig| files.local(rig.rt.handle(), &address) != LocalFile::Loading);
    files.local(self.rt.handle(), &address)
  }

  #[track_caller]
  fn until(&self, what: &str, done: impl Fn(&Self) -> bool) {
    let start = Instant::now();
    while !done(self) {
      assert!(start.elapsed() < Duration::from_secs(20), "never {what}: {:?}, {} requests", self.pod.view().connected.map(|pod| (pod.activity, pod.trouble, pod.waiting, pod.undeleted)), self.world.lock().unwrap().requests.len());
      std::thread::sleep(Duration::from_millis(10));
    }
  }
}

#[test]
fn a_pre_upgrade_thumbnail_is_kept_and_reported_even_after_restart() {
  let rig = Rig::start();
  rig.add("a", "one");
  {
    let mut world = rig.world.lock().unwrap();
    world.items[0]["media_links"]["maybe_thumbnail_template"] = json!(format!("http://localhost:{}/cdn/small-{{WIDTH}}.png", world.port));
    world.cdn.insert("/cdn/small-512.png".into(), b"\x89PNG\r\n\x1a\nsmall".to_vec());
  }
  rig.sign_in("alice");
  rig.until("saved", |rig| rig.state("a") == Some(CopyState::Saved));
  let mut copy = rig.copy("a").unwrap();
  let saved = copy.saved.clone().unwrap();
  let thumb = saved.thumbnail.as_ref().unwrap();
  let mut record = serde_json::to_value(&copy.made).unwrap();
  record[thumb.as_str()] = Value::Null;
  copy.made = serde_json::from_value(record).unwrap();
  rig.pod.inner.lock().copies.put(copy);
  rig.delete("a");
  rig.until("settled", |rig| rig.state("a") != Some(CopyState::Deleting) && rig.view().activity == Activity::Idle);
  assert!(status_text(&rig.view()).contains("thumbnail"), "the user must hear which file stayed");
  assert!(!rig.has(saved.description.path()) && !rig.has(saved.file.path()));
  assert!(rig.has(thumb.path()));
  rig.pod.set_user(None);
  rig.pod.inner.lock().copies = state::Copies::load(rig._dir.path());
  rig.sign_in("alice");
  rig.pod.try_again();
  rig.until("checked", |rig| rig.view().activity == Activity::Idle);
  assert!(status_text(&rig.view()).contains("thumbnail"));
  assert!(rig.copy("a").unwrap().made.contains(thumb));
  assert_eq!(rig.hits("DELETE "), 2);
}

#[test]
fn deleting_during_the_first_download_keeps_the_owner_through_an_interrupted_save() {
  let rig = Rig::start();
  rig.add("a", "one");
  let (downloading, release) = rig.world.lock().unwrap().hold_reply("GET", "/cdn/a.png");
  rig.sign_in("alice");
  downloading.recv_timeout(Duration::from_secs(10)).unwrap();
  rig.delete("a");
  let (stored, reply) = rig.world.lock().unwrap().hold_reply("PUT", "-description");
  release.send(()).unwrap();
  stored.recv_timeout(Duration::from_secs(10)).unwrap();
  rig.pod.set_user(None);
  reply.send(()).unwrap();
  rig.pod.inner.lock().copies = state::Copies::load(rig._dir.path());
  let pending = rig.copy("a").unwrap();
  assert_eq!(pending.state, CopyState::Deleting);
  assert_eq!(pending.owner.as_deref(), Some("alice"));
  let connection = rig.pod.inner.lock().connections.get("alice").cloned();
  rig.pod.inner.lock().connections.set("bob", connection);
  rig.sign_in("bob");
  rig.until("other account idle", |rig| rig.view().activity == Activity::Idle);
  assert_eq!(rig.hits("DELETE "), 0);
  rig.sign_in("alice");
  rig.pod.try_again();
  rig.until("removed", |rig| rig.state("a") == Some(CopyState::Deleted));
  assert_eq!(rig.hits("DELETE "), 2);
  assert_eq!(rig.pictures(), 0);
}

#[test]
fn restarting_after_a_confirmed_delete_resumes_with_the_media() {
  let rig = Rig::start();
  rig.add("a", "one");
  rig.sign_in("alice");
  rig.until("copied", |rig| rig.state("a") == Some(CopyState::Saved));
  let saved = rig.copy("a").unwrap().saved.unwrap();
  let head = format!("HEAD {}", saved.description.path().strip_prefix("/alice").unwrap());
  let before = rig.hits(&head);
  rig.slow("HEAD", "-description", 1500);
  rig.delete("a");
  rig.until("checking for a replacement", |rig| rig.hits(&head) > before && !rig.has(saved.description.path()));
  rig.pod.set_user(None);
  rig.pod.inner.lock().copies = state::Copies::load(rig._dir.path());
  rig.recover();
  rig.sign_in("alice");
  rig.until("finished deletion", |rig| rig.state("a") == Some(CopyState::Deleted));
  assert!(!rig.has(saved.file.path()));
}

#[test]
fn reuse_while_paused_keeps_a_copy_interrupted_before_the_answer() {
  let rig = Rig::start();
  rig.add("a", "one");
  let item = format!("creative-assets/2026/12/{}", rig.digest("a"));
  rig.slow_answer("PUT", "-description", 1500);
  rig.sign_in("alice");
  rig.until("description landed", |rig| rig.has(&format!("/alice/{item}")));
  rig.pod.set_user(None);
  rig.pod.inner.lock().copies = state::Copies::load(rig._dir.path());
  rig.recover();
  rig.sign_in_paused();
  assert_eq!(rig.bring(&item, RefKind::Image), Ok("a".into()));
  assert_eq!(rig.pod.copy_of("a"), Some(true));
  rig.delete("a");
  rig.until("removed", |rig| rig.state("a") == Some(CopyState::Deleted));
  assert_eq!(rig.pictures(), 0);
  assert!(!rig.has(&format!("/alice/{item}")));
}

#[test]
fn a_conflict_on_delete_stays_in_the_journal_until_retry() {
  let rig = Rig::start();
  rig.add("a", "one");
  rig.sign_in("alice");
  rig.until("copied", |rig| rig.state("a") == Some(CopyState::Saved));
  rig.fail("DELETE", "-description", 409);
  rig.delete("a");
  rig.until("processed conflict", |rig| rig.view().undeleted == 1 || rig.state("a") == Some(CopyState::Deleted));
  rig.pod.set_user(None);
  rig.pod.inner.lock().copies = state::Copies::load(rig._dir.path());
  assert_eq!(rig.state("a"), Some(CopyState::Deleting));
  assert!(!rig.copy("a").unwrap().made.is_empty());
  rig.recover();
  rig.sign_in("alice");
  rig.pod.try_again();
  rig.until("retried", |rig| rig.state("a") == Some(CopyState::Deleted));
  assert_eq!(rig.pictures(), 0);
}

#[test]
fn only_the_requesting_account_resumes_deletion_in_a_shared_pod() {
  let rig = Rig::start();
  rig.add("a", "one");
  rig.sign_in("alice");
  rig.until("saved", |rig| rig.state("a") == Some(CopyState::Saved));
  let connection = rig.pod.inner.lock().connections.get("alice").cloned();
  rig.pod.inner.lock().connections.set("carol", connection);
  let get = format!("GET /creative-assets/2026/12/{}", rig.digest("a"));
  let before = rig.hits(&get);
  rig.slow("GET", "-description", 1500);
  rig.delete("a");
  rig.until("checking deletion", |rig| rig.hits(&get) > before);
  rig.pod.set_user(None);
  rig.recover();
  rig.sign_in("carol");
  rig.until("other account checked", |rig| rig.hits("/v1/media_files/list/user/carol") > 0 && rig.view().activity == Activity::Idle);
  assert_eq!(rig.hits("DELETE "), 0);
  assert_eq!(rig.state("a"), Some(CopyState::Deleting));
  rig.sign_in("alice");
  rig.until("deleted by owner", |rig| rig.state("a") == Some(CopyState::Deleted));
  assert_eq!(rig.pictures(), 0);
}

#[test]
fn a_delayed_hosted_lookup_cannot_return_a_reference_after_sign_out() {
  let rig = Rig::start();
  rig.add("a", "one");
  rig.sign_in("alice");
  rig.until("saved", |rig| rig.state("a") == Some(CopyState::Saved));
  let path = format!("creative-assets/2026/12/{}", rig.digest("a"));
  rig.slow_answer("GET", "/v1/media_files/file/a", 500);
  std::thread::scope(|scope| {
    let lookup = scope.spawn(|| rig.bring(&path, RefKind::Image));
    rig.until("looking up hosted original", |rig| rig.hits("/v1/media_files/file/a") > 0);
    rig.sign_in("bob");
    assert!(lookup.join().unwrap().is_err());
  });
  assert_eq!(rig.hits("POST /v1/media_files/upload"), 0);
}

#[test]
fn a_thumbnail_from_another_pod_cannot_use_the_previous_cache_entry() {
  use crate::backend::media_cache::{Lookup, MediaCache};
  use image::ImageEncoder;

  let rig = Rig::start();
  let mut png = Vec::new();
  image::codecs::png::PngEncoder::new(&mut png).write_image(&[25, 100, 150], 1, 1, image::ExtendedColorType::Rgb8).unwrap();
  rig.put("/alice/photo.png", &png);
  rig.connect_too("bob");
  rig.sign_in("alice");
  let ctx = egui::Context::default();
  let address = format!("pod:{}photo.png", rig.storage("alice"));
  let files = rig.pod.files();
  let mut cache = MediaCache::new(rig.rt.handle().clone(), reqwest::Client::new()).with_pod(files.clone());
  let start = Instant::now();
  loop {
    cache.poll(&ctx);
    if matches!(cache.get(&ctx, &address), Lookup::Ready(_)) {
      break;
    }
    assert!(start.elapsed() < Duration::from_secs(10));
    std::thread::sleep(Duration::from_millis(10));
  }
  rig.sign_in("bob");
  assert!(rig.rt.block_on(files.read(&address)).is_err());
  cache.poll(&ctx);
  assert!(!matches!(cache.get(&ctx, &address), Lookup::Ready(_)));
}

#[test]
fn a_late_delete_notification_cannot_queue_another_accounts_files() {
  let rig = Rig::start();
  rig.add("a", "one");
  rig.sign_in("alice");
  rig.until("saved", |rig| rig.state("a") == Some(CopyState::Saved));
  let connection = rig.pod.inner.lock().connections.get("alice").cloned();
  rig.pod.inner.lock().connections.set("carol", connection);
  rig.world.lock().unwrap().items.clear();
  rig.sign_in("carol");
  rig.pod.deleted("a");
  assert_eq!(rig.state("a"), Some(CopyState::Saved));
  assert_eq!(rig.pod.copy_of("a"), None);
}

#[test]
fn a_late_video_download_cannot_fill_a_new_accounts_slot() {
  let rig = Rig::start();
  rig.put("/alice/clip.mp4", b"\0\0\0\x18ftypisom\0\0\0\0isommp42");
  rig.connect_too("bob");
  rig.sign_in("alice");
  rig.slow_answer("GET", "clip.mp4", 400);
  let files = rig.pod.files();
  let address = format!("pod:{}clip.mp4", rig.storage("alice"));
  assert_eq!(files.local(rig.rt.handle(), &address), LocalFile::Loading);
  rig.until("reading video", |rig| rig.hits("GET /alice/clip.mp4") > 0);
  rig.sign_in("bob");
  rig.until("refused", |_| files.local(rig.rt.handle(), &address) == LocalFile::Failed);
  std::thread::sleep(Duration::from_millis(550));
  assert_eq!(files.local(rig.rt.handle(), &address), LocalFile::Failed);
}

#[test]
fn an_unreachable_previous_month_delays_only_known_duplicates() {
  let rig = Rig::start();
  rig.world.lock().unwrap().add_earlier("november");
  rig.sign_in("alice");
  rig.until("saved", |rig| rig.view().saved == 1 && rig.view().activity == Activity::Idle);
  rig.fail("GET", "/2026/11/", 503);
  rig.fail("HEAD", "/2026/11/", 503);
  {
    let mut world = rig.world.lock().unwrap();
    world.add("one", "december one");
    world.add("duplicate", "november");
    world.add("duplicate2", "november");
    world.add("two", "december two");
    world.add("three", "january");
    world.items.last_mut().unwrap()["created_at"] = json!("2027-01-05T00:00:00Z");
  }
  rig.pod.nudge();
  rig.until("checked all months", |rig| rig.state("three").is_some() && rig.view().activity == Activity::Idle);
  let before = rig.hits("/v1/media_files/list");
  rig.pod.try_again();
  rig.until("checked again", |rig| rig.hits("/v1/media_files/list") > before && rig.view().activity == Activity::Idle);
  for token in ["one", "two", "three"] {
    assert_eq!(rig.state(token), Some(CopyState::Saved), "{token} has no match in the unreachable month");
  }
  assert_eq!((rig.view().saved, rig.view().waiting, rig.pictures()), (4, 2, 4));
  assert_eq!(rig.copy("duplicate").unwrap().attempts, 0);
  rig.recover();
  rig.pod.try_again();
  rig.until("reused November", |rig| rig.view().waiting == 0 && rig.state("duplicate2") == Some(CopyState::Saved));
  assert_eq!(rig.copy("november").unwrap().saved, rig.copy("duplicate").unwrap().saved);
  assert_eq!((rig.view().saved, rig.pictures()), (4, 4));
}

#[test]
fn a_failed_listing_does_not_count_the_same_content_twice() {
  let rig = Rig::start();
  rig.add("a", "one");
  rig.sign_in("alice");
  rig.until("saved", |rig| rig.state("a") == Some(CopyState::Saved));
  rig.fail("GET", "-december-listing", 503);
  rig.add("b", "one");
  rig.world.lock().unwrap().items[1]["created_at"] = json!("2027-01-01T00:00:00Z");
  rig.pod.nudge();
  rig.until("found both", |rig| rig.state("b") == Some(CopyState::Saved));
  assert_eq!((rig.view().saved, rig.pictures()), (1, 1));
  assert_eq!(rig.copy("a").unwrap().saved, rig.copy("b").unwrap().saved);
}

#[test]
fn a_duplicate_in_a_shared_month_never_blocks_its_new_private_month() {
  let rig = Rig::start();
  rig.world.lock().unwrap().add_earlier("old");
  rig.sign_in("alice");
  rig.until("saved", |rig| rig.state("old") == Some(CopyState::Saved));
  rig.pod.set_user(None);
  rig.put("/alice/creative-assets/2026/11/.acl", b"@prefix acl: <http://www.w3.org/ns/auth/acl#>. <#o> a acl:Authorization; acl:agent </alice/card#me>; acl:accessTo <./>; acl:default <./>; acl:mode acl:Read, acl:Write. <#p> a acl:Authorization; acl:agentClass <http://xmlns.com/foaf/0.1/Agent>; acl:accessTo <./>; acl:default <./>; acl:mode acl:Read.");
  rig.add("again", "old");
  rig.add("next", "other");
  rig.add("later", "later");
  rig.world.lock().unwrap().items[3]["created_at"] = json!("2027-01-01T00:00:00Z");
  rig.sign_in("alice");
  rig.until("checked other months", |rig| rig.state("later") == Some(CopyState::Saved) && rig.view().activity == Activity::Idle);
  assert_eq!(rig.state("again"), Some(CopyState::Failed));
  let attempts = rig.hits("/cdn/again.png");
  rig.pod.try_again();
  rig.until("checked again", |rig| rig.hits("/cdn/again.png") > attempts && rig.view().activity == Activity::Idle);
  assert_eq!(rig.state("next"), Some(CopyState::Saved));
  assert_eq!(rig.hits("/cdn/next.png"), 1);
  assert_eq!(rig.pictures(), 3);
  assert_eq!(rig.view().waiting, 1);
}

#[test]
fn a_later_renamed_upload_can_be_used_before_sync() {
  let first = Rig::start();
  first.add("original", "sky");
  first.sign_in("alice");
  first.until("copied", |rig| rig.state("original") == Some(CopyState::Saved));
  let path = format!("creative-assets/2026/12/{}", first.digest("original"));
  first.pod.set_user(None);
  first.world.lock().unwrap().items.clear();
  first.add("later", "sky");
  {
    let mut world = first.world.lock().unwrap();
    world.items[0]["origin_category"] = json!("upload");
    world.items[0]["maybe_original_filename"] = json!("sunset.png");
    world.items[0]["created_at"] = json!("2027-01-04T06:45:34Z");
  }
  let second = Rig::with_world(first.world.clone(), Duration::ZERO);
  second.sign_in_paused();
  assert_eq!(second.bring(&path, RefKind::Image), Ok("later".to_owned()));
  assert_eq!(second.hits("/v1/media_files/upload"), 0);
}

#[test]
fn a_private_reference_is_findable_after_a_lost_reply_without_request_ids() {
  let first = Rig::start();
  let path = first.put_picture("sunset");
  first.sign_in_paused();
  first.interrupt_upload(&path);
  first.pod.set_user(None);
  {
    let mut world = first.world.lock().unwrap();
    world.upload_keys.clear();
    world.late.clear();
  }
  let second = Rig::with_world(first.world.clone(), Duration::ZERO);
  second.sign_in_paused();
  assert_eq!(second.bring(&path, RefKind::Image), Ok("upload0".into()));
  assert_eq!(second.hits("/v1/media_files/upload"), 1);
  let world = second.world.lock().unwrap();
  assert!(String::from_utf8_lossy(&world.uploads[0]).contains("name=\"maybe_visibility\"\r\n\r\nprivate"));
}

#[test]
fn a_known_pod_item_must_still_have_the_requested_kind() {
  let rig = Rig::start();
  rig.add("a", "one");
  rig.sign_in("alice");
  rig.until("saved", |rig| rig.state("a") == Some(CopyState::Saved));
  let path = format!("creative-assets/2026/12/{}", rig.digest("a"));
  assert!(rig.bring(&path, RefKind::Video).unwrap_err().contains("isn't a video"));
  assert_eq!(rig.hits("/v1/media_files/upload"), 0);
}

#[test]
fn a_known_hosted_token_cannot_stand_in_for_changed_pod_bytes() {
  let rig = Rig::start();
  rig.add("a", "one");
  rig.sign_in("alice");
  rig.until("saved", |rig| rig.state("a") == Some(CopyState::Saved));
  let path = format!("creative-assets/2026/12/{}", rig.digest("a"));
  rig.put(&format!("/alice/{path}.png"), b"\x89PNG\r\n\x1a\nnew bytes");
  assert_ne!(rig.bring(&path, RefKind::Image), Ok("a".into()));
  assert!(rig.hits(&format!("GET /{path}.png")) > 0);
  assert!(rig.world.lock().unwrap().uploads.iter().all(|body| body.windows(9).any(|part| part == b"new bytes")));
}

#[test]
fn media_failures_do_not_spend_the_prompts_retries() {
  let rig = Rig::start();
  rig.add("a", "one");
  rig.fail("GET", "/cdn/a.png", 503);
  rig.sign_in("alice");
  for failures in 1..=4 {
    rig.until("media still unavailable", |rig| rig.copy("a").is_some_and(|copy| copy.waits == failures) && rig.view().activity == Activity::Idle);
    if failures < 4 {
      rig.pod.try_again();
    }
  }
  rig.recover();
  rig.fail("GET", "/v1/prompts/", 503);
  let before = rig.hits("/v1/prompts/");
  rig.pod.try_again();
  rig.until("checked the prompt", |rig| rig.hits("/v1/prompts/") > before && rig.view().activity == Activity::Idle);
  assert_eq!(rig.state("a"), Some(CopyState::Failed));
  assert!(rig.copy("a").unwrap().retry_after.is_some());
  assert_eq!(rig.pictures(), 0);
  rig.recover();
  rig.pod.try_again();
  rig.until("saved with the recovered prompt", |rig| rig.state("a") == Some(CopyState::Saved));
  assert!(rig.world.lock().unwrap().files.values().any(|body| String::from_utf8_lossy(body).contains("a prompt")));
}

#[test]
fn a_prompt_returning_server_errors_waits_without_blocking_newer_creations() {
  let rig = Rig::start();
  rig.add("old", "one");
  rig.world.lock().unwrap().items[0]["maybe_prompt_token"] = json!("unavailable");
  rig.add("next", "two");
  rig.fail("GET", "/v1/prompts/unavailable", 503);
  rig.sign_in("alice");
  rig.until("completed a pass", |rig| rig.hits("/v1/prompts/unavailable") > 0 && rig.view().activity == Activity::Idle);
  assert_eq!(rig.state("next"), Some(CopyState::Saved));
  let first = rig.copy("old").unwrap();
  assert!(first.retry_after.is_some());
  assert_eq!((first.attempts, rig.view().waiting), (0, 1));
  let requests = rig.hits("/v1/prompts/unavailable");
  rig.pod.set_user(None);
  rig.pod.inner.lock().copies = state::Copies::load(rig._dir.path());
  rig.add("later", "three");
  rig.sign_in("alice");
  rig.until("another item", |rig| rig.state("later") == Some(CopyState::Saved));
  assert_eq!(rig.hits("/v1/prompts/unavailable"), requests);
  rig.pod.try_again();
  rig.until("longer delay", |rig| rig.copy("old").unwrap().retry_after > first.retry_after);
  rig.recover();
  rig.pod.try_again();
  rig.until("caught up", |rig| rig.state("old") == Some(CopyState::Saved));
  assert_eq!(rig.pictures(), 3);
}

#[test]
fn a_permanently_unavailable_prompt_eventually_leaves_the_file_without_it() {
  let rig = Rig::start();
  rig.add("a", "one");
  rig.fail("GET", "/v1/prompts/", 502);
  rig.sign_in("alice");
  for _ in 0..8 {
    rig.until("saved or waiting", |rig| rig.copy("a").is_some_and(|copy| copy.state == CopyState::Saved || copy.retry_after.is_some()) && rig.view().activity == Activity::Idle);
    if rig.state("a") == Some(CopyState::Saved) {
      break;
    }
    let tries = rig.hits("/v1/prompts/");
    rig.pod.try_again();
    rig.until("checked the prompt again", |rig| rig.hits("/v1/prompts/") > tries);
  }
  assert_eq!(rig.state("a"), Some(CopyState::Saved));
  assert_eq!(rig.hits("/cdn/a.png"), 1);
  assert_eq!(rig.pictures(), 1);
}
