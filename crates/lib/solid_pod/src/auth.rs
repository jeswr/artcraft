//! Signing in to a pod (Solid-OIDC).
//!
//! The person signs in on their provider's own page, in their own browser, so this crate never sees
//! a password. What comes back is bound to a key made on this device ([`Secrets`]).
//!
//! The caller decides where [`Secrets`] live. They belong in the operating system's keychain;
//! [`Account`] holds nothing secret.

use std::collections::{HashMap, HashSet};
use std::fmt;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use base64::Engine;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use reqwest::header::{AUTHORIZATION, CONTENT_TYPE, HeaderValue, WWW_AUTHENTICATE};
use reqwest::{Method, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use url::Url;

use crate::dpop::{DpopKey, random_text};
use crate::http::{self, Ask, MAX_DOCUMENT, Reply};
use crate::loopback::Loopback;
use crate::{PodError, Result, rdf};

const SCOPE: &str = "openid webid offline_access";
const SIGN_IN_TIMEOUT: Duration = Duration::from_secs(10 * 60);
/// A token answer is small; reading it never takes long.
const MAX_TOKEN_ANSWER: usize = 256 * 1024;
/// A server that refuses a token this soon after it was renewed refuses the account, not the token.
const RENEWAL_REST: Duration = Duration::from_secs(60);
/// Tokens are renewed this long before they run out.
const RENEW_EARLY: Duration = Duration::from_secs(30);
const NONCE_HEADER: &str = "dpop-nonce";

/// The program that is signing in.
#[derive(Clone, Debug)]
pub struct App {
  /// Shown on the provider's page and in the browser afterwards.
  pub name: String,
  pub user_agent: String,
}

/// A signed-in account. Nothing in here is secret.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Account {
  pub web_id: String,
  /// The provider that signs this account in.
  pub issuer: String,
  pub token_endpoint: String,
  #[serde(default)]
  pub revocation_endpoint: Option<String>,
  pub client_id: String,
  #[serde(default)]
  pub client_auth: ClientAuth,
}

/// How this installation identifies itself to the provider.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ClientAuth {
  #[default]
  None,
  Basic,
  Post,
}

/// What lets this device act for the account. Belongs in the keychain and nowhere else.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Secrets {
  /// `None` when the provider gave no lasting sign-in; the session then ends with the program.
  pub refresh_token: Option<String>,
  pub key: String,
  #[serde(default)]
  pub client_secret: Option<String>,
}

impl fmt::Debug for Secrets {
  fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
    f.write_str("Secrets(..)")
  }
}

/// Called whenever the provider replaces the refresh token, before the new one is used. The old one
/// no longer works, so the new one has to be stored at once.
pub type Keep = Arc<dyn Fn(&Secrets) + Send + Sync>;

struct Tokens {
  access: Option<String>,
  expires: Instant,
  refresh: Option<String>,
  ended: bool,
  /// When a server's refusal last led to a renewal.
  renewed: Option<Instant>,
}

struct Inner {
  http: reqwest::Client,
  account: Account,
  key: DpopKey,
  client_secret: Option<String>,
  tokens: tokio::sync::Mutex<Tokens>,
  nonces: Mutex<HashMap<String, String>>,
  /// The servers that may see this account's tokens.
  trusted: Mutex<HashSet<String>>,
  keep: Keep,
}

/// A signed-in account that can make requests. Clones share one session.
#[derive(Clone)]
pub struct Session {
  inner: Arc<Inner>,
}

impl fmt::Debug for Session {
  fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
    f.write_str("Session(..)")
  }
}

/// Signs in through the person's browser and waits for them to finish.
///
/// `address` is whatever they know: their provider (`solidcommunity.net`), their pod, or their
/// WebID. `open` shows a page in the browser. Dropping the returned future cancels the sign-in.
pub async fn sign_in(app: &App, address: &str, open: impl FnOnce(&str), keep: Keep) -> Result<Session> {
  tokio::time::timeout(SIGN_IN_TIMEOUT, run_sign_in(app, address, open, keep)).await.map_err(|_| PodError::TimedOut)?
}

async fn run_sign_in(app: &App, address: &str, open: impl FnOnce(&str), keep: Keep) -> Result<Session> {
  let http = http::client(&app.user_agent)?;
  let provider = find_provider(&http, address).await?;
  let loopback = Loopback::bind().await?;
  let client = register(&http, &provider, &app.name, loopback.redirect_uri()).await?;
  let key = DpopKey::generate()?;
  let (state, verifier, nonce) = (random_text(32), random_text(32), random_text(32));

  let mut page = provider.authorization_endpoint.clone();
  page
    .query_pairs_mut()
    .append_pair("response_type", "code")
    .append_pair("client_id", &client.id)
    .append_pair("redirect_uri", loopback.redirect_uri())
    .append_pair("scope", SCOPE)
    .append_pair("state", &state)
    .append_pair("nonce", &nonce)
    .append_pair("code_challenge", &URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes())))
    .append_pair("code_challenge_method", "S256")
    // Providers only hand out a lasting sign-in when they ask the person first.
    .append_pair("prompt", "consent");
  let redirect = loopback.redirect_uri().to_string();
  open(page.as_str());
  let answer = loopback.wait(&state, &app.name).await?;
  if answer.issuer.as_deref().is_some_and(|issuer| !same_issuer(issuer, provider.issuer.as_str())) {
    return Err(PodError::unexpected("the answer came from another provider"));
  }

  let form = [("grant_type", "authorization_code"), ("code", &answer.code), ("redirect_uri", &redirect), ("code_verifier", &verifier)];
  let grant = Grant { http: &http, key: &key, endpoint: &provider.token_endpoint, client_id: &client.id, client_auth: client.auth, client_secret: client.secret.as_deref() };
  let tokens = grant.request(&form).await?.map_err(|_| PodError::unexpected("the provider refused the sign-in"))?;
  let web_id = web_id_from(tokens.id_token.as_deref(), provider.issuer.as_str(), &client.id, &nonce)?;
  confirm_issuer(&http, &web_id, &provider.issuer).await?;

  let account = Account {
    web_id: web_id.to_string(),
    issuer: provider.issuer.clone(),
    token_endpoint: provider.token_endpoint.to_string(),
    revocation_endpoint: provider.revocation_endpoint.map(String::from),
    client_id: client.id,
    client_auth: client.auth,
  };
  let live = Tokens { expires: tokens.expires(), access: Some(tokens.access_token), refresh: tokens.refresh_token, ended: false, renewed: None };
  Session::build(http, account, key, client.secret, live, keep)
}

impl Session {
  /// Picks up a stored session. Makes no request: a session that has ended says so on first use.
  pub fn restore(app: &App, account: Account, secrets: Secrets, keep: Keep) -> Result<Session> {
    let key = DpopKey::from_text(&secrets.key)?;
    let tokens = Tokens { access: None, expires: Instant::now(), refresh: secrets.refresh_token, ended: false, renewed: None };
    Session::build(http::client(&app.user_agent)?, account, key, secrets.client_secret, tokens, keep)
  }

  fn build(http: reqwest::Client, account: Account, key: DpopKey, client_secret: Option<String>, tokens: Tokens, keep: Keep) -> Result<Session> {
    let web_id = safe_url(&account.web_id)?;
    safe_url(&account.token_endpoint)?;
    let trusted = Mutex::new(HashSet::from([web_id.origin().ascii_serialization()]));
    Ok(Session { inner: Arc::new(Inner { http, account, key, client_secret, tokens: tokio::sync::Mutex::new(tokens), nonces: Mutex::default(), trusted, keep }) })
  }

  pub fn account(&self) -> &Account {
    &self.inner.account
  }

  pub fn web_id(&self) -> &str {
    &self.inner.account.web_id
  }

  /// What to put in the keychain so the session outlives the program.
  pub async fn secrets(&self) -> Secrets {
    let refresh_token = self.inner.tokens.lock().await.refresh.clone();
    self.inner.secrets(refresh_token)
  }

  /// Whether the session can outlive the program. Some providers only allow it when the person
  /// ticks a box such as "Remember this client".
  pub async fn is_lasting(&self) -> bool {
    self.inner.tokens.lock().await.refresh.is_some()
  }

  /// Tells the provider to forget this sign-in. Best effort: the caller forgets it either way.
  pub async fn sign_out(&self) {
    let mut tokens = self.inner.tokens.lock().await;
    tokens.ended = true;
    tokens.access = None;
    let (Some(refresh), Some(endpoint)) = (tokens.refresh.take(), self.inner.account.revocation_endpoint.as_deref().and_then(|url| safe_url(url).ok())) else { return };
    drop(tokens);
    if self.inner.grant(&endpoint).send(&[("token", refresh.as_str()), ("token_type_hint", "refresh_token")]).await.is_err() {
      log::info!("The pod provider could not be told about the sign-out");
    }
  }

  pub(crate) fn web_id_document(&self) -> Result<Url> {
    let mut url = safe_url(self.web_id())?;
    url.set_fragment(None);
    Ok(url)
  }

  /// Lets requests to this server carry the account's token.
  pub(crate) fn trust(&self, url: &Url) {
    lock(&self.inner.trusted).insert(url.origin().ascii_serialization());
  }

  /// Sends one request, renewing the token when it has run out. The token only ever goes to the
  /// servers of the account's WebID and storage, and the one that issued it; others get the request without it.
  pub(crate) async fn ask(&self, ask: Ask<'_>) -> Result<Reply> {
    if !http::is_safe(ask.url) {
      return Err(PodError::unexpected("an address that isn't secure"));
    }
    let origin = ask.url.origin().ascii_serialization();
    let (sent, status_only) = (ask.body.as_ref().map_or(0, |body| body.len()), ask.method != Method::GET);
    if !lock(&self.inner.trusted).contains(&origin) {
      return http::exchange(self.plain(&ask), sent, ask.limit, status_only).await;
    }
    let mut token = self.access_token(None).await?.ok_or(PodError::SignedOut)?;
    let (mut renewed, mut nonced) = (false, false);
    loop {
      let nonce = lock(&self.inner.nonces).get(&origin).cloned();
      let proof = self.inner.key.proof(ask.method.as_str(), ask.url, Some(&token), nonce.as_deref());
      let request = self.plain(&ask).header(AUTHORIZATION, secret_header(&format!("DPoP {token}"))?).header("DPoP", proof);
      let reply = http::exchange(request, sent, ask.limit, status_only).await?;
      let fresh = reply.headers.get(NONCE_HEADER).and_then(|value| value.to_str().ok()).map(str::to_string);
      let new_nonce = fresh.is_some() && fresh != nonce;
      if let Some(fresh) = fresh {
        lock(&self.inner.nonces).insert(origin.clone(), fresh);
      }
      if reply.status != StatusCode::UNAUTHORIZED {
        return Ok(reply);
      }
      let wants_nonce = reply.header(WWW_AUTHENTICATE).is_some_and(|value| value.contains("use_dpop_nonce"));
      if wants_nonce && new_nonce && !nonced {
        nonced = true;
      } else if !renewed {
        renewed = true;
        token = self.access_token(Some(&token)).await?.ok_or(PodError::Forbidden)?;
      } else {
        // The session is fine; this server just doesn't want it here.
        return Err(PodError::Forbidden);
      }
    }
  }

  /// Sends one request without saying who asks.
  pub(crate) async fn ask_unsigned(&self, ask: Ask<'_>) -> Result<Reply> {
    if !http::is_safe(ask.url) {
      return Err(PodError::unexpected("an address that isn't secure"));
    }
    http::exchange(self.plain(&ask), ask.body.as_ref().map_or(0, |body| body.len()), ask.limit, ask.method != Method::GET).await
  }

  fn plain(&self, ask: &Ask<'_>) -> reqwest::RequestBuilder {
    let mut request = self.inner.http.request(ask.method.clone(), ask.url.clone());
    for (name, value) in &ask.headers {
      request = request.header(name, value);
    }
    match &ask.body {
      Some(body) => request.body(body.clone()),
      None => request,
    }
  }

  /// The current access token, or a new one when it ran out or the server refused `refused`.
  /// `None` when a refused token is still good, so that another one would be refused too.
  async fn access_token(&self, refused: Option<&str>) -> Result<Option<String>> {
    // In its own task: once the provider has replaced the refresh token, losing its answer (because
    // the caller was cancelled) would end the session.
    let (inner, refused) = (self.inner.clone(), refused.map(str::to_string));
    tokio::spawn(async move { inner.access_token(refused.as_deref()).await }).await.map_err(|_| PodError::Offline)?
  }
}

impl Inner {
  fn secrets(&self, refresh_token: Option<String>) -> Secrets {
    Secrets { refresh_token, key: self.key.to_text(), client_secret: self.client_secret.clone() }
  }

  fn grant<'a>(&'a self, endpoint: &'a Url) -> Grant<'a> {
    Grant { http: &self.http, key: &self.key, endpoint, client_id: &self.account.client_id, client_auth: self.account.client_auth, client_secret: self.client_secret.as_deref() }
  }

  async fn access_token(&self, refused: Option<&str>) -> Result<Option<String>> {
    let mut tokens = self.tokens.lock().await;
    if tokens.ended {
      return Err(PodError::SignedOut);
    }
    if let Some(access) = &tokens.access
      && tokens.expires.saturating_duration_since(Instant::now()) > RENEW_EARLY
    {
      if refused != Some(access.as_str()) {
        return Ok(Some(access.clone()));
      }
      if tokens.refresh.is_none() || tokens.renewed.is_some_and(|at| at.elapsed() < RENEWAL_REST) {
        return Ok(None);
      }
    }
    let Some(refresh) = tokens.refresh.clone() else {
      tokens.ended = true;
      return Err(PodError::SignedOut);
    };
    let endpoint = safe_url(&self.account.token_endpoint)?;
    match self.grant(&endpoint).request(&[("grant_type", "refresh_token"), ("refresh_token", &refresh)]).await? {
      Ok(answer) => {
        tokens.expires = answer.expires();
        tokens.renewed = refused.map(|_| Instant::now());
        tokens.access = Some(answer.access_token.clone());
        if let Some(next) = answer.refresh_token
          && next != refresh
        {
          tokens.refresh = Some(next.clone());
          (self.keep)(&self.secrets(Some(next)));
        }
        Ok(Some(answer.access_token))
      },
      Err(Refused) => {
        tokens.ended = true;
        tokens.access = None;
        Err(PodError::SignedOut)
      },
    }
  }
}

#[derive(Deserialize)]
struct TokenAnswer {
  access_token: String,
  #[serde(default)]
  refresh_token: Option<String>,
  #[serde(default)]
  id_token: Option<String>,
  #[serde(default)]
  expires_in: Value,
}

impl TokenAnswer {
  fn expires(&self) -> Instant {
    // Some providers send the number as text.
    let seconds = self.expires_in.as_f64().or_else(|| self.expires_in.as_str()?.parse().ok()).filter(|seconds| *seconds >= 0.0);
    Instant::now() + Duration::from_secs(seconds.map_or(300, |seconds| seconds as u64).min(24 * 60 * 60))
  }
}

/// The answers that mean the provider won't renew or grant this sign-in, whenever it is asked.
const REFUSALS: [&str; 7] = ["invalid_request", "invalid_client", "invalid_grant", "unauthorized_client", "unsupported_grant_type", "invalid_scope", "access_denied"];

/// The provider said no, as opposed to not answering.
#[derive(Debug)]
struct Refused;

struct Grant<'a> {
  http: &'a reqwest::Client,
  key: &'a DpopKey,
  endpoint: &'a Url,
  client_id: &'a str,
  client_auth: ClientAuth,
  client_secret: Option<&'a str>,
}

impl Grant<'_> {
  async fn request(&self, form: &[(&str, &str)]) -> Result<std::result::Result<TokenAnswer, Refused>> {
    match self.send(form).await? {
      // A page that isn't a token answer comes from something in between, not from the provider.
      Ok(reply) => serde_json::from_slice(&reply.body).map(Ok).map_err(|_| PodError::Offline),
      Err(refused) => Ok(Err(refused)),
    }
  }

  async fn send(&self, form: &[(&str, &str)]) -> Result<std::result::Result<Reply, Refused>> {
    let encode = |text: &str| url::form_urlencoded::byte_serialize(text.as_bytes()).collect::<String>();
    let secret = self.client_secret.filter(|_| self.client_auth == ClientAuth::Post).map(|secret| ("client_secret", secret));
    let fields = form.iter().copied().chain([("client_id", self.client_id)]).chain(secret);
    let body = fields.map(|(name, value)| format!("{name}={}", encode(value))).collect::<Vec<_>>().join("&");
    let mut nonce: Option<String> = None;
    for _ in 0..2 {
      let mut request = self.http.post(self.endpoint.clone()).header(CONTENT_TYPE, "application/x-www-form-urlencoded").header("DPoP", self.key.proof("POST", self.endpoint, None, nonce.as_deref())).body(body.clone());
      if let (ClientAuth::Basic, Some(secret)) = (self.client_auth, self.client_secret) {
        request = request.header(AUTHORIZATION, secret_header(&format!("Basic {}", STANDARD.encode(format!("{}:{}", encode(self.client_id), encode(secret)))))?);
      }
      let reply = http::send(request, body.len(), MAX_TOKEN_ANSWER).await?;
      if reply.status.is_success() {
        return Ok(Ok(reply));
      }
      let error = serde_json::from_slice::<Value>(&reply.body).ok().and_then(|value| value.get("error")?.as_str().map(str::to_string));
      let offered = reply.headers.get(NONCE_HEADER).and_then(|value| value.to_str().ok()).map(str::to_string);
      match error.as_deref() {
        Some("use_dpop_nonce") if nonce.is_none() && offered.is_some() => nonce = offered,
        // Only a refusal of this sign-in ends it; a rate limit or a proxy's error page doesn't.
        Some(error) if reply.status.is_client_error() && REFUSALS.contains(&error) => {
          log::info!("The pod provider refused a token request: {error}");
          return Ok(Err(Refused));
        },
        _ => return Err(PodError::Offline),
      }
    }
    Err(PodError::Offline)
  }
}

struct Provider {
  issuer: String,
  authorization_endpoint: Url,
  token_endpoint: Url,
  registration_endpoint: Url,
  revocation_endpoint: Option<Url>,
}

struct Client {
  id: String,
  secret: Option<String>,
  auth: ClientAuth,
}

/// Turns what the person typed into the provider that signs them in.
async fn find_provider(http: &reqwest::Client, address: &str) -> Result<Provider> {
  let url = typed_url(address).ok_or(PodError::NotSolid)?;
  let looks_like_a_person = url.fragment().is_some() || url.path() != "/";
  let mut offline = false;
  let mut attempt = |result: Result<Provider>| match result {
    Ok(provider) => Some(provider),
    Err(error) => {
      offline |= error == PodError::Offline;
      None
    },
  };
  if looks_like_a_person {
    for person in people_at(&url) {
      if let Some(found) = attempt(provider_of(http, &person).await) {
        return Ok(found);
      }
    }
  }
  if let Some(found) = attempt(discover(http, &url).await) {
    return Ok(found);
  }
  if !looks_like_a_person {
    for person in people_at(&url) {
      if let Some(found) = attempt(provider_of(http, &person).await) {
        return Ok(found);
      }
    }
  }
  Err(if offline { PodError::Offline } else { PodError::NotSolid })
}

/// Accepts an address with or without its scheme.
fn typed_url(address: &str) -> Option<Url> {
  let address = address.trim();
  let url = if address.contains("://") {
    Url::parse(address).ok()?
  } else {
    let secure = Url::parse(&format!("https://{address}")).ok()?;
    let plain = Url::parse(&format!("http://{address}")).ok()?;
    // Plain HTTP is safe only for this computer, which is also where it is usual.
    if http::is_safe(&plain) { plain } else { secure }
  };
  (address.len() <= 2048 && http::is_safe(&url)).then_some(url)
}

/// The profile documents an address can stand for: itself, or the usual place under a pod.
fn people_at(url: &Url) -> Vec<Url> {
  let mut people = Vec::new();
  if url.path() != "/" || url.fragment().is_some() {
    people.push(url.clone());
  }
  if url.fragment().is_none() {
    let mut pod = url.clone();
    if !pod.path().ends_with('/') {
      pod.set_path(&format!("{}/", url.path()));
    }
    people.extend(pod.join("profile/card#me"));
  }
  people
}

async fn provider_of(http: &reqwest::Client, person: &Url) -> Result<Provider> {
  let mut failure = PodError::NotSolid;
  for issuer in issuers(http, person).await? {
    match discover(http, &issuer).await {
      Ok(provider) => return Ok(provider),
      Err(error) => failure = error,
    }
  }
  Err(failure)
}

/// The providers a profile says may sign its owner in.
async fn issuers(http: &reqwest::Client, person: &Url) -> Result<Vec<Url>> {
  let mut document = person.clone();
  document.set_fragment(None);
  let reply = http::send(http.get(document.clone()).header("accept", "text/turtle"), 0, MAX_DOCUMENT).await?.ok()?;
  let graph = rdf::parse(&reply.body, &document)?;
  let subject = rdf::node(person.as_str())?.into();
  let mut found: Vec<Url> = rdf::links(&graph, &subject, &format!("{}oidcIssuer", rdf::SOLID)).iter().filter_map(|issuer| Url::parse(issuer).ok()).filter(http::is_safe).collect();
  found.sort();
  Ok(found)
}

async fn discover(http: &reqwest::Client, issuer: &Url) -> Result<Provider> {
  let mut at = issuer.clone();
  at.set_fragment(None);
  at.set_query(None);
  at.set_path(&format!("{}/.well-known/openid-configuration", issuer.path().trim_end_matches('/')));
  let reply = http::send(http.get(at).header("accept", "application/json"), 0, MAX_DOCUMENT).await?.ok()?;
  let metadata: Value = serde_json::from_slice(&reply.body).map_err(|_| PodError::NotSolid)?;
  let text = |name: &str| metadata.get(name).and_then(Value::as_str);
  let endpoint = |name: &str| text(name).and_then(|url| safe_url(url).ok());
  let named = text("issuer").filter(|named| same_issuer(named, issuer.as_str())).ok_or(PodError::NotSolid)?;
  Ok(Provider {
    issuer: named.to_string(),
    authorization_endpoint: endpoint("authorization_endpoint").ok_or(PodError::NotSolid)?,
    token_endpoint: endpoint("token_endpoint").ok_or(PodError::NotSolid)?,
    registration_endpoint: endpoint("registration_endpoint").ok_or(PodError::NotSolid)?,
    revocation_endpoint: endpoint("revocation_endpoint"),
  })
}

/// Introduces this installation to the provider.
async fn register(http: &reqwest::Client, provider: &Provider, name: &str, redirect: &str) -> Result<Client> {
  let body = serde_json::json!({
    "client_name": name,
    "application_type": "native",
    "redirect_uris": [redirect],
    "grant_types": ["authorization_code", "refresh_token"],
    "response_types": ["code"],
    "scope": SCOPE,
    "token_endpoint_auth_method": "none",
  })
  .to_string();
  let reply = http::send(http.post(provider.registration_endpoint.clone()).header(CONTENT_TYPE, "application/json").body(body.clone()), body.len(), MAX_DOCUMENT).await?;
  if !reply.status.is_success() {
    return Err(if http::failure(reply.status) == PodError::Offline { PodError::Offline } else { PodError::unexpected("the provider doesn't accept new apps") });
  }
  let answer: Value = serde_json::from_slice(&reply.body).map_err(|_| PodError::unexpected("a registration that can't be read"))?;
  let text = |name: &str| answer.get(name).and_then(Value::as_str).map(str::to_string);
  let secret = text("client_secret");
  let auth = match (secret.is_some(), text("token_endpoint_auth_method").as_deref()) {
    (false, _) | (true, Some("none")) => ClientAuth::None,
    (true, Some("client_secret_post")) => ClientAuth::Post,
    (true, _) => ClientAuth::Basic,
  };
  Ok(Client { id: text("client_id").ok_or_else(|| PodError::unexpected("a registration without an id"))?, secret, auth })
}

/// Reads who signed in. The token came straight from the provider over a private connection, so its
/// signature adds nothing (OpenID Connect Core 3.1.3.7); its claims still have to fit.
fn web_id_from(id_token: Option<&str>, issuer: &str, client_id: &str, nonce: &str) -> Result<Url> {
  let bad = || PodError::unexpected("an identity that can't be accepted");
  let payload = id_token.and_then(|token| token.split('.').nth(1)).and_then(|part| URL_SAFE_NO_PAD.decode(part).ok()).ok_or_else(bad)?;
  let claims: Value = serde_json::from_slice(&payload).map_err(|_| bad())?;
  let text = |name: &str| claims.get(name).and_then(Value::as_str);
  let for_us = match claims.get("aud") {
    Some(Value::String(audience)) => audience == client_id,
    Some(Value::Array(audiences)) => audiences.iter().any(|audience| audience.as_str() == Some(client_id)),
    _ => false,
  };
  let live = claims.get("exp").and_then(Value::as_i64).is_some_and(|expires| expires > chrono::Utc::now().timestamp() - 300);
  if !for_us || !live || text("nonce") != Some(nonce) || !text("iss").is_some_and(|named| same_issuer(named, issuer)) {
    return Err(bad());
  }
  text("webid").or(text("sub")).and_then(|web_id| safe_url(web_id).ok()).ok_or_else(bad)
}

/// A provider may only sign in people whose own profile names it.
async fn confirm_issuer(http: &reqwest::Client, web_id: &Url, issuer: &str) -> Result<()> {
  match issuers(http, web_id).await?.iter().any(|named| same_issuer(named.as_str(), issuer)) {
    true => Ok(()),
    false => Err(PodError::unexpected("the profile doesn't name this provider")),
  }
}

fn same_issuer(a: &str, b: &str) -> bool {
  a.trim_end_matches('/') == b.trim_end_matches('/')
}

fn safe_url(text: &str) -> Result<Url> {
  Url::parse(text).ok().filter(http::is_safe).ok_or_else(|| PodError::unexpected("an address that isn't secure"))
}

/// A header value that debug output shows as "Sensitive".
fn secret_header(text: &str) -> Result<HeaderValue> {
  let mut value = HeaderValue::from_str(text).map_err(|_| PodError::unexpected("a token that can't be sent"))?;
  value.set_sensitive(true);
  Ok(value)
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
  mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

#[cfg(test)]
#[path = "auth_tests.rs"]
mod tests;
