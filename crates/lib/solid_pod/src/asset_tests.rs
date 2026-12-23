use std::collections::BTreeSet;
use std::path::PathBuf;

use serde_json::Value;

use super::*;

fn testdata(name: &str) -> Vec<u8> {
  std::fs::read(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("testdata/descriptions").join(name)).unwrap()
}

/// The JSON beside each document, as this crate's types.
fn described(name: &str) -> Description {
  let json: Value = serde_json::from_slice(&testdata(&format!("{name}.json"))).unwrap();
  let text = |value: &Value| value.as_str().map(str::to_string);
  let link = |value: &Value| FileLink { url: Url::parse(value["contentUrl"].as_str().unwrap()).unwrap(), mime: text(&value["encodingFormat"]) };
  let (given, asset) = (&json["description"], &json["description"]["asset"]);
  let generation = given.get("generation").map(|generation| Generation {
    prompt: text(&generation["prompt"]),
    model: generation.get("model").map(|model| Model { name: text(&model["name"]), identifier: text(&model["identifier"]), provider: text(&model["provider"]) }),
    settings: generation["settings"].as_array().into_iter().flatten().map(|setting| (text(&setting["propertyID"]).unwrap(), text(&setting["value"]).unwrap())).collect(),
    sources: generation["usedAssets"].as_array().into_iter().flatten().filter_map(text).collect(),
  });
  Description {
    url: Url::parse(json["url"].as_str().unwrap()).unwrap(),
    kind: match given["kind"].as_str().unwrap() {
      "image" => Kind::Image,
      "video" => Kind::Video,
      "audio" => Kind::Audio,
      "model3d" => Kind::Model3d,
      other => panic!("{other}"),
    },
    file: link(asset),
    thumbnail: given.get("thumbnail").map(link),
    details: Details { name: text(&asset["name"]), created: asset["dateCreated"].as_str().map(|date| date.parse().unwrap()), duration: text(&asset["duration"]), generation },
  }
}

fn statements(turtle: &[u8], url: &Url) -> BTreeSet<String> {
  rdf::parse(turtle, url).unwrap().iter().map(|triple| triple.to_string()).collect()
}

const DOCUMENTS: [&str; 7] = ["image-minimal", "image-full", "image-sources", "video", "audio", "model3d", "awkward-text"];

#[test]
fn writes_exactly_what_the_desktop_app_writes() {
  for name in DOCUMENTS {
    let description = described(name);
    let ours = statements(&description.to_turtle().unwrap(), &description.url);
    let theirs = statements(&testdata(&format!("{name}.ttl")), &description.url);
    assert_eq!(ours, theirs, "{name}");
  }
}

#[test]
fn reads_what_the_desktop_app_wrote() {
  for name in DOCUMENTS {
    let mut expected = described(name);
    if let Some(generation) = &mut expected.details.generation {
      generation.sources.sort();
    }
    let graph = rdf::parse(&testdata(&format!("{name}.ttl")), &expected.url).unwrap();
    assert_eq!(Description::from_graph(&expected.url, &graph).as_ref(), Some(&expected), "{name}");
  }
}

#[test]
fn refuses_documents_that_describe_no_file() {
  let url = Url::parse(String::from_utf8(testdata("refused/url.txt")).unwrap().trim()).unwrap();
  for name in ["no-content-url", "literal-content-url", "wrong-class", "not-an-asset", "two-content-urls"] {
    let graph = rdf::parse(&testdata(&format!("refused/{name}.ttl")), &url).unwrap();
    assert_eq!(Description::from_graph(&url, &graph), None, "{name}");
  }
}

#[test]
fn a_detail_that_contradicts_itself_is_left_out() {
  let url = Url::parse("https://pod.example/a").unwrap();
  let turtle = br#"@prefix schema: <https://schema.org/>. <#it> a schema:ImageObject; schema:contentUrl <a.png>; schema:name "one", "two"; schema:encodingFormat "image/png"; schema:dateCreated "yesterday"."#;
  let read = Description::from_graph(&url, &rdf::parse(turtle, &url).unwrap()).unwrap();
  assert_eq!(read.details, Details::default());
  assert_eq!(read.file.mime.as_deref(), Some("image/png"));
}
