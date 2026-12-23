//! What a pod copy says about an item, from ArtCraft's own records. The rules are the desktop
//! app's (`pod-mirror`), so a copy reads the same whichever app made it. ArtCraft's tokens and
//! download addresses are never written to the pod.

use chrono::{DateTime, Utc};
use solid_pod::asset::{Details, Generation, Model};

use crate::backend::wire::{MediaFile, Prompt};

const MAX_NAME: usize = 500;
const MAX_PROMPT: usize = 50_000;
const MAX_SETTING: usize = 1_000;
/// A thousand years; anything longer is a mistake.
const MAX_DURATION_MILLIS: u64 = 31_536_000_000_000;

/// Whether a library item is worth downloading at all. The bytes decide in the end.
pub fn is_media(file: &MediaFile) -> bool {
  let class = file.media_class.as_deref().unwrap_or("").to_ascii_lowercase();
  let kind = file.media_type.to_ascii_lowercase();
  let is_scene = class == "project" || matches!(kind.as_str(), "scene_ron" | "scene_json" | "mood_json" | "timeline_json" | "editor_json" | "json");
  let is_motion = matches!(kind.as_str(), "bvh" | "vmd" | "csv");
  class == "audio" || !(is_scene || is_motion)
}

pub fn created_at(file: &MediaFile) -> Option<DateTime<Utc>> {
  DateTime::parse_from_rfc3339(&file.created_at).ok().map(|date| date.with_timezone(&Utc))
}

/// The library items a prompt used as references, without repeats.
pub fn reference_tokens(prompt: &Prompt) -> Vec<String> {
  let mut tokens: Vec<String> = Vec::new();
  for image in prompt.maybe_context_images.iter().flatten() {
    if !image.media_token.is_empty() && !tokens.contains(&image.media_token) {
      tokens.push(image.media_token.clone());
    }
  }
  tokens
}

/// `sources` are the pod copies of the item's references.
pub fn details(file: &MediaFile, prompt: Option<&Prompt>, sources: Vec<String>) -> Details {
  let name = clean(file.maybe_title.as_deref(), MAX_NAME).or_else(|| clean(file.maybe_original_filename.as_deref(), MAX_NAME));
  let duration = file.maybe_duration_millis.filter(|millis| *millis <= MAX_DURATION_MILLIS).map(|millis| format!("PT{}S", millis as f64 / 1000.0));

  let provider = prompt.and_then(|p| p.maybe_generation_provider.as_deref()).filter(|provider| is_address(provider));
  let model = Model { name: file.origin.maybe_model.as_ref().and_then(|m| clean(Some(&m.title), MAX_NAME)), identifier: prompt.and_then(|p| clean(p.maybe_model_type.as_deref(), MAX_NAME)).or_else(|| clean(file.maybe_origin_model_type.as_deref(), MAX_NAME)), provider: provider.map(str::to_owned) };
  let generation = Generation { prompt: prompt.and_then(|p| clean(p.maybe_positive_prompt.as_deref(), MAX_PROMPT)), model: (model != Model::default()).then_some(model), settings: prompt.map(|p| settings(p, provider.is_some())).unwrap_or_default(), sources };
  Details { name, created: created_at(file), duration, generation: (generation != Generation::default()).then_some(generation) }
}

fn settings(prompt: &Prompt, provider_is_address: bool) -> Vec<(String, String)> {
  let text = |value: &Option<String>| value.clone();
  let entries = [
    ("negative_prompt", text(&prompt.maybe_negative_prompt)),
    ("generation_provider", prompt.maybe_generation_provider.clone().filter(|_| !provider_is_address)),
    ("model_class", text(&prompt.maybe_model_class)),
    ("generation_mode", text(&prompt.maybe_generation_mode)),
    ("aspect_ratio", text(&prompt.maybe_aspect_ratio)),
    ("resolution", text(&prompt.maybe_resolution)),
    ("duration_seconds", prompt.maybe_duration_seconds.map(|v| v.to_string())),
    ("strength", prompt.maybe_strength.map(|v| v.to_string())),
    ("batch_count", prompt.maybe_batch_count.map(|v| v.to_string())),
    ("generate_audio", prompt.maybe_generate_audio.map(|v| v.to_string())),
    ("style_name", text(&prompt.maybe_style_name)),
    ("frame_skip", prompt.maybe_frame_skip.map(|v| v.to_string())),
  ];
  entries.into_iter().filter_map(|(name, value)| Some((name.to_owned(), clean(value.as_deref(), MAX_SETTING)?))).collect()
}

/// A prompt read from a pod, where any app can write, cut to a length the UI can show.
pub fn prompt_text(text: Option<&str>) -> Option<String> {
  clean(text, MAX_PROMPT)
}

/// The same for a name or a setting.
pub fn short_text(text: Option<&str>) -> Option<String> {
  clean(text, MAX_NAME)
}

/// `text` without control characters or surrounding space, or `None` when nothing is left.
fn clean(text: Option<&str>, max: usize) -> Option<String> {
  let text: String = text?.chars().filter(|c| !c.is_ascii_control() || matches!(c, '\n' | '\r' | '\t')).collect();
  let text: String = text.trim().chars().take(max).collect();
  (!text.is_empty()).then_some(text)
}

/// Whether a provider is named by its address rather than a word like `artcraft`.
fn is_address(value: &str) -> bool {
  url::Url::parse(value).is_ok_and(|url| matches!(url.scheme(), "https" | "http") && url.username().is_empty() && url.password().is_none() && url.fragment().is_none() && url.as_str() == value)
}

#[cfg(test)]
mod tests {
  use super::*;

  fn file(json: serde_json::Value) -> MediaFile {
    serde_json::from_value(json).unwrap()
  }

  #[test]
  fn a_copy_carries_what_artcraft_knows() {
    let file = file(serde_json::json!({ "token": "m_secret", "media_class": "video", "media_type": "mp4", "maybe_title": "  Waves\u{7} ", "maybe_original_filename": "x.mp4", "maybe_duration_millis": 5500, "created_at": "2026-12-05T09:30:00Z", "origin": { "maybe_model": { "title": "Seedance" } }, "media_links": { "cdn_url": "https://cdn.example/x.mp4" } }));
    let prompt: Prompt = serde_json::from_value(serde_json::json!({ "token": "p_secret", "maybe_positive_prompt": "waves\nat dusk", "maybe_model_type": "seedance_2p0", "maybe_generation_provider": "artcraft", "maybe_aspect_ratio": "wide", "maybe_duration_seconds": 5, "maybe_strength": 1.0, "maybe_generate_audio": false })).unwrap();
    let details = details(&file, Some(&prompt), vec!["https://pod.example/a#it".into()]);
    assert_eq!((details.name.as_deref(), details.duration.as_deref()), (Some("Waves"), Some("PT5.5S")));
    let generation = details.generation.clone().unwrap();
    assert_eq!(generation.prompt.as_deref(), Some("waves\nat dusk"));
    assert_eq!(generation.model, Some(Model { name: Some("Seedance".into()), identifier: Some("seedance_2p0".into()), provider: None }));
    let settings: Vec<_> = generation.settings.iter().map(|(name, value)| (name.as_str(), value.as_str())).collect();
    assert_eq!(settings, [("generation_provider", "artcraft"), ("aspect_ratio", "wide"), ("duration_seconds", "5"), ("strength", "1"), ("generate_audio", "false")]);
    let written = format!("{details:?}");
    assert!(!written.contains("secret") && !written.contains("cdn.example"));
  }

  #[test]
  fn a_provider_given_by_address_is_the_models_provider() {
    let prompt = Prompt { maybe_generation_provider: Some("https://provider.example/".into()), ..Default::default() };
    let generation = details(&MediaFile::default(), Some(&prompt), vec![]).generation.unwrap();
    assert_eq!(generation.model.unwrap().provider.as_deref(), Some("https://provider.example/"));
    assert!(generation.settings.is_empty());
  }

  #[test]
  fn an_upload_says_only_its_name_and_date() {
    let details = details(&file(serde_json::json!({ "media_type": "png", "maybe_original_filename": "cat.png", "created_at": "2026-12-05T09:30:00Z" })), None, vec![]);
    assert_eq!(details.name.as_deref(), Some("cat.png"));
    assert_eq!(details.generation, None);
  }

  #[test]
  fn scenes_and_motion_data_stay_behind() {
    let media = |class: &str, kind: &str| is_media(&file(serde_json::json!({ "media_class": class, "media_type": kind })));
    assert!(media("image", "png") && media("mesh", "glb") && media("splat", "spz") && media("unknown", "new_format"));
    assert!(!media("project", "scene_json") && !media("dimensional", "bvh") && !media("", "mood_json"));
  }
}
