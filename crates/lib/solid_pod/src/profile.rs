//! The person's public profile: who may sign them in, and where their storage is.

use oxrdf::NamedNode;
use reqwest::header::HeaderMap;
use url::Url;

use crate::auth::Session;
use crate::{PodError, Result, http, links, rdf};

#[derive(Clone, Debug, Default)]
pub(crate) struct Profile {
  pub name: Option<String>,
  pub storages: Vec<Url>,
  pub private_indexes: Vec<Url>,
  pub public_indexes: Vec<Url>,
  pub preferences: Vec<Url>,
}

/// Reads what a profile document says about `web_id`.
pub(crate) fn read(graph: &oxrdf::Graph, web_id: &NamedNode) -> Profile {
  let subject = web_id.clone().into();
  let addresses = |predicate: String| rdf::links(graph, &subject, &predicate).iter().filter_map(|link| Url::parse(link).ok()).filter(http::is_safe).collect::<Vec<_>>();
  let mut storages = addresses(format!("{}storage", rdf::PIM));
  // Storages are containers; one written without its final slash is not one this crate can use.
  storages.retain(|url| url.path().ends_with('/') && url.query().is_none());
  storages.sort();
  let name = ["http://xmlns.com/foaf/0.1/name", "http://www.w3.org/2006/vcard/ns#fn", "https://schema.org/name"].iter().find_map(|predicate| rdf::one_text(graph, &subject, predicate));
  Profile { name: name.map(|name| name.trim().to_string()).filter(|name| !name.is_empty()), storages, private_indexes: addresses(format!("{}privateTypeIndex", rdf::SOLID)), public_indexes: addresses(format!("{}publicTypeIndex", rdf::SOLID)), preferences: addresses(format!("{}preferencesFile", rdf::PIM)) }
}

impl Session {
  /// The signed-in person's profile. A storage the profile doesn't name is found by walking up
  /// from the profile to the container that says it is one.
  pub(crate) async fn profile(&self) -> Result<Profile> {
    let web_id = rdf::node(self.web_id())?;
    let document = self.web_id_document()?;
    let (graph, _) = self.read_graph(&document).await?;
    let mut profile = read(&graph, &web_id);
    if profile.storages.is_empty() {
      profile.storages.push(self.storage_above(&document).await?);
    }
    Ok(profile)
  }

  async fn storage_above(&self, document: &Url) -> Result<Url> {
    let mut at = document.clone();
    for _ in 0..32 {
      let parent = at.join(if at.path().ends_with('/') { ".." } else { "." }).map_err(|_| PodError::NoStorage)?;
      if parent == at {
        break;
      }
      let reply = self.head(&parent).await?;
      if reply.status.is_success() && is_storage(&reply.headers, &parent) {
        return Ok(parent);
      }
      if reply.status.is_server_error() {
        return Err(http::failure(reply.status));
      }
      at = parent;
    }
    Err(PodError::NoStorage)
  }
}

fn is_storage(headers: &HeaderMap, url: &Url) -> bool {
  links::targets(headers, url, "type").iter().any(|link| link.as_str() == format!("{}Storage", rdf::PIM))
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn a_profile_names_its_storage_and_ignores_unsafe_ones() {
    let turtle = br#"@prefix pim: <http://www.w3.org/ns/pim/space#>. @prefix solid: <http://www.w3.org/ns/solid/terms#>. @prefix foaf: <http://xmlns.com/foaf/0.1/>.
      <#me> foaf:name " Alice "; pim:storage </alice/>, <http://plain.example/>, </no-slash>; solid:privateTypeIndex </alice/settings/private.ttl>.
      <#other> pim:storage </other/>."#;
    let base = Url::parse("https://pod.example/alice/profile/card").unwrap();
    let graph = rdf::parse(turtle, &base).unwrap();
    let profile = read(&graph, &rdf::node("https://pod.example/alice/profile/card#me").unwrap());
    assert_eq!(profile.name.as_deref(), Some("Alice"));
    assert_eq!(profile.storages, [Url::parse("https://pod.example/alice/").unwrap()]);
    assert_eq!(profile.private_indexes.len(), 1);
    assert!(profile.public_indexes.is_empty());
  }
}
