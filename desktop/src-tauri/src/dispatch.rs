//! A single FIFO owns the sidecar. No command waits in an unbounded mutex
//! backlog, changes workspace while queued, or replays after a transport fault.
use crate::bridge_io;
use serde::Serialize;
use serde_json::Value;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{sync_channel, Receiver, SyncSender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const QUEUE_CAPACITY: usize = 16;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(120);
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(4);
static REQUEST_SEQUENCE: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Serialize)]
pub struct BridgeError {
    ok: bool,
    code: &'static str,
    message: String,
    request_id: String,
    operation: String,
    outcome: &'static str,
    error: NativeErrorDetail,
}

#[derive(Debug, Serialize)]
struct NativeErrorDetail {
    state: &'static str,
    recovery: &'static str,
}

impl BridgeError {
    pub fn new(
        code: &'static str,
        message: impl Into<String>,
        request_id: &str,
        operation: &str,
        outcome: &'static str,
    ) -> Self {
        let state = match code {
            "unsupported" => "unsupported",
            "temporarily_unavailable" => "temporarily_unavailable",
            _ => "execution_failed",
        };
        let recovery = if outcome == "unknown" {
            "Check persisted operation state before retrying. Use this request ID in Diagnostics."
        } else {
            "Correct the request or repair the coordinator connection. The operation was not executed."
        };
        Self {
            ok: false,
            code,
            message: message.into(),
            request_id: request_id.into(),
            operation: operation.into(),
            outcome,
            error: NativeErrorDetail { state, recovery },
        }
    }
}
pub type Reply = Result<Value, BridgeError>;

pub struct Request {
    pub id: String,
    pub cmd: String,
    pub frame: String,
    pub deadline: Instant,
    generation: u64,
    cancelled: Arc<AtomicBool>,
    response: SyncSender<Reply>,
}

impl Request {
    pub fn rejected(&self, message: impl Into<String>) -> BridgeError {
        BridgeError::new(
            "temporarily_unavailable",
            message,
            &self.id,
            &self.cmd,
            "not_executed",
        )
    }
    pub fn uncertain(&self, message: impl Into<String>) -> BridgeError {
        BridgeError::new(
            "temporarily_unavailable",
            message,
            &self.id,
            &self.cmd,
            "unknown",
        )
    }
    pub fn expired(&self) -> bool {
        self.cancelled.load(Ordering::Acquire) || Instant::now() >= self.deadline
    }
}

pub struct Pending {
    pub id: String,
    pub cmd: String,
    response: Receiver<Reply>,
    deadline: Instant,
    cancelled: Arc<AtomicBool>,
}

impl Pending {
    pub fn receive(self) -> Reply {
        let remaining = self.deadline.saturating_duration_since(Instant::now());
        self.response.recv_timeout(remaining).unwrap_or_else(|_| {
            Err(BridgeError::new(
                "temporarily_unavailable",
                "Coordinator did not return a confirmed outcome. Check persisted state before retrying.",
                &self.id,
                &self.cmd,
                "unknown",
            ))
        })
    }
}
impl Drop for Pending {
    fn drop(&mut self) {
        self.cancelled.store(true, Ordering::Release);
    }
}

#[derive(Default)]
struct Status {
    closing: AtomicBool,
    selecting: AtomicBool,
    generation: AtomicU64,
}

enum Completion {
    Waiting(Receiver<()>),
    Done(bool),
}

pub struct Dispatch {
    allowed: &'static [&'static str],
    status: Arc<Status>,
    queue: Mutex<Option<SyncSender<Request>>>,
    finished: Mutex<Completion>,
}

impl Dispatch {
    pub fn start<F>(allowed: &'static [&'static str], mut handle: F) -> Self
    where
        F: FnMut(&mut Request, &AtomicBool) -> Reply + Send + 'static,
    {
        let (queue, requests) = sync_channel::<Request>(QUEUE_CAPACITY);
        let (done, finished) = sync_channel(1);
        let status = Arc::new(Status::default());
        let worker = status.clone();
        let worker = std::thread::Builder::new()
            .name("opencomms-dispatch".into())
            .spawn(move || {
                for mut request in requests {
                    let reply = if worker.closing.load(Ordering::Acquire) {
                        Err(request.rejected("OpenComms is closing."))
                    } else if worker.generation.load(Ordering::Acquire) != request.generation {
                        Err(request.rejected(
                        "Coordinator connection changed. Refresh the workspace before retrying.",
                    ))
                    } else if request.expired() {
                        Err(request.rejected("Request expired before execution."))
                    } else {
                        let reply = handle(&mut request, &worker.closing);
                        // Backend refusals are correlated JSON responses. Only
                        // transport faults invalidate work behind this request.
                        if reply.is_err() {
                            worker.generation.fetch_add(1, Ordering::AcqRel);
                        }
                        reply
                    };
                    if request.cmd == "workspace_select" {
                        worker.generation.fetch_add(1, Ordering::AcqRel);
                        worker.selecting.store(false, Ordering::Release);
                    }
                    let _ = request.response.send(reply);
                }
                // Drop the sidecar, close stdin and reap the child before reporting completion.
                drop(handle);
                let _ = done.send(());
            });
        Self {
            allowed,
            status,
            queue: Mutex::new(worker.ok().map(|_| queue)),
            finished: Mutex::new(Completion::Waiting(finished)),
        }
    }

    pub fn submit(&self, cmd: String, args: Value) -> Result<Pending, BridgeError> {
        let id = format!(
            "native-{}-{}",
            std::process::id(),
            REQUEST_SEQUENCE.fetch_add(1, Ordering::Relaxed)
        );
        if !self.allowed.contains(&cmd.as_str()) {
            // The caller can supply arbitrary text here. Do not echo it.
            return Err(BridgeError::new(
                "unsupported",
                "Native operation is not supported.",
                &id,
                "unsupported",
                "not_executed",
            ));
        }
        let reject = |message: &str| {
            BridgeError::new(
                "temporarily_unavailable",
                message,
                &id,
                &cmd,
                "not_executed",
            )
        };
        let deadline = Instant::now() + REQUEST_TIMEOUT;
        let generation = self.status.generation.load(Ordering::Acquire);
        if self.status.selecting.load(Ordering::Acquire) {
            return Err(reject(
                "Workspace change pending. Wait for selection before submitting more work.",
            ));
        }
        let frame = bridge_io::encode_request(&id, &cmd, &args).map_err(|message| {
            BridgeError::new("invalid_request", message, &id, &cmd, "not_executed")
        })?;
        let lock = self
            .queue
            .lock()
            .map_err(|_| reject("Coordinator queue unavailable. Restart OpenComms."))?;
        if self.status.closing.load(Ordering::Acquire) {
            return Err(reject("OpenComms is closing."));
        }
        let queue = lock.as_ref().ok_or_else(|| {
            reject("Coordinator worker unavailable. Check system resources and restart.")
        })?;
        if self.status.selecting.load(Ordering::Acquire) {
            return Err(reject(
                "Workspace change pending. Wait for selection before submitting more work.",
            ));
        }
        let selecting = cmd == "workspace_select";
        if selecting {
            self.status.selecting.store(true, Ordering::Release);
        }
        let (response, receiver) = sync_channel(1);
        let cancelled = Arc::new(AtomicBool::new(false));
        let request = Request {
            id: id.clone(),
            cmd: cmd.clone(),
            frame,
            deadline,
            generation,
            cancelled: cancelled.clone(),
            response,
        };
        if queue.try_send(request).is_err() {
            if selecting {
                self.status.selecting.store(false, Ordering::Release);
            }
            return Err(reject(
                "Coordinator queue full or unavailable. Wait for pending work to finish.",
            ));
        }
        Ok(Pending {
            id,
            cmd,
            response: receiver,
            deadline,
            cancelled,
        })
    }

    pub fn shutdown(&self) -> bool {
        self.status.closing.store(true, Ordering::Release);
        self.queue
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .take();
        // Concurrent exit handlers must wait for the same result. An earlier
        // timeout or worker failure cannot become success on a second call.
        let mut finished = self
            .finished
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        match &*finished {
            Completion::Done(result) => *result,
            Completion::Waiting(signal) => {
                let result = signal.recv_timeout(SHUTDOWN_TIMEOUT).is_ok();
                *finished = Completion::Done(result);
                result
            }
        }
    }
}
impl Drop for Dispatch {
    fn drop(&mut self) {
        self.shutdown();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    const TEST_COMMANDS: &[&str] = &["read", "mutate", "workspace_select"];
    fn run(queue: &Dispatch, cmd: &str) -> Pending {
        queue.submit(cmd.into(), json!({})).unwrap()
    }
    #[test]
    fn unsupported_operations_and_invalid_arguments_never_reach_worker() {
        let queue = Dispatch::start(TEST_COMMANDS, |_, _| panic!("unexpected dispatch"));
        let error = queue
            .submit("secret value".into(), json!({}))
            .err()
            .unwrap();
        assert!(!serde_json::to_string(&error)
            .unwrap()
            .contains("secret value"));
        assert_eq!(error.outcome, "not_executed");
        assert!(queue.submit("read".into(), json!([])).is_err());
        assert!(queue.shutdown());
        assert!(queue.submit("read".into(), json!({})).is_err());
    }
    #[test]
    fn workspace_change_refuses_interleaving_and_releases_after_backend_denial() {
        let (release, pending) = sync_channel(1);
        let queue = Dispatch::start(TEST_COMMANDS, move |req, _| {
            if req.cmd == "workspace_select" {
                pending.recv_timeout(Duration::from_secs(3)).unwrap();
            }
            Ok(json!({"ok":false}))
        });
        let change = run(&queue, "workspace_select");
        assert!(queue.submit("mutate".into(), json!({})).is_err());
        release.send(()).unwrap();
        assert_eq!(change.receive().unwrap()["ok"], false);
        assert!(run(&queue, "read").receive().is_ok());
    }
    #[test]
    fn uncertain_result_invalidates_the_queue_and_never_replays() {
        let (started, ready) = sync_channel(1);
        let (release, pending) = sync_channel(1);
        let mut count = 0;
        let queue = Dispatch::start(TEST_COMMANDS, move |req, _| {
            count += 1;
            if count == 1 {
                started.send(()).unwrap();
                pending.recv_timeout(Duration::from_secs(3)).unwrap();
                return Err(req.uncertain("disconnected"));
            }
            Ok(json!(count))
        });
        let active = run(&queue, "mutate");
        ready.recv_timeout(Duration::from_secs(2)).unwrap();
        let waiting: Vec<_> = (0..QUEUE_CAPACITY).map(|_| run(&queue, "mutate")).collect();
        assert!(queue.submit("read".into(), json!({})).is_err());
        release.send(()).unwrap();
        assert_eq!(active.receive().unwrap_err().outcome, "unknown");
        for request in waiting {
            assert_eq!(request.receive().unwrap_err().outcome, "not_executed");
        }
        assert_eq!(run(&queue, "read").receive().unwrap(), 2);
    }
    #[test]
    fn shutdown_cancels_pending_commands_and_interrupts_active_transport() {
        let (started, ready) = sync_channel(1);
        let queue = Dispatch::start(TEST_COMMANDS, move |req, stop| {
            started.send(()).unwrap();
            let (_tx, rx) = sync_channel::<()>(1);
            let failure = bridge_io::receive(&rx, req.deadline, stop, "response").unwrap_err();
            Err(req.uncertain(failure))
        });
        let active = run(&queue, "mutate");
        ready.recv_timeout(Duration::from_secs(2)).unwrap();
        let waiting = run(&queue, "mutate");
        assert!(queue.shutdown());
        assert_eq!(active.receive().unwrap_err().outcome, "unknown");
        assert_eq!(waiting.receive().unwrap_err().outcome, "not_executed");
        assert!(queue.shutdown());
    }

    #[test]
    fn a_missing_worker_cannot_report_shutdown_success_on_retry() {
        let (sender, receiver) = sync_channel(1);
        drop(sender);
        let queue = Dispatch {
            allowed: TEST_COMMANDS,
            status: Arc::new(Status::default()),
            queue: Mutex::new(None),
            finished: Mutex::new(Completion::Waiting(receiver)),
        };
        assert!(queue.submit("read".into(), json!({})).is_err());
        assert!(!queue.shutdown());
        assert!(!queue.shutdown());
    }
}
