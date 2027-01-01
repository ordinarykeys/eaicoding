mod agent_context;
mod agent_runtime;
mod agent_terminal;
mod batch_edit;
mod cache_maintenance;
pub mod cli_build;
pub mod cli_project;
mod crypto;
mod deepseek_account;
mod deepseek_web;
mod desktop_menu;
mod eagent_tools;
mod easy_language_sdk;
mod ecode_lexer;
mod ecode_parser;
mod ecode_project;
mod ecode_xml;
mod efile_paths;
mod env_sync;
mod epackager;
mod gui_project;
mod history_paths;
mod jingyi_search;
mod llm_proxy;
mod local_files;
mod mcp_apps;
mod model_providers;
mod model_runtime;
pub mod process_tree;
mod project_snapshot;
mod session_history;
mod session_permissions;
mod support_library;
mod system_tray;
mod task_cancel;
mod window_controls;
mod window_effects;
mod window_xml;
mod workspace;

use agent_context::prepare_agent_context;
use crypto::{decrypt_secret, encrypt_secret};
use eagent_tools::detect_eagent_tools;
use easy_language_sdk::{probe_easy_language_env, scan_easy_language_env};
use ecode_parser::{
    compile_efile, export_efile_to_ecode, generate_efile_from_code, generate_efile_from_ecode,
    generate_gui_project, parse_efile, summarize_ecode_project_for_agent,
};
use jingyi_search::search_jingyi_module_rust;
use llm_proxy::{llm_proxy_request, llm_proxy_stream};
use local_files::{
    apply_text_patch_for_agent, copy_user_module_to_local, read_text_file_for_agent,
    write_text_file,
};
use task_cancel::cancel_agent_task;
use tauri::Manager;
use window_effects::setup_window_effects;

pub fn run() {
    tauri::Builder::default()
        .register_uri_scheme_protocol("mcp-app", |_ctx, request| mcp_apps::serve(request))
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            system_tray::show_main_window(app);
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .manage(workspace::Terminals::default())
        .manage(deepseek_account::AccountState::default())
        .plugin(tauri_plugin_store::Builder::default().build())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .setup(|app| {
            setup_window_effects(app);
            system_tray::setup(app.handle())?;
            desktop_menu::setup(app.handle())?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main" {
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let _ = window.hide();
                }
            } else if matches!(event, tauri::WindowEvent::Destroyed) {
                mcp_apps::release_window(window.app_handle(), window.label());
            }
        })
        .invoke_handler({
            let handler: fn(tauri::ipc::Invoke<tauri::Wry>) -> bool = tauri::generate_handler![
                parse_efile,
                desktop_menu::show_caption_menu,
                desktop_menu::exit_application,
                desktop_menu::check_application_update,
                desktop_menu::application_build_info,
                export_efile_to_ecode,
                summarize_ecode_project_for_agent,
                generate_efile_from_ecode,
                generate_efile_from_code,
                generate_gui_project,
                compile_efile,
                encrypt_secret,
                decrypt_secret,
                detect_eagent_tools,
                scan_easy_language_env,
                probe_easy_language_env,
                env_sync::sync_easy_language_env,
                env_sync::easy_language_sync_status,
                env_sync::reset_bundled_eroot,
                prepare_agent_context,
                support_library::inspect_support_library,
                project_snapshot::snapshot_project,
                project_snapshot::read_project_snapshot,
                project_snapshot::diff_project_snapshot,
                project_snapshot::restore_project_snapshot,
                session_history::session_history_checkpoint,
                session_history::session_history_prepare,
                session_history::session_history_complete,
                session_history::session_history_seal,
                session_history::session_history_restore,
                session_history::session_history_roots,
                session_history::session_history_pending_restores,
                session_history::session_history_recover_pending,
                session_history::session_history_cancel_operation,
                history_paths::session_history_native_paths,
                session_history::session_history_ack_restore,
                session_history::session_history_delete,
                session_history::session_history_delete_workspace,
                session_history::session_history_preflight_workspace_delete,
                cache_maintenance::cleanup_parse_cache,
                search_jingyi_module_rust,
                deepseek_account::deepseek_account_status,
                deepseek_account::deepseek_account_details,
                deepseek_account::deepseek_account_notices,
                deepseek_account::deepseek_account_notice_ack,
                deepseek_web::deepseek_web_request,
                deepseek_account::deepseek_account_start,
                deepseek_account::deepseek_account_cancel,
                deepseek_account::deepseek_account_logout,
                deepseek_account::deepseek_account_browser,
                deepseek_account::deepseek_account_present,
                deepseek_account::deepseek_platform_open,
                deepseek_account::deepseek_platform_layout,
                deepseek_account::deepseek_platform_close,
                model_providers::model_provider_save,
                model_providers::model_provider_remove,
                model_providers::model_provider_status,
                model_providers::model_provider_environment_status,
                model_providers::model_provider_logout,
                model_providers::model_provider_discover,
                model_runtime::model_runtime_run,
                model_runtime::model_runtime_reply,
                mcp_apps::mcp_app_register,
                mcp_apps::mcp_app_init,
                mcp_apps::mcp_app_call,
                mcp_apps::mcp_app_release,
                llm_proxy_request,
                llm_proxy_stream,
                cancel_agent_task,
                agent_runtime::agent_runtime_settings,
                agent_runtime::agent_runtime_save_settings,
                agent_runtime::agent_extensions_manage,
                agent_runtime::agent_runtime_request,
                write_text_file,
                apply_text_patch_for_agent,
                batch_edit::apply_batch_edit_for_agent,
                window_controls::read_window_controls_for_agent,
                window_controls::edit_window_controls_for_agent,
                agent_terminal::agent_terminal_open,
                agent_terminal::agent_terminal_read,
                agent_terminal::agent_terminal_write,
                agent_terminal::agent_terminal_list,
                agent_terminal::agent_terminal_close,
                read_text_file_for_agent,
                copy_user_module_to_local,
                workspace::default_workspace,
                workspace::list_workspace_directory,
                workspace::terminal_open,
                workspace::terminal_write,
                workspace::terminal_resize,
                workspace::terminal_close,
                workspace::browser_open,
                workspace::browser_layout,
                workspace::browser_action,
                workspace::browser_close,
            ];
            move |invoke: tauri::ipc::Invoke| {
                // Plugin ACL does not cover application commands by default.
                let webview_label = invoke.message.webview_ref().label();
                let command = invoke.message.command();
                let mcp_app_bridge = webview_label.starts_with("mcp-app-")
                    && matches!(command, "mcp_app_init" | "mcp_app_call");
                if webview_label != "main" && !mcp_app_bridge {
                    invoke.resolver.reject("网页无权调用桌面应用命令");
                    return true;
                }
                if webview_label == "main" {
                    if let tauri::ipc::InvokeBody::Json(payload) = invoke.message.payload() {
                        // Path-heavy commands defer their canonicalizing check to the
                        // command body, off this synchronous WebView2 callback.
                        if let Err(error) = session_permissions::check_dispatch(command, payload) {
                            invoke.resolver.reject(error);
                            return true;
                        }
                    }
                }
                handler(invoke)
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
