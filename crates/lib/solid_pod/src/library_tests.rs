use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

use super::*;
use crate::auth::{Account, App, ClientAuth, Secrets};

const OK: &str = "HTTP/1.1 200 OK";
const LOST: &str = "";

/// What a [`Pod`] does with a request instead of the usual: whether a write still happens, and the
/// status line sent. [`LOST`] drops the connection without an answer.
type Fault = Box<dyn Fn(&str, &str) -> Option<(bool, &'static str)> + Send>;

/// A Solid server in memory. Everything belongs to `/card#me`.
#[derive(Clone)]
struct Pod {
  base: String,
  files: Arc<Mutex<BTreeMap<String, Vec<u8>>>>,
  requests: Arc<Mutex<Vec<String>>>,
  /// Writes that didn't ask to leave alone what is there.
  careless: Arc<Mutex<Vec<String>>>,
  fault: Arc<Mutex<Option<Fault>>>,
  /// Whether `If-None-Match` is respected.
  conditional: Arc<AtomicBool>,
  /// Another client changes a description just before or just after DELETE.
  edit_on_delete: Arc<AtomicBool>,
  replace_after_delete: Arc<AtomicBool>,
  weak_tags: Arc<AtomicBool>,
  /// Extra parts of the `WAC-Allow` header.
  public: Arc<Mutex<&'static str>>,
  /// Whether answers have a `WAC-Allow` header at all.
  says_allow: Arc<AtomicBool>,
  /// Whether answers name an access rules document.
  rules: Arc<AtomicBool>,
  /// Whether the rules are of the other kind, and what somebody who isn't signed in is told then.
  acp: Arc<Mutex<Option<&'static str>>>,
  /// The folder that is the root of the pod.
  root: Arc<Mutex<&'static str>>,
}

impl Pod {
  async fn start() -> Pod {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let pod = Pod { base, files: Arc::default(), requests: Arc::default(), careless: Arc::default(), fault: Arc::default(), conditional: Arc::new(AtomicBool::new(true)), edit_on_delete: Arc::default(), replace_after_delete: Arc::default(), weak_tags: Arc::default(), public: Arc::default(), says_allow: Arc::new(AtomicBool::new(true)), rules: Arc::new(AtomicBool::new(true)), acp: Arc::default(), root: Arc::new(Mutex::new("/")) };
    pod.put("/card", format!("<#me> <http://www.w3.org/ns/pim/space#storage> <{}/>.", pod.base));
    pod.put("/", "");
    pod.put("/.acl", pod.rules_with(""));
    let own = pod.clone();
    tokio::spawn(async move {
      loop {
        let (stream, _) = listener.accept().await.unwrap();
        own.serve(stream).await;
      }
    });
    pod
  }

  fn put(&self, path: &str, body: impl Into<Vec<u8>>) {
    self.files.lock().unwrap().insert(path.into(), body.into());
  }

  fn has(&self, path: &str) -> bool {
    self.files.lock().unwrap().contains_key(path)
  }

  /// The owner's own access, and whatever `more` says.
  fn rules_with(&self, more: &str) -> String {
    format!("@prefix acl: <http://www.w3.org/ns/auth/acl#>. <#o> a acl:Authorization; acl:agent <{}/card#me>; acl:accessTo <./>; acl:default <./>; acl:mode acl:Read, acl:Write. {more}", self.base)
  }

  /// Turns this into a pod with the other kind of rules, private as far as its own ones go.
  fn use_acp(&self, unsigned: &'static str) {
    *self.acp.lock().unwrap() = Some(unsigned);
    self.says_allow.store(false, Ordering::SeqCst);
    self.put("/.acr", self.acp_rules("", "/card#me"));
  }

  fn acp_rules(&self, more: &str, agent: &str) -> String {
    let base = &self.base;
    format!("@prefix acp: <http://www.w3.org/ns/solid/acp#>. @prefix acl: <http://www.w3.org/ns/auth/acl#>. <#r> acp:resource <./>; acp:accessControl <#o>; acp:memberAccessControl <#o>. <#o> acp:apply [ acp:allow acl:Read, acl:Write, acl:Control; acp:anyOf [ acp:agent <{base}{agent}> ] ]. {more}")
  }

  /// Rules written for these tests. Anonymous reads and the owner's read outside the pod
  /// are both refused, even when a policy gives someone else access.
  async fn below_server_rules() -> Self {
    let pod = Self::start().await;
    pod.use_acp("HTTP/1.1 401 Unauthorized");
    *pod.root.lock().unwrap() = "/group/alice/";
    pod.put("/card", format!("<#me> <http://www.w3.org/ns/pim/space#storage> <{}/group/alice/>.", pod.base));
    pod.put("/group/", "");
    pod.put("/group/alice/", "");
    pod.put("/group/alice/.acr", pod.acp_rules("", "/card#me"));
    *pod.fault.lock().unwrap() = Some(Box::new(|method, path| (method == "HEAD" && path != "/card" && !path.starts_with("/group/alice/") && !path.ends_with('/')).then_some((false, "HTTP/1.1 403 Forbidden"))));
    pod
  }

  fn share(&self, folder: &str) {
    self.put(folder, "");
    self.put(&format!("{folder}.acl"), self.rules_with("<#b> a acl:Authorization; acl:agent <https://bob.example/#me>; acl:accessTo <./>; acl:default <./>; acl:mode acl:Read."));
  }

  /// Answers the first write to an address that `matches` with `(happens, status)`.
  fn fail_once(&self, matches: fn(&str) -> bool, happens: bool, status: &'static str) {
    let done = AtomicBool::new(false);
    *self.fault.lock().unwrap() = Some(Box::new(move |method, path| (method == "PUT" && matches(path) && !done.swap(true, Ordering::SeqCst)).then_some((happens, status))));
  }

  fn puts(&self) -> usize {
    self.requests.lock().unwrap().iter().filter(|line| line.starts_with("PUT")).count()
  }

  async fn serve(&self, mut stream: TcpStream) {
    let (mut bytes, mut buffer) = (Vec::new(), [0; 8192]);
    let (head, body) = loop {
      let read = stream.read(&mut buffer).await.unwrap_or(0);
      if read == 0 {
        return;
      }
      bytes.extend_from_slice(&buffer[..read]);
      let Some(end) = bytes.windows(4).position(|window| window == b"\r\n\r\n") else {
        continue;
      };
      let head = String::from_utf8_lossy(&bytes[..end]).to_ascii_lowercase();
      let length = head.lines().find_map(|line| line.strip_prefix("content-length: ")).map_or(0, |length| length.parse().unwrap());
      if bytes.len() >= end + 4 + length {
        break (String::from_utf8_lossy(&bytes[..end]).into_owned(), bytes[end + 4..].to_vec());
      }
    };
    let mut line = head.split(' ');
    let (method, path) = (line.next().unwrap(), line.next().unwrap());
    self.requests.lock().unwrap().push(format!("{method} {path}"));
    if method == "PUT" && !head.to_ascii_lowercase().contains("if-none-match: *") {
      self.careless.lock().unwrap().push(path.to_string());
    }
    let fault = self.fault.lock().unwrap().as_ref().and_then(|fault| fault(method, path));
    let there = self.has(path);
    let acp = *self.acp.lock().unwrap();
    let stranger = acp.filter(|_| method == "HEAD" && !head.to_ascii_lowercase().contains("authorization: "));
    let (status, body) = match (method, fault) {
      _ if stranger.is_some() => (stranger.unwrap_or(OK), Vec::new()),
      (_, Some((happens, status))) => {
        if happens {
          self.put(path, body);
        }
        (status, Vec::new())
      },
      ("POST", _) => (OK, br#"{"access_token":"a","expires_in":3600}"#.to_vec()),
      ("PATCH", _) if there => (OK, Vec::new()),
      ("PUT", _) if there && self.conditional.load(Ordering::SeqCst) && head.to_ascii_lowercase().contains("if-none-match: *") => ("HTTP/1.1 412 Precondition Failed", Vec::new()),
      ("PUT", _) => {
        for (at, _) in path.match_indices('/').filter(|(at, _)| at + 1 < path.len()) {
          self.files.lock().unwrap().entry(path[..=at].to_string()).or_default();
        }
        self.put(path, body);
        ("HTTP/1.1 201 Created", Vec::new())
      },
      ("DELETE", _) if there => {
        if is_description(path) && self.edit_on_delete.swap(false, Ordering::SeqCst) {
          self.put(path, "changed");
        }
        let condition = head.to_ascii_lowercase();
        let tag = condition.lines().find_map(|line| line.strip_prefix("if-match: "));
        if tag.is_some_and(|value| value != format!("\"{}\"", sha256(&self.files.lock().unwrap()[path]))) {
          ("HTTP/1.1 412 Precondition Failed", Vec::new())
        } else {
          self.files.lock().unwrap().remove(path);
          if is_description(path) && self.replace_after_delete.swap(false, Ordering::SeqCst) {
            self.put(path, "replacement");
          }
          (OK, Vec::new())
        }
      },
      ("GET", _) if there && path.ends_with('/') && self.files.lock().unwrap()[path].is_empty() => {
        let files = self.files.lock().unwrap();
        let children = files.keys().filter_map(|file| file.strip_prefix(path)).filter(|name| !name.is_empty() && !name.trim_end_matches('/').contains('/'));
        (OK, children.map(|name| format!("<{path}> <http://www.w3.org/ns/ldp#contains> <{path}{name}>.\n")).collect::<String>().into_bytes())
      },
      ("GET" | "HEAD", _) if there => (OK, self.files.lock().unwrap()[path].clone()),
      _ => ("HTTP/1.1 404 Not Found", Vec::new()),
    };
    if status == LOST {
      return;
    }
    let link = if self.rules.load(Ordering::SeqCst) { format!("Link: <{path}.{}>; rel=\"acl\"\r\n{}", if acp.is_some() { "acr" } else { "acl" }, if path == *self.root.lock().unwrap() { "Link: <http://www.w3.org/ns/pim/space#Storage>; rel=\"type\"\r\n" } else { "" }) } else { String::new() };
    let allow = if self.says_allow.load(Ordering::SeqCst) { format!("WAC-Allow: user=\"read write control\",public=\"{}\"\r\n", self.public.lock().unwrap()) } else { String::new() };
    let tag = sha256(&body);
    let strength = if self.weak_tags.load(Ordering::SeqCst) { "W/" } else { "" };
    let head = format!("{status}\r\nConnection: close\r\nContent-Type: text/turtle\r\nContent-Length: {}\r\nETag: {strength}\"{tag}\"\r\n{allow}{link}\r\n", body.len());
    let _ = stream.write_all(head.as_bytes()).await;
    if method != "HEAD" {
      let _ = stream.write_all(&body).await;
    }
    let _ = stream.shutdown().await;
  }

  fn session(&self) -> Session {
    let base = &self.base;
    let account = Account { web_id: format!("{base}/card#me"), issuer: base.clone(), token_endpoint: format!("{base}/token"), revocation_endpoint: None, client_id: "c".into(), client_auth: ClientAuth::None };
    let secrets = Secrets { refresh_token: Some("r".into()), key: URL_SAFE_NO_PAD.encode([7; 32]), client_secret: None };
    Session::restore(&App { name: "t".into(), user_agent: "t".into() }, account, secrets, Arc::new(|_| {})).unwrap()
  }

  async fn library(&self) -> Library {
    Library::open(&self.session(), None).await.unwrap()
  }
}

fn picture() -> NewFile {
  let created = Some("2026-12-05T00:00:00Z".parse().unwrap());
  NewFile { bytes: Bytes::from_static(b"\x89PNG\r\n\x1a\npicture"), declared_extension: None, thumbnail: Some(Bytes::from_static(b"\x89PNG\r\n\x1a\nsmall")), details: Details { created, ..Details::default() } }
}

async fn save(library: &Library, made: &mut Made) -> Result<Saved> {
  library.save(&picture(), false, made, &|_| {}).await
}

fn is_file(path: &str) -> bool {
  path.ends_with(".png") && !path.contains("-thumb")
}

fn is_description(path: &str) -> bool {
  path.starts_with("/creative-assets/2026/12/") && path.len() > 80 && !path.contains('.')
}

#[tokio::test]
async fn a_saved_file_can_be_removed_again() {
  let pod = Pod::start().await;
  let library = pod.library().await;
  let mut made = Made::default();
  let saved = save(&library, &mut made).await.unwrap();
  let all = [saved.file.path(), saved.description.path(), saved.thumbnail.as_ref().unwrap().path()];
  assert!(all.iter().all(|path| pod.has(path)));
  library.announce().await.unwrap();
  assert_eq!(*pod.careless.lock().unwrap(), Vec::<String>::new(), "a server that can keep a write from replacing is asked to");

  assert_eq!(library.delete(&Made::default()).await.unwrap(), Removed::All);
  assert!(all.iter().all(|path| pod.has(path)), "nothing this app made, nothing to delete");
  assert_eq!(library.delete(&made).await.unwrap(), Removed::All);
  assert!(!all.iter().any(|path| pod.has(path)));
}

#[tokio::test]
async fn a_folder_that_others_can_see_gets_nothing() {
  // Sharing any of the folders a file goes into is enough, also when the month isn't there yet.
  for shared in ["/creative-assets/", "/creative-assets/2026/", "/creative-assets/2026/12/"] {
    let pod = Pod::start().await;
    for folder in ["/creative-assets/", "/creative-assets/2026/"] {
      pod.put(folder, "");
    }
    pod.share(shared);
    let library = pod.library().await;
    let before = pod.puts();
    let mut made = Made::default();
    assert_eq!(save(&library, &mut made).await, Err(PodError::Shared), "{shared}");
    assert_eq!((pod.puts(), made.is_empty()), (before, true), "{shared}");
  }
}

#[tokio::test]
async fn a_folder_shared_while_downloading_receives_nothing() {
  for shared in ["/creative-assets/", "/creative-assets/2026/", "/creative-assets/2026/12/"] {
    let pod = Pod::start().await;
    pod.put("/creative-assets/2026/", "");
    pod.put(shared, "");
    let library = pod.library().await;
    let new = picture();
    library.check_private(new.details.created.unwrap(), false).await.unwrap();
    pod.share(shared);
    let before = pod.puts();
    let mut made = Made::default();
    assert_eq!(library.save(&new, true, &mut made, &|_| {}).await, Err(PodError::Shared), "{shared}");
    assert_eq!((pod.puts(), made.is_empty()), (before, true));
  }
}

#[tokio::test]
async fn a_pod_that_is_open_to_everyone_is_not_private() {
  let pod = Pod::start().await;
  let library = pod.library().await;
  *pod.public.lock().unwrap() = "read";
  assert_eq!(library.visibility().await.unwrap(), Visibility::Shared);
  assert_eq!(save(&library, &mut Made::default()).await, Err(PodError::Shared));
}

/// These rules came out as unclear once, and every such pod's owner was asked to vouch for it.
#[tokio::test]
async fn a_pod_with_access_policies_is_judged_too() {
  const REFUSED: &str = "HTTP/1.1 401 Unauthorized";
  let pod = Pod::start().await;
  pod.use_acp(REFUSED);
  assert!(save(&pod.library().await, &mut Made::default()).await.is_ok(), "nobody has to be asked");

  // Rules further down add to the ones above.
  pod.put("/creative-assets/.acr", pod.acp_rules("", "/bob#me"));
  assert_eq!(save(&pod.library().await, &mut Made::default()).await, Err(PodError::Shared));

  // The folders above the pod can let people in as well, and only a stranger's own try tells.
  for (unsigned, expected) in [("HTTP/1.1 404 Not Found", Visibility::Shared), ("HTTP/1.1 405 Method Not Allowed", Visibility::Unknown)] {
    let pod = Pod::start().await;
    pod.use_acp(unsigned);
    assert_eq!(pod.library().await.visibility().await.unwrap(), expected, "{unsigned}");
  }
}

/// A server that lets everybody with an account read every pod came out as private: a stranger
/// without one is turned away, and the server's own rules can't be read.
#[tokio::test]
async fn what_the_server_passes_on_to_everybody_with_an_account_counts() {
  for (above, expected) in [("HTTP/1.1 403 Forbidden", Visibility::Private), ("HTTP/1.1 404 Not Found", Visibility::Unknown), (OK, Visibility::Unknown), ("HTTP/1.1 502 Bad Gateway", Visibility::Unknown)] {
    let pod = Pod::start().await;
    pod.use_acp("HTTP/1.1 401 Unauthorized");
    *pod.root.lock().unwrap() = "/alice/";
    pod.put("/card", format!("<#me> <http://www.w3.org/ns/pim/space#storage> <{}/alice/>.", pod.base));
    pod.put("/alice/", "");
    pod.put("/alice/.acr", pod.acp_rules("", "/card#me"));
    *pod.fault.lock().unwrap() = Some(Box::new(move |method, path| (method == "HEAD" && path != "/card" && !path.starts_with("/alice/")).then_some((false, above))));
    assert_eq!(pod.library().await.visibility().await.unwrap(), expected, "{above}");
  }
}

#[tokio::test]
async fn server_rules_for_one_person_or_app_and_write_only_grants_stop_even_confirmed_copies() {
  for (at, mode, matcher) in [("/.acr", "Read", "acp:agent </someone#me>"), ("/group/.acr", "Write", "acp:agent acp:AuthenticatedAgent"), ("/.acr", "Read", "acp:client <https://app.example/id>"), ("/group/.acr", "Append", "acp:agent </someone#me>"), ("/.acr", "Write", "acp:issuer acp:PublicIssuer"), ("/group/.acr", "Append", "acp:vc <https://group.example/Member>")] {
    let pod = Pod::below_server_rules().await;
    let extra = format!("<#r> acp:memberAccessControl [ acp:apply [ acp:allow acl:{mode}; acp:anyOf [ {matcher} ] ] ].");
    pod.put(at, pod.acp_rules(&extra, "/card#me"));
    let library = pod.library().await;
    let before = pod.puts();
    let mut made = Made::default();
    let result = library.save(&picture(), true, &mut made, &|_| {}).await;
    assert!(matches!(result, Err(PodError::Shared)), "{mode} {matcher}");
    assert_eq!(pod.puts(), before);
    assert!(made.is_empty());
  }
}

#[tokio::test]
async fn server_rules_hidden_from_the_owner_do_not_establish_privacy() {
  let pod = Pod::below_server_rules().await;
  *pod.fault.lock().unwrap() = Some(Box::new(|method, path| ((method == "HEAD" || path.ends_with(".acr")) && path != "/card" && !path.starts_with("/group/alice/")).then_some((false, "HTTP/1.1 403 Forbidden"))));
  let library = pod.library().await;
  let before = pod.puts();
  assert_ne!(library.visibility().await.unwrap(), Visibility::Private);
  assert_eq!(library.visibility().await.unwrap(), Visibility::ServerRulesHidden);
  assert!(matches!(save(&library, &mut Made::default()).await, Err(PodError::MaybeShared)));
  assert_eq!(pod.puts(), before);
  assert!(library.save(&picture(), true, &mut Made::default(), &|_| {}).await.is_ok());
}

#[tokio::test]
async fn an_explicit_grant_cannot_hide_behind_an_unresolved_policy_or_an_unrelated_denial() {
  for (at, extra) in [("/group/alice/.acr", "<#r> acp:memberAccessControl [ acp:apply [ acp:allow acl:Write; acp:anyOf [ acp:client <https://editor.example/id> ] ] ]."), ("/.acr", "<#r> acp:memberAccessControl [ acp:apply [ acp:deny acl:Append; acp:anyOf [ acp:agent </other#me> ] ], [ acp:allow acl:Read; acp:anyOf [ acp:agent </reader#me> ] ] ]."), ("/.acr", "<#r> acp:memberAccessControl [ acp:apply [ acp:deny acl:Read; acp:anyOf [ acp:agent </other#me> ] ], [ acp:allow acl:Read; acp:anyOf [ acp:agent </reader#me> ] ] ]."), ("/group/.acr", "<#r> acp:memberAccessControl [ acp:apply <#missing>, [ acp:allow acl:Write; acp:anyOf [ acp:agent </writer#me> ] ] ].")] {
    let pod = Pod::below_server_rules().await;
    pod.put(at, pod.acp_rules(extra, "/card#me"));
    let library = pod.library().await;
    assert_eq!(library.visibility().await.unwrap(), Visibility::Shared);
    let before = pod.puts();
    assert!(matches!(library.save(&picture(), true, &mut Made::default(), &|_| {}).await, Err(PodError::Shared)));
    assert_eq!(pod.puts(), before);
  }
}

#[tokio::test]
async fn unrelated_metadata_and_exceptions_cannot_hide_an_outside_grant() {
  let grants = [
    // Custom policy metadata on the server is unrelated to the exposed control.
    "<#extra> acp:providerSetting true. <#r> acp:memberAccessControl [ acp:apply [ acp:allow acl:Write; acp:anyOf [ acp:agent </writer#me> ] ] ].",
    // A denial for one person does not withdraw access from a different one.
    "<#r> acp:memberAccessControl [ acp:apply [ acp:allow acl:Read; acp:anyOf [ acp:agent </reader#me> ]; acp:noneOf [ acp:agent </exception#me> ] ] ].",
    // The server also describes an unrelated resource in the same document.
    "<#other> acp:resource </other/>. <#r> acp:memberAccessControl [ acp:apply [ acp:allow acl:Append; acp:allOf [ acp:client <https://editor.example/id> ] ] ].",
    // A value we cannot follow is no reason to disregard the other policy.
    "<#r> acp:memberAccessControl [ acp:apply 23, [ acp:allow acl:Read; acp:allOf [ acp:agent </reader#me> ] ] ].",
    "<#r> acp:memberAccessControl [ acp:apply [ acp:allow acl:Write; acp:anyOf [ acp:agent 23, </reader#me> ] ] ].",
  ];
  for (index, extra) in grants.iter().enumerate() {
    let pod = Pod::below_server_rules().await;
    pod.put("/.acr", pod.acp_rules(extra, "/card#me"));
    let library = pod.library().await;
    let before = pod.puts();
    let result = library.save(&picture(), true, &mut Made::default(), &|_| {}).await;
    assert!(matches!(result, Err(PodError::Shared)), "grant {index}");
    assert_eq!(pod.puts(), before);
  }
}

#[tokio::test]
async fn server_rules_above_an_unreadable_parent_are_checked_again_before_writing() {
  let pod = Pod::below_server_rules().await;
  *pod.fault.lock().unwrap() = Some(Box::new(|method, path| (path == "/group/.acr" || (method == "HEAD" && path != "/card" && !path.starts_with("/group/alice/"))).then_some((false, "HTTP/1.1 403 Forbidden"))));
  let library = pod.library().await;
  library.check_private(picture().details.created.unwrap(), true).await.unwrap();
  pod.put("/.acr", pod.acp_rules("", "/other#me"));
  let before = pod.puts();
  assert!(matches!(library.save(&picture(), true, &mut Made::default(), &|_| {}).await, Err(PodError::Shared)));
  assert_eq!(pod.puts(), before);
}

#[tokio::test]
async fn unclear_rules_need_the_persons_agreement() {
  let pod = Pod::start().await;
  let library = pod.library().await;
  pod.rules.store(false, Ordering::SeqCst);
  assert_eq!(save(&library, &mut Made::default()).await, Err(PodError::MaybeShared));
  assert!(library.save(&picture(), true, &mut Made::default(), &|_| {}).await.is_ok());
}

#[tokio::test]
async fn what_was_there_is_never_replaced_nor_claimed() {
  // Also on a server that ignores the condition on a write.
  for conditional in [true, false] {
    let pod = Pod::start().await;
    pod.conditional.store(conditional, Ordering::SeqCst);
    let library = pod.library().await;
    let mut first = Made::default();
    let saved = save(&library, &mut first).await.unwrap();
    let before = pod.files.lock().unwrap().clone();

    let mut second = Made::default();
    assert_eq!(save(&library, &mut second).await.unwrap(), saved);
    assert!(second.is_empty());
    assert_eq!(*pod.files.lock().unwrap(), before);

    // Somebody else's file without a description.
    pod.files.lock().unwrap().remove(saved.description.path());
    save(&library, &mut second).await.unwrap();
    assert!(second.contains(&saved.description) && !second.contains(&saved.file));

    // Somebody else's list of registrations that the profile doesn't mention.
    pod.put("/settings/privateTypeIndex.ttl", "<#theirs> <https://example.org/p> \"kept\".");
    let _ = library.announce().await;
    assert!(String::from_utf8_lossy(&pod.files.lock().unwrap()["/settings/privateTypeIndex.ttl"]).contains("kept"));
  }
}

#[tokio::test]
async fn a_second_computer_finds_the_original_in_an_earlier_month() {
  let pod = Pod::start().await;
  let original = save(&pod.library().await, &mut Made::default()).await.unwrap();
  let next = pod.library().await;
  let mut upload = picture();
  upload.details.created = Some("2027-01-01T12:00:00Z".parse().unwrap());
  upload.details.name = Some("A later upload".to_owned());
  upload.thumbnail = None;
  let before = pod.puts();
  let mut made = Made::default();
  let saved = next.save(&upload, false, &mut made, &|_| {}).await.unwrap();
  assert_eq!(saved, original);
  assert_eq!(pod.puts(), before);
  assert!(made.is_empty());
  next.delete(&made).await.unwrap();
  assert!(pod.has(original.description.path()) && pod.has(original.file.path()));
}

#[tokio::test]
async fn a_lost_reply_does_not_move_the_next_try_into_a_new_month() {
  let pod = Pod::start().await;
  pod.fail_once(is_file, true, LOST);
  let mut made = Made::default();
  assert_eq!(save(&pod.library().await, &mut made).await, Err(PodError::Offline));
  let mut upload = picture();
  upload.details.created = Some("2027-01-01T12:00:00Z".parse().unwrap());
  let saved = pod.library().await.save(&upload, false, &mut made, &|_| {}).await.unwrap();
  assert!(saved.file.path().contains("/2026/12/"));
  assert_eq!(pod.files.lock().unwrap().keys().filter(|path| is_file(path)).count(), 1);
  assert!(made.contains(&saved.file) && made.contains(&saved.description));
}

#[tokio::test]
async fn an_interrupted_write_that_never_landed_cannot_hide_a_completed_copy() {
  let pod = Pod::start().await;
  let first = pod.library().await;
  let mut made = Made::default();
  pod.fail_once(is_file, false, LOST);
  assert_eq!(save(&first, &mut made).await, Err(PodError::Offline));
  assert!(!made.is_empty(), "the writer doesn't know whether the file arrived");

  let mut upload = picture();
  upload.details.created = Some("2027-01-01T12:00:00Z".parse().unwrap());
  let completed = pod.library().await.save(&upload, false, &mut Made::default(), &|_| {}).await.unwrap();
  let before = pod.puts();
  assert_eq!(save(&first, &mut made).await.unwrap(), completed);
  assert_eq!(pod.puts(), before);
  first.delete(&made).await.unwrap();
  assert!(pod.has(completed.description.path()) && pod.has(completed.file.path()));
}

#[tokio::test]
async fn a_complete_copy_wins_over_an_orphan_that_arrives_late() {
  let pod = Pod::start().await;
  let library = pod.library().await;
  let complete = save(&library, &mut Made::default()).await.unwrap();
  let folder = library.folder().join("2026/01/").unwrap();
  let orphan = folder.join(complete.file.path_segments().unwrap().next_back().unwrap()).unwrap();
  pod.put(folder.path(), "");
  pod.put(orphan.path(), picture().bytes.to_vec());
  let mut partial = Made::default();
  partial.0.insert(orphan, None);
  let mut upload = picture();
  upload.details.created = Some("2027-01-01T12:00:00Z".parse().unwrap());
  let before = pod.puts();
  assert_eq!(library.save(&upload, false, &mut partial, &|_| {}).await.unwrap(), complete);
  assert_eq!(pod.puts(), before);
}

#[tokio::test]
async fn an_existing_description_cannot_vouch_for_the_wrong_bytes() {
  let pod = Pod::start().await;
  let original = save(&pod.library().await, &mut Made::default()).await.unwrap();
  pod.put(original.file.path(), "some other content");
  let mut made = Made::default();
  assert_eq!(save(&pod.library().await, &mut made).await, Err(PodError::Conflict));
  assert!(made.is_empty());
}

#[tokio::test]
async fn an_earlier_copy_in_a_shared_month_is_never_repaired_there() {
  let pod = Pod::start().await;
  let original = save(&pod.library().await, &mut Made::default()).await.unwrap();
  pod.share("/creative-assets/2026/12/");
  pod.files.lock().unwrap().remove(original.file.path());
  let mut new = picture();
  new.details.created = Some("2027-01-15T00:00:00Z".parse().unwrap());
  let puts = pod.puts();
  assert_eq!(pod.library().await.save(&new, true, &mut Made::default(), &|_| {}).await, Err(PodError::Shared));
  assert_eq!(pod.puts(), puts);
}

#[tokio::test]
async fn a_legacy_record_without_a_description_fingerprint_cannot_delete_a_description() {
  let pod = Pod::start().await;
  let library = pod.library().await;
  let mut made = Made::default();
  let saved = save(&library, &mut made).await.unwrap();
  made.0.insert(saved.description.clone(), None);
  assert_eq!(library.delete(&made).await.unwrap(), Removed::Kept);
  assert!(pod.has(saved.description.path()) && pod.has(saved.file.path()));
}

#[tokio::test]
async fn a_missing_description_is_not_a_matching_description() {
  let pod = Pod::start().await;
  let library = pod.library().await;
  let mut made = Made::default();
  let saved = save(&library, &mut made).await.unwrap();
  pod.files.lock().unwrap().remove(saved.description.path());
  assert_eq!(library.delete(&made).await.unwrap(), Removed::Kept);
  assert!(pod.has(saved.file.path()) && pod.has(saved.thumbnail.unwrap().path()));
  assert!(!pod.requests.lock().unwrap().iter().any(|line| line.starts_with("DELETE ")));
}

#[tokio::test]
async fn a_lost_write_is_no_reason_to_delete_another_file_at_the_same_address() {
  let pod = Pod::start().await;
  let library = pod.library().await;
  let mut made = Made::default();
  pod.fail_once(is_file, false, LOST);
  assert_eq!(save(&library, &mut made).await, Err(PodError::Offline));
  let file = made.0.keys().next().unwrap();
  pod.put(file.path(), "somebody else's file");
  assert_eq!(library.delete(&made).await.unwrap(), Removed::Kept);
  assert!(pod.has(file.path()));
}

#[tokio::test]
async fn a_delete_that_removed_the_description_can_finish_after_an_outage() {
  for replaced in [false, true] {
    let pod = Pod::start().await;
    let library = pod.library().await;
    let mut made = Made::default();
    let saved = save(&library, &mut made).await.unwrap();
    let thumbnail = saved.thumbnail.unwrap();
    *pod.fault.lock().unwrap() = Some(Box::new(|method, path| (method == "DELETE" && path.ends_with(".png")).then_some((false, "HTTP/1.1 503 Busy"))));
    assert_eq!(library.delete_remaining(&mut made).await, Err(PodError::Offline));
    assert!(!made.contains(&saved.description));
    assert!(made.contains(&thumbnail) && made.contains(&saved.file));
    *pod.fault.lock().unwrap() = None;
    if replaced {
      pod.put(thumbnail.path(), "someone else's picture");
      assert_eq!(library.delete_remaining(&mut made).await, Ok(Removed::Kept));
      assert!(pod.has(thumbnail.path()) && pod.has(saved.file.path()));
    } else {
      assert_eq!(library.delete_remaining(&mut made).await, Ok(Removed::All));
      assert!(made.is_empty());
      assert!(!pod.has(thumbnail.path()) && !pod.has(saved.file.path()));
    }
  }
}

#[tokio::test]
async fn a_write_with_a_lost_answer_is_still_this_apps() {
  for matches in [is_file as fn(&str) -> bool, is_description, |path| path.contains("-thumb")] {
    for status in [LOST, "HTTP/1.1 502 Bad Gateway"] {
      let pod = Pod::start().await;
      pod.fail_once(matches, true, status);
      let library = pod.library().await;
      let mut made = Made::default();
      assert_eq!(save(&library, &mut made).await, Err(PodError::Offline));
      let saved = save(&library, &mut made).await.unwrap();
      assert_eq!(library.delete(&made).await.unwrap(), Removed::All);
      assert!(!pod.has(saved.file.path()) && !pod.has(saved.description.path()) && !pod.has(saved.thumbnail.unwrap().path()));
    }
  }
}

#[tokio::test]
async fn an_address_is_recorded_before_anything_is_sent_to_it() {
  let pod = Pod::start().await;
  let library = pod.library().await;
  let recorded = Mutex::new(Vec::new());
  let puts = pod.puts();
  let mut made = Made::default();
  library.save(&picture(), false, &mut made, &|made| recorded.lock().unwrap().push((pod.puts() - puts, made.0.len()))).await.unwrap();
  assert_eq!(*recorded.lock().unwrap(), [(0, 1), (1, 2), (2, 3)]);
}

#[tokio::test]
async fn a_description_of_another_file_is_not_followed() {
  let pod = Pod::start().await;
  pod.fail_once(is_description, false, "HTTP/1.1 503 Busy");
  let library = pod.library().await;
  let mut made = Made::default();
  assert_eq!(save(&library, &mut made).await, Err(PodError::Offline));
  let file = pod.files.lock().unwrap().keys().find(|path| is_file(path)).unwrap().clone();
  pod.put("/creative-assets/theirs.png", "theirs");
  pod.put(file.trim_end_matches(".png"), format!("<#it> a <https://schema.org/ImageObject>; <https://schema.org/contentUrl> <{}/creative-assets/theirs.png>.", pod.base));
  assert_eq!(save(&library, &mut made).await, Err(PodError::Conflict));
  assert!(pod.has("/creative-assets/theirs.png") && pod.has(&file));
}

#[tokio::test]
async fn a_file_that_another_computer_described_stays() {
  let pod = Pod::start().await;
  pod.fail_once(|path| path.contains("-thumb"), false, "HTTP/1.1 503 Busy");
  let library = pod.library().await;
  let (mut here, mut there) = (Made::default(), Made::default());
  assert_eq!(save(&library, &mut here).await, Err(PodError::Offline));
  save(&library, &mut there).await.unwrap();
  let saved = save(&library, &mut here).await.unwrap();
  assert_eq!(library.delete(&here).await.unwrap(), Removed::Kept);
  assert!(pod.has(saved.file.path()) && pod.has(saved.description.path()));
}

#[tokio::test]
async fn a_file_under_the_right_name_with_other_content_is_not_relied_on() {
  let pod = Pod::start().await;
  pod.fail_once(is_file, false, "HTTP/1.1 503 Busy");
  let library = pod.library().await;
  let mut made = Made::default();
  assert_eq!(save(&library, &mut made).await, Err(PodError::Offline));
  let path = pod.requests.lock().unwrap().iter().filter_map(|line| line.strip_prefix("PUT ")).find(|path| is_file(path)).unwrap().to_string();
  pod.put(&path, "something else");
  assert_eq!(save(&library, &mut made).await, Err(PodError::Conflict));
  assert!(made.is_empty());
}

#[tokio::test]
async fn a_description_somebody_else_wrote_after_a_failed_try_is_theirs() {
  // Whether the pod said that nothing was written, or nothing at all.
  for status in ["HTTP/1.1 503 Busy", LOST] {
    let pod = Pod::start().await;
    pod.fail_once(is_description, false, status);
    let library = pod.library().await;
    let (mut here, mut there) = (Made::default(), Made::default());
    assert_eq!(save(&library, &mut here).await, Err(PodError::Offline));
    let theirs = NewFile { details: Details { name: Some("Theirs".into()), ..picture().details }, ..picture() };
    library.save(&theirs, false, &mut there, &|_| {}).await.unwrap();
    let saved = save(&library, &mut here).await.unwrap();
    assert_eq!(library.delete(&here).await.unwrap(), Removed::Kept, "{status}");
    assert!(pod.has(saved.file.path()) && pod.has(saved.description.path()));
  }
}

#[tokio::test]
async fn an_unconfirmed_description_is_looked_at_before_it_is_deleted() {
  for theirs in [true, false] {
    let pod = Pod::start().await;
    pod.fail_once(is_description, !theirs, "HTTP/1.1 504 Gateway Timeout");
    let library = pod.library().await;
    let (mut here, mut there) = (Made::default(), Made::default());
    assert_eq!(save(&library, &mut here).await, Err(PodError::Offline));
    if theirs {
      let new = NewFile { details: Details { name: Some("Theirs".into()), ..picture().details }, ..picture() };
      library.save(&new, false, &mut there, &|_| {}).await.unwrap();
    }
    assert_eq!(library.delete(&here).await.unwrap(), if theirs { Removed::Kept } else { Removed::All });
    assert_eq!(pod.files.lock().unwrap().keys().any(|path| is_file(path)), theirs);
  }
}

#[tokio::test]
async fn a_description_with_a_lost_answer_is_recognised_whatever_order_it_lists_things_in() {
  let pod = Pod::start().await;
  pod.fail_once(is_description, true, LOST);
  let library = pod.library().await;
  let sources = ["b", "c", "a"].map(|name| format!("{}/creative-assets/2026/12/{name}#it", pod.base)).to_vec();
  let generation = crate::asset::Generation { prompt: Some("p".into()), sources, ..Default::default() };
  let new = NewFile { details: Details { generation: Some(generation), ..picture().details }, ..picture() };
  let mut made = Made::default();
  assert_eq!(library.save(&new, false, &mut made, &|_| {}).await, Err(PodError::Offline));
  // The first version noted something else here.
  made.0.values_mut().flatten().for_each(|noted| *noted = "a digest of the bytes".into());
  library.save(&new, false, &mut made, &|_| {}).await.unwrap();
  assert_eq!(library.delete(&made).await.unwrap(), Removed::All);
}

#[tokio::test]
async fn retrying_with_new_details_cannot_claim_somebody_elses_edit() {
  let pod = Pod::start().await;
  let library = pod.library().await;
  let mut made = Made::default();
  pod.fail_once(is_description, true, LOST);
  assert_eq!(save(&library, &mut made).await, Err(PodError::Offline));
  let url = made.0.keys().find(|url| is_description(url.path())).unwrap();
  let mut edited = library.read(url).await.unwrap();
  let mut retry = picture();
  retry.details.name = Some("An edit from another app".into());
  edited.details.name = retry.details.name.clone();
  pod.put(url.path(), edited.to_turtle().unwrap());
  let saved = library.save(&retry, false, &mut made, &|_| {}).await.unwrap();
  assert!(!made.contains(&saved.description));
  assert_eq!(library.delete(&made).await.unwrap(), Removed::Kept);
  assert!(pod.has(saved.description.path()) && pod.has(saved.file.path()));
}

#[tokio::test]
async fn a_description_edited_during_the_delete_keeps_the_whole_item() {
  let pod = Pod::start().await;
  let library = pod.library().await;
  let mut made = Made::default();
  let saved = save(&library, &mut made).await.unwrap();
  pod.edit_on_delete.store(true, Ordering::SeqCst);
  assert_eq!(library.delete(&made).await.unwrap(), Removed::Kept);
  assert!(pod.has(saved.description.path()) && pod.has(saved.file.path()));
}

#[tokio::test]
async fn a_replacement_description_keeps_the_original_after_a_delete_started() {
  let pod = Pod::start().await;
  let library = pod.library().await;
  let mut made = Made::default();
  let saved = save(&library, &mut made).await.unwrap();
  pod.replace_after_delete.store(true, Ordering::SeqCst);
  assert_eq!(library.delete(&made).await.unwrap(), Removed::Kept);
  assert!(pod.has(saved.description.path()) && pod.has(saved.file.path()));
}

/// A description this app wrote used to be deleted whatever had happened to it since.
#[tokio::test]
async fn a_description_somebody_changed_later_is_kept() {
  type Change = fn(&str) -> String;
  let changes: [(&str, Change, Removed); 3] = [("a detail of another app", |old| format!("{old}\n<#it> <https://schema.org/keywords> \"mine\"."), Removed::Kept), ("another document", |_| "not a description".into(), Removed::Kept), ("only its layout", |old| format!("# Written by the server.\n{old}"), Removed::All)];
  for (what, change, expected) in changes {
    let pod = Pod::start().await;
    let library = pod.library().await;
    let mut made = Made::default();
    let saved = save(&library, &mut made).await.unwrap();
    let old = String::from_utf8(library.session.read_bytes(&saved.description, http::MAX_DOCUMENT).await.unwrap()).unwrap();
    pod.put(saved.description.path(), change(&old));
    *pod.fault.lock().unwrap() = Some(Box::new(|method, path| (method == "GET" && is_description(path)).then_some((false, "HTTP/1.1 501 Not Now"))));
    assert!(library.delete(&made).await.is_err(), "an odd answer says nothing about what is there");
    // Nor does one that lasts a single request.
    let done = AtomicBool::new(false);
    *pod.fault.lock().unwrap() = Some(Box::new(move |method, path| (method == "GET" && is_description(path) && !done.swap(true, Ordering::SeqCst)).then_some((false, "HTTP/1.1 501 Not Now"))));
    assert_eq!(library.delete(&made).await.unwrap(), expected, "{what}");
    assert_eq!((pod.has(saved.file.path()), pod.has(saved.description.path())), (expected == Removed::Kept, expected == Removed::Kept), "{what}");
  }
}

#[tokio::test]
async fn rules_that_the_server_does_not_say_it_enforces_prove_nothing() {
  let pod = Pod::start().await;
  let library = pod.library().await;
  pod.says_allow.store(false, Ordering::SeqCst);
  assert_eq!(library.visibility().await.unwrap(), Visibility::Unknown);
}

#[tokio::test]
async fn nothing_outside_the_pod_is_opened_and_nothing_else_deleted() {
  let (pod, other) = (Pod::start().await, Pod::start().await);
  other.put(&format!("/creative-assets/2026/12/{}.png", "a".repeat(64)), "theirs");
  let library = pod.library().await;
  let name = "a".repeat(64);
  for url in [format!("{}/creative-assets/2026/12/{name}.png", other.base), format!("{}/card", pod.base), format!("{}/settings/{name}.png", pod.base)] {
    let url = Url::parse(&url).unwrap();
    let before = (pod.requests.lock().unwrap().len(), other.requests.lock().unwrap().len());
    assert!(library.delete(&Made(BTreeMap::from([(url.clone(), None)]))).await.is_err());
    assert!(library.read(&url).await.is_err());
    if !url.as_str().starts_with(&pod.base) {
      assert!(library.open_file(&url).await.is_err());
    }
    assert_eq!((pod.requests.lock().unwrap().len(), other.requests.lock().unwrap().len()), before);
  }
}

#[tokio::test]
async fn a_damaged_record_cannot_turn_a_delete_into_an_access_change() {
  let pod = Pod::start().await;
  let library = pod.library().await;
  for ext in ["acl", "acr", "png.acl"] {
    let url = library.folder().join(&format!("2026/12/{}.{ext}", "a".repeat(64))).unwrap();
    let before = pod.requests.lock().unwrap().len();
    assert!(library.delete(&Made(BTreeMap::from([(url, None)]))).await.is_err());
    assert_eq!(pod.requests.lock().unwrap().len(), before);
  }
}

#[tokio::test]
async fn a_competing_description_between_head_and_put_is_never_ours() {
  let pod = Pod::start().await;
  let library = pod.library().await;
  let mut made = Made::default();
  pod.fail_once(is_description, false, LOST);
  assert_eq!(save(&library, &mut made).await, Err(PodError::Offline));

  let mut retry = picture();
  retry.details.name = Some("New title".into());
  let link = |matches: fn(&str) -> bool| made.0.keys().find(|url| matches(url.path())).unwrap().clone();
  let description = Description { url: link(is_description), kind: Kind::Image, file: FileLink { url: link(is_file), mime: Some("image/png".into()) }, thumbnail: Some(FileLink { url: link(|path| path.contains("-thumb")), mime: Some("image/png".into()) }), details: retry.details.clone() };
  let files = pod.files.clone();
  *pod.fault.lock().unwrap() = Some(Box::new(move |method, path| {
    if method == "PUT" && is_description(path) {
      files.lock().unwrap().insert(path.into(), description.to_turtle().unwrap());
    }
    None
  }));
  let saved = library.save(&retry, false, &mut made, &|_| {}).await.unwrap();
  assert!(!made.contains(&saved.description));
  assert_eq!(library.delete(&made).await, Ok(Removed::Kept));
  assert!(pod.has(saved.description.path()) && pod.has(saved.file.path()));
}

#[tokio::test]
async fn changing_the_local_title_after_a_lost_reply_preserves_the_receipt() {
  let pod = Pod::start().await;
  let library = pod.library().await;
  let mut made = Made::default();
  pod.fail_once(is_description, true, LOST);
  assert_eq!(save(&library, &mut made).await, Err(PodError::Offline));
  let mut retry = picture();
  retry.details.name = Some("New title".into());
  let saved = library.save(&retry, false, &mut made, &|_| {}).await.unwrap();
  assert!(made.contains(&saved.description));
  assert_eq!(library.delete(&made).await, Ok(Removed::All));
  assert!(!pod.has(saved.file.path()));
}

#[tokio::test]
async fn a_retry_never_publishes_an_unrelated_thumbnail() {
  let pod = Pod::start().await;
  let library = pod.library().await;
  let mut made = Made::default();
  pod.fail_once(is_description, false, LOST);
  assert_eq!(save(&library, &mut made).await, Err(PodError::Offline));
  let thumb = made.0.keys().find(|url| url.path().contains("-thumb")).unwrap().clone();
  pod.put(thumb.path(), "somebody else's picture");
  for mut receipt in [made, Made::default()] {
    assert_eq!(save(&library, &mut receipt).await, Err(PodError::Conflict));
    assert!(!receipt.contains(&thumb));
    assert!(!pod.files.lock().unwrap().keys().any(|path| is_description(path)));
    assert!(pod.has(thumb.path()));
  }
}

#[tokio::test]
async fn a_pre_upgrade_thumbnail_without_a_hash_does_not_prevent_verified_removals() {
  for replaced in [false, true] {
    let pod = Pod::start().await;
    let library = pod.library().await;
    let mut made = Made::default();
    let saved = save(&library, &mut made).await.unwrap();
    let thumbnail = saved.thumbnail.unwrap();
    // The previous release recorded the address and no thumbnail digest.
    made.0.insert(thumbnail.clone(), None);
    if replaced {
      pod.put(thumbnail.path(), "replacement");
    }
    let outcome = library.delete_remaining(&mut made).await.unwrap();
    assert!(!pod.has(saved.file.path()) && !pod.has(saved.description.path()));
    assert!(pod.has(thumbnail.path()));
    assert!(made.contains(&thumbnail) && !made.contains(&saved.file) && !made.contains(&saved.description));
    assert_eq!(outcome, Removed::KeptThumbnail);
    assert!(!pod.requests.lock().unwrap().iter().any(|r| r.starts_with("DELETE ") && r.contains("-thumb")));
  }
}

#[tokio::test]
async fn replacing_only_the_media_keeps_the_whole_item() {
  for thumb in [false, true] {
    let pod = Pod::start().await;
    let library = pod.library().await;
    let mut made = Made::default();
    let saved = save(&library, &mut made).await.unwrap();
    let path = if thumb { saved.thumbnail.as_ref().unwrap().path() } else { saved.file.path() };
    pod.put(path, "replacement");
    assert_eq!(library.delete(&made).await, Ok(Removed::Kept));
    assert!(!pod.requests.lock().unwrap().iter().any(|request| request.starts_with("DELETE ")));
    assert_eq!(pod.files.lock().unwrap()[path], b"replacement");
  }
}

#[tokio::test]
async fn replacing_media_after_the_check_still_prevents_deletion() {
  for thumb in [false, true] {
    let pod = Pod::start().await;
    let library = pod.library().await;
    let mut made = Made::default();
    let saved = save(&library, &mut made).await.unwrap();
    let target = if thumb { saved.thumbnail.unwrap() } else { saved.file };
    let files = pod.files.clone();
    let changed = target.clone();
    *pod.fault.lock().unwrap() = Some(Box::new(move |method, path| {
      if method == "DELETE" && path == changed.path() {
        files.lock().unwrap().insert(path.into(), b"replacement".to_vec());
      }
      None
    }));
    assert_eq!(library.delete(&made).await, Ok(Removed::Kept));
    assert_eq!(pod.files.lock().unwrap()[target.path()], b"replacement");
  }
}

#[tokio::test]
async fn weak_validators_cannot_authorize_a_delete() {
  let pod = Pod::start().await;
  let library = pod.library().await;
  let mut made = Made::default();
  save(&library, &mut made).await.unwrap();
  pod.weak_tags.store(true, Ordering::SeqCst);
  assert_eq!(library.delete(&made).await, Ok(Removed::Kept));
  assert!(!pod.requests.lock().unwrap().iter().any(|request| request.starts_with("DELETE ")));
}

#[tokio::test]
async fn a_delete_conflict_can_be_retried_with_the_same_receipt() {
  for description in [true, false] {
    let pod = Pod::start().await;
    let library = pod.library().await;
    let mut made = Made::default();
    let saved = save(&library, &mut made).await.unwrap();
    *pod.fault.lock().unwrap() = Some(Box::new(move |method, path| (method == "DELETE" && is_description(path) == description).then_some((false, "HTTP/1.1 409 Conflict"))));
    assert_eq!(library.delete_remaining(&mut made).await, Err(PodError::Conflict));
    assert!(made.contains(&saved.file));
    assert_eq!(made.contains(&saved.description), description);
    *pod.fault.lock().unwrap() = None;
    assert_eq!(library.delete_remaining(&mut made).await, Ok(Removed::All));
    assert!(!pod.has(saved.file.path()));
  }
}

#[tokio::test]
async fn sharing_during_a_save_stops_the_next_write() {
  for (method, thumbnail, expected) in [("PUT", false, 1), ("PUT", true, 2), ("HEAD", false, 0)] {
    let pod = Pod::start().await;
    let library = pod.library().await;
    let before = pod.puts();
    let sharing = pod.clone();
    *pod.fault.lock().unwrap() = Some(Box::new(move |request, path| {
      if request == method && if thumbnail { path.contains("-thumb") } else { is_file(path) } {
        sharing.share("/creative-assets/2026/12/");
      }
      None
    }));
    let mut new = picture();
    new.details.name = Some("Private title".into());
    let mut made = Made::default();
    let result = library.save(&new, true, &mut made, &|_| {}).await;
    *pod.fault.lock().unwrap() = None;
    assert_eq!(result, Err(PodError::Shared));
    assert_eq!(pod.puts() - before, expected);
    assert_eq!(made.0.len(), expected);
    assert!(!pod.files.lock().unwrap().keys().any(|path| is_description(path)));
  }
}

#[tokio::test]
async fn a_match_seen_in_this_batch_survives_a_month_outage() {
  let pod = Pod::start().await;
  let first = save(&pod.library().await, &mut Made::default()).await.unwrap();
  let library = pod.library().await;
  let mut batch = SaveBatch::default();
  let mut upload = picture();
  let found = library.save_next(&mut batch, &upload, false, &mut Made::default(), &|_| {}).await.unwrap();
  assert_eq!(first, found);
  let before = pod.puts();
  *pod.fault.lock().unwrap() = Some(Box::new(|_, path| path.starts_with("/creative-assets/2026/12/").then_some((false, "HTTP/1.1 503 Busy"))));
  upload.details.created = Some("2027-01-01T00:00:00Z".parse().unwrap());
  let result = library.save_next(&mut batch, &upload, false, &mut Made::default(), &|_| {}).await;
  assert!(matches!(result, Err(PodError::PreviousUnavailable)));
  assert_eq!(pod.puts(), before);
}

#[tokio::test]
async fn an_unreachable_previous_month_does_not_hide_readable_matches_or_stop_other_files() {
  let pod = Pod::start().await;
  let first = save(&pod.library().await, &mut Made::default()).await.unwrap();
  let library = pod.library().await;
  let earlier = "/creative-assets/2026/12/";
  *pod.fault.lock().unwrap() = Some(Box::new(move |method, path| {
    let unavailable = (method == "GET" && path == earlier) || (method == "HEAD" && path.starts_with(earlier));
    unavailable.then_some((false, "HTTP/1.1 503 Busy"))
  }));
  let mut upload = picture();
  upload.details.created = Some("2027-01-01T00:00:00Z".parse().unwrap());
  let before = pod.puts();
  // A fresh client might have only a direct GET to tell it the file already exists.
  assert_eq!(library.save(&upload, false, &mut Made::default(), &|_| {}).await, Err(PodError::PreviousUnavailable));
  assert_eq!(pod.puts(), before);
  upload.bytes = Bytes::from_static(b"\x89PNG\r\n\x1a\nother");
  let saved = library.save(&upload, false, &mut Made::default(), &|_| {}).await.unwrap();
  assert!(saved.description.path().contains("/2027/01/"));
  assert!(pod.has(first.file.path()) && pod.has(saved.file.path()));
}

#[tokio::test]
async fn a_failed_month_listing_cannot_hide_an_original_or_an_interrupted_save() {
  for interrupted in [false, true] {
    let pod = Pod::start().await;
    let first = pod.library().await;
    if interrupted {
      pod.fail_once(is_description, false, LOST);
    }
    assert_eq!(save(&first, &mut Made::default()).await.is_err(), interrupted);
    *pod.fault.lock().unwrap() = Some(Box::new(|method, path| (method == "GET" && path == "/creative-assets/2026/12/").then_some((false, "HTTP/1.1 503 Busy"))));
    let mut upload = picture();
    upload.details.created = Some("2027-01-01T00:00:00Z".parse().unwrap());
    let mut made = Made::default();
    let saved = pod.library().await.save(&upload, false, &mut made, &|_| {}).await.unwrap();
    assert!(saved.file.path().contains("/2026/12/"));
    assert!(!made.contains(&saved.file));
    assert_eq!(made.contains(&saved.description), interrupted);
    assert_eq!(pod.files.lock().unwrap().keys().filter(|name| is_file(name)).count(), 1);
  }
}

#[tokio::test]
async fn a_batch_sees_another_computers_completed_write_before_the_next_item() {
  let pod = Pod::start().await;
  let a = pod.library().await;
  let b = pod.library().await;
  let mut batch = SaveBatch::default();
  let mut new = picture();
  new.details.created = Some("2027-01-01T00:00:00Z".parse().unwrap());
  let unrelated = NewFile { bytes: Bytes::from_static(b"\x89PNG\r\n\x1a\nother"), ..picture() };
  a.save_next(&mut batch, &unrelated, false, &mut Made::default(), &|_| {}).await.unwrap();
  let saved = save(&b, &mut Made::default()).await.unwrap();
  let before = pod.puts();
  let mut made = Made::default();
  assert_eq!(a.save_next(&mut batch, &new, false, &mut made, &|_| {}).await.unwrap(), saved);
  assert!(made.is_empty());
  assert_eq!(pod.puts(), before);
}
