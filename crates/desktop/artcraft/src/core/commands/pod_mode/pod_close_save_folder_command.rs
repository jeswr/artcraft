use tauri::State;
use tauri::WebviewWindow;

use super::pod_save_file_command::{allowed, SaveError};
use super::save_folder::SaveFolder;

/// Release a folder immediately, including after cancellation or a pod read failure.
#[tauri::command]
pub fn pod_close_save_folder_command(
  window: WebviewWindow,
  folders: State<'_, SaveFolder>,
  id: String,
) -> Result<(), String> {
  if !allowed(window.label()) {
    return Err(SaveError::NotAllowed.as_str().to_string());
  }
  folders.close(&id);
  Ok(())
}
