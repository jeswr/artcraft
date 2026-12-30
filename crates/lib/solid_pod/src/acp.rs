//! The other kind of access rules a pod can have: Access Control Policies.
//!
//! A folder inherits member policies from every ancestor, including those above a
//! path-based pod. Check all the documents an owner can read, then check whether
//! the server actually turns away anonymous reads here and signed-in reads above
//! the pod. Those two checks alone say nothing about a grant limited to another
//! person, one client or writing. Never infer privacy from a refusal to show rules.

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
    let mut unclear = false;
    let mut hidden = false;
    let mut root = None;
    // Bound the whole walk, including the server above the storage root.
    for _ in 0..32 {
      let server = root.is_some();
      let head = match self.head(&at).await {
        Ok(head) if server || head.status.is_success() => Some(head),
        Ok(head) => return unreadable(http::failure(head.status)),
        Err(PodError::Forbidden) if server => None,
        Err(error) => return unreadable(error),
      };
      let targets = head.as_ref().map(|head| links::targets(&head.headers, &at, "acl")).unwrap_or_default();
      let rules = match targets.as_slice() {
        [rules] if rules.origin() == at.origin() && (server || is_rules(rules)) => Some(rules.clone()),
        // A server landing page can omit the link even when its policy is readable.
        [] if server => at.join(".acr").ok(),
        _ => None,
      };
      if let Some(rules) = rules {
        match self.read_graph(&rules).await {
          Ok((graph, _)) => {
            let own = at == *folder;
            let mut verdict = judge(&graph, &at, own, self.web_id());
            // A policy naming only an app doesn't identify a person. Before offering
            // confirmation, check whether the app itself has a grant without the owner.
            if verdict == Verdict::Unclear && graph.iter().any(|triple| triple.predicate.as_str().strip_prefix(ACP) == Some("client")) {
              verdict = judge_policies(&graph, &at, own, self.web_id(), Verdict::Others);
            }
            match verdict {
              Verdict::Owner if !server => granted = true,
              Verdict::Owner | Verdict::Nobody => {},
              Verdict::Others => return Ok(Visibility::Shared),
              Verdict::Unclear => unclear = true,
            }
          },
          // A linked, absent policy adds nothing. A guessed address cannot establish that.
          Err(PodError::NotFound) if !targets.is_empty() && head.as_ref().is_some_and(|head| head.status.is_success()) => {},
          Err(PodError::Forbidden | PodError::NotFound) if server => hidden = true,
          Err(error @ (PodError::SignedOut | PodError::Offline)) => return Err(error),
          Err(_) => unclear = true,
        }
      } else {
        unclear = true;
      }
      if !server && head.is_some_and(|head| links::targets(&head.headers, &at, "type").iter().any(|kind| kind.as_str() == STORAGE)) {
        root = Some(at.clone());
      }
      let Ok(parent) = at.join("..") else {
        return Ok(Visibility::Unknown);
      };
      if parent == at {
        let Some(root) = root else {
          return Ok(Visibility::Unknown);
        };
        return Ok(match self.is_closed(folder).await? {
          Some(false) => Visibility::Shared,
          Some(true) if granted && !unclear && self.is_kept_out(&root).await? => {
            if hidden {
              Visibility::ServerRulesHidden
            } else {
              Visibility::Private
            }
          },
          _ => Visibility::Unknown,
        });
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
    // Rules aren't passed on to a pod with a host name of its own.
    let Some(above) = root.join("..").ok().filter(|above| above != root) else {
      return Ok(true);
    };
    match self.head(&nothing_in(&above)?).await {
      // Trouble up there is none of the pod's, so it only leaves the question open.
      Ok(reply) => Ok(matches!(told(reply.status), Ok(Some(true)))),
      Err(PodError::Forbidden) => Ok(false),
      Err(err) => Err(err),
    }
  }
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
  judge_policies(graph, at, own, web_id, Verdict::Unclear)
}

/// `client_only` is how to count a client matcher that imposes no agent constraint.
fn judge_policies(graph: &Graph, at: &Url, own: bool, web_id: &str, client_only: Verdict) -> Verdict {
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
        let Some(policies) = nodes(&control, "apply") else {
          verdict = Verdict::Unclear;
          continue;
        };
        for policy in policies.iter().filter(|policy| rdf::links(graph, policy, &acp("allow")).contains(&format!("{ACL}Control"))) {
          match who(graph, policy, web_id, client_only) {
            Verdict::Owner | Verdict::Nobody => {},
            Verdict::Others => return Verdict::Others,
            Verdict::Unclear => verdict = Verdict::Unclear,
          }
        }
      }
    }
  }
  if !placed {
    return Verdict::Unclear;
  }
  for control in controls {
    let Some(policies) = nodes(&control, "apply").filter(|policies| !policies.is_empty()) else {
      verdict = Verdict::Unclear;
      continue;
    };
    for policy in policies {
      let allows = rdf::objects(graph, &policy, &acp("allow")).next().is_some();
      if !allows {
        if rdf::objects(graph, &policy, &acp("deny")).next().is_none() {
          // Written down somewhere else. Keep looking for a definite grant.
          verdict = Verdict::Unclear;
        }
        continue;
      }
      match who(graph, &policy, web_id, client_only) {
        Verdict::Owner if verdict == Verdict::Nobody => verdict = Verdict::Owner,
        Verdict::Owner | Verdict::Nobody => {},
        Verdict::Others => return Verdict::Others,
        Verdict::Unclear => verdict = Verdict::Unclear,
      }
    }
  }
  verdict
}

/// Whom a policy that allows something is for.
fn who(graph: &Graph, policy: &NamedOrBlankNode, web_id: &str, client_only: Verdict) -> Verdict {
  let matchers = |predicate: &str| -> Vec<Verdict> {
    rdf::objects(graph, policy, &format!("{ACP}{predicate}"))
      .map(|matcher| match matcher {
        TermRef::NamedNode(node) => matches_whom(graph, &node.into_owned().into(), web_id, client_only),
        TermRef::BlankNode(node) => matches_whom(graph, &node.into_owned().into(), web_id, client_only),
        _ => Verdict::Unclear,
      })
      .collect()
  };
  let (all, any) = (matchers("allOf"), matchers("anyOf"));
  if all.contains(&Verdict::Owner) || (!any.is_empty() && any.iter().all(|matcher| *matcher == Verdict::Owner)) {
    return Verdict::Owner;
  }
  // A separate denial can have different matchers, even for the same mode.
  // Conservatively refuse an outside grant. Only exceptions in this policy
  // qualify who the grant itself names.
  let taken_back = rdf::objects(graph, policy, &format!("{ACP}noneOf")).next().is_some();
  if !taken_back && all.iter().chain(&any).any(|matcher| *matcher == Verdict::Others) { Verdict::Others } else { Verdict::Unclear }
}

fn matches_whom(graph: &Graph, matcher: &NamedOrBlankNode, web_id: &str, client_only: Verdict) -> Verdict {
  let agents = rdf::objects(graph, matcher, &format!("{ACP}agent")).map(|term| if let TermRef::NamedNode(agent) = term { Some(agent.as_str().to_string()) } else { None }).collect::<Option<Vec<_>>>();
  match agents.as_deref() {
    Some([]) if !rdf::links(graph, matcher, &format!("{ACP}client")).is_empty() => client_only,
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
    for policy in ["acp:allow acl:Read; acp:anyOf [ acp:agent acp:CreatorAgent ]", "acp:allow acl:Read; acp:anyOf [ acp:client <https://app.example/id> ]", "acp:allow acl:Read", "acp:allow acl:Read; acp:anyOf [ acp:agent acp:PublicAgent ]; acp:noneOf [ acp:agent </bob#me> ]", "acp:allow acl:Read; acp:anyOf [ acp:agent </alice/profile/card#me>; acp:somethingNew </bob#me> ]", ""] {
      assert_eq!(verdict(&with(policy), false), Verdict::Unclear, "{policy}");
    }
    for rules in ["", "<#acr> acp:accessControl OWNER; acp:memberAccessControl OWNER.", "<#acr> acp:resource </alice>; acp:memberAccessControl OWNER.", "<#acr> acp:resource <./>; acp:memberAccessControl OWNER. <#b> acp:resource </bob/>; acp:memberAccessControl OWNER.", "<#acr> acp:resource <./>; acp:memberAccessControl <https://pod.example/shared#rules>.", "<#acr> acp:resource <./>, \"https://pod.example/alice/art/\"; acp:accessControl OWNER; acp:memberAccessControl OWNER."] {
      assert_eq!(verdict(rules, false), Verdict::Unclear, "{rules}");
    }
  }
}
