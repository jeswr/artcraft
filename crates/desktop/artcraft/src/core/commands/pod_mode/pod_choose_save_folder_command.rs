use tauri::State;
use tauri::WebviewWindow;
use tauri_plugin_dialog::DialogExt;
use uuid_utils::uuid::generate_random_uuid;

use super::pod_save_file_command::{allowed, SaveError};
use super::save_folder::SaveFolder;

/// Ask once before the page reads a selection. Only an opaque batch id goes back to the page.
#[tauri::command]
pub async fn pod_choose_save_folder_command(
  window: WebviewWindow,
  folders: State<'_, SaveFolder>,
  count: u32,
) -> Result<Option<String>, String> {
  if !allowed(window.label()) {
    return Err(SaveError::NotAllowed.as_str().to_string());
  }
  if count < 2 {
    return Err(SaveError::Malformed.as_str().to_string());
  }
  let chosen = tauri::async_runtime::spawn_blocking(move || {
    window
      .dialog()
      .file()
      .set_title(format!("Choose a folder for {count} files"))
      .set_parent(&window)
      .blocking_pick_folder()
  })
  .await
  .map_err(|_| SaveError::WriteFailed.as_str().to_string())?;
  let Some(folder) = chosen else {
    return Ok(None);
  };
  let path = folder.into_path().map_err(|_| SaveError::WriteFailed.as_str().to_string())?;
  let id = generate_random_uuid();
  folders.begin(id.clone(), path, count).map_err(|_| SaveError::WriteFailed.as_str().to_string())?;
  Ok(Some(id))
}
