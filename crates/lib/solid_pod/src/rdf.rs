//! The few RDF helpers the crate needs, over oxrdf graphs.

use oxrdf::{Graph, Literal, NamedNode, NamedNodeRef, NamedOrBlankNode, TermRef, Triple};
use oxttl::{TurtleParser, TurtleSerializer};
use url::Url;

use crate::{PodError, Result};

pub(crate) const RDF_TYPE: &str = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";
pub(crate) const XSD: &str = "http://www.w3.org/2001/XMLSchema#";
pub(crate) const SCHEMA: &str = "https://schema.org/";
pub(crate) const PROV: &str = "http://www.w3.org/ns/prov#";
pub(crate) const ACL: &str = "http://www.w3.org/ns/auth/acl#";
pub(crate) const SOLID: &str = "http://www.w3.org/ns/solid/terms#";
pub(crate) const PIM: &str = "http://www.w3.org/ns/pim/space#";
pub(crate) const LDP: &str = "http://www.w3.org/ns/ldp#";

/// Reads Turtle. Relative addresses resolve against `base`.
pub(crate) fn parse(turtle: &[u8], base: &Url) -> Result<Graph> {
  let parser = TurtleParser::new().with_base_iri(base.as_str()).map_err(|_| PodError::unexpected("an address that isn't one"))?;
  let mut graph = Graph::new();
  for triple in parser.for_slice(turtle) {
    // The parser's message can quote the document, so it stays out of the error.
    let triple = triple.map_err(|_| PodError::unexpected("a document that isn't valid Turtle"))?;
    graph.insert(triple.as_ref());
  }
  Ok(graph)
}

/// Writes Turtle in the order the triples were given.
pub(crate) fn write(triples: &[Triple], prefixes: &[(&str, &str)]) -> Result<Vec<u8>> {
  let failed = || PodError::unexpected("the document could not be written");
  let mut serializer = TurtleSerializer::new();
  for (name, iri) in prefixes {
    serializer = serializer.with_prefix(*name, *iri).map_err(|_| failed())?;
  }
  let mut writer = serializer.for_writer(Vec::new());
  for triple in triples {
    writer.serialize_triple(triple.as_ref()).map_err(|_| failed())?;
  }
  writer.finish().map_err(|_| failed())
}

pub(crate) fn node(iri: impl Into<String>) -> Result<NamedNode> {
  NamedNode::new(iri).map_err(|_| PodError::unexpected("an address that isn't one"))
}

/// Collects triples; every name is checked as it is added.
#[derive(Default)]
pub(crate) struct Triples(pub Vec<Triple>);

impl Triples {
  pub fn link(&mut self, subject: &str, predicate: &str, object: &str) -> Result<()> {
    self.0.push(Triple::new(node(subject)?, node(predicate)?, node(object)?));
    Ok(())
  }

  pub fn text(&mut self, subject: &str, predicate: &str, value: &str) -> Result<()> {
    self.0.push(Triple::new(node(subject)?, node(predicate)?, Literal::new_simple_literal(value)));
    Ok(())
  }

  pub fn typed(&mut self, subject: &str, predicate: &str, value: &str, datatype: &str) -> Result<()> {
    self.0.push(Triple::new(node(subject)?, node(predicate)?, Literal::new_typed_literal(value, node(datatype)?)));
    Ok(())
  }
}

/// Everything said about `subject` with `predicate`.
pub(crate) fn objects<'a>(graph: &'a Graph, subject: &'a NamedOrBlankNode, predicate: &'a str) -> impl Iterator<Item = TermRef<'a>> {
  graph.objects_for_subject_predicate(subject, NamedNodeRef::new_unchecked(predicate))
}

/// The addresses among [`objects`].
pub(crate) fn links(graph: &Graph, subject: &NamedOrBlankNode, predicate: &str) -> Vec<String> {
  objects(graph, subject, predicate)
    .filter_map(|term| match term {
      TermRef::NamedNode(node) => Some(node.as_str().to_string()),
      _ => None,
    })
    .collect()
}

/// The one address among [`objects`], or `None` when there are none, several, or something else.
pub(crate) fn one_link(graph: &Graph, subject: &NamedOrBlankNode, predicate: &str) -> Option<String> {
  let mut found = objects(graph, subject, predicate);
  match (found.next(), found.next()) {
    (Some(TermRef::NamedNode(node)), None) => Some(node.as_str().to_string()),
    _ => None,
  }
}

/// The one literal among [`objects`], or `None` when there are none, several, or something else.
pub(crate) fn one_text(graph: &Graph, subject: &NamedOrBlankNode, predicate: &str) -> Option<String> {
  let mut found = objects(graph, subject, predicate);
  match (found.next(), found.next()) {
    (Some(TermRef::Literal(literal)), None) => Some(literal.value().to_string()),
    _ => None,
  }
}

pub(crate) fn has_type(graph: &Graph, subject: &NamedOrBlankNode, class: &str) -> bool {
  objects(graph, subject, RDF_TYPE).any(|term| matches!(term, TermRef::NamedNode(node) if node.as_str() == class))
}

/// Every distinct subject of the given type.
pub(crate) fn subjects_of_type(graph: &Graph, class: &str) -> Vec<NamedOrBlankNode> {
  graph.subjects_for_predicate_object(NamedNodeRef::new_unchecked(RDF_TYPE), NamedNodeRef::new_unchecked(class)).map(|subject| subject.into_owned()).collect()
}
