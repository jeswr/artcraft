//! The whole library against a real Solid server. Off by default, because it needs one:
//!
//! ```text
//! SOLID_POD_TEST_ADDRESS=http://localhost:3000/ SOLID_POD_TEST_BROWSER=/path/to/open-and-sign-in \
//!   cargo test -p solid_pod --test live_pod -- --ignored
//! ```
//!
//! The "browser" is a program that is given the sign-in page's address and completes it, or a
//! person's own browser. Use a throwaway account: the test leaves its pod with an empty library.

use std::sync::Arc;

use solid_pod::asset::{Details, Generation, Kind, Model};
use solid_pod::auth::{App, Keep, Session, sign_in};
use solid_pod::library::{Library, Made, NewFile, Removed, Visibility};
use solid_pod::PodError;

/// A real 1x1 PNG; `tail` makes each test file different.
fn png(tail: &str) -> Vec<u8> {
  let mut bytes = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x01\0\0\0\x01\x08\x06\0\0\0\x1f\x15\xc4\x89\0\0\0\rIDATx\x9cc\xf8\xcf\xc0\xf0\x1f\0\x05\0\x01\xff\x89\x99=\x1d\0\0\0\0IEND\xaeB`\x82".to_vec();
  bytes.extend_from_slice(tail.as_bytes());
  bytes
}

fn new_file(tail: &str) -> NewFile {
  let details = Details {
    name: Some(format!("Live test {tail}")),
    created: Some("2026-11-30T23:59:59.123Z".parse().unwrap()),
    duration: None,
    generation: Some(Generation { prompt: Some("a \"quoted\"\nprompt \\ 🦊".into()), model: Some(Model { name: Some("Test".into()), ..Model::default() }), settings: vec![("aspect_ratio".into(), "square".into())], sources: vec![] }),
  };
  NewFile { bytes: png(tail).into(), declared_extension: None, thumbnail: Some(png("thumb").into()), details }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a Solid server; see the top of this file"]
async fn a_file_goes_to_the_pod_and_back() {
  let (address, browser) = (std::env::var("SOLID_POD_TEST_ADDRESS").unwrap(), std::env::var("SOLID_POD_TEST_BROWSER").unwrap());
  let app = App { name: "solid_pod test".into(), user_agent: "solid_pod-test".into() };
  let keep: Keep = Arc::new(|_| {});
  let session = sign_in(&app, &address, |page| drop(std::process::Command::new(browser).arg(page).spawn().unwrap()), keep.clone()).await.unwrap();
  assert!(session.is_lasting().await);

  // A second run of the program: nothing but what was stored.
  let session = Session::restore(&app, session.account().clone(), session.secrets().await, keep.clone()).unwrap();
  let library = Library::open(&session, None).await.unwrap();
  assert_eq!(library.visibility().await.unwrap(), Visibility::Private);
  library.announce().await.unwrap();
  assert!(!library.announce().await.unwrap(), "listed once, however often it is asked");
  let again = Library::open(&session, Some(library.storage())).await.unwrap();
  assert_eq!(again.folder(), library.folder(), "found through the type index");

  let new = new_file("one");
  let mut made = Made::default();
  let saved = library.save(&new, false, &mut made, &|_| {}).await.unwrap();
  assert!(made.contains(&saved.file) && made.contains(&saved.description) && saved.thumbnail.as_ref().is_some_and(|thumbnail| made.contains(thumbnail)));
  assert!(saved.file.path().contains("/creative-assets/2026/11/"));

  let mut second = Made::default();
  assert_eq!(library.save(&new, false, &mut second, &|_| {}).await.unwrap(), saved, "saving twice finds the first copy");
  let mut later = new_file("one");
  later.details.created = Some("2027-01-01T00:00:00Z".parse().unwrap());
  later.thumbnail = None;
  assert_eq!(again.save(&later, false, &mut second, &|_| {}).await.unwrap(), saved, "another computer finds the copy in another month");
  assert!(second.is_empty());

  let month = library.months().await.unwrap().into_iter().find(|month| (month.year, month.month) == (2026, 11)).unwrap();
  assert!(library.items(&month).await.unwrap().contains(&saved.description));
  let read = library.read(&saved.description).await.unwrap();
  assert_eq!((read.kind, &read.details), (Kind::Image, &new.details));
  assert_eq!(library.open_file(&read.file.url).await.unwrap(), new.bytes);

  // A copy somebody else made is adopted, and a delete leaves it alone.
  assert_eq!(library.delete(&second).await.unwrap(), Removed::All);
  assert!(library.read(&saved.description).await.is_ok());
  library.delete(&made).await.unwrap();
  assert_eq!(library.read(&saved.description).await.unwrap_err(), PodError::NotFound);
  assert_eq!(library.open_file(&saved.file).await.unwrap_err(), PodError::NotFound);
  library.delete(&made).await.unwrap();

  session.sign_out().await;
  assert_eq!(library.months().await.unwrap_err(), PodError::SignedOut);
}
