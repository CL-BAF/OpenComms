//! Opt-in only. A test executable under an isolated test/output directory
//! exercises the actual bundled UI, WebView2 and coordinator through Tauri.
use super::*;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::mpsc::sync_channel;
use std::time::{Duration, Instant};
use tauri::WebviewWindow;

fn isolated_profile() -> PathBuf {
    assert_eq!(
        std::env::var("OPENCOMMS_TEST_HIDDEN_WEBVIEW").as_deref(),
        Ok("1")
    );
    assert_eq!(std::env::var("OPENCOMMS_NO_SPAWN").as_deref(), Ok("1"));
    let root = std::env::current_dir().unwrap();
    assert!(root
        .file_name()
        .unwrap()
        .to_string_lossy()
        .starts_with("desktop-bridge-"));
    assert!(root.parent().unwrap().ends_with("test/output"));
    let profile = root.join("private profile");
    for name in ["LOCALAPPDATA", "APPDATA", "USERPROFILE", "HOME"] {
        assert_eq!(std::env::var_os(name).as_deref(), Some(profile.as_os_str()));
    }
    let exe = std::env::current_exe().unwrap();
    let dir = root.join("Install with spaces");
    assert_eq!(
        fs::canonicalize(exe.parent().unwrap()).unwrap(),
        fs::canonicalize(&dir).unwrap()
    );
    let coordinator = fs::symlink_metadata(dir.join("opencomms-coordinator.exe")).unwrap();
    assert!(coordinator.is_file() && !storage::is_link(&coordinator));
    assert!(!storage::is_link(&fs::symlink_metadata(&profile).unwrap()));
    let browser = profile.join("webview");
    assert_eq!(
        std::env::var_os("WEBVIEW2_USER_DATA_FOLDER").as_deref(),
        Some(browser.as_os_str())
    );
    fs::create_dir(&browser).unwrap();
    profile
}

fn run_workflow(window: &WebviewWindow, project: &Path) -> Result<(), String> {
    let replacement = project.with_file_name("alternate project");
    fs::create_dir(&replacement).map_err(|_| "Cannot create alternate test project")?;
    let probe = format!(
        "({})({},{})",
        include_str!("hidden-webview.js"),
        serde_json::to_string(project).unwrap(),
        serde_json::to_string(&replacement).unwrap()
    );
    let until = Instant::now() + Duration::from_secs(40);
    let mut stage = "boot".to_string();
    while Instant::now() < until {
        if window.is_visible().unwrap_or(true) {
            return Err("expected an invisible test window".into());
        }
        let (send, read) = sync_channel(1);
        window
            .eval_with_callback(probe.clone(), move |response| {
                let _ = send.send(response);
            })
            .map_err(|_| "WebView2 evaluation unavailable")?;
        let response = read
            .recv_timeout(Duration::from_secs(5))
            .map_err(|_| "WebView2 response timeout")?;
        if let Ok(label) = serde_json::from_str::<String>(&response) {
            if label == "passed" {
                eprintln!("Hidden WebView2 reached clean IPC recovery.");
                return Ok(());
            }
            // The page returns checkpoint labels only, never rendered content or paths.
            if label.len() <= 64 && label.bytes().all(|b| b.is_ascii_lowercase() || b == b'-') {
                if label.starts_with("failed-") {
                    return Err(label);
                }
                if stage != label {
                    eprintln!("Hidden WebView2 checkpoint {label}");
                    stage = label;
                }
            }
        }
        std::thread::sleep(Duration::from_millis(150));
    }
    Err(format!("WebView2 timed out at {stage}"))
}

#[test]
#[ignore = "Run scripts/test-desktop-bridge.mjs --webview with an isolated adjacent coordinator"]
fn bundled_workflow() {
    let profile = isolated_profile();
    eprintln!("Hidden WebView2 profile checked.");
    let project = profile.join("test project");
    fs::create_dir(&project).unwrap();
    let runtime = storage::runtime_directory().unwrap();
    let queue = Arc::new(coordinator::desktop_bridge(
        Ok(runtime.clone()),
        ALLOWED_COMMANDS,
    ));
    let mut context = tauri::generate_context!();
    let windows = &mut context.config_mut().app.windows;
    assert_eq!(windows.len(), 1);
    // Never allow an automatically created window or a default OS profile.
    let mut config = windows.pop().unwrap();
    assert_eq!(config.label, "main");
    config.visible = false;
    config.focus = false;
    config.skip_taskbar = true;
    let (send, receive) = sync_channel(1);
    let selected = project.clone();
    let app = native_builder(Arc::clone(&queue), Ok(runtime.clone()))
        .any_thread()
        .setup(move |app| {
            // Build away from synchronous event handlers on Windows. WebView2
            // initialization needs the native event loop to keep processing.
            let handle = app.handle().clone();
            let worker = std::thread::Builder::new()
                .name("hidden-webview-test".into())
                .spawn(move || {
                    eprintln!("Creating hidden WebView2.");
                    let window = tauri::WebviewWindowBuilder::from_config(&handle, &config)
                        .and_then(|builder| {
                            builder
                                .visible(false)
                                .focused(false)
                                .focusable(false)
                                .skip_taskbar(true)
                                .data_directory(profile.join("webview"))
                                .build()
                        });
                    let Ok(window) = window else {
                        handle.exit(2);
                        return Err("WebView2 creation failed".to_string());
                    };
                    eprintln!("Hidden WebView2 created.");
                    // This test supplies its own setup hook. Exercise the same
                    // placement path, always with maximization disabled.
                    let normal=WindowState{width:1024,height:680,maximized:false};
                    let result=restore_window(&window,normal)
                        .map_err(|_|"Hidden window placement failed".to_string())
                        .and_then(|()|{
                            if !matches!(window.is_visible(),Ok(false)){
                                return Err("The test window must stay hidden".to_string());
                            }
                            if !matches!(window.inner_size(),Ok(size) if size.width>0 && size.height>0){
                                return Err("Hidden window has no usable content area".to_string());
                            }
                            eprintln!("Hidden window placement applied.");
                            run_workflow(&window,&selected)
                        });
                    eprintln!("Closing hidden WebView2.");
                    let closed = window.close();
                    drop(window);
                    if closed.is_err() {
                        handle.exit(2);
                        return Err("WebView2 close failed".to_string());
                    }
                    drop(handle);
                    result
                })?;
            send.send(worker).expect("retain the WebView2 test worker");
            Ok(())
        })
        .build(context)
        .expect("create hidden WebView2");
    eprintln!("Running hidden app.");
    let exit = app.run_return(|_, _| {});
    eprintln!("Hidden app exited.");
    let worker = receive
        .recv_timeout(Duration::from_secs(2))
        .expect("hidden workflow stopped");
    let result = worker.join().expect("WebView2 worker stopped unexpectedly");
    let stopped = queue.shutdown();
    drop(queue);
    result.expect("native checks");
    assert!(stopped);
    assert_eq!(exit, 0);
    let state: Value =
        serde_json::from_slice(&fs::read(project.join(".opencomms/state.json")).unwrap()).unwrap();
    assert_eq!(state["channels"].as_object().unwrap().len(), 1);
    assert_eq!(
        state["channels"]["hidden-check"]["members"],
        serde_json::json!([])
    );
    assert!(!runtime.join(".opencomms/state.json").exists());
    assert!(WindowState::load(&runtime).is_some());
    let log = fs::read_to_string(runtime.join("logs/bridge.log")).unwrap();
    assert!(log.contains("coordinator closed cleanly"));
    assert!(!log.contains("coordinator stopped without clean EOF"));
}
