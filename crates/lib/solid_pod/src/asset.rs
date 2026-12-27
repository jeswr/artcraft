//! The description stored beside each file: what it is, and how it was made.
//!
//! It is written with schema.org and PROV terms, so other apps can read it without knowing this
//! one. The layout is the one ArtCraft's desktop app writes, and `testdata/descriptions` holds
//! documents made by that code for the tests to compare with.

use chrono::{DateTime, SecondsFormat, Utc};
use oxrdf::{Graph, NamedOrBlankNode};
use url::Url;

use crate::rdf::{self, PROV, RDF_TYPE, SCHEMA, Triples, XSD};
use crate::{PodError, Result};

/// The four classes the library is registered for.
pub(crate) const CLASSES: [&str; 4] = ["https://schema.org/ImageObject", "https://schema.org/VideoObject", "https://schema.org/AudioObject", "https://schema.org/3DModel"];

const MAX_SETTINGS: usize = 256;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Kind {
  Image,
  Video,
  Audio,
  Model3d,
}

impl Kind {
  const ALL: [Kind; 4] = [Kind::Image, Kind::Video, Kind::Audio, Kind::Model3d];

  fn class(self) -> &'static str {
    match self {
      Kind::Image => "https://schema.org/ImageObject",
      Kind::Video => "https://schema.org/VideoObject",
      Kind::Audio => "https://schema.org/AudioObject",
      Kind::Model3d => "https://schema.org/3DModel",
    }
  }
}

/// What a file is and how it was made. Everything is optional: only what is known is written.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Details {
  pub name: Option<String>,
  pub created: Option<DateTime<Utc>>,
  /// Of a video or a sound, as an ISO 8601 duration such as `PT5.5S`.
  pub duration: Option<String>,
  pub generation: Option<Generation>,
}

/// How a file was generated.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Generation {
  pub prompt: Option<String>,
  pub model: Option<Model>,
  /// Name and value, in the order to show them.
  pub settings: Vec<(String, String)>,
  /// The library items it was made from ([`Description::id`]).
  pub sources: Vec<String>,
}

/// The AI model that made a file.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Model {
  pub name: Option<String>,
  pub identifier: Option<String>,
  /// The address that stands for whoever runs the model.
  pub provider: Option<String>,
}

/// One stored file: its description document, read or about to be written.
#[derive(Clone, Debug, PartialEq)]
pub struct Description {
  pub url: Url,
  pub kind: Kind,
  pub file: FileLink,
  pub thumbnail: Option<FileLink>,
  pub details: Details,
}

#[derive(Clone, Debug, PartialEq)]
pub struct FileLink {
  pub url: Url,
  pub mime: Option<String>,
}

impl Description {
  /// The name other descriptions use to refer to this item.
  pub fn id(&self) -> String {
    format!("{}#it", self.url)
  }

  pub(crate) fn to_turtle(&self) -> Result<Vec<u8>> {
    let schema = |name: &str| format!("{SCHEMA}{name}");
    let prov = |name: &str| format!("{PROV}{name}");
    let at = |fragment: &str| format!("{}#{fragment}", self.url);
    let it = at("it");
    let details = &self.details;
    let mut out = Triples::default();

    out.link(&it, RDF_TYPE, self.kind.class())?;
    out.link(&it, &schema("contentUrl"), self.file.url.as_str())?;
    if let Some(mime) = &self.file.mime {
      out.text(&it, &schema("encodingFormat"), mime)?;
    }
    if let Some(name) = &details.name {
      out.text(&it, &schema("name"), name)?;
    }
    if let Some(created) = &details.created {
      out.typed(&it, &schema("dateCreated"), &created.to_rfc3339_opts(SecondsFormat::Millis, true), &format!("{XSD}dateTime"))?;
    }
    if let Some(duration) = &details.duration {
      out.typed(&it, &schema("duration"), duration, &format!("{XSD}duration"))?;
    }
    if self.thumbnail.is_some() {
      out.link(&it, &schema("thumbnail"), &at("thumbnail"))?;
    }
    if details.generation.is_some() {
      out.link(&it, &prov("wasGeneratedBy"), &at("run"))?;
    }
    if let Some(thumbnail) = &self.thumbnail {
      out.link(&at("thumbnail"), RDF_TYPE, Kind::Image.class())?;
      out.link(&at("thumbnail"), &schema("contentUrl"), thumbnail.url.as_str())?;
      if let Some(mime) = &thumbnail.mime {
        out.text(&at("thumbnail"), &schema("encodingFormat"), mime)?;
      }
    }

    let Some(generation) = &details.generation else {
      return rdf::write(&out.0, &PREFIXES);
    };
    if generation.settings.len() > MAX_SETTINGS {
      return Err(PodError::unexpected("too many settings"));
    }
    let run = at("run");
    out.link(&run, RDF_TYPE, &prov("Activity"))?;
    if generation.prompt.is_some() {
      out.link(&run, &prov("used"), &at("prompt"))?;
    }
    for number in 1..=generation.settings.len() {
      out.link(&run, &prov("used"), &at(&format!("setting-{number}")))?;
    }
    for source in &generation.sources {
      out.link(&run, &prov("used"), source)?;
    }
    if generation.model.is_some() {
      out.link(&run, &prov("wasAssociatedWith"), &at("model"))?;
    }
    if let Some(prompt) = &generation.prompt {
      out.link(&at("prompt"), RDF_TYPE, &schema("CreativeWork"))?;
      out.link(&at("prompt"), RDF_TYPE, &prov("Entity"))?;
      out.text(&at("prompt"), &schema("text"), prompt)?;
    }
    for (index, (name, value)) in generation.settings.iter().enumerate() {
      let setting = at(&format!("setting-{}", index + 1));
      out.link(&setting, RDF_TYPE, &schema("PropertyValue"))?;
      out.text(&setting, &schema("propertyID"), name)?;
      out.text(&setting, &schema("value"), value)?;
    }
    if let Some(model) = &generation.model {
      out.link(&at("model"), RDF_TYPE, &schema("SoftwareApplication"))?;
      out.link(&at("model"), RDF_TYPE, &prov("SoftwareAgent"))?;
      if let Some(name) = &model.name {
        out.text(&at("model"), &schema("name"), name)?;
      }
      if let Some(identifier) = &model.identifier {
        out.text(&at("model"), &schema("identifier"), identifier)?;
      }
      if let Some(provider) = &model.provider {
        out.link(&at("model"), &schema("provider"), provider)?;
      }
    }
    rdf::write(&out.0, &PREFIXES)
  }

  /// Reads a description, whoever wrote it. `None` when the document doesn't describe a file; a
  /// detail that is missing or contradicts itself is left out.
  pub(crate) fn from_graph(url: &Url, graph: &Graph) -> Option<Description> {
    let subject = |fragment: &str| Some(NamedOrBlankNode::from(rdf::node(format!("{url}#{fragment}")).ok()?));
    let schema = |name: &str| format!("{SCHEMA}{name}");
    let text = |subject: &NamedOrBlankNode, name: &str| rdf::one_text(graph, subject, &schema(name)).filter(|text| !text.trim().is_empty());
    let link = |subject: &NamedOrBlankNode| Some(FileLink { url: Url::parse(&rdf::one_link(graph, subject, &schema("contentUrl"))?).ok().filter(|url| matches!(url.scheme(), "https" | "http"))?, mime: text(subject, "encodingFormat") });

    let it = subject("it")?;
    let kind = Kind::ALL.into_iter().find(|kind| rdf::has_type(graph, &it, kind.class()))?;
    let file = link(&it)?;
    let points_to = |predicate: String, target: &NamedOrBlankNode| rdf::links(graph, &it, &predicate).iter().any(|link| matches!(target, NamedOrBlankNode::NamedNode(node) if node.as_str() == link));
    let thumbnail = subject("thumbnail").filter(|thumbnail| points_to(schema("thumbnail"), thumbnail)).and_then(|thumbnail| link(&thumbnail));
    let run = subject("run").filter(|run| points_to(format!("{PROV}wasGeneratedBy"), run) && rdf::has_type(graph, run, &format!("{PROV}Activity")));
    let generation = run.map(|run| {
      let (mut settings, mut sources, mut prompt) = (Vec::new(), Vec::new(), None);
      for used in rdf::links(graph, &run, &format!("{PROV}used")) {
        let fragment = used.strip_prefix(url.as_str()).and_then(|rest| rest.strip_prefix('#'));
        match (fragment, fragment.and_then(|fragment| fragment.strip_prefix("setting-")?.parse::<u16>().ok())) {
          (Some("prompt"), _) => prompt = subject("prompt").and_then(|prompt| text(&prompt, "text")),
          (Some(fragment), Some(number)) => {
            if let Some(setting) = subject(fragment)
              && let (Some(name), Some(value)) = (text(&setting, "propertyID"), text(&setting, "value"))
              && settings.len() < MAX_SETTINGS
            {
              settings.push((number, (name, value)));
            }
          },
          _ => sources.push(used),
        }
      }
      settings.sort_by_key(|(number, _)| *number);
      sources.sort();
      let model = subject("model").filter(|model| rdf::has_type(graph, model, &schema("SoftwareApplication"))).map(|model| Model { name: text(&model, "name"), identifier: text(&model, "identifier"), provider: rdf::one_link(graph, &model, &schema("provider")) });
      Generation { prompt, model, settings: settings.into_iter().map(|(_, setting)| setting).collect(), sources }
    });
    let created = text(&it, "dateCreated").and_then(|text| DateTime::parse_from_rfc3339(&text).ok()).map(|date| date.with_timezone(&Utc));
    Some(Description { url: url.clone(), kind, file, thumbnail, details: Details { name: text(&it, "name"), created, duration: text(&it, "duration"), generation } })
  }
}

const PREFIXES: [(&str, &str); 3] = [("schema", SCHEMA), ("prov", PROV), ("xsd", XSD)];

#[cfg(test)]
#[path = "asset_tests.rs"]
mod tests;
