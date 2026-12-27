//! Requests to a pod: signed, size-limited, and never redirected.

use std::time::Duration;

use bytes::Bytes;
use reqwest::header::{ACCEPT, CONTENT_TYPE, HeaderMap, HeaderName, HeaderValue, IF_MATCH, IF_NONE_MATCH};
use reqwest::{Method, StatusCode};
use url::Url;

use crate::auth::Session;
use crate::{PodError, Result, rdf};

/// The largest document (not file) this crate reads.
pub(crate) const MAX_DOCUMENT: usize = 8 * 1024 * 1024;
/// How long a server may stay silent.
const PATIENCE: Duration = Duration::from_secs(30);
/// Transfers slower than this are given up on.
const SLOWEST_BYTES_PER_SECOND: u64 = 32 * 1024;

pub(crate) fn client(user_agent: &str) -> Result<reqwest::Client> {
  // Redirects are refused because a token must never follow one to another server.
  reqwest::Client::builder().user_agent(user_agent).redirect(reqwest::redirect::Policy::none()).connect_timeout(Duration::from_secs(15)).build().map_err(PodError::from)
}

/// Pods and providers are reached over HTTPS; plain HTTP is only for servers on this computer.
pub(crate) fn is_safe(url: &Url) -> bool {
  let local = match url.host() {
    Some(url::Host::Domain(host)) => host == "localhost" || host.ends_with(".localhost"),
    Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
    Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
    None => return false,
  };
  let no_password = url.username().is_empty() && url.password().is_none();
  no_password && (url.scheme() == "https" || (url.scheme() == "http" && local))
}

pub(crate) struct Reply {
  pub status: StatusCode,
  pub headers: HeaderMap,
  pub body: Vec<u8>,
}

impl Reply {
  /// The reply, or what its status means.
  pub fn ok(self) -> Result<Reply> {
    if self.status.is_success() { Ok(self) } else { Err(failure(self.status)) }
  }

  pub fn header(&self, name: HeaderName) -> Option<&str> {
    self.headers.get(name).and_then(|value| value.to_str().ok())
  }
}

pub(crate) fn failure(status: StatusCode) -> PodError {
  match status.as_u16() {
    401 => PodError::SignedOut,
    403 => PodError::Forbidden,
    404 | 410 => PodError::NotFound,
    409 | 412 => PodError::Conflict,
    413 => PodError::TooLarge,
    507 => PodError::Full,
    408 | 425 | 429 | 500 | 502..=504 | 520..=530 => PodError::Offline,
    other => PodError::unexpected(format!("status {other}")),
  }
}

/// Whether a write answered like this may have gone through all the same.
pub(crate) fn may_have_happened(status: StatusCode) -> bool {
  failure(status) == PodError::Offline && !matches!(status.as_u16(), 425 | 429 | 503)
}

/// Sends a request and reads at most `limit` bytes of the answer.
pub(crate) async fn send(request: reqwest::RequestBuilder, sent: usize, limit: usize) -> Result<Reply> {
  exchange(request, sent, limit, false).await
}

/// Like [`send`], but with `status_only` the answer counts as soon as its status is known: a write
/// that went through did so even when the connection drops right after.
pub(crate) async fn exchange(request: reqwest::RequestBuilder, sent: usize, limit: usize, status_only: bool) -> Result<Reply> {
  let at_most = |bytes: usize| PATIENCE + Duration::from_secs(bytes as u64 / SLOWEST_BYTES_PER_SECOND);
  let silent = |_| PodError::Offline;
  let mut response = tokio::time::timeout(at_most(sent), request.timeout(at_most(sent.saturating_add(limit))).send()).await.map_err(silent)??;
  let (status, headers) = (response.status(), response.headers().clone());
  let mut body = Vec::new();
  if status_only {
    return Ok(Reply { status, headers, body });
  }
  if response.content_length().is_some_and(|length| length > limit as u64) {
    return Err(PodError::TooLarge);
  }
  while let Some(chunk) = tokio::time::timeout(PATIENCE, response.chunk()).await.map_err(silent)?? {
    if body.len() + chunk.len() > limit {
      return Err(PodError::TooLarge);
    }
    body.extend_from_slice(&chunk);
  }
  Ok(Reply { status, headers, body })
}

/// One request, before it is signed.
pub(crate) struct Ask<'a> {
  pub method: Method,
  pub url: &'a Url,
  pub headers: Vec<(HeaderName, HeaderValue)>,
  pub body: Option<Bytes>,
  /// Zero requests only the status and headers from an authenticated GET.
  pub limit: usize,
}

impl Session {
  /// What a `HEAD` says, whatever its status.
  pub(crate) async fn head(&self, url: &Url) -> Result<Reply> {
    self.ask(Ask { method: Method::HEAD, url, headers: vec![(ACCEPT, HeaderValue::from_static("*/*"))], body: None, limit: 0 }).await
  }

  /// The same for somebody who isn't signed in.
  pub(crate) async fn head_unsigned(&self, url: &Url) -> Result<Reply> {
    self.ask_unsigned(Ask { method: Method::HEAD, url, headers: vec![(ACCEPT, HeaderValue::from_static("*/*"))], body: None, limit: 0 }).await
  }

  /// Whether there is something at `url`.
  pub(crate) async fn exists(&self, url: &Url) -> Result<bool> {
    let reply = self.head(url).await?;
    match reply.status {
      status if status.is_success() => Ok(true),
      StatusCode::NOT_FOUND | StatusCode::GONE => Ok(false),
      status => Err(failure(status)),
    }
  }

  /// Look for a match in a month we couldn't list. Some pods still serve GET when HEAD
  /// fails. Only the status is needed, even for a large original. A negative answer here
  /// must never authorize a write or cancel evidence from a receipt.
  pub(crate) async fn found_in_search(&self, url: &Url) -> Result<bool> {
    match self.exists(url).await {
      Ok(found) => return Ok(found),
      Err(err @ (PodError::SignedOut | PodError::Full)) => return Err(err),
      Err(_) => {},
    }
    match self.read_file(url, 0).await {
      Ok(_) => Ok(true),
      Err(err @ (PodError::SignedOut | PodError::Full)) => Err(err),
      Err(_) => Ok(false),
    }
  }

  /// A Turtle document as a graph, with its response headers.
  pub(crate) async fn read_graph(&self, url: &Url) -> Result<(oxrdf::Graph, HeaderMap)> {
    let reply = self.ask(Ask { method: Method::GET, url, headers: vec![(ACCEPT, HeaderValue::from_static("text/turtle"))], body: None, limit: MAX_DOCUMENT }).await?.ok()?;
    if !reply.header(CONTENT_TYPE).is_some_and(|value| value.trim_start().to_ascii_lowercase().starts_with("text/turtle")) {
      return Err(PodError::unexpected("a document that isn't Turtle"));
    }
    let mut base = url.clone();
    base.set_fragment(None);
    Ok((rdf::parse(&reply.body, &base)?, reply.headers))
  }

  pub(crate) async fn read_bytes(&self, url: &Url, limit: usize) -> Result<Vec<u8>> {
    Ok(self.read_file(url, limit).await?.body)
  }

  pub(crate) async fn read_file(&self, url: &Url, limit: usize) -> Result<Reply> {
    self.ask(Ask { method: Method::GET, url, headers: vec![(ACCEPT, HeaderValue::from_static("*/*"))], body: None, limit }).await?.ok()
  }

  /// Creates something new. `Conflict` when anything is already there; nothing is ever replaced.
  pub(crate) async fn create(&self, url: &Url, content_type: &'static str, body: impl Into<Bytes>) -> Result<()> {
    let status = self.put_new(url, content_type, body.into()).await?;
    if status.is_success() { Ok(()) } else { Err(failure(status)) }
  }

  /// The same, for callers that need to know what the server said.
  pub(crate) async fn put_new(&self, url: &Url, content_type: &'static str, body: Bytes) -> Result<StatusCode> {
    let headers = vec![(CONTENT_TYPE, HeaderValue::from_static(content_type)), (IF_NONE_MATCH, HeaderValue::from_static("*"))];
    Ok(self.ask(Ask { method: Method::PUT, url, headers, body: Some(body), limit: MAX_DOCUMENT }).await?.status)
  }

  /// False only when the precondition failed. A 409 may be transient and needs a retry.
  pub(crate) async fn remove(&self, url: &Url, etag: HeaderValue) -> Result<bool> {
    let headers = vec![(IF_MATCH, etag)];
    let reply = self.ask(Ask { method: Method::DELETE, url, headers, body: None, limit: MAX_DOCUMENT }).await?;
    match reply.status {
      StatusCode::PRECONDITION_FAILED => Ok(false),
      status if status.is_success() => Ok(true),
      status => Err(failure(status)),
    }
  }

  /// Adds statements to a document and leaves everything else in it alone.
  pub(crate) async fn insert(&self, url: &Url, statements: &rdf::Triples) -> Result<()> {
    let body = format!("@prefix solid: <{}>.\n_:patch a solid:InsertDeletePatch; solid:inserts {{\n{}}}.\n", rdf::SOLID, statements.0.iter().map(|triple| format!("{triple} .\n")).collect::<String>());
    let headers = vec![(CONTENT_TYPE, HeaderValue::from_static("text/n3"))];
    self.ask(Ask { method: Method::PATCH, url, headers, body: Some(body.into()), limit: MAX_DOCUMENT }).await?.ok().map(|_| ())
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn only_this_computer_may_use_plain_http() {
    let safe = |url: &str| is_safe(&Url::parse(url).unwrap());
    assert!(safe("https://pod.example/"));
    assert!(safe("http://localhost:3000/"));
    assert!(safe("http://127.0.0.1:3000/"));
    assert!(safe("http://[::1]:3000/"));
    assert!(!safe("http://pod.example/"));
    assert!(!safe("http://localhost.example/"));
    assert!(!safe("https://user:pass@pod.example/"));
    assert!(!safe("ftp://pod.example/"));
  }
}
