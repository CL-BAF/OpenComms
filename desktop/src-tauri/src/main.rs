// Native IPC relays to the coordinator. Backend validation remains authoritative.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod bridge_io;
mod coordinator;
mod dispatch;
mod storage;
mod window_layout;

use dispatch::{BridgeError, Dispatch};
use serde_json::Value;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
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
    "task_recover",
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

struct PickerPermit<'a>(&'a AtomicBool);

impl<'a> PickerPermit<'a> {
    fn acquire(open: &'a AtomicBool) -> Result<Self, String> {
        open.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map(|_| Self(open))
            .map_err(|_| "The project picker is already open.".to_string())
    }
}

impl Drop for PickerPermit<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

/// A picker returns a candidate only. workspace_select performs validation.
#[tauri::command]
async fn pick_project() -> Result<Option<String>, String> {
    static PICKER_OPEN: AtomicBool = AtomicBool::new(false);
    let permit = PickerPermit::acquire(&PICKER_OPEN)?;
    let selected = tauri::async_runtime::spawn_blocking(move || {
        // The dialog owns the permit even if the invoking page goes away.
        let _permit = permit;
        rfd::FileDialog::new()
            .set_title("Choose an OpenComms project directory")
            .pick_folder()
    })
    .await;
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

fn restore_window(window: &tauri::WebviewWindow, saved: WindowState) -> tauri::Result<()> {
    let monitor = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.primary_monitor().ok().flatten());
    if let Some(monitor) = monitor {
        let area = monitor.work_area();
        let inner = window.inner_size()?;
        let outer = window.outer_size()?;
        let frame = tauri::PhysicalSize::new(
            outer.width.saturating_sub(inner.width),
            outer.height.saturating_sub(inner.height),
        );
        if let Some(layout) = window_layout::placement(
            saved,
            area.position,
            area.size,
            frame,
            monitor.scale_factor(),
        ) {
            if let Some(minimum) = layout.reduced_minimum {
                window.set_min_size(Some(minimum))?;
            }
            window.set_size(layout.size)?;
            window.set_position(layout.origin)?;
        }
    }
    if saved.maximized {
        window.maximize()?;
    }
    Ok(())
}

fn native_builder(
    connection: Arc<Dispatch>,
    save: Result<std::path::PathBuf, String>,
) -> tauri::Builder<tauri::Wry> {
    let saved = save
        .as_deref()
        .ok()
        .and_then(WindowState::load)
        .unwrap_or_default();
    let geometry = Mutex::new(saved);
    let restore = save.clone();
    tauri::Builder::default()
        .manage(connection)
        .invoke_handler(tauri::generate_handler![orchestrator_invoke, pick_project])
        .setup(move |app| {
            if let Some(window) = app.get_webview_window("main") {
                if restore_window(&window, saved).is_err() {
                    if let Ok(directory) = restore.as_ref() {
                        storage::log(directory, "window placement unavailable");
                    }
                }
            }
            Ok(())
        })
        .on_window_event(move |window, event| {
            if window.label() != "main" {
                return;
            }
            let Ok(directory) = save.as_ref() else { return };
            let size = match event {
                tauri::WindowEvent::Resized(size) => Some(*size),
                tauri::WindowEvent::ScaleFactorChanged { new_inner_size, .. } => {
                    Some(*new_inner_size)
                }
                tauri::WindowEvent::CloseRequested { .. } => window.inner_size().ok(),
                _ => return,
            };
            // Query the OS before taking the state lock. Some platforms deliver
            // nested window events while servicing synchronous window queries.
            let normal = matches!(window.is_minimized(), Ok(false))
                && matches!(window.is_fullscreen(), Ok(false));
            if let (true, Some(size), Ok(scale), Ok(maximized)) =
                (normal, size, window.scale_factor(), window.is_maximized())
            {
                let mut last = geometry.lock().unwrap_or_else(|e| e.into_inner());
                window_layout::observe(&mut last, size, scale, maximized);
            }
            if matches!(event, tauri::WindowEvent::CloseRequested { .. }) {
                let last = *geometry.lock().unwrap_or_else(|e| e.into_inner());
                if last.save(directory).is_err() {
                    storage::log(directory, "window settings could not be saved");
                }
            }
        })
}

fn main() -> Result<(), &'static str> {
    let runtime = storage::runtime_directory();
    let connection = Arc::new(coordinator::desktop_bridge(
        runtime.clone(),
        ALLOWED_COMMANDS,
    ));
    let shutdown = Arc::clone(&connection);
    let app = native_builder(connection, runtime.clone())
        .build(tauri::generate_context!())
        .map_err(|_| {
            if let Ok(directory) = runtime.as_ref() {
                storage::log(
                    directory,
                    "desktop startup failed. Check WebView runtime and profile permissions",
                );
            }
            "OpenComms desktop startup failed. Check your WebView runtime and profile permissions."
        })?;
    app.run(move |_app, event| {
        if matches!(event, tauri::RunEvent::Exit) && !shutdown.shutdown() {
            if let Ok(directory) = runtime.as_ref() {
                storage::log(directory, "coordinator shutdown deadline exceeded");
            }
        }
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn picker_permit_belongs_to_dialog_until_completion_or_cancellation() {
        let open = AtomicBool::new(false);
        let first = PickerPermit::acquire(&open).unwrap();
        let dialog = move || drop(first);
        assert!(PickerPermit::acquire(&open).is_err());
        // A cancelled blocking job drops its captured permit even if the
        // command future is no longer polled.
        drop(dialog);
        let next = PickerPermit::acquire(&open).unwrap();
        assert!(PickerPermit::acquire(&open).is_err());
        drop(next);
        assert!(PickerPermit::acquire(&open).is_ok());
    }
}
