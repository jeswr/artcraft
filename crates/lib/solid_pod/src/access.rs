//! Who else can see a folder in the pod.
//!
//! The library holds a person's private work, so nothing is copied to a folder that others can
//! read. This only ever reads access rules; it never writes them. The rules here are Web Access
//! Control's; `acp` has the other kind.

use oxrdf::{Graph, NamedOrBlankNode, TermRef};
use reqwest::header::HeaderMap;
use url::Url;

use crate::auth::Session;
use crate::{PodError, Result, acp, http, links, rdf};

/// What the pod's access rules say about a folder and what is put in it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Visibility {
  /// Only the signed-in person.
  Private,
  /// Somebody else too.
  Shared,
  /// The pod's own policies only grant access to the owner and both read checks were
  /// refused, but an ancestor of the pod did not disclose its policies.
  ServerRulesHidden,
  /// The rules couldn't be read or understood, so it may be shared.
  Unknown,
}

impl Session {
  /// Who can see what is put in `folder`. Only unreachable servers are errors.
  pub(crate) async fn visibility(&self, folder: &Url) -> Result<Visibility> {
    let mut at = folder.clone();
    let mut enforced = false;
    for _ in 0..32 {
      let head = self.head(&at).await?;
      if !head.status.is_success() {
        return unreadable(http::failure(head.status));
      }
      if at == *folder {
        match public_modes(&head.headers) {
          Some(true) => return Ok(Visibility::Shared),
          // Proof that the server enforces the rules read below.
          Some(false) => enforced = true,
          None => {},
        }
      }
      let Some(rules) = links::targets(&head.headers, &at, "acl").into_iter().next() else {
        return Ok(Visibility::Unknown);
      };
      if acp::is_rules(&rules) {
        return if at == *folder { self.acp_visibility(folder).await } else { Ok(Visibility::Unknown) };
      }
      match self.read_graph(&rules).await {
        Ok((graph, _)) => {
          return Ok(match judge(&graph, &at, at == *folder, self.web_id()) {
            Visibility::Private if !enforced => Visibility::Unknown,
            verdict => verdict,
          });
        },
        // No rules of its own: the folder above decides.
        Err(PodError::NotFound) => {},
        Err(error) => return unreadable(error),
      }
      let Ok(parent) = at.join("..") else {
        return Ok(Visibility::Unknown);
      };
      if parent == at {
        return Ok(Visibility::Unknown);
      }
      at = parent;
    }
    Ok(Visibility::Unknown)
  }
}

pub(crate) fn unreadable(error: PodError) -> Result<Visibility> {
  match error {
    PodError::Offline | PodError::SignedOut => Err(error),
    _ => Ok(Visibility::Unknown),
  }
}

/// Whether `WAC-Allow` gives the public anything. `None` without a usable header.
fn public_modes(headers: &HeaderMap) -> Option<bool> {
  let value = headers.get("wac-allow")?.to_str().ok()?;
  let public = value.split(',').find_map(|group| {
    let (name, modes) = group.split_once('=')?;
    name.trim().eq_ignore_ascii_case("public").then(|| !modes.trim().trim_matches('"').trim().is_empty())
  });
  Some(public.unwrap_or(false))
}

/// Judges one access document. `own` when it belongs to the folder itself rather than one above it,
/// whose rules only count when they are marked as inherited.
fn judge(graph: &Graph, folder: &Url, own: bool, web_id: &str) -> Visibility {
  let acl = |name: &str| format!("{}{name}", rdf::ACL);
  let rules = rdf::subjects_of_type(graph, &acl("Authorization"));
  // A rule the server might honour but this code can't place is not evidence of privacy.
  if graph.iter().any(|triple| triple.predicate.as_str().starts_with(rdf::ACL) && !rules.iter().any(|rule| rule.as_ref() == triple.subject)) {
    return Visibility::Unknown;
  }
  let (mut applied, mut unsure) = (false, false);
  for rule in &rules {
    let names = |predicate: &str| rdf::links(graph, rule, &acl(predicate)).iter().any(|target| target == folder.as_str());
    let applies = names("default") || names("defaultForNew") || (own && names("accessTo"));
    let targeted = applies || names("accessTo");
    let owner_only = is_owner_only(graph, rule, web_id);
    match (applies, owner_only) {
      (true, true) => applied = true,
      (true, false) => return Visibility::Shared,
      // Whoever controls these rules can let themselves in later.
      (false, false) if targeted && gives_control(graph, rule) => return Visibility::Shared,
      // The rule says something about somebody else that this code doesn't know.
      (false, false) if has_unknown_terms(graph, rule) => unsure = true,
      // Somebody is allowed something at an address spelled in a way this code doesn't match.
      (false, false) if !targeted => unsure = true,
      _ => {},
    }
  }
  if applied && !unsure { Visibility::Private } else { Visibility::Unknown }
}

fn is_owner_only(graph: &Graph, rule: &NamedOrBlankNode, web_id: &str) -> bool {
  let who = |name: &str| rdf::objects(graph, rule, &format!("{}{name}", rdf::ACL)).map(|term| term.into_owned()).collect::<Vec<_>>();
  // Some servers add the owner's recovery e-mail address, which nobody can sign in as.
  let agents: Vec<_> = who("agent").into_iter().filter(|agent| !matches!(agent.as_ref(), TermRef::NamedNode(agent) if agent.as_str().starts_with("mailto:"))).collect();
  let mine = agents.iter().all(|agent| matches!(agent.as_ref(), TermRef::NamedNode(agent) if agent.as_str() == web_id));
  mine && !agents.is_empty() && who("agentClass").is_empty() && who("agentGroup").is_empty()
}

fn gives_control(graph: &Graph, rule: &NamedOrBlankNode) -> bool {
  let control = format!("{}Control", rdf::ACL);
  rdf::objects(graph, rule, &format!("{}mode", rdf::ACL)).any(|mode| matches!(mode, TermRef::NamedNode(mode) if mode.as_str() == control))
}

fn has_unknown_terms(graph: &Graph, rule: &NamedOrBlankNode) -> bool {
  const KNOWN: [&str; 8] = ["agent", "agentClass", "agentGroup", "accessTo", "default", "defaultForNew", "mode", "origin"];
  graph.triples_for_subject(rule).filter_map(|triple| triple.predicate.as_str().strip_prefix(rdf::ACL)).any(|term| !KNOWN.contains(&term))
}

#[cfg(test)]
mod tests {
  use super::*;

  const ME: &str = "https://pod.example/alice/profile/card#me";

  fn verdict(rules: &str, own: bool) -> Visibility {
    let folder = Url::parse("https://pod.example/alice/creative-assets/").unwrap();
    let turtle = format!("@prefix acl: <{}>. @prefix foaf: <http://xmlns.com/foaf/0.1/>. {rules}", rdf::ACL);
    judge(&rdf::parse(turtle.as_bytes(), &folder.join(".acl").unwrap()).unwrap(), &folder, own, ME)
  }

  const OWNER: &str = "<#o> a acl:Authorization; acl:agent </alice/profile/card#me>; acl:accessTo <./>; acl:default <./>; acl:mode acl:Read, acl:Write.";

  #[test]
  fn only_the_owner_is_private() {
    assert_eq!(verdict(OWNER, true), Visibility::Private);
    assert_eq!(verdict(OWNER, false), Visibility::Private);
  }

  #[test]
  fn anybody_else_is_shared() {
    for who in ["acl:agentClass foaf:Agent", "acl:agentClass acl:AuthenticatedAgent", "acl:agent </bob#me>", "acl:agentGroup </team#us>", "acl:agent </alice/profile/card#me>, </bob#me>"] {
      assert_eq!(verdict(&format!("{OWNER} <#x> a acl:Authorization; {who}; acl:default <./>; acl:mode acl:Read."), true), Visibility::Shared, "{who}");
    }
  }

  #[test]
  fn the_owners_recovery_address_is_nobody_else() {
    let rule = |who: &str| format!("<#o> a acl:Authorization; acl:agent {who}; acl:accessTo <./>; acl:default <./>; acl:mode acl:Read, acl:Write.");
    assert_eq!(verdict(&rule("</alice/profile/card#me>, <mailto:alice@example.org>"), false), Visibility::Private);
    assert_ne!(verdict(&rule("<mailto:alice@example.org>"), false), Visibility::Private);
  }

  #[test]
  fn older_and_unknown_kinds_of_rule_count() {
    let with = |rule: &str| verdict(&format!("{OWNER} <#x> a acl:Authorization; acl:agent </bob#me>; acl:accessTo <./>; {rule}; acl:mode acl:Read."), false);
    assert_eq!(with("acl:defaultForNew <./>"), Visibility::Shared);
    assert_eq!(with("acl:somethingNew <./>"), Visibility::Unknown);
  }

  #[test]
  fn a_listing_shared_from_the_folder_above_is_not_inherited() {
    let public_listing = format!("{OWNER} <#p> a acl:Authorization; acl:agentClass foaf:Agent; acl:accessTo <./>; acl:mode acl:Read.");
    assert_eq!(verdict(&public_listing, false), Visibility::Private);
    assert_eq!(verdict(&public_listing, true), Visibility::Shared);
  }

  #[test]
  fn rules_that_cannot_be_placed_are_unknown() {
    assert_eq!(verdict("", true), Visibility::Unknown);
    assert_eq!(verdict(&format!("{OWNER} <#x> acl:agentClass foaf:Agent; acl:default <./>."), true), Visibility::Unknown);
    assert_eq!(verdict(&format!("{OWNER} <#x> a acl:Authorization; acl:agentClass foaf:Agent; acl:default <https://POD.example/alice/creative%2Dassets/>; acl:mode acl:Read."), true), Visibility::Unknown);
    assert_eq!(verdict("<#o> a acl:Authorization; acl:agent </alice/profile/card#me>; acl:accessTo <./>; acl:mode acl:Read.", false), Visibility::Unknown, "nothing inherited");
  }

  #[test]
  fn the_allow_header_is_read() {
    let header = |value: &str| public_modes(&HeaderMap::from_iter([("wac-allow".parse().unwrap(), value.parse().unwrap())]));
    assert_eq!(header(r#"user="append control read write",public="read""#), Some(true));
    assert_eq!(header(r#"user="read", public="""#), Some(false));
    assert_eq!(header(r#"user="read""#), Some(false));
    assert_eq!(public_modes(&HeaderMap::new()), None);
  }

  /// Whoever controls the folder whose rules are inherited can change them at any time.
  #[test]
  fn someone_else_who_controls_the_inherited_rules_makes_it_shared() {
    let rule = |who: &str, mode: &str| format!("{OWNER} <#x> a acl:Authorization; {who}; acl:accessTo <./>; acl:mode {mode}.");
    let bob = "acl:agent <https://pod.example/bob/profile/card#me>";
    for who in [bob, "acl:agentClass foaf:Agent"] {
      assert_eq!(verdict(&rule(who, "acl:Read, acl:Control"), false), Visibility::Shared, "{who}");
      assert_eq!(verdict(&rule(who, "acl:Read"), false), Visibility::Private, "{who} sees only the listing above");
    }
    assert_eq!(verdict(&rule("acl:agent </alice/profile/card#me>", "acl:Control"), false), Visibility::Private);
  }
}
