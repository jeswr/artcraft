use crate::core::commands::cost_estimate::estimate_audio_cost_command::estimate_audio_cost_command;
use crate::core::commands::cost_estimate::estimate_mesh_cost_command::estimate_mesh_cost_command;
use crate::core::commands::generate::generate_splat_command::generate_splat_command;
use crate::core::commands::generate::generate_audio_command::generate_audio_command;
use crate::core::commands::generate::generate_mesh_command::generate_mesh_command;
pub mod core;
pub mod services;
pub mod version;
pub mod updates;

use std::sync::Arc;
use crate::core::commands::updates::check_for_updates_command::check_for_updates_command;
use crate::core::commands::updates::install_update_command::install_update_command;

use tauri::Manager;
use crate::core::windows::main_window::constants::MAIN_WINDOW_NAME;

use crate::core::commands::app_preferences::get_app_preferences_command::get_app_preferences_command;
use crate::core::commands::app_preferences::update_app_preference_command::update_app_preferences_command;
use crate::core::commands::cost_estimate::estimate_image_cost_command::estimate_image_cost_command;
use crate::core::commands::cost_estimate::estimate_splat_cost_command::estimate_splat_cost_command;
use crate::core::commands::cost_estimate::estimate_video_cost_command::estimate_video_cost_command;
use crate::core::commands::generate::models::image::list_image_models_command::list_image_models_command;
use crate::core::commands::generate::models::video::list_video_models_command::list_video_models_command;
use crate::core::commands::download::download_directory_reveal_command::download_directory_reveal_command;
use crate::core::commands::download::download_media_file_command::download_media_file_command;
use crate::core::commands::download::download_url_command::download_url_command;
use crate::core::commands::download::get_download_path_command::get_download_path_command;
use crate::core::commands::enqueue::image_bg_removal::enqueue_image_bg_removal_command::enqueue_image_bg_removal_command;
use crate::core::commands::enqueue::image_to_gaussian::enqueue_image_to_gaussian_command::enqueue_image_to_gaussian_command;
use crate::core::commands::enqueue::image_to_object::enqueue_image_to_3d_object_command::enqueue_image_to_3d_object_command;
use crate::core::commands::generate::generate_image::generate_image_command::generate_image_command;
use crate::core::commands::generate::generate_video::generate_video_command::generate_video_command;
use crate::core::commands::flip_image::flip_image;
use crate::core::commands::get_app_info_command::get_app_info_command;
use crate::core::commands::load_without_cors_command::load_without_cors_command;
use crate::core::commands::media_files::media_file_delete_command::media_file_delete_command;
use crate::core::commands::platform_info_command::platform_info_command;
use crate::core::commands::pod_mode::pod_choose_save_folder_command::pod_choose_save_folder_command;
use crate::core::commands::pod_mode::pod_close_save_folder_command::pod_close_save_folder_command;
use crate::core::commands::pod_mode::pod_save_file_command::pod_save_file_command;
use crate::core::commands::pod_mode::save_folder::SaveFolder;
use crate::core::commands::pod_mode::pod_mode_commands::{
  pod_mode_add_storage_origin_command, pod_mode_consume_fresh_command, pod_mode_credentials_cleared_command,
  pod_mode_enter_command, pod_mode_leave_command, pod_mode_reload_command, pod_mode_sign_in_again_command,
};
use crate::core::pod_mode::new_controller;
use crate::core::pod_mode::state::{PodModeState, SharedPodModeState};
use crate::core::commands::providers::deprecated::get_provider_order_command::get_provider_order_command;
use crate::core::commands::providers::deprecated::set_provider_order_command::set_provider_order_command;
use crate::core::commands::providers::provider_clear_command::provider_clear_command;
use crate::core::commands::providers::provider_list_command::provider_list_command;
use crate::core::commands::providers::provider_set_api_key_command::provider_set_api_key_command;
use crate::core::commands::task_queue::get_task_queue_command::get_task_queue_command;
use crate::core::commands::task_queue::mark_task_as_dismissed_command::mark_task_as_dismissed_command;
use crate::core::commands::task_queue::tasks_nuke_all_command::tasks_nuke_all_command;
use crate::core::lifecycle::startup::handle_tauri_startup::handle_tauri_startup;
use crate::core::lifecycle::startup::setup_main_window::setup_main_window;
use crate::core::state::app_env_configs::app_env_configs::AppEnvConfigs;
use crate::core::state::app_preferences::app_preferences_manager::load_app_preferences_or_default;
use crate::core::state::artcraft_platform_info::ArtcraftPlatformInfo;
use crate::core::state::data_dir::app_data_root::AppDataRoot;
use crate::core::state::data_dir::trait_data_subdir::DataSubdir;
use crate::core::state::provider_priority::ProviderPriorityStore;
use crate::core::threads::discord_presence_thread::discord_presence_thread;
use crate::core::threads::main_window_thread::main_window_thread::main_window_thread;
use crate::services::grok::commands::grok_clear_credentials_command::grok_clear_credentials_command;
use crate::services::grok::commands::grok_get_credential_info_command::grok_get_credential_info_command;
use crate::services::grok::commands::grok_open_login_command::grok_open_login_command;
use crate::services::grok::state::grok_credential_manager::GrokCredentialManager;
use crate::services::grok::state::grok_image_prompt_queue::GrokImagePromptQueue;
use crate::services::midjourney::commands::midjourney_clear_credentials_command::midjourney_clear_credentials_command;
use crate::services::midjourney::commands::midjourney_get_credential_info_command::midjourney_get_credential_info_command;
use crate::services::midjourney::commands::midjourney_open_login_command::midjourney_open_login_command;
use crate::services::midjourney::state::midjourney_credential_manager::MidjourneyCredentialManager;
use crate::services::sora::commands::check_sora_session_command::check_sora_session_command;
use crate::services::sora::commands::open_sora_login_command::open_sora_login_command;
use crate::services::sora::commands::sora_get_credential_info_command::sora_get_credential_info_command;
use crate::services::sora::commands::sora_logout_command::sora_logout_command;
use crate::services::sora::state::sora_credential_manager::SoraCredentialManager;
use crate::services::sora::state::sora_task_queue::SoraTaskQueue;
use crate::services::sora::threads::sora_task_polling::sora_task_polling_thread::sora_task_polling_thread;
use crate::services::storyteller::commands::login_bridge::DesktopLoginBridgeState;
use crate::services::storyteller::commands::storyteller_cancel_login_challenge_command::storyteller_cancel_login_challenge_command;
use crate::services::storyteller::commands::storyteller_create_login_challenge_command::storyteller_create_login_challenge_command;
use crate::services::storyteller::commands::storyteller_get_login_session_command::storyteller_get_login_session_command;
use crate::services::storyteller::commands::storyteller_password_login_command::storyteller_password_login_command;
use crate::services::storyteller::commands::storyteller_password_signup_command::storyteller_password_signup_command;
use crate::services::storyteller::commands::storyteller_poll_login_challenge_command::storyteller_poll_login_challenge_command;
use crate::services::storyteller::commands::storyteller_get_credits_command::storyteller_get_credits_command;
use crate::services::storyteller::commands::storyteller_get_subscription_command::storyteller_get_subscription_command;
use crate::services::storyteller::commands::storyteller_purge_credentials_command::storyteller_purge_credentials_command;
use crate::services::storyteller::commands::stripe_checkout::storyteller_open_credits_purchase_command::storyteller_open_credits_purchase_command;
use crate::services::storyteller::commands::stripe_checkout::storyteller_open_subscription_purchase_command::storyteller_open_subscription_purchase_command;
use crate::services::storyteller::commands::stripe_customer_portal::storyteller_open_customer_portal_cancel_plan_command::storyteller_open_customer_portal_cancel_plan_command;
use crate::services::storyteller::commands::stripe_customer_portal::storyteller_open_customer_portal_manage_plan_command::storyteller_open_customer_portal_manage_plan_command;
use crate::services::storyteller::commands::stripe_customer_portal::storyteller_open_customer_portal_switch_plan_command::storyteller_open_customer_portal_switch_plan_command;
use crate::services::storyteller::commands::stripe_customer_portal::storyteller_open_customer_portal_update_payment_method_command::storyteller_open_customer_portal_update_payment_method_command;
use crate::services::storyteller::state::storyteller_credential_manager::StorytellerCredentialManager;
use crate::services::worldlabs::commands::worldlabs_clear_credentials_command::worldlabs_clear_credentials_command;
use crate::services::worldlabs::commands::worldlabs_get_credential_info_command::worldlabs_get_credential_info_command;
use crate::services::worldlabs::commands::worldlabs_open_login_command::worldlabs_open_login_command;
use crate::services::worldlabs::commands::worldlabs_receive_bearer_command::worldlabs_receive_bearer_command;
use crate::services::worldlabs::state::worldlabs_bearer_bridge::WorldlabsBearerBridge;
use crate::services::worldlabs::state::worldlabs_credential_manager::WorldlabsCredentialManager;
use log::{error, info, warn};

use crate::core::state::artcraft_usage_tracker::artcraft_usage_tracker::ArtcraftUsageTracker;
use tauri_plugin_dialog;
use tauri_plugin_http;
use tauri_plugin_log::Target;
use tauri_plugin_log::TargetKind;

/// Brings the existing window forward when a second launch (or a deep link) arrives.
fn focus_main_window(app: &tauri::AppHandle) {
  if let Some(window) = app.get_webview_window(MAIN_WINDOW_NAME) {
    let _ = window.unminimize();
    let _ = window.set_focus();
  }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
  // NB: Tauri wants to install the logger itself, so we can't rely on the logger crate
  // until the tauri runtime begins.
  println!("Loading config...");
  let app_data_root = AppDataRoot::create_default().expect("data directory should be created");
  let app_data_root_2 = app_data_root.clone();

  println!("Getting platform info...");
  let artcraft_platform_info = ArtcraftPlatformInfo::get();
  let artcraft_platform_info_2 = artcraft_platform_info.clone();

  println!("Platform info: {:?}", artcraft_platform_info);

  println!("Loading app preferences...");
  let app_preferences = load_app_preferences_or_default(&app_data_root);
  
  let provider_credential_cache = crate::core::providers::credentials::provider_credential_loading_cache::ProviderCredentialLoadingCache::new(app_data_root.clone());
  let provider_credential_cache_2 = provider_credential_cache.clone();

  // NB: tauri-plugin-http stores the credentials on disk, so we can defer to that for now.
  // println!("Attempting to read existing artcraft credentials...");
  // let storyteller_creds_manager = StorytellerCredentialManager::initialize_from_disk_infallible(&app_data_root);
  let storyteller_creds_manager = StorytellerCredentialManager::initialize_empty(&app_data_root);
  let storyteller_creds_manager_2 = storyteller_creds_manager.clone();
  let storyteller_creds_manager_3 = storyteller_creds_manager.clone();
  
  println!("Attempting to read existing sora credentials...");
  let sora_creds_manager = SoraCredentialManager::initialize_from_disk_infallible(&app_data_root);
  let sora_creds_manager_2 = sora_creds_manager.clone();
  
  // Other state
  let sora_task_queue = SoraTaskQueue::new();
  let sora_task_queue_2 = sora_task_queue.clone();

  let app_env_configs = AppEnvConfigs::load_from_filesystem(&app_data_root)
    .expect("AppEnvConfigs should be loaded from disk");
  
  let app_env_configs_2 = app_env_configs.clone();

  let midjourney_creds_manager = MidjourneyCredentialManager::initialize_from_disk_infallible(&app_data_root);
  let midjourney_creds_manager_2 = midjourney_creds_manager.clone();

  let grok_creds_manager = GrokCredentialManager::initialize_from_disk_infallible(&app_data_root);
  let grok_creds_manager_2 = grok_creds_manager.clone();

  let grok_prompt_queue = GrokImagePromptQueue::new();
  let grok_prompt_queue_2 = grok_prompt_queue.clone();

  let worldlabs_creds_manager = WorldlabsCredentialManager::initialize_from_disk_infallible(&app_data_root);
  let worldlabs_creds_manager_2 = worldlabs_creds_manager.clone();

  let worldlabs_bearer_bridge = WorldlabsBearerBridge::empty();
  let worldlabs_bearer_bridge_2 = worldlabs_bearer_bridge.clone();
  
  let context = tauri::generate_context!("tauri.conf.json");
  let pod_mode_state = Arc::new(PodModeState::load(
    app_data_root.settings_dir().path().to_path_buf(),
    &context.config().identifier,
  ));
  let pod_mode_shared = SharedPodModeState(pod_mode_state.clone());

  // Generation counts are usage analytics: none are kept while the window is restricted, and those
  // from before are dropped when it becomes restricted.
  let artcraft_usage_tracker = ArtcraftUsageTracker::gated_by(&pod_mode_state);
  let artcraft_usage_tracker_2 = artcraft_usage_tracker.clone();

  println!("Initializing backend runtime...");

  let builder = tauri::Builder::default()
    // NB: The single-instance plugin must be registered first. With its `deep-link` feature it
    // hands the URL of a second launch to the deep-link plugin's `onOpenUrl` listeners in the
    // running window. The callback must never log or forward its arguments: they carry the
    // Solid sign-in callback URL (authorization code and state).
    .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
      focus_main_window(app);
    }))
    .plugin(tauri_plugin_deep_link::init())
    .manage(Arc::new(updates::Updates::default()))
    .on_window_event(|window, event| {
      if window.try_state::<Arc<updates::Updates>>().is_some_and(|updates| updates.prevents_exit()) {
        if let tauri::WindowEvent::CloseRequested { api, .. } = event {
          api.prevent_close();
        }
      }
    })
    .plugin(tauri_plugin_dialog::init())
    .plugin(tauri_plugin_http::init())
    .plugin(tauri_plugin_opener::init())
    .plugin(tauri_plugin_upload::init())
    .setup(move |app| {
      // The controller needs the app handle, and the main window below needs the controller's state.
      app.manage(new_controller(app.handle().clone(), pod_mode_shared.clone()));
      register_dev_deep_links(app.handle());
      updates::show_previous_outcome(app.handle());
      // TODO(bt): This is broken on windows
      // log_environment_details();

      //if cfg!(debug_assertions) {
      //  app.handle().plugin(
      //    tauri_plugin_log::Builder::default()
      //      .level(log::LevelFilter::Info)
      //      .build(),
      //  )?;
      //}
      let app = app.handle().clone();
      let handle = app.clone();
      let root = app_data_root_2.clone();
      let env_config = app_env_configs_2.clone();
      let storyteller_creds = storyteller_creds_manager_2.clone();
      let sora_creds = sora_creds_manager_2.clone();
      let sora_tasks = sora_task_queue_2.clone();

      tauri::async_runtime::block_on(async move {
        let result = setup_main_window(&app).await;

        let result = handle_tauri_startup(
          handle,
          root,
          env_config,
          artcraft_platform_info_2,
          artcraft_usage_tracker_2,
          storyteller_creds,
          sora_creds,
          sora_tasks,
          midjourney_creds_manager_2,
          grok_creds_manager_2,
          grok_prompt_queue_2,
          worldlabs_bearer_bridge_2,
          worldlabs_creds_manager_2,
          provider_credential_cache_2,
        ).await;

        if let Err(err) = result {
          error!("Failed to handle Tauri startup: {:?}", err);
          panic!("Failed to handle Tauri startup: {:?}", err);
        }
      });

      Ok(())
    })
    .manage(pod_mode_state)
    .manage(SaveFolder::default())
    .manage(app_data_root)
    .manage(app_env_configs)
    .manage(DesktopLoginBridgeState::default())
    .manage(app_preferences)
    .manage(artcraft_platform_info)
    .manage(artcraft_usage_tracker)
    .manage(grok_creds_manager)
    .manage(grok_prompt_queue)
    .manage(midjourney_creds_manager)
    .manage(sora_creds_manager)
    .manage(sora_task_queue)
    .manage(storyteller_creds_manager_3)
    .manage(worldlabs_bearer_bridge)
    .manage(provider_credential_cache)
    .manage(worldlabs_creds_manager);

  // TODO: Break this out into another module, because RustRover/IntelliJ lags with these macros.
  //  My first attempt at naively doing this didn't work because the macros can't find their codegen'd targets.
  let builder = builder.invoke_handler(tauri::generate_handler![
    check_for_updates_command,
    install_update_command,
    check_sora_session_command,
    download_directory_reveal_command,
    download_media_file_command,
    download_url_command,
    get_download_path_command,
    enqueue_image_bg_removal_command,
    enqueue_image_to_3d_object_command,
    enqueue_image_to_gaussian_command,
    estimate_image_cost_command,
    estimate_splat_cost_command,
    estimate_video_cost_command,
    estimate_audio_cost_command,
    estimate_mesh_cost_command,
    list_image_models_command,
    list_video_models_command,
    flip_image,
    generate_image_command,
    generate_video_command,
    generate_splat_command,
    generate_audio_command,
    generate_mesh_command,
    get_app_info_command,
    get_app_preferences_command,
    get_provider_order_command,
    get_task_queue_command,
    provider_clear_command,
    provider_list_command,
    provider_set_api_key_command,
    grok_clear_credentials_command,
    grok_get_credential_info_command,
    grok_open_login_command,
    load_without_cors_command,
    mark_task_as_dismissed_command,
    media_file_delete_command,
    midjourney_clear_credentials_command,
    midjourney_get_credential_info_command,
    midjourney_open_login_command,
    open_sora_login_command,
    platform_info_command,
    pod_mode_add_storage_origin_command,
    pod_mode_consume_fresh_command,
    pod_mode_credentials_cleared_command,
    pod_mode_enter_command,
    pod_mode_leave_command,
    pod_mode_reload_command,
    pod_mode_sign_in_again_command,
    pod_choose_save_folder_command,
    pod_close_save_folder_command,
    pod_save_file_command,
    set_provider_order_command,
    sora_get_credential_info_command,
    sora_logout_command,
    storyteller_get_login_session_command,
    storyteller_password_login_command,
    storyteller_password_signup_command,
    storyteller_create_login_challenge_command,
    storyteller_poll_login_challenge_command,
    storyteller_cancel_login_challenge_command,
    storyteller_get_credits_command,
    storyteller_get_subscription_command,
    storyteller_open_credits_purchase_command,
    storyteller_open_customer_portal_cancel_plan_command,
    storyteller_open_customer_portal_manage_plan_command,
    storyteller_open_customer_portal_switch_plan_command,
    storyteller_open_customer_portal_update_payment_method_command,
    storyteller_open_subscription_purchase_command,
    storyteller_purge_credentials_command,
    tasks_nuke_all_command,
    update_app_preferences_command,
    worldlabs_clear_credentials_command,
    worldlabs_get_credential_info_command,
    worldlabs_open_login_command,
    worldlabs_receive_bearer_command,
  ]);

  let app = builder.build(context)
    .expect("error while building tauri application");
  app.run(|handle, event| {
    let updates = handle.state::<Arc<updates::Updates>>();
    match event {
      tauri::RunEvent::ExitRequested { api, code, .. }
        if pod_mode::should_prevent_exit(
          handle.state::<Arc<PodModeState>>().rebuilding(),
          updates.prevents_exit(),
          code,
        ) =>
      {
        api.prevent_exit()
      }
      tauri::RunEvent::Exit => updates.finish(),
      _ => {}
    }
  });
}

/// The scheme the Solid sign-in callback returns on is the app identifier (the
/// `plugins.deep-link` entry of each config file; a test keeps them equal). Only the dev
/// overlays' identifier ends in `.dev`.
fn is_dev_identifier(identifier: &str) -> bool {
  identifier.ends_with(".dev")
}

/// Registers the DEV scheme with the OS at run time on Linux and Windows. There the OS learns a
/// scheme from the installer (registry key, `.desktop` file), and a dev run is never installed,
/// so the sign-in callback would have nowhere to go. The pinned tauri-plugin-deep-link 2.4.10
/// documents `register`/`register_all` for an app that was not installed properly; Linux needs
/// `xdg-mime` and `update-desktop-database`, and macOS reads the bundle (unsupported). Only a dev
/// identifier registers, and only its own scheme, so a debug binary built from the release config
/// never takes over an installed release build's `ai.artcraft.app`. `is_registered` is asked
/// first (and the handler file must name this very binary) so the two tools are not run at every
/// start. A release AppImage registers only when the person enters pod mode (see
/// `register_appimage_deep_link`), never at start.
#[cfg(any(windows, target_os = "linux"))]
fn register_dev_deep_links(app: &tauri::AppHandle) {
  use tauri_plugin_deep_link::DeepLinkExt;
  let identifier = app.config().identifier.clone();
  if !is_dev_identifier(&identifier) {
    return;
  }
  let links = app.deep_link();
  // `is_registered` on Linux only checks that a handler file of the binary's NAME is the default,
  // and every checkout's dev binary has the same name, so a registration left by another build
  // would be kept for ever. Register again unless the file points at THIS binary.
  if links.is_registered(&identifier).unwrap_or(false) && registered_command_is_this_binary(app) {
    // A handler written before the quotes were dropped still needs it.
    unquote_handler_exec(app);
    return;
  }
  match links.register(&identifier) {
    Ok(()) => unquote_handler_exec(app),
    Err(err) => warn!("Could not register the dev URL scheme with the OS: {err}"),
  }
}

/// A release AppImage is not installed, so the OS has no handler for the sign-in callback and
/// sign-in would never finish. Called when the person accepts the enter-pod-mode dialog, which
/// told them this happens (`APPIMAGE_ENTER_NOTE`): the plugin writes a per-user handler file that
/// starts this AppImage file. Asked again on every enter, so an AppImage that was moved points
/// the handler at its new place. Does nothing outside an AppImage or for a dev identifier.
#[cfg(target_os = "linux")]
pub fn register_appimage_deep_link(app: &tauri::AppHandle) {
  use tauri_plugin_deep_link::DeepLinkExt;
  if !is_appimage_release(app) {
    return;
  }
  let identifier = app.config().identifier.clone();
  let links = app.deep_link();
  if links.is_registered(&identifier).unwrap_or(false) && registered_command_is_this_binary(app) {
    // A handler written before the quotes were dropped still needs it.
    unquote_handler_exec(app);
    return;
  }
  match links.register(&identifier) {
    Ok(()) => {
      unquote_handler_exec(app);
      info!("Registered the {identifier} link handler for this user so pod sign-in can finish");
    }
    Err(err) => warn!("Could not register the sign-in link for this AppImage: {err}"),
  }
}

#[cfg(not(target_os = "linux"))]
pub fn register_appimage_deep_link(_app: &tauri::AppHandle) {}

/// Whether this run is a release build started from an AppImage file.
#[cfg(target_os = "linux")]
pub fn is_appimage_release(app: &tauri::AppHandle) -> bool {
  app.env().appimage.is_some() && !is_dev_identifier(&app.config().identifier)
}

/// An AppImage only exists on Linux, and so does the field that names it.
#[cfg(not(target_os = "linux"))]
pub fn is_appimage_release(_app: &tauri::AppHandle) -> bool {
  false
}

/// What the enter-pod-mode dialog adds in an AppImage, before `register_appimage_deep_link` runs.
/// The file is in `~/.local/share/applications`; deleting it undoes it.
pub const APPIMAGE_ENTER_NOTE: &str = "ArtCraft also adds a small file to your user account \
so that your browser can bring you back here.";

/// Whether the handler file the plugin wrote on Linux names the running program: the AppImage
/// file when there is one (the plugin writes that, not the binary inside the mount), otherwise
/// the binary. Windows' check already compares the full path, so there it is always true.
#[cfg(target_os = "linux")]
fn registered_command_is_this_binary(app: &tauri::AppHandle) -> bool {
  let Some((file, program)) = handler_file_and_program(app) else { return false };
  std::fs::read_to_string(file).is_ok_and(|text| desktop_exec_matches(&text, &program))
}

/// The handler file the plugin writes on Linux (named after the binary) and the program its
/// `Exec` starts: the AppImage file when there is one, otherwise the binary.
#[cfg(target_os = "linux")]
fn handler_file_and_program(app: &tauri::AppHandle) -> Option<(std::path::PathBuf, String)> {
  use tauri::Manager;
  let exe = tauri::utils::platform::current_exe().ok()?;
  let name = exe.file_name()?.to_string_lossy().to_string();
  let dir = app.path().data_dir().ok()?;
  let program = app.env().appimage.unwrap_or_else(|| exe.clone().into_os_string());
  Some((dir.join("applications").join(format!("{name}-handler.desktop")), program.to_string_lossy().to_string()))
}

#[cfg(windows)]
fn registered_command_is_this_binary(_app: &tauri::AppHandle) -> bool {
  true
}

/// The plugin writes `Exec="<program>" %u`; `unquote_handler_exec` may have dropped the quotes.
#[cfg(any(test, target_os = "linux"))]
fn desktop_exec_matches(desktop_file: &str, exe: &str) -> bool {
  let quoted = format!("Exec=\"{exe}\" %u");
  let plain = format!("Exec={exe} %u");
  desktop_file.lines().any(|line| line.trim() == quoted || line.trim() == plain)
}

/// xdg-open without a desktop environment (its generic mode, xdg-utils 1.1.3) runs the `Exec`
/// line with the quotes kept as part of the program name, so the plugin's `Exec="<program>" %u`
/// never starts and sign-in cannot finish there. When the path needs no quoting, write it bare,
/// which every opener reads the same way. A path with spaces or shell characters keeps the quotes.
#[cfg(target_os = "linux")]
fn unquote_handler_exec(app: &tauri::AppHandle) {
  let Some((file, program)) = handler_file_and_program(app) else { return };
  let Ok(text) = std::fs::read_to_string(&file) else { return };
  let Some(bare) = unquoted_exec(&text, &program) else { return };
  // Written beside it and renamed over it, so an opener never reads half a file.
  let staged = file.with_extension("desktop.tmp");
  if let Err(err) = std::fs::write(&staged, bare).and_then(|()| std::fs::rename(&staged, &file)) {
    let _ = std::fs::remove_file(&staged);
    warn!("Could not simplify the link handler's command line: {err}");
  }
}

#[cfg(windows)]
fn unquote_handler_exec(_app: &tauri::AppHandle) {}

/// The handler file with `Exec="<program>" %u` written bare, or `None` when there is no such
/// line or the path holds anything but plain path characters.
#[cfg(any(test, target_os = "linux"))]
fn unquoted_exec(desktop_file: &str, program: &str) -> Option<String> {
  let plain = !program.is_empty()
    && program.chars().all(|c| c.is_ascii_alphanumeric() || "/._+-".contains(c));
  let quoted = format!("Exec=\"{program}\" %u");
  if !plain || !desktop_file.lines().any(|line| line.trim() == quoted) {
    return None;
  }
  let lines: Vec<String> = desktop_file
    .lines()
    .map(|line| if line.trim() == quoted { format!("Exec={program} %u") } else { line.to_string() })
    .collect();
  Some(lines.join("\n") + if desktop_file.ends_with('\n') { "\n" } else { "" })
}

#[cfg(not(any(windows, target_os = "linux")))]
fn register_dev_deep_links(_app: &tauri::AppHandle) {}

#[cfg(test)]
mod deep_link_tests {
  use super::{desktop_exec_matches, is_dev_identifier, unquoted_exec};

  #[test]
  fn a_handler_file_that_names_another_binary_is_not_this_ones_registration() {
    let file = "[Desktop Entry]\nName=ArtCraft\nExec=\"/work/a/target/debug/artcraft\" %u\nMimeType=x-scheme-handler/ai.artcraft.app.dev;\n";
    assert!(desktop_exec_matches(file, "/work/a/target/debug/artcraft"));
    assert!(!desktop_exec_matches(file, "/work/b/target/debug/artcraft"));
    assert!(!desktop_exec_matches("", "/work/a/target/debug/artcraft"));
    let bare = "[Desktop Entry]\nExec=/work/a/target/debug/artcraft %u\n";
    assert!(desktop_exec_matches(bare, "/work/a/target/debug/artcraft"));
  }

  #[test]
  fn a_plain_handler_path_loses_its_quotes_and_any_other_keeps_them() {
    let app = "/home/a/Apps/ArtCraft_0.1.0_amd64.AppImage";
    let file = format!("[Desktop Entry]\nName=ArtCraft\nExec=\"{app}\" %u\nMimeType=x-scheme-handler/ai.artcraft.app;\n");
    let bare = unquoted_exec(&file, app).unwrap();
    assert!(bare.contains(&format!("\nExec={app} %u\n")) && !bare.contains('"'));
    assert!(bare.contains("MimeType=") && bare.ends_with('\n'));
    assert!(desktop_exec_matches(&bare, app));
    for odd in ["/home/a/My Apps/ArtCraft.AppImage", "/home/a/$x.AppImage", "/home/a/a\"b", "/home/a/100%.AppImage"] {
      let file = format!("[Desktop Entry]\nExec=\"{odd}\" %u\n");
      assert_eq!(unquoted_exec(&file, odd), None, "{odd}");
    }
    assert_eq!(unquoted_exec(&file, "/elsewhere/ArtCraft.AppImage"), None);
  }

  /// The sign-in redirect is `<identifier>:/oauth/callback`, so the scheme each config registers
  /// must equal its identifier, and only the dev overlays may use a `.dev` one.
  #[test]
  fn every_config_registers_exactly_its_own_identifier_as_the_scheme() {
    for conf in ["tauri.conf.json", "tauri-mac.conf.json", "tauri-dev-hot-reload.conf.json", "tauri-dev-static.conf.json", "tauri-solid-preview.conf.json"] {
      let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join(conf);
      let value: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
      let identifier = value["identifier"].as_str().unwrap_or_else(|| panic!("{conf}: no identifier"));
      assert_eq!(value.pointer("/plugins/deep-link/desktop/schemes").unwrap(), &serde_json::json!([identifier]), "{conf}");
      assert_eq!(is_dev_identifier(identifier), conf.contains("dev"), "{conf}");
    }
  }
}
