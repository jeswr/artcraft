//! The Type Index: the list in a person's pod that tells apps which folder holds what.
//!
//! Registering the library there is how other apps, ArtCraft's desktop app among them, find it.

use url::Url;

use crate::auth::Session;
use crate::dpop::random_text;
use crate::profile::Profile;
use crate::access::Visibility;
use crate::{PodError, Result, asset, rdf};

/// Where the pod's type indexes say creative files are kept.
pub(crate) struct Registered {
  /// The folder to use, when one is registered.
  pub folder: Option<Url>,
  /// The classes not registered to that folder yet.
  pub missing: Vec<&'static str>,
  /// The person's private index, when there is one.
  pub private_index: Option<Url>,
}

impl Session {
  pub(crate) async fn find_registered(&self, profile: &Profile, root: &Url, folder_name: &str) -> Result<Registered> {
    let within = |url: &Url| url.as_str().starts_with(root.as_str()) && url.query().is_none();
    let mut private: Vec<Url> = profile.private_indexes.clone();
    for preferences in profile.preferences.iter().filter(|url| within(url)) {
      match self.read_graph(preferences).await {
        Ok((graph, _)) => {
          let me = rdf::node(self.web_id())?.into();
          private.extend(rdf::links(&graph, &me, &format!("{}privateTypeIndex", rdf::SOLID)).iter().filter_map(|index| Url::parse(index).ok()));
        },
        Err(error @ (PodError::Offline | PodError::SignedOut)) => return Err(error),
        Err(_) => log::info!("The pod's preferences could not be read"),
      }
    }
    // An index the public profile also lists as public is not private, whatever else it says.
    private.retain(|index| within(index) && !profile.public_indexes.contains(index));
    let public = profile.public_indexes.iter().filter(|index| within(index));

    let mut private_index = None;
    let mut found: Vec<(Url, String)> = Vec::new();
    for (index, is_private) in private.iter().map(|index| (index, true)).chain(public.map(|index| (index, false))) {
      let graph = match self.read_graph(index).await {
        Ok((graph, _)) => graph,
        Err(error @ (PodError::Offline | PodError::SignedOut)) => return Err(error),
        Err(_) => continue,
      };
      if is_private && private_index.is_none() {
        private_index = Some(index.clone());
      }
      found.extend(registrations(&graph).into_iter().filter(|(folder, _)| within(folder) && folder != root));
    }
    let mut folders: Vec<&Url> = found.iter().map(|(folder, _)| folder).collect();
    folders.sort_by_key(|folder| (!folder.path().ends_with(&format!("/{folder_name}/")), folder.as_str()));
    let folder = folders.first().map(|folder| (*folder).clone());
    let missing = asset::CLASSES.iter().copied().filter(|class| !found.iter().any(|(at, registered)| Some(at) == folder.as_ref() && registered == class)).collect();
    Ok(Registered { folder, missing, private_index })
  }

  /// Lists `folder` for `classes` in the private index, making one when there is none. Nothing
  /// already in the index, the preferences or the profile is changed.
  pub(crate) async fn register(&self, profile: &Profile, root: &Url, folder: &Url, classes: &[&str], private_index: Option<&Url>) -> Result<()> {
    if classes.is_empty() {
      return Ok(());
    }
    let index = match private_index {
      Some(index) => index.clone(),
      None => self.make_private_index(profile, root).await?,
    };
    let mut entry = rdf::Triples::default();
    for class in classes {
      // Its own name every time, so it can't collide with an entry another app made.
      let name = format!("{index}#artcraft-{}", random_text(9));
      entry.link(&name, rdf::RDF_TYPE, &format!("{}TypeRegistration", rdf::SOLID))?;
      entry.link(&name, &format!("{}forClass", rdf::SOLID), class)?;
      entry.link(&name, &format!("{}instanceContainer", rdf::SOLID), folder.as_str())?;
    }
    self.insert(&index, &entry).await
  }

  async fn make_private_index(&self, profile: &Profile, root: &Url) -> Result<Url> {
    let place = |path: &str| root.join(path).map_err(|_| PodError::NoStorage);
    let (settings, index) = (place("settings/")?, place("settings/privateTypeIndex.ttl")?);
    let mut document = rdf::Triples::default();
    document.link(index.as_str(), rdf::RDF_TYPE, &format!("{}TypeIndex", rdf::SOLID))?;
    document.link(index.as_str(), rdf::RDF_TYPE, &format!("{}UnlistedDocument", rdf::SOLID))?;
    self.create_document(&index, &document).await?;
    // "Private" is a promise about access, not only a name.
    if self.visibility(&settings).await? == Visibility::Shared {
      return Err(PodError::unexpected("the settings folder is shared"));
    }

    let pointer = format!("{}privateTypeIndex", rdf::SOLID);
    let mut link = rdf::Triples::default();
    link.link(self.web_id(), &pointer, index.as_str())?;
    if let Some(preferences) = profile.preferences.iter().find(|url| url.as_str().starts_with(root.as_str())) {
      match self.insert(preferences, &link).await {
        // The profile can name a preferences document that was never made.
        Err(PodError::NotFound) => {
          self.create_document(preferences, &link).await?;
        },
        other => other?,
      }
    } else {
      let preferences = place("settings/prefs.ttl")?;
      let mut document = rdf::Triples::default();
      document.link(preferences.as_str(), rdf::RDF_TYPE, &format!("{}ConfigurationFile", rdf::PIM))?;
      document.link(self.web_id(), &pointer, index.as_str())?;
      if self.create_document(&preferences, &document).await? == Made::Already {
        self.insert(&preferences, &link).await?;
      }
      let mut profile_link = rdf::Triples::default();
      profile_link.link(self.web_id(), &format!("{}preferencesFile", rdf::PIM), preferences.as_str())?;
      self.insert(&self.web_id_document()?, &profile_link).await?;
    }
    Ok(index)
  }

  async fn create_document(&self, url: &Url, triples: &rdf::Triples) -> Result<Made> {
    // Asked first because some servers ignore the condition that keeps `create` from replacing.
    if self.exists(url).await? {
      return Ok(Made::Already);
    }
    match self.create(url, "text/turtle", rdf::write(&triples.0, &[("solid", rdf::SOLID), ("pim", rdf::PIM)])?).await {
      Ok(()) => Ok(Made::New),
      Err(PodError::Conflict) => Ok(Made::Already),
      Err(error) => Err(error),
    }
  }
}

#[derive(PartialEq, Eq)]
enum Made {
  New,
  Already,
}

/// The folders registered for this library's classes, as `(folder, class)`.
fn registrations(graph: &oxrdf::Graph) -> Vec<(Url, String)> {
  let mut found = Vec::new();
  for entry in rdf::subjects_of_type(graph, &format!("{}TypeRegistration", rdf::SOLID)) {
    for class in rdf::links(graph, &entry, &format!("{}forClass", rdf::SOLID)) {
      if !asset::CLASSES.contains(&class.as_str()) {
        continue;
      }
      for folder in rdf::links(graph, &entry, &format!("{}instanceContainer", rdf::SOLID)) {
        if let Ok(folder) = Url::parse(&folder)
          && folder.path().ends_with('/')
        {
          found.push((folder, class.clone()));
        }
      }
    }
  }
  found
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn only_creative_folders_are_picked_up() {
    let turtle = br#"@prefix solid: <http://www.w3.org/ns/solid/terms#>. @prefix schema: <https://schema.org/>.
      <#a> a solid:TypeRegistration; solid:forClass schema:ImageObject, schema:VideoObject; solid:instanceContainer </alice/creative-assets/>.
      <#b> a solid:TypeRegistration; solid:forClass schema:Recipe; solid:instanceContainer </alice/recipes/>.
      <#c> a solid:TypeRegistration; solid:forClass schema:ImageObject; solid:instance </alice/one.ttl>."#;
    let base = Url::parse("https://pod.example/alice/settings/index.ttl").unwrap();
    let mut found = registrations(&rdf::parse(turtle, &base).unwrap());
    found.sort();
    assert_eq!(found.iter().map(|(folder, class)| (folder.path(), class.as_str())).collect::<Vec<_>>(), [("/alice/creative-assets/", "https://schema.org/ImageObject"), ("/alice/creative-assets/", "https://schema.org/VideoObject")]);
  }
}
