use std::sync::atomic::{AtomicUsize, Ordering};

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

use super::*;

/// One request as the fake server saw it.
#[derive(Clone, Debug)]
struct Seen {
  line: String,
  head: String,
  body: String,
}

impl Seen {
  fn header(&self, name: &str) -> Option<&str> {
    self.head.lines().find_map(|line| line.split_once(':').filter(|(key, _)| key.eq_ignore_ascii_case(name)).map(|(_, value)| value.trim()))
  }

  fn claims(&self) -> Value {
    let payload = self.header("dpop").unwrap().split('.').nth(1).unwrap().to_string();
    serde_json::from_slice(&URL_SAFE_NO_PAD.decode(payload).unwrap()).unwrap()
  }
}

/// A server that answers with whatever `answer` returns: `(status line and headers, body)`.
async fn server(answer: impl Fn(&Seen, &str) -> (String, String) + Send + Sync + 'static) -> (String, Arc<Mutex<Vec<Seen>>>) {
  let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
  let base = format!("http://{}", listener.local_addr().unwrap());
  let seen = Arc::new(Mutex::new(Vec::new()));
  let (log, own) = (seen.clone(), base.clone());
  tokio::spawn(async move {
    loop {
      let (mut stream, _) = listener.accept().await.unwrap();
      let mut bytes = Vec::new();
      let mut buffer = [0; 4096];
      let request = loop {
        let read = stream.read(&mut buffer).await.unwrap();
        bytes.extend_from_slice(&buffer[..read]);
        let text = String::from_utf8_lossy(&bytes).into_owned();
        let Some((head, body)) = text.split_once("\r\n\r\n") else {
          continue;
        };
        let request = Seen { line: head.lines().next().unwrap().to_string(), head: head.to_string(), body: body.to_string() };
        if body.len() >= request.header("content-length").map_or(0, |length| length.parse().unwrap()) {
          break request;
        }
      };
      let (head, body) = answer(&request, &own);
      log.lock().unwrap().push(request);
      stream.write_all(format!("HTTP/1.1 {head}\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}", body.len()).as_bytes()).await.unwrap();
    }
  });
  (base, seen)
}

fn ok(body: impl ToString) -> (String, String) {
  ("200 OK\r\nContent-Type: application/json".into(), body.to_string())
}

fn app() -> App {
  App { name: "Test".into(), user_agent: "test".into() }
}

fn session(base: &str, refresh: Option<&str>, keep: Keep) -> Session {
  let account = Account { web_id: format!("{base}/me#me"), issuer: base.into(), token_endpoint: format!("{base}/token"), revocation_endpoint: None, client_id: "client".into(), client_auth: ClientAuth::None };
  let secrets = Secrets { refresh_token: refresh.map(str::to_string), key: DpopKey::generate().unwrap().to_text(), client_secret: None };
  Session::restore(&app(), account, secrets, keep).unwrap()
}

fn nobody() -> Keep {
  Arc::new(|_| {})
}

#[tokio::test]
async fn a_restored_session_renews_itself_and_keeps_the_new_secret() {
  let grants = Arc::new(AtomicUsize::new(0));
  let count = grants.clone();
  let (base, seen) = server(move |request, _| match request.line.starts_with("POST /token") {
    true => {
      let n = count.fetch_add(1, Ordering::SeqCst) + 1;
      ok(serde_json::json!({ "access_token": format!("access-{n}"), "refresh_token": format!("refresh-{n}"), "expires_in": 3600 }))
    },
    false => ok("hello"),
  })
  .await;
  let kept = Arc::new(Mutex::new(Vec::new()));
  let log = kept.clone();
  let session = session(&base, Some("refresh-0"), Arc::new(move |secrets| log.lock().unwrap().push(secrets.refresh_token.clone())));
  let url = Url::parse(&format!("{base}/thing")).unwrap();

  let (one, two) = tokio::join!(session.read_bytes(&url, 100), session.read_bytes(&url, 100));
  assert_eq!((one.unwrap(), two.unwrap()), (b"hello".to_vec(), b"hello".to_vec()));
  assert_eq!(grants.load(Ordering::SeqCst), 1, "requests at the same moment share one renewal");
  assert_eq!(*kept.lock().unwrap(), [Some("refresh-1".to_string())]);

  let seen = seen.lock().unwrap();
  assert!(seen[0].body.contains("refresh_token=refresh-0") && seen[0].body.contains("client_id=client"));
  assert_eq!(seen[1].header("authorization"), Some("DPoP access-1"));
  assert_eq!(seen[1].claims()["htu"], url.as_str());
}

#[tokio::test]
async fn a_refused_token_is_renewed_once_and_nonces_are_followed() {
  let grants = AtomicUsize::new(0);
  let (base, seen) = server(move |request, _| {
    if request.line.starts_with("POST /token") {
      if request.claims()["nonce"] != "provider" {
        return ("400 Bad Request\r\nDPoP-Nonce: provider".into(), r#"{"error":"use_dpop_nonce"}"#.into());
      }
      return ok(serde_json::json!({ "access_token": format!("access-{}", grants.fetch_add(1, Ordering::SeqCst) + 1) }));
    }
    match request.header("authorization") {
      _ if request.claims()["nonce"] != "pod" => ("401 Unauthorized\r\nDPoP-Nonce: pod\r\nWWW-Authenticate: DPoP error=\"use_dpop_nonce\"".into(), String::new()),
      Some("DPoP access-2") => ok("yes"),
      _ => ("401 Unauthorized".into(), String::new()),
    }
  })
  .await;
  let session = session(&base, Some("r"), nobody());
  assert_eq!(session.read_bytes(&Url::parse(&format!("{base}/x")).unwrap(), 100).await.unwrap(), b"yes");
  assert_eq!(seen.lock().unwrap().iter().filter(|request| request.line.starts_with("GET")).count(), 3);
}

#[tokio::test]
async fn only_the_providers_own_refusal_ends_a_session() {
  let calls = Arc::new(AtomicUsize::new(0));
  let count = calls.clone();
  let (base, _) = server(move |_, _| match count.fetch_add(1, Ordering::SeqCst) {
    0 => ("502 Bad Gateway".into(), "<html>".into()),
    1 => ("400 Bad Request".into(), "<html>captive portal</html>".into()),
    _ => ("400 Bad Request".into(), r#"{"error":"invalid_grant"}"#.into()),
  })
  .await;
  let session = session(&base, Some("r"), nobody());
  let url = Url::parse(&format!("{base}/x")).unwrap();
  assert_eq!(session.read_bytes(&url, 100).await, Err(PodError::Offline));
  assert_eq!(session.read_bytes(&url, 100).await, Err(PodError::Offline));
  assert_eq!(session.read_bytes(&url, 100).await, Err(PodError::SignedOut));
  assert_eq!(session.read_bytes(&url, 100).await, Err(PodError::SignedOut));
  assert_eq!(calls.load(Ordering::SeqCst), 3, "an ended session asks nobody again");
}

#[tokio::test]
async fn hiccups_that_look_like_refusals_do_not_end_a_session() {
  for (status, body) in [("429 Too Many Requests", r#"{"error":"rate_limited"}"#), ("404 Not Found", r#"{"error":"Not Found"}"#), ("200 OK", "<html>maintenance</html>")] {
    let calls = AtomicUsize::new(0);
    let (base, _) = server(move |request, _| match (request.line.starts_with("POST"), calls.fetch_add(1, Ordering::SeqCst)) {
      (true, 0) => (status.into(), body.into()),
      (true, _) => ok(r#"{"access_token":"a","expires_in":"3600"}"#),
      _ => ok("hello"),
    })
    .await;
    let session = session(&base, Some("r"), nobody());
    let url = Url::parse(&format!("{base}/x")).unwrap();
    assert_eq!(session.read_bytes(&url, 100).await, Err(PodError::Offline), "{status}");
    assert_eq!(session.read_bytes(&url, 100).await.unwrap(), b"hello", "{status}");
  }
}

#[tokio::test]
async fn one_thing_that_is_always_refused_does_not_cost_the_session() {
  let (base, seen) = server(|request, _| match request.line.split(' ').nth(1).unwrap() {
    "/token" => ok(r#"{"access_token":"a","expires_in":3600}"#),
    "/closed" => ("401 Unauthorized".into(), String::new()),
    _ => ok("hello"),
  })
  .await;
  let session = session(&base, Some("r"), nobody());
  let at = |path: &str| Url::parse(&format!("{base}{path}")).unwrap();
  for _ in 0..3 {
    assert_eq!(session.read_bytes(&at("/closed"), 100).await, Err(PodError::Forbidden));
  }
  assert_eq!(session.read_bytes(&at("/open"), 100).await.unwrap(), b"hello");
  let renewals = seen.lock().unwrap().iter().filter(|request| request.line.starts_with("POST")).count();
  assert!(renewals <= 2, "{renewals} renewals");
}

#[tokio::test]
async fn the_token_goes_to_nobody_else() {
  let (stranger, seen) = server(|_, _| ok("public")).await;
  let target = stranger.clone();
  let (base, _) = server(move |request, _| match request.line.starts_with("POST") {
    true => ok(r#"{"access_token":"secret"}"#),
    false => (format!("302 Found\r\nLocation: {target}/stolen"), String::new()),
  })
  .await;
  let session = session(&base, Some("r"), nobody());
  assert_eq!(session.read_bytes(&Url::parse(&format!("{stranger}/x")).unwrap(), 100).await.unwrap(), b"public");
  assert!(session.read_bytes(&Url::parse(&format!("{base}/x")).unwrap(), 100).await.is_err(), "redirects aren't followed");
  let seen = seen.lock().unwrap();
  assert_eq!(seen.len(), 1);
  assert_eq!((seen[0].header("authorization"), seen[0].header("dpop")), (None, None));
}

#[tokio::test]
async fn answers_that_are_too_large_are_dropped() {
  let (base, _) = server(|request, _| if request.line.starts_with("POST") { ok(r#"{"access_token":"a"}"#) } else { ok("x".repeat(5000)) }).await;
  let session = session(&base, Some("r"), nobody());
  assert_eq!(session.read_bytes(&Url::parse(&format!("{base}/x")).unwrap(), 4999).await, Err(PodError::TooLarge));
}

/// A provider and profile on one server. `issuer` is what the profile names.
fn provider(issuer: Option<&'static str>, claims: impl Fn(&str) -> Value + Send + Sync + 'static) -> impl Fn(&Seen, &str) -> (String, String) + Send + Sync + 'static {
  move |request, base| match request.line.split(' ').nth(1).unwrap() {
    "/.well-known/openid-configuration" => ok(serde_json::json!({ "issuer": format!("{base}/"), "authorization_endpoint": format!("{base}/auth"), "token_endpoint": format!("{base}/token"), "registration_endpoint": format!("{base}/reg") })),
    "/reg" => ("201 Created".into(), r#"{"client_id":"registered"}"#.into()),
    "/token" => ok(serde_json::json!({ "access_token": "a", "refresh_token": "lasting-token", "id_token": format!("x.{}.x", URL_SAFE_NO_PAD.encode(claims(base).to_string())) })),
    "/profile/card" => ("200 OK\r\nContent-Type: text/turtle".into(), format!("<#me> <http://www.w3.org/ns/solid/terms#oidcIssuer> <{}> .", issuer.map_or(format!("{base}/"), str::to_string))),
    _ => ("404 Not Found".into(), String::new()),
  }
}

/// Plays the browser: answers the sign-in page's address with `code`.
fn browser(nonce: Arc<Mutex<String>>) -> impl FnOnce(&str) {
  browser_with(nonce, "", Arc::default())
}

/// Adds `extra` to the answer, and keeps the page's `code_challenge`.
fn browser_with(nonce: Arc<Mutex<String>>, extra: &'static str, challenge: Arc<Mutex<String>>) -> impl FnOnce(&str) {
  move |page| {
    let page = Url::parse(page).unwrap();
    let value = |name: &str| page.query_pairs().find(|(key, _)| key == name).unwrap().1.into_owned();
    *nonce.lock().unwrap() = value("nonce");
    assert_eq!(value("code_challenge_method"), "S256");
    *challenge.lock().unwrap() = value("code_challenge");
    let back = format!("{}?code=c&state={}{extra}", value("redirect_uri"), value("state"));
    tokio::spawn(async move { reqwest::get(back).await.unwrap() });
  }
}

fn claims_for(base: &str, nonce: &Mutex<String>) -> Value {
  serde_json::json!({ "iss": format!("{base}/"), "aud": "registered", "nonce": *nonce.lock().unwrap(), "exp": chrono::Utc::now().timestamp() + 60, "webid": format!("{base}/profile/card#me") })
}

#[tokio::test]
async fn signs_in_from_a_provider_or_a_profile_address() {
  let nonce = Arc::new(Mutex::new(String::new()));
  let own = nonce.clone();
  let (base, _) = server(provider(None, move |base| claims_for(base, &own))).await;
  let bare = base.trim_start_matches("http://").to_string();
  for address in [base.clone(), bare.clone(), format!("  {base}/profile/card#me "), format!("{base}/profile/card#me")] {
    let session = sign_in(&app(), &address, browser(nonce.clone()), nobody()).await.unwrap_or_else(|error| panic!("{address}: {error}"));
    assert_eq!(session.web_id(), format!("{base}/profile/card#me"));
    assert!(session.is_lasting().await);
    let secrets = session.secrets().await;
    let shown = format!("{session:?} {secrets:?}");
    assert!(!shown.contains(secrets.refresh_token.as_deref().unwrap()) && !shown.contains(&secrets.key));
  }
}

#[tokio::test]
async fn a_provider_cannot_vouch_for_somebody_elses_profile() {
  let nonce = Arc::new(Mutex::new(String::new()));
  let own = nonce.clone();
  let (base, _) = server(provider(Some("https://other.example/"), move |base| claims_for(base, &own))).await;
  assert!(matches!(sign_in(&app(), &base, browser(nonce), nobody()).await, Err(PodError::Unexpected(_))));
}

#[tokio::test]
async fn the_code_is_only_good_with_this_sign_ins_own_proof() {
  let (nonce, challenge) = (Arc::new(Mutex::new(String::new())), Arc::new(Mutex::new(String::new())));
  let own = nonce.clone();
  let (base, seen) = server(provider(None, move |base| claims_for(base, &own))).await;
  sign_in(&app(), &base, browser_with(nonce, "", challenge.clone()), nobody()).await.unwrap();
  let seen = seen.lock().unwrap();
  let form = &seen.iter().find(|request| request.line.starts_with("POST /token")).unwrap().body;
  let verifier = url::form_urlencoded::parse(form.as_bytes()).find(|(name, _)| name == "code_verifier").unwrap().1.into_owned();
  assert_eq!(URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes())), *challenge.lock().unwrap());
}

#[tokio::test]
async fn an_answer_from_another_provider_is_refused_before_the_code_is_used() {
  let nonce = Arc::new(Mutex::new(String::new()));
  let own = nonce.clone();
  let (base, seen) = server(provider(None, move |base| claims_for(base, &own))).await;
  assert!(sign_in(&app(), &base, browser_with(nonce, "&iss=https://evil.example", Arc::default()), nobody()).await.is_err());
  assert!(!seen.lock().unwrap().iter().any(|request| request.line.starts_with("POST /token")));
}

#[test]
fn an_identity_has_to_fit_this_sign_in() {
  let good = serde_json::json!({ "iss": "https://idp.example", "aud": ["registered"], "nonce": "n", "exp": 9_999_999_999i64, "sub": "https://pod.example/me#me" });
  let check = |claims: &Value| web_id_from(Some(&format!("x.{}.x", URL_SAFE_NO_PAD.encode(claims.to_string()))), "https://idp.example/", "registered", "n");
  assert_eq!(check(&good).unwrap().as_str(), "https://pod.example/me#me");
  for (name, value) in [("iss", "https://evil.example".into()), ("aud", "another".into()), ("nonce", "old".into()), ("exp", 1.into()), ("sub", "http://pod.example/me".into())] {
    let mut bad = good.clone();
    bad[name] = value;
    assert!(check(&bad).is_err(), "{name}");
  }
  assert!(web_id_from(None, "https://idp.example/", "registered", "n").is_err());
}

#[test]
fn typed_addresses_are_understood() {
  let typed = |address: &str| typed_url(address).map(String::from);
  assert_eq!(typed(" solidcommunity.net ").as_deref(), Some("https://solidcommunity.net/"));
  assert_eq!(typed("localhost:3000").as_deref(), Some("http://localhost:3000/"));
  assert_eq!(typed("https://alice.pod.example/profile/card#me").as_deref(), Some("https://alice.pod.example/profile/card#me"));
  for bad in ["", "http://pod.example", "file:///etc/passwd", "javascript:alert(1)", "two words"] {
    assert_eq!(typed(bad), None, "{bad}");
  }
}
