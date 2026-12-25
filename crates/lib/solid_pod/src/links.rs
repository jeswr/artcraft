//! `Link` response headers (RFC 8288), as far as Solid servers use them.

use reqwest::header::{HeaderMap, LINK};
use url::Url;

/// The absolute targets of every `Link` with this relation.
pub(crate) fn targets(headers: &HeaderMap, base: &Url, relation: &str) -> Vec<Url> {
  let mut found = Vec::new();
  for value in headers.get_all(LINK) {
    let Ok(value) = value.to_str() else {
      continue;
    };
    for link in split(value, ',') {
      let Some((target, parameters)) = link.trim().strip_prefix('<').and_then(|link| link.split_once('>')) else {
        continue;
      };
      let matches = split(parameters, ';').iter().any(|parameter| parameter.split_once('=').is_some_and(|(name, value)| name.trim().eq_ignore_ascii_case("rel") && value.trim().trim_matches('"').split_ascii_whitespace().any(|rel| rel.eq_ignore_ascii_case(relation))));
      if matches && let Ok(target) = base.join(target) {
        found.push(target);
      }
    }
  }
  found
}

/// Splits on `separator` outside `<…>` and `"…"`.
fn split(text: &str, separator: char) -> Vec<&str> {
  let (mut parts, mut start, mut quoted, mut bracketed) = (Vec::new(), 0, false, false);
  for (at, c) in text.char_indices() {
    match c {
      '"' if !bracketed => quoted = !quoted,
      '<' if !quoted => bracketed = true,
      '>' if !quoted => bracketed = false,
      c if c == separator && !quoted && !bracketed => {
        parts.push(text.get(start..at).unwrap_or_default());
        start = at + c.len_utf8();
      },
      _ => {},
    }
  }
  parts.push(text.get(start..).unwrap_or_default());
  parts
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn reads_the_links_a_solid_server_sends() {
    let mut headers = HeaderMap::new();
    headers.append(LINK, r#"<http://www.w3.org/ns/pim/space#Storage>; rel="type", <http://www.w3.org/ns/ldp#Resource>; rel="type""#.parse().unwrap());
    headers.append(LINK, r#"<./.acl>; rel="acl"; title="a, b; rel=type""#.parse().unwrap());
    let base = Url::parse("https://pod.example/alice/").unwrap();
    let text = |relation| targets(&headers, &base, relation).iter().map(Url::to_string).collect::<Vec<_>>();
    assert_eq!(text("type"), ["http://www.w3.org/ns/pim/space#Storage", "http://www.w3.org/ns/ldp#Resource"]);
    assert_eq!(text("acl"), ["https://pod.example/alice/.acl"]);
    assert!(text("describedby").is_empty());
  }
}
