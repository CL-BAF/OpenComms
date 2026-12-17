// Native IPC relays to the coordinator. Backend validation remains authoritative.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod bridge_io;
mod coordinator;
mod dispatch;
mod storage;

use dispatch::{BridgeError, Dispatch};
use serde_json::Value;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use storage::WindowState;
use tauri::Manager;

/// Explicit operation surface mirrored by src/orchestrator/bridge.ts.
/// Unknown commands and arbitrary URLs are refused; no generic proxy.
const ALLOWED_COMMANDS: &[&str] = &[
    "nodes_list",
    "agents_list",
    "tasks_list",
    "events_list",
    "trust_view",
    "sessions_list",
    "session_members",
    "session_detail",
    "session_join_command",
    "capabilities",
    "workspace_state",
    "integrations_list",
    "integrations_overview",
    "diagnostics",
    "runtimes_list",
    "audit_log",
    "task_get",
    "context_list",
    "context_handoff",
    "permissions_list",
    "integration_bootstrap",
    "team_template_list",
    "messages_list",
    "scheduler_status",
    "workflows_list",
    "workspace_changes",
    "diagnostic_export",
    "session_create",
    "session_save",
    "session_resume",
    "session_delete",
    "session_pause",
    "session_unpause",
    "member_remove",
    "agent_create",
    "agent_link",
    "emergency_stop",
    "agent_stop",
    "agent_restart",
    "task_assign",
    "task_transition",
    "task_reassign",
    "team_template_save",
    "team_template_delete",
    "context_add",
    "node_approve",
    "node_revoke",
    "workspace_select",
    "integration_action",
    "permission_respond",
    "message_send",
    "delivery_resolve",
    "scheduler_configure",
    "task_plan",
    "task_schedule",
    "workflow_create",
    "member_role",
    "session_limits",
];

/// A picker returns a candidate only. workspace_select performs validation.
#[tauri::command]
async fn pick_project() -> Result<Option<String>, String> {
    static PICKER_OPEN: AtomicBool = AtomicBool::new(false);
    if PICKER_OPEN.swap(true, Ordering::AcqRel) {
        return Err("The project picker is already open.".into());
    }
    let selected = tauri::async_runtime::spawn_blocking(|| {
        rfd::FileDialog::new()
            .set_title("Choose an OpenComms project directory")
            .pick_folder()
    })
    .await;
    PICKER_OPEN.store(false, Ordering::Release);
    selected
        .map_err(|_| "Project picker could not be opened.".to_string())?
        .map(|path| {
            path.into_os_string()
                .into_string()
                .map_err(|_| "Select a project with a UTF-8 path.".to_string())
        })
        .transpose()
}

#[tauri::command]
async fn orchestrator_invoke(
    state: tauri::State<'_, Arc<Dispatch>>,
    cmd: String,
    args: Value,
) -> Result<Value, BridgeError> {
    // Admit into the bounded FIFO before scheduling a blocking waiter.
    let pending = state.submit(cmd, args)?;
    let id = pending.id.clone();
    let operation = pending.cmd.clone();
    tauri::async_runtime::spawn_blocking(move || pending.receive())
        .await
        .map_err(|_| {
            BridgeError::new(
                "failed",
                "Native worker stopped. Check the operation result before retrying.",
                &id,
                &operation,
                "unknown",
            )
        })?
}

#[cfg(all(windows, test))]
#[path = "../../tests/hidden_webview.rs"]
mod hidden_webview;

fn native_builder(
    connection: Arc<Dispatch>,
    save: Result<std::path::PathBuf, String>,
) -> tauri::Builder<tauri::Wry> {
    tauri::Builder::default()
        .manage(connection)
        .invoke_handler(tauri::generate_handler![orchestrator_invoke, pick_project])
        .on_window_event(move |window, event| {
            if window.label() != "main"
                || !matches!(event, tauri::WindowEvent::CloseRequested { .. })
            {
                return;
            }
            let Ok(directory) = save.as_ref() else { return };
            if window.is_minimized().unwrap_or(true) {
                return;
            }
            if let (Ok(physical), Ok(scale), Ok(maximized)) = (
                window.inner_size(),
                window.scale_factor(),
                window.is_maximized(),
            ) {
                let logical = physical.to_logical::<u32>(scale);
                let geometry = if maximized {
                    let normal = WindowState::load(directory).unwrap_or(WindowState {
                        width: 1280,
                        height: 800,
                        maximized: false,
                    });
                    WindowState {
                        maximized,
                        ..normal
                    }
                } else {
                    WindowState {
                        width: logical.width,
                        height: logical.height,
                        maximized,
                    }
                };
                if geometry.save(directory).is_err() {
                    storage::log(directory, "window settings could not be saved");
                }
            }
        })
}

fn main() {
    let runtime = storage::runtime_directory();
    let connection = Arc::new(coordinator::desktop_bridge(
        runtime.clone(),
        ALLOWED_COMMANDS,
    ));
    let shutdown = Arc::clone(&connection);
    let restore = runtime.clone();
    let app = native_builder(connection, runtime.clone())
        .setup(move |app| {
            if let (Some(window), Ok(directory)) =
                (app.get_webview_window("main"), restore.as_ref())
            {
                let saved = WindowState::load(directory).unwrap_or(WindowState {
                    width: 1280,
                    height: 800,
                    maximized: false,
                });
                // Restore size only. Never strand the window on a disconnected display.
                if let Ok(Some(monitor)) = window.current_monitor() {
                    let available = monitor.size().to_logical::<f64>(monitor.scale_factor());
                    let size = tauri::LogicalSize::new(
                        f64::from(saved.width).min((available.width - 32.0).max(720.0)),
                        f64::from(saved.height).min((available.height - 80.0).max(480.0)),
                    );
                    let _ = window.set_size(size);
                    let _ = window.center();
                }
                if saved.maximized {
                    let _ = window.maximize();
                }
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("OpenComms desktop initialization failed");
    app.run(move |_app, event| {
        if matches!(event, tauri::RunEvent::Exit) && !shutdown.shutdown() {
            if let Ok(directory) = runtime.as_ref() {
                storage::log(directory, "coordinator shutdown deadline exceeded");
            }
        }
    });
}
