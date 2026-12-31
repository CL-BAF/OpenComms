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

// Exercise the shipped coordinator through the Rust dispatcher, including
// when WebView2/WebKit cannot start on a build host. Never start a listener.
fn provision_node(queue: &Dispatch) -> Value {
    let root = std::env::current_dir().unwrap();
    assert!(root.parent().unwrap().ends_with("test/output"));
    assert!(root
        .file_name()
        .unwrap()
        .to_string_lossy()
        .starts_with("desktop-bridge-"));
    let profile = root.join("private profile");
    for key in ["HOME", "USERPROFILE", "LOCALAPPDATA", "APPDATA"] {
        assert_eq!(std::env::var_os(key).as_deref(), Some(profile.as_os_str()));
    }
    assert_eq!(
        std::env::var_os("OPENCOMMS_CONFIG_DIR").as_deref(),
        Some(profile.join("settings").as_os_str())
    );
    let fresh = data(queue, "network_status", json!({}));
    assert_eq!(fresh["initialized"], false);
    let mut setup = json!({
        "policy":fresh["policy"], "method":"node.init",
        "params":{"name":"desktop-test","confirm":false}
    });
    assert_eq!(call(queue, "network_action", setup.clone())["ok"], false);
    setup["params"]["confirm"] = json!(true);
    let node = data(queue, "network_action", setup);
    assert_eq!(node["host"], "127.0.0.1");
    assert_eq!(node["listening"], false);
    assert!(node["node"].is_string());
    let member = data(
        queue,
        "network_action",
        json!({
            "policy":node["policy"], "method":"agents.register",
            "params":{"agent":"writer","confirm":true}
        }),
    );
    let mut channel = json!({
        "policy":node["policy"], "method":"channels.create",
        "params":{"channel":"desktop/review","confirm":true}
    });
    assert_eq!(
        call(queue, "network_action", channel.clone())["code"],
        "snapshot_changed"
    );
    channel["policy"] = data(queue, "network_status", json!({}))["policy"].clone();
    data(queue, "network_action", channel);
    let status = data(queue, "network_status", json!({}));
    assert!(status["agents"][0].get("file").is_none());
    let export = data(
        queue,
        "network_profile",
        json!({
            "policy":status["policy"], "agent":"writer","client":"api"
        }),
    );
    let options: Value = serde_json::from_str(export["content"].as_str().unwrap()).unwrap();
    assert_eq!(options["credential"], member["file"]);
    for operation in ["network_tasks", "network_history"] {
        let page = data(
            queue,
            operation,
            json!({
                "policy":status["policy"], "channel":"desktop/review"
            }),
        );
        assert_eq!(page["items"], json!([]));
    }
    node["node"].clone()
}

// Only in the disposable test project, between two coordinator launches.
// Preserve the real journal version, project and local-node identity.
fn interrupted_creation(project: &Path) -> String {
    let mut process = std::process::Command::new(std::env::var_os("OPENCOMMS_TEST_NODE").unwrap());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        process.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    let mut child = process.args(["-e", "process.exit(0)"]).spawn().unwrap();
    let pid = child.id();
    assert!(child.wait().unwrap().success());
    let file = project.join(".opencomms").join("orchestrator.json");
    let mut state: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
    let id = "agt_0123456789abcdef01234567";
    assert_eq!(state["agents"], json!([]));
    state["agents"] = json!([{
        "id": id, "name": "Interrupted", "host": "acp", "runtime": "acp",
        "node_id": state["local_node_id"], "worktree": project,
        "role": "Worker", "role_prompt": "Local fixture", "model": null,
        "status": "starting", "host_session_id": "fixture-identity",
        "spawn_cmd_redacted": "fixture", "member_id": "managed_fixture",
        "designated": null, "channel_ids": [], "created_at": 1234,
        "last_heartbeat": null, "restart_count": 0, "lifecycle_owner_pid": pid
    }]);
    fs::write(file, serde_json::to_vec(&state).unwrap()).unwrap();
    id.into()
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
    let node = provision_node(&queue);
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
    assert_eq!(data(&queue, "agents_list", json!({}))["agents"], json!([]));
    assert!(queue.shutdown());
    assert_eq!(channels(&first), initial_channels);
    let final_channels = channels(&second);
    assert_eq!(final_channels.as_object().unwrap().len(), 1);
    assert_eq!(final_channels["two"]["members"], json!([]));

    let agent_id = interrupted_creation(&second);
    let restarted = launch();
    let workspace = data(&restarted, "workspace_state", json!({}));
    assert_eq!(data(&restarted, "network_status", json!({}))["node"], node);
    for project in [&first, &second] {
        assert!(!project.join(".opencomms/network").exists());
    }
    assert_eq!(workspace["current_project"], json!(second));
    assert_ne!(workspace["project_epoch"], second_epoch);
    let stale = call(
        &restarted,
        "session_create",
        json!({"name":"unexpected","__workspace_epoch":second_epoch}),
    );
    assert_eq!(stale["ok"], false);
    assert_eq!(channels(&second), final_channels);
    let agents = data(&restarted, "agents_list", json!({}));
    let agent = &agents["agents"][0];
    assert_eq!(agent["id"], agent_id);
    assert_eq!(agent["lifecycle_recovery"]["eligible"], true);
    assert!(agent.get("lifecycle_owner_pid").is_none());
    let mut decision = json!({
        "__workspace_epoch": workspace["project_epoch"], "agent_id": agent_id,
        "expected_agent": agent["identity_revision"],
        "expected_operation": agent["lifecycle_recovery"]["revision"],
        "confirm": false
    });
    assert_eq!(
        call(&restarted, "agent_recover", decision.clone())["ok"],
        false
    );
    decision["confirm"] = json!(true);
    let receipt = data(&restarted, "agent_recover", decision.clone());
    assert_eq!(receipt["agent_id"], agent_id);
    assert_eq!(receipt["recovered"], true);
    assert_eq!(receipt["kind"], "create");
    assert_eq!(
        call(&restarted, "agent_recover", decision)["code"],
        "snapshot_changed"
    );
    let final_agents = data(&restarted, "agents_list", json!({}));
    let retained = &final_agents["agents"][0];
    assert_eq!(retained["status"], "failed");
    assert_eq!(retained["host_session_id"], "fixture-identity");
    assert_eq!(retained["member_id"], "managed_fixture");
    assert!(retained["lifecycle_recovery"].is_null());
    assert_eq!(channels(&second), final_channels);
    assert!(restarted.shutdown());
    assert!(!install.join(".opencomms").exists());
    assert!(!profile.join(".opencomms").join("state.json").exists());
    let events = fs::read_to_string(profile.join("logs").join("bridge.log")).unwrap();
    assert_eq!(events.matches("coordinator connected").count(), 2);
    assert_eq!(events.matches("coordinator closed cleanly").count(), 2);
}
