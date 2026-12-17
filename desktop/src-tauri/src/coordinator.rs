//! Rust alone chooses the coordinator process. Release builds only execute a
//! regular file beside this application, and always start in bootstrap mode.
use crate::bridge_io;
use crate::dispatch::{Dispatch, Reply, Request};
use crate::storage;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, SyncSender};
use std::time::{Duration, Instant};

const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
const EOF_GRACE: Duration = Duration::from_secs(2);
type Commands = &'static [&'static str];

struct Coordinator {
    child: Child,
    stdin: Option<SyncSender<bridge_io::WriteRequest>>,
    stdout: Receiver<Result<String, String>>,
    lifecycle_dir: Option<PathBuf>,
}

impl Coordinator {
    fn start(
        mut command: Command,
        allowed: Commands,
        version: &str,
        closing: &AtomicBool,
        request_deadline: Instant,
    ) -> Result<Self, String> {
        let deadline = request_deadline.min(Instant::now() + HANDSHAKE_TIMEOUT);
        if closing.load(Ordering::Acquire) || Instant::now() >= deadline {
            return Err("Coordinator startup cancelled.".into());
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000); // CREATE_NO_WINDOW
        }
        let mut child = command
            .env_remove("OPENCOMMS_VERSION")
            .env_remove("NODE_OPTIONS")
            .env_remove("NODE_PATH")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| {
                "Could not start the coordinator. Check executable permissions or repair OpenComms."
                    .to_string()
            })?;
        let (Some(stdin), Some(stdout)) = (child.stdin.take(), child.stdout.take()) else {
            let _ = child.kill();
            let _ = child.wait();
            return Err("Coordinator stdio unavailable.".into());
        };
        // Thread creation can fail under resource pressure. Dropping Child
        // alone never reaps it, so handle this before transferring ownership.
        let (Ok(writer), Ok(reader)) = (
            bridge_io::request_writer(stdin),
            bridge_io::response_reader(stdout),
        ) else {
            let _ = child.kill();
            let _ = child.wait();
            return Err(
                "Could not open coordinator pipes. Check system resources and retry.".into(),
            );
        };
        let coordinator = Self {
            child,
            stdin: Some(writer),
            stdout: reader,
            lifecycle_dir: None,
        };
        let greeting = bridge_io::receive(&coordinator.stdout, deadline, closing, "handshake")??;
        bridge_io::validate_hello(&greeting, version, allowed)?;
        coordinator.write("{\"hello_ok\":true}\n".into(), deadline, closing)?;
        Ok(coordinator)
    }

    fn write(&self, line: String, deadline: Instant, closing: &AtomicBool) -> Result<(), String> {
        let writer = self.stdin.as_ref().ok_or("Coordinator input closed.")?;
        bridge_io::write_frame(writer, line, deadline, closing)
    }

    fn relay(&mut self, req: &mut Request, closing: &AtomicBool) -> Reply {
        if closing.load(Ordering::Acquire) || req.expired() {
            return Err(req.rejected("Request expired before execution."));
        }
        if self.child.try_wait().ok() != Some(None) {
            return Err(req.rejected("Coordinator exited. Refresh before retrying."));
        }
        self.write(std::mem::take(&mut req.frame), req.deadline, closing)
            .map_err(|e| req.uncertain(e))?;
        let line = bridge_io::receive(&self.stdout, req.deadline, closing, "response")
            .and_then(|value| value)
            .map_err(|e| req.uncertain(e))?;
        bridge_io::validate_response(&line, &req.id, &req.cmd).map_err(|e| req.uncertain(e))
    }

    /// EOF lets the backend finish its current operation and release owned
    /// resources. Fall back to terminating only this exact child after grace.
    fn stop(&mut self, grace: Duration) -> bool {
        self.stdin.take();
        let deadline = Instant::now() + grace;
        loop {
            match self.child.try_wait() {
                Ok(Some(status)) => return status.success(),
                Ok(None) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(20))
                }
                _ => break,
            }
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
        false
    }
}

impl Drop for Coordinator {
    fn drop(&mut self) {
        if self.stdin.is_some() {
            let clean = self.stop(EOF_GRACE);
            if let Some(directory) = self.lifecycle_dir.as_ref() {
                storage::log(
                    directory,
                    if clean {
                        "coordinator closed cleanly"
                    } else {
                        "coordinator stopped without clean EOF"
                    },
                );
            }
        }
    }
}

fn command_for(exe_dir: &Path, runtime: &Path) -> Result<Command, String> {
    let sidecar = exe_dir.join(if cfg!(windows) {
        "opencomms-coordinator.exe"
    } else {
        "opencomms-coordinator"
    });
    let mut command = match std::fs::symlink_metadata(&sidecar) {
        Ok(metadata) if metadata.is_file() && !storage::is_link(&metadata) => Command::new(sidecar),
        #[cfg(debug_assertions)]
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let root = Path::new(env!("CARGO_MANIFEST_DIR"))
                .ancestors()
                .nth(2)
                .ok_or("Cannot locate development checkout.")?;
            let script = root.join("dist").join("cli").join("main.js");
            if !script.is_file() {
                return Err("Development coordinator missing. Build the public CLI first.".into());
            }
            let mut command = Command::new(if cfg!(windows) { "node.exe" } else { "node" });
            command.arg(script);
            command
        }
        _ => {
            return Err(
                "Bundled coordinator missing or linked. Repair or reinstall OpenComms.".into(),
            )
        }
    };
    command
        .current_dir(runtime)
        .arg("bridge")
        .arg("--project")
        .arg(runtime)
        .arg("--bootstrap");
    Ok(command)
}

pub fn desktop_bridge(runtime: Result<PathBuf, String>, allowed: Commands) -> Dispatch {
    let mut connection: Option<Coordinator> = None;
    Dispatch::start(allowed, move |req, closing| {
        let directory = runtime.as_ref().map_err(|err| req.rejected(err.clone()))?;
        if connection.is_none() {
            let exe = std::env::current_exe()
                .map_err(|_| req.rejected("Cannot locate desktop executable."))?;
            let exe_dir = exe
                .parent()
                .ok_or_else(|| req.rejected("Cannot locate desktop installation."))?;
            let command = command_for(exe_dir, directory).map_err(|message| {
                storage::log_request(directory, "coordinator unavailable", &req.id);
                req.rejected(message)
            })?;
            let mut coordinator = Coordinator::start(
                command,
                allowed,
                env!("CARGO_PKG_VERSION"),
                closing,
                req.deadline,
            )
            .map_err(|message| {
                storage::log_request(
                    directory,
                    "coordinator startup or handshake failed",
                    &req.id,
                );
                req.rejected(message)
            })?;
            storage::log(directory, "coordinator connected");
            coordinator.lifecycle_dir = Some(directory.clone());
            connection = Some(coordinator);
        }
        let reply = connection
            .as_mut()
            .ok_or_else(|| req.rejected("Coordinator unavailable."))?
            .relay(req, closing);
        if reply.is_err() {
            storage::log_request(
                directory,
                "coordinator disconnected; pending requests cancelled",
                &req.id,
            );
            connection.take();
        }
        reply
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    const OPERATIONS: Commands = &["sample"];
    #[test]
    fn invalid_profile_fails_before_process_creation() {
        let queue = desktop_bridge(Err("profile unavailable".into()), OPERATIONS);
        let error = queue
            .submit("sample".into(), json!({}))
            .unwrap()
            .receive()
            .unwrap_err();
        assert_eq!(
            serde_json::to_value(error).unwrap()["outcome"],
            "not_executed"
        );
        assert!(queue.shutdown());
    }
    #[test]
    fn command_uses_only_the_bundled_executable_and_explicit_bootstrap_directory() {
        let tmp = storage::tests::Fixture::new();
        let install = tmp.0.join("app");
        let runtime = tmp.0.join("runtime");
        std::fs::create_dir(&install).unwrap();
        std::fs::create_dir(&runtime).unwrap();
        let sidecar = install.join(if cfg!(windows) {
            "opencomms-coordinator.exe"
        } else {
            "opencomms-coordinator"
        });
        std::fs::write(&sidecar, b"fixture only").unwrap();
        let command = command_for(&install, &runtime).unwrap();
        assert_eq!(Path::new(command.get_program()), sidecar);
        assert_eq!(command.get_current_dir(), Some(runtime.as_path()));
        let args: Vec<_> = command.get_args().collect();
        assert_eq!(args.len(), 4);
        assert_eq!(args[0], "bridge");
        assert_eq!(args[1], "--project");
        assert_eq!(args[2], runtime.as_os_str());
        assert_eq!(args[3], "--bootstrap");
    }
    fn fixture(code: &str) -> Command {
        let node = std::env::var_os("OPENCOMMS_TEST_NODE").unwrap_or_else(|| "node".into());
        let mut command = Command::new(node);
        command.args(["--input-type=commonjs", "-e", code]);
        command
    }
    fn deadline() -> Instant {
        Instant::now() + Duration::from_secs(5)
    }
    #[test]
    fn actual_stdio_fixture_requires_ack_before_requests_and_exits_on_eof() {
        let command = fixture(
            r#"
            console.log(JSON.stringify({hello:'opencomms-coordinator',protocol:1,version:'1.6.0',api:['sample']}));
            let ready=false;
            require('node:readline').createInterface({input:process.stdin}).on('line',raw=>{
                const req=JSON.parse(raw);
                if(!ready){if(req.hello_ok!==true)process.exit(12);ready=true;return}
                console.log(JSON.stringify({id:req.id,request_id:req.id,operation:req.cmd,ok:true,data:req.args}));
            }).on('close',()=>process.exit(ready?0:13));
        "#,
        );
        let mut coordinator = Coordinator::start(
            command,
            OPERATIONS,
            "1.6.0",
            &AtomicBool::new(false),
            deadline(),
        )
        .unwrap();
        let (done, finished) = std::sync::mpsc::sync_channel(1);
        let queue = Dispatch::start(OPERATIONS, move |req, stop| {
            let reply = coordinator.relay(req, stop);
            done.send(coordinator.stop(Duration::from_secs(2))).unwrap();
            reply
        });
        let reply = queue
            .submit("sample".into(), json!({"text":"safe\npayload"}))
            .unwrap()
            .receive()
            .unwrap();
        assert_eq!(reply["data"]["text"], "safe\npayload");
        assert!(finished.recv_timeout(Duration::from_secs(2)).unwrap());
        assert!(queue.shutdown());
    }
    #[test]
    fn incompatible_sidecar_is_rejected_before_any_operation() {
        let command = fixture(
            r#"console.log('{"hello":"wrong","protocol":1,"version":"1.6.0","api":["sample"]}');"#,
        );
        let result = Coordinator::start(
            command,
            OPERATIONS,
            "1.6.0",
            &AtomicBool::new(false),
            deadline(),
        );
        assert!(result.err().unwrap().contains("identity"));
    }
    #[test]
    fn stuck_sidecar_is_terminated_and_reaped_after_eof_grace() {
        let command = fixture(
            r#"console.log('{"hello":"opencomms-coordinator","protocol":1,"version":"1.6.0","api":["sample"]}');setInterval(()=>{},1000)"#,
        );
        let mut coordinator = Coordinator::start(
            command,
            OPERATIONS,
            "1.6.0",
            &AtomicBool::new(false),
            deadline(),
        )
        .unwrap();
        assert!(!coordinator.stop(Duration::from_millis(50)));
        assert!(coordinator.child.try_wait().unwrap().is_some());
    }
}
