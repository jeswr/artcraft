//! The one-shot web server the browser returns to after a sign-in (RFC 8252).

use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;
use tokio::task::JoinSet;
use url::Url;

use crate::{PodError, Result};

const PATH: &str = "/callback";
const MAX_REQUEST: usize = 16 * 1024;
const READ_TIMEOUT: Duration = Duration::from_secs(10);

/// What the browser brought back.
#[derive(Debug)]
pub(crate) struct Answer {
  pub code: String,
  pub issuer: Option<String>,
}

/// Listens on this computer only, on a port the system picks.
pub(crate) struct Loopback {
  listener: TcpListener,
  redirect: String,
}

impl Loopback {
  pub async fn bind() -> Result<Loopback> {
    let failed = |error: std::io::Error| PodError::unexpected(format!("this computer refused a local connection ({})", error.kind()));
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.map_err(failed)?;
    let port = listener.local_addr().map_err(failed)?.port();
    Ok(Loopback { listener, redirect: format!("http://127.0.0.1:{port}{PATH}") })
  }

  pub fn redirect_uri(&self) -> &str {
    &self.redirect
  }

  /// Waits for the answer to the sign-in that carries `state`. Anything else that connects (a
  /// favicon request, a stray tab, another program) is turned away and the wait goes on.
  pub async fn wait(self, state: &str, app: &str) -> Result<Answer> {
    let (found, mut answers) = mpsc::channel(1);
    // Dropped with this future, so cancelling the sign-in closes every connection.
    let mut connections = JoinSet::new();
    loop {
      tokio::select! {
        accepted = self.listener.accept() => {
          let Ok((stream, _)) = accepted else { tokio::time::sleep(Duration::from_millis(100)).await; continue };
          let (state, app, found) = (state.to_string(), app.to_string(), found.clone());
          connections.spawn(async move {
            if let Ok(Some(answer)) = tokio::time::timeout(READ_TIMEOUT, serve(stream, &state, &app)).await {
              let _ = found.send(answer).await;
            }
          });
        },
        Some(answer) = answers.recv() => return answer,
        Some(_) = connections.join_next() => {},
      }
    }
  }
}

async fn serve(mut stream: TcpStream, state: &str, app: &str) -> Option<Result<Answer>> {
  let mut request = Vec::new();
  let mut buffer = [0u8; 2048];
  while !request.windows(4).any(|end| end == b"\r\n\r\n") {
    let read = stream.read(&mut buffer).await.ok()?;
    if read == 0 || request.len() + read > MAX_REQUEST {
      return None;
    }
    request.extend_from_slice(buffer.get(..read)?);
  }
  let text = String::from_utf8_lossy(&request);
  let answer = text.lines().next().and_then(|line| understand(line, state));
  let (status, title, message) = match &answer {
    Some(Ok(_)) => ("200 OK", "Signed in", format!("You can close this tab and go back to {app}.")),
    Some(Err(PodError::Declined)) => ("200 OK", "Sign-in cancelled", format!("Nothing was connected. You can close this tab and go back to {app}.")),
    Some(Err(_)) => ("200 OK", "Sign-in failed", format!("You can close this tab and try again from {app}.")),
    None => ("404 Not Found", "Nothing here", format!("This address is only used while {app} signs in.")),
  };
  let _ = stream.write_all(page(status, title, &message).as_bytes()).await;
  let _ = stream.shutdown().await;
  answer
}

/// Reads the browser's request line. `None` when it isn't the answer being waited for.
fn understand(line: &str, state: &str) -> Option<Result<Answer>> {
  let mut words = line.split(' ');
  if words.next()? != "GET" {
    return None;
  }
  let url = Url::parse("http://127.0.0.1").ok()?.join(words.next()?).ok()?;
  if url.path() != PATH {
    return None;
  }
  let value = |name: &str| url.query_pairs().find(|(key, _)| key == name).map(|(_, value)| value.into_owned());
  if value("state")? != state {
    return None;
  }
  Some(match (value("error"), value("code")) {
    (Some(error), _) if error == "access_denied" => Err(PodError::Declined),
    (Some(_), _) => Err(PodError::unexpected("the provider refused the sign-in")),
    (None, Some(code)) => Ok(Answer { code, issuer: value("iss") }),
    (None, None) => return None,
  })
}

fn page(status: &str, title: &str, message: &str) -> String {
  let escape = |text: &str| text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;");
  let body = format!(
    "<!doctype html><html lang=\"en\"><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width\"><title>{title}</title>\
     <style>:root{{color-scheme:light dark}}body{{font:16px/1.5 system-ui,sans-serif;display:grid;place-content:center;min-height:90vh;margin:0 24px;text-align:center}}h1{{font-size:22px;margin:0 0 8px}}p{{margin:0}}</style>\
     <h1>{title}</h1><p>{message}</p></html>",
    title = escape(title),
    message = escape(message)
  );
  format!("HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nContent-Security-Policy: default-src 'none'; style-src 'unsafe-inline'\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n{body}", body.len())
}

#[cfg(test)]
mod tests {
  use super::*;

  async fn visit(address: &str, path: &str) -> String {
    let mut stream = TcpStream::connect(address).await.unwrap();
    stream.write_all(format!("GET {path} HTTP/1.1\r\nHost: x\r\n\r\n").as_bytes()).await.unwrap();
    let mut reply = String::new();
    stream.read_to_string(&mut reply).await.unwrap();
    reply
  }

  fn address(loopback: &Loopback) -> String {
    let url = Url::parse(loopback.redirect_uri()).unwrap();
    format!("127.0.0.1:{}", url.port().unwrap())
  }

  #[tokio::test]
  async fn strangers_are_turned_away_and_the_real_answer_still_arrives() {
    let loopback = Loopback::bind().await.unwrap();
    let address = address(&loopback);
    // A connection that never says anything must not hold up the others.
    let _silent = TcpStream::connect(&address).await.unwrap();
    let wait = tokio::spawn(async move { loopback.wait("right", "Test <App>").await });
    assert!(visit(&address, "/favicon.ico").await.starts_with("HTTP/1.1 404"));
    assert!(visit(&address, "/callback?code=stolen&state=wrong").await.starts_with("HTTP/1.1 404"));
    let reply = visit(&address, "/callback?code=c%201&state=right&iss=https%3A%2F%2Fidp.example%2F").await;
    assert!(reply.starts_with("HTTP/1.1 200") && reply.contains("Test &lt;App&gt;"), "{reply}");
    let answer = wait.await.unwrap().unwrap();
    assert_eq!((answer.code.as_str(), answer.issuer.as_deref()), ("c 1", Some("https://idp.example/")));
  }

  #[tokio::test]
  async fn a_cancelled_sign_in_says_so() {
    let loopback = Loopback::bind().await.unwrap();
    let address = address(&loopback);
    let wait = tokio::spawn(async move { loopback.wait("s", "App").await });
    visit(&address, "/callback?error=access_denied&state=s").await;
    assert_eq!(wait.await.unwrap().unwrap_err(), PodError::Declined);
  }
}
