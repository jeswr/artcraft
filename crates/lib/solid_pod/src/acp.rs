//! The other kind of access rules a pod can have: Access Control Policies.
//!
//! What a folder's own rules say adds to what the rules of every folder above it pass on, so all of
//! them are read, up to the root of the pod. The folders above the pod belong to whoever runs the
//! server, and their rules can't be read, so what they pass on is found out by asking for things that
//! aren't there: in the folder without signing in, and above the pod as the signed-in person. That
//! shows what is passed on to everybody and to everybody with an account, but not a rule for one
//! other person, such as the server's administrator.
//!
//! Only the way Community Solid Server writes these rules (`….acr`) is known here. Anything else
//! stays [`Visibility::Unknown`].

use oxrdf::{Graph, NamedOrBlankNode, TermRef};
use reqwest::StatusCode;
use url::Url;

use crate::access::{Visibility, unreadable};
use crate::auth::Session;
use crate::dpop::random_text;
use crate::rdf::{self, ACL};
use crate::{PodError, Result, http, links};

const ACP: &str = "http://www.w3.org/ns/solid/acp#";
/// The terms of the vocabulary that are understood here. Any other might let somebody in.
const KNOWN: [&str; 13] = ["resource", "accessControl", "memberAccessControl", "apply", "allow", "deny", "allOf", "anyOf", "noneOf", "agent", "client", "issuer", "vc"];
const STORAGE: &str = "http://www.w3.org/ns/pim/space#Storage";

/// Whether an address is that of such rules.
pub(crate) fn is_rules(rules: &Url) -> bool {
  rules.path().ends_with(".acr")
}

impl Session {
  /// [`Session::visibility`] for a pod with these rules.
  pub(crate) async fn acp_visibility(&self, folder: &Url) -> Result<Visibility> {
    let mut at = folder.clone();
    let mut granted = false;
    for _ in 0..32 {
      let head = self.head(&at).await?;
      if !head.status.is_success() {
        return unreadable(http::failure(head.status));
      }
      let Some(rules) = links::targets(&head.headers, &at, "acl").into_iter().next().filter(is_rules) else { return Ok(Visibility::Unknown) };
      match self.read_graph(&rules).await {
        Ok((graph, _)) => match judge(&graph, &at, at == *folder, self.web_id()) {
          Verdict::Owner => granted = true,
          Verdict::Nobody => {},
          Verdict::Others => return Ok(Visibility::Shared),
          Verdict::Unclear => return Ok(Visibility::Unknown),
        },
        // A folder without rules of its own only has those of the folders above.
        Err(PodError::NotFound) => {},
        Err(error) => return unreadable(error),
      }
      if links::targets(&head.headers, &at, "type").iter().any(|kind| kind.as_str() == STORAGE) {
        // The rules can be there without a server that acts on them, so its word counts too.
        return Ok(match self.is_closed(folder).await? {
          // What a pod's owner may see above it, others with an account may see in it.
          Some(true) if granted && self.is_kept_out(&at).await? => Visibility::Private,
          Some(false) => Visibility::Shared,
          _ => Visibility::Unknown,
        });
      }
      let Ok(parent) = at.join("..") else { return Ok(Visibility::Unknown) };
      if parent == at {
        return Ok(Visibility::Unknown);
      }
      at = parent;
    }
    Ok(Visibility::Unknown)
  }

  /// Whether somebody who isn't signed in is turned away from `folder`: the server only says that
  /// a file isn't there to those who may look. `None` when its answer doesn't tell.
  async fn is_closed(&self, folder: &Url) -> Result<Option<bool>> {
    told(self.head_unsigned(&nothing_in(folder)?).await?.status)
  }

  /// Whether the signed-in person is turned away above the pod at `root`, if anything is there.
  async fn is_kept_out(&self, root: &Url) -> Result<bool> {
    let Some(above) = above(root, &self.account().issuer) else { return Ok(true) };
    // Either the server the pod is on, or the one that issued the token.
    self.trust(&above);
    match self.head(&nothing_in(&above)?).await {
      Ok(reply) => Ok(told(reply.status)? == Some(true)),
      Err(PodError::Forbidden) => Ok(false),
      Err(err) => Err(err),
    }
  }
}

/// The folder whose rules reach the pod at `root`: the one above it, or for a pod with a host name
/// of its own that of the server it is part of.
fn above(root: &Url, issuer: &str) -> Option<Url> {
  let parent = root.join("..").ok().filter(|parent| parent != root);
  parent.or_else(|| {
    let server = Url::parse(issuer).ok()?.join("/").ok()?;
    let part_of = root.host_str()?.strip_suffix(server.host_str()?)?.ends_with('.');
    (part_of && root.scheme() == server.scheme() && root.port_or_known_default() == server.port_or_known_default()).then_some(server)
  })
}

fn nothing_in(folder: &Url) -> Result<Url> {
  folder.join(&random_text(16)).map_err(|_| PodError::unexpected("a name that can't be asked for"))
}

fn told(status: StatusCode) -> Result<Option<bool>> {
  match status {
    StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => Ok(Some(true)),
    StatusCode::NOT_FOUND | StatusCode::GONE => Ok(Some(false)),
    status if status.is_success() => Ok(Some(false)),
    status if http::failure(status) == PodError::Offline => Err(PodError::Offline),
    _ => Ok(None),
  }
}

/// What one rules document says about the folder that is asked about.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Verdict {
  Owner,
  /// Nothing in it reaches the folder.
  Nobody,
  Others,
  Unclear,
}

/// Judges the rules of `at`: the folder itself if `own`, or else one above it, of which only what
/// is passed on counts, and who may change that.
fn judge(graph: &Graph, at: &Url, own: bool, web_id: &str) -> Verdict {
  let acp = |name: &str| format!("{ACP}{name}");
  let known = |predicate: &str| predicate.strip_prefix(ACP).is_none_or(|name| KNOWN.contains(&name)) && !predicate.starts_with(ACL);
  if !graph.iter().all(|triple| known(triple.predicate.as_str())) {
    return Verdict::Unclear;
  }
  let nodes = |subject: &NamedOrBlankNode, predicate: &str| -> Option<Vec<NamedOrBlankNode>> {
    rdf::objects(graph, subject, &acp(predicate))
      .map(|term| match term {
        TermRef::NamedNode(node) => Some(node.into_owned().into()),
        TermRef::BlankNode(node) => Some(node.into_owned().into()),
        _ => None,
      })
      .collect()
  };
  let mut controls: Vec<NamedOrBlankNode> = Vec::new();
  let (mut verdict, mut placed) = (Verdict::Nobody, false);
  for triple in graph.iter() {
    let predicate = triple.predicate.as_str().strip_prefix(ACP).unwrap_or_default();
    if !matches!(predicate, "resource" | "accessControl" | "memberAccessControl") {
      continue;
    }
    let subject: NamedOrBlankNode = triple.subject.into_owned();
    // Rules for another address, or for none, may still be ones the server goes by.
    if rdf::links(graph, &subject, &acp("resource")) != [at.as_str()] {
      return Verdict::Unclear;
    }
    // The server also goes by an address written as text.
    if predicate == "resource" && !matches!(triple.object, TermRef::NamedNode(_)) {
      return Verdict::Unclear;
    }
    placed = true;
    if predicate != "resource" {
      let control: NamedOrBlankNode = match triple.object {
        TermRef::NamedNode(node) => node.into_owned().into(),
        TermRef::BlankNode(node) => node.into_owned().into(),
        _ => return Verdict::Unclear,
      };
      if own || predicate == "memberAccessControl" {
        controls.push(control);
      } else {
        // This doesn't reach the folder, but whoever controls these rules can change what does.
        let Some(policies) = nodes(&control, "apply") else { return Verdict::Unclear };
        for policy in policies.iter().filter(|policy| rdf::links(graph, policy, &acp("allow")).contains(&format!("{ACL}Control"))) {
          match who(graph, policy, web_id) {
            Verdict::Owner => {},
            other => return other,
          }
        }
      }
    }
  }
  if !placed {
    return Verdict::Unclear;
  }
  for control in controls {
    let Some(policies) = nodes(&control, "apply").filter(|policies| !policies.is_empty()) else { return Verdict::Unclear };
    for policy in policies {
      let allows = rdf::objects(graph, &policy, &acp("allow")).next().is_some();
      if !allows {
        if rdf::objects(graph, &policy, &acp("deny")).next().is_none() {
          // Written down somewhere else.
          return Verdict::Unclear;
        }
        continue;
      }
      match who(graph, &policy, web_id) {
        Verdict::Owner => verdict = Verdict::Owner,
        other => return other,
      }
    }
  }
  verdict
}

/// Whom a policy that allows something is for.
fn who(graph: &Graph, policy: &NamedOrBlankNode, web_id: &str) -> Verdict {
  let matchers = |predicate: &str| -> Vec<Verdict> {
    rdf::objects(graph, policy, &format!("{ACP}{predicate}"))
      .map(|matcher| match matcher {
        TermRef::NamedNode(node) => matches_whom(graph, &node.into_owned().into(), web_id),
        TermRef::BlankNode(node) => matches_whom(graph, &node.into_owned().into(), web_id),
        _ => Verdict::Unclear,
      })
      .collect()
  };
  let (all, any) = (matchers("allOf"), matchers("anyOf"));
  if all.contains(&Verdict::Owner) || (!any.is_empty() && any.iter().all(|matcher| *matcher == Verdict::Owner)) {
    return Verdict::Owner;
  }
  // Exceptions and refusals may take back what is allowed here.
  let taken_back = graph.iter().any(|triple| matches!(triple.predicate.as_str().strip_prefix(ACP), Some("deny" | "noneOf")));
  if !taken_back && all.iter().chain(&any).any(|matcher| *matcher == Verdict::Others) { Verdict::Others } else { Verdict::Unclear }
}

fn matches_whom(graph: &Graph, matcher: &NamedOrBlankNode, web_id: &str) -> Verdict {
  let agents = rdf::objects(graph, matcher, &format!("{ACP}agent")).map(|term| if let TermRef::NamedNode(agent) = term { Some(agent.as_str().to_string()) } else { None }).collect::<Option<Vec<_>>>();
  match agents.as_deref() {
    None | Some([]) => Verdict::Unclear,
    Some(agents) if agents.iter().all(|agent| agent == web_id) => Verdict::Owner,
    // These two stand for people the rules don't name.
    Some(agents) if agents.iter().all(|agent| agent == web_id || matches!(agent.strip_prefix(ACP), Some("CreatorAgent" | "OwnerAgent"))) => Verdict::Unclear,
    Some(_) => Verdict::Others,
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  const OWNER: &str = "[ a acp:AccessControl; acp:apply [ a acp:Policy; acp:allow acl:Read, acl:Write, acl:Control; acp:anyOf [ a acp:Matcher; acp:agent </alice/profile/card#me> ] ] ]";

  fn verdict(rules: &str, own: bool) -> Verdict {
    let at = Url::parse("https://pod.example/alice/").unwrap();
    let turtle = format!("@prefix acl: <{ACL}>. @prefix acp: <{ACP}>. {}", rules.replace("OWNER", OWNER));
    judge(&rdf::parse(turtle.as_bytes(), &at.join(".acr").unwrap()).unwrap(), &at, own, "https://pod.example/alice/profile/card#me")
  }

  #[test]
  fn the_folder_above_a_pod_is_found() {
    let found = |root: &str, issuer: &str| above(&Url::parse(root).unwrap(), issuer).map(String::from);
    assert_eq!(found("https://pod.example/alice/", "https://login.example/"), Some("https://pod.example/".into()));
    assert_eq!(found("https://alice.pod.example/", "https://pod.example/idp/"), Some("https://pod.example/".into()));
    for issuer in ["https://alice.pod.example/", "https://d.example/", "https://login.example/", "http://pod.example/"] {
      assert_eq!(found("https://alice.pod.example/", issuer), None, "{issuer}");
    }
  }

  /// The owner's rules, and one more policy that is passed on.
  fn with(policy: &str) -> String {
    format!("<#acr> a acp:AccessControlResource; acp:resource <./>; acp:accessControl OWNER; acp:memberAccessControl OWNER, [ acp:apply [ {policy} ] ].")
  }

  #[test]
  fn only_the_owner_is_private() {
    let rules = "<#acr> acp:resource <./>; acp:accessControl OWNER; acp:memberAccessControl OWNER.";
    assert_eq!(verdict(rules, true), Verdict::Owner);
    assert_eq!(verdict(rules, false), Verdict::Owner);
    assert_eq!(verdict(&with("acp:allow acl:Read; acp:allOf [ acp:agent </alice/profile/card#me> ], [ acp:client <https://app.example/id> ]"), false), Verdict::Owner);
  }

  #[test]
  fn anybody_else_is_shared() {
    for agent in ["acp:PublicAgent", "acp:AuthenticatedAgent", "</bob#me>", "</alice/profile/card#me>, </bob#me>"] {
      for how in ["anyOf", "allOf"] {
        assert_eq!(verdict(&with(&format!("acp:allow acl:Read; acp:{how} [ acp:agent {agent} ]")), false), Verdict::Others, "{how} {agent}");
      }
    }
    assert_eq!(verdict(&with("acp:allow acl:Read; acp:anyOf [ acp:agent </alice/profile/card#me> ], [ acp:agent acp:PublicAgent ]"), false), Verdict::Others);
  }

  /// A new pod's root can be listed by everyone, which says nothing about what is in it.
  #[test]
  fn what_a_folder_above_does_not_pass_on_only_counts_when_it_gives_control() {
    let above = |mode: &str| format!("<#acr> acp:resource <./>; acp:accessControl OWNER, [ acp:apply [ acp:allow acl:{mode}; acp:anyOf [ acp:agent acp:PublicAgent ] ] ]; acp:memberAccessControl OWNER.");
    assert_eq!(verdict(&above("Read"), false), Verdict::Owner);
    assert_eq!(verdict(&above("Read"), true), Verdict::Others);
    assert_eq!(verdict(&above("Control"), false), Verdict::Others);
    assert_eq!(verdict("<#acr> acp:resource <./>; acp:accessControl OWNER.", false), Verdict::Nobody);
  }

  #[test]
  fn rules_that_are_not_understood_are_unclear() {
    for policy in [
      "acp:allow acl:Read; acp:anyOf [ acp:agent acp:CreatorAgent ]",
      "acp:allow acl:Read; acp:anyOf [ acp:client <https://app.example/id> ]",
      "acp:allow acl:Read",
      "acp:allow acl:Read; acp:anyOf [ acp:agent acp:PublicAgent ]; acp:noneOf [ acp:agent </bob#me> ]",
      "acp:allow acl:Read; acp:anyOf [ acp:agent </alice/profile/card#me>; acp:somethingNew </bob#me> ]",
      "",
    ] {
      assert_eq!(verdict(&with(policy), false), Verdict::Unclear, "{policy}");
    }
    for rules in ["", "<#acr> acp:accessControl OWNER; acp:memberAccessControl OWNER.", "<#acr> acp:resource </alice>; acp:memberAccessControl OWNER.", "<#acr> acp:resource <./>; acp:memberAccessControl OWNER. <#b> acp:resource </bob/>; acp:memberAccessControl OWNER.", "<#acr> acp:resource <./>; acp:memberAccessControl <https://pod.example/shared#rules>.", "<#acr> acp:resource <./>, \"https://pod.example/alice/art/\"; acp:accessControl OWNER; acp:memberAccessControl OWNER."] {
      assert_eq!(verdict(rules, false), Verdict::Unclear, "{rules}");
    }
  }
}
