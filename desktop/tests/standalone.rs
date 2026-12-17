//! Included by the isolated transport harness only when the operator supplies
//! a trusted standalone build. Uses the production Rust child launcher.
use crate::coordinator::desktop_bridge;
use crate::dispatch::Dispatch;
use crate::storage;
use crate::PROBE_COMMANDS;
use serde_json::{json, Value};
use std::fs;
use std::path::Path;

fn call(queue: &Dispatch, name: &str, args: Value) -> Value {
    let request = queue.submit(name.to_string(), args).unwrap();
    let id = request.id.clone();
    let reply = request.receive().unwrap();
    assert_eq!(reply["id"], id);
    assert_eq!(reply["request_id"], id);
    assert_eq!(reply["operation"], name);
    reply
}

fn data(queue: &Dispatch, name: &str, args: Value) -> Value {
    let mut reply = call(queue, name, args);
    assert_eq!(reply["ok"], true, "operation {name} was refused");
    reply["data"].take()
}

fn channels(project: &Path) -> Value {
    let file = project.join(".opencomms").join("state.json");
    let bytes = fs::read(file).unwrap();
    let mut document: Value = serde_json::from_slice(&bytes).unwrap();
    document["channels"].take()
}

#[test]
fn standalone_bridge_persists_only_authorized_workspace_changes_and_stops_cleanly() {
    let fixture = storage::tests::Fixture::new();
    let first = fixture.0.join("first project");
    let second = fixture.0.join("second project");
    fs::create_dir(&first).unwrap();
    fs::create_dir(&second).unwrap();
    let profile = storage::runtime_directory().unwrap();
    let launch = || desktop_bridge(Ok(profile.clone()), PROBE_COMMANDS);
    let install = std::env::current_exe()
        .unwrap()
        .parent()
        .unwrap()
        .to_owned();
    let queue = launch();
    assert!(queue.submit("unsupported".into(), json!({})).is_err());
    let initial = data(&queue, "workspace_state", json!({}));
    assert!(initial["current_project"].is_null());
    assert_eq!(
        call(&queue, "session_create", json!({"name":"unselected"}))["ok"],
        false
    );
    let active = data(&queue, "workspace_select", json!({"path": first}));
    let first_epoch = active["project_epoch"].as_str().unwrap();
    let diagnostics = data(&queue, "diagnostics", json!({}));
    assert_eq!(diagnostics["version"], env!("CARGO_PKG_VERSION"));
    assert!(diagnostics["port"].is_null());
    data(
        &queue,
        "session_create",
        json!({"name":"one","__workspace_epoch":first_epoch}),
    );
    let initial_channels = channels(&first);
    assert_eq!(initial_channels["one"]["members"], json!([]));
    let other = data(
        &queue,
        "workspace_select",
        json!({"path":second,"__workspace_epoch":first_epoch}),
    );
    let second_epoch = other["project_epoch"].as_str().unwrap();
    assert_ne!(first_epoch, second_epoch);
    let stale = call(
        &queue,
        "session_create",
        json!({"name":"unexpected","__workspace_epoch":first_epoch}),
    );
    assert_eq!(stale["ok"], false);
    assert_eq!(stale["code"], "temporarily_unavailable");
    data(
        &queue,
        "session_create",
        json!({"name":"two","__workspace_epoch":second_epoch}),
    );
    assert!(queue.shutdown());
    assert_eq!(channels(&first), initial_channels);
    let final_channels = channels(&second);
    assert_eq!(final_channels.as_object().unwrap().len(), 1);
    assert_eq!(final_channels["two"]["members"], json!([]));

    let restarted = launch();
    let workspace = data(&restarted, "workspace_state", json!({}));
    assert_eq!(workspace["current_project"], json!(second));
    assert_ne!(workspace["project_epoch"], second_epoch);
    let stale = call(
        &restarted,
        "session_create",
        json!({"name":"unexpected","__workspace_epoch":second_epoch}),
    );
    assert_eq!(stale["ok"], false);
    assert_eq!(channels(&second), final_channels);
    assert!(restarted.shutdown());
    assert!(!install.join(".opencomms").exists());
    assert!(!profile.join(".opencomms").join("state.json").exists());
    let events = fs::read_to_string(profile.join("logs").join("bridge.log")).unwrap();
    assert_eq!(events.matches("coordinator connected").count(), 2);
    assert_eq!(events.matches("coordinator closed cleanly").count(), 2);
}
