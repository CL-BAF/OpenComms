//! A single FIFO owns the sidecar. No command waits in an unbounded mutex
//! backlog, changes workspace while queued, or replays after a transport fault.
use crate::bridge_io;
use serde::Serialize;
use serde_json::Value;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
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
    error: Box<NativeErrorDetail>,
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
            error: Box::new(NativeErrorDetail { state, recovery }),
        }
    }
}
pub type Reply = Result<Value, BridgeError>;

pub fn uncertain_write(mutation: bool, reply: &Reply) -> bool {
    mutation
        && match reply {
            Err(error) => error.outcome == "unknown",
            Ok(value) => matches!(
                value.get("outcome").and_then(Value::as_str),
                Some("unknown" | "uncertain")
            ),
        }
}

// A request owns this counter even if the caller goes away. Dropping a
// rejected enqueue, a cancelled request or a failed worker also releases it.
struct PendingWrite(Arc<Status>);
impl Drop for PendingWrite {
    fn drop(&mut self) {
        self.0.writes.fetch_sub(1, Ordering::AcqRel);
    }
}

pub struct Request {
    pub id: String,
    pub cmd: String,
    pub frame: String,
    pub deadline: Instant,
    generation: u64,
    cancelled: Arc<AtomicBool>,
    response: SyncSender<Reply>,
    write: Option<PendingWrite>,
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
    pub mutation: bool,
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
    writes: AtomicUsize,
}

#[derive(Debug, PartialEq, Eq)]
pub enum CloseRequest {
    Allow,
    Ask,
    AwaitChoice,
}

#[derive(Default)]
enum CloseState {
    #[default]
    Open,
    Prompting,
    Confirmed,
}

#[derive(Default)]
struct Admission {
    sender: Option<SyncSender<Request>>,
    close: CloseState,
}

enum Completion {
    Waiting(Receiver<()>),
    Done(bool),
}

pub struct Dispatch {
    allowed: &'static [&'static str],
    status: Arc<Status>,
    queue: Mutex<Admission>,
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
                    drop(request.write.take());
                    let _ = request.response.send(reply);
                }
                // Drop the sidecar, close stdin and reap the child before reporting completion.
                drop(handle);
                let _ = done.send(());
            });
        Self {
            allowed,
            status,
            queue: Mutex::new(Admission {
                sender: worker.ok().map(|_| queue),
                ..Admission::default()
            }),
            finished: Mutex::new(Completion::Waiting(finished)),
        }
    }

    // Match the existing mutating command boundary in orchestrator/bridge.ts.
    // This is only a UX hint. It never authorizes an operation.
    fn mutates(&self, cmd: &str) -> bool {
        self.allowed
            .iter()
            .position(|name| *name == "session_create")
            .is_none_or(|first| self.allowed[first..].contains(&cmd))
    }

    pub fn closing(&self) -> bool {
        self.status.closing.load(Ordering::Acquire)
    }

    // Serialize the decision with admission. A write cannot slip in after
    // an idle close, or join the group the operator is being asked about.
    pub fn request_close(&self) -> CloseRequest {
        let mut queue = self.queue.lock().unwrap_or_else(|error| error.into_inner());
        if self.closing() {
            return CloseRequest::Allow;
        }
        if matches!(queue.close, CloseState::Prompting) {
            return CloseRequest::AwaitChoice;
        }
        if matches!(queue.close, CloseState::Open) && self.status.writes.load(Ordering::Acquire) > 0
        {
            queue.close = CloseState::Prompting;
            return CloseRequest::Ask;
        }
        self.status.closing.store(true, Ordering::Release);
        CloseRequest::Allow
    }

    pub fn close_choice(&self, confirmed: bool) {
        let mut queue = self.queue.lock().unwrap_or_else(|error| error.into_inner());
        queue.close = if confirmed && matches!(queue.close, CloseState::Prompting) {
            CloseState::Confirmed
        } else {
            CloseState::Open
        };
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
        if self.closing() {
            return Err(reject("OpenComms is closing."));
        }
        let mutation = self.mutates(&cmd);
        if mutation && !matches!(lock.close, CloseState::Open) {
            return Err(reject(
                "Finish the close prompt before making another change.",
            ));
        }
        let queue = lock.sender.as_ref().ok_or_else(|| {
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
            write: mutation.then(|| {
                self.status.writes.fetch_add(1, Ordering::AcqRel);
                PendingWrite(Arc::clone(&self.status))
            }),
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
            mutation,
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
            .sender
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
    const TEST_COMMANDS: &[&str] = &["read", "session_create", "mutate", "workspace_select"];
    fn run(queue: &Dispatch, cmd: &str) -> Pending {
        queue.submit(cmd.into(), json!({})).unwrap()
    }

    #[test]
    fn closing_with_only_a_read_pending_needs_no_confirmation() {
        let (release, wait) = sync_channel(1);
        let queue = Dispatch::start(TEST_COMMANDS, move |_, _| {
            wait.recv_timeout(Duration::from_secs(3)).unwrap();
            Ok(json!(true))
        });
        let read = run(&queue, "read");
        assert!(!read.mutation);
        assert_eq!(queue.request_close(), CloseRequest::Allow);
        assert!(queue.submit("session_create".into(), json!({})).is_err());
        release.send(()).unwrap();
        drop(read);
        assert!(queue.shutdown());
    }

    #[test]
    fn an_admission_racing_exit_is_guarded_or_refused() {
        let (release, wait) = sync_channel(1);
        let queue = Dispatch::start(TEST_COMMANDS, move |_, _| {
            wait.recv_timeout(Duration::from_secs(3)).unwrap();
            Ok(json!(true))
        });
        let barrier = std::sync::Barrier::new(2);
        std::thread::scope(|scope| {
            let write = scope.spawn(|| {
                barrier.wait();
                queue.submit("mutate".into(), json!({}))
            });
            barrier.wait();
            let close = queue.request_close();
            match write.join().unwrap() {
                Ok(pending) => {
                    assert_eq!(close, CloseRequest::Ask);
                    queue.close_choice(false);
                    release.send(()).unwrap();
                    pending.receive().unwrap();
                }
                Err(error) => {
                    assert_eq!(error.outcome, "not_executed");
                    assert_eq!(close, CloseRequest::Allow);
                }
            }
        });
        assert!(queue.shutdown());
    }

    #[test]
    fn a_queued_write_prompts_once_and_wait_allows_normal_completion() {
        let (release, wait) = sync_channel(1);
        let queue = Dispatch::start(TEST_COMMANDS, move |req, _| {
            if req.cmd == "read" {
                wait.recv_timeout(Duration::from_secs(3)).unwrap();
            }
            Ok(json!(true))
        });
        let first = run(&queue, "read");
        let change = run(&queue, "session_create");
        assert!(change.mutation);
        assert_eq!(queue.request_close(), CloseRequest::Ask);
        assert_eq!(queue.request_close(), CloseRequest::AwaitChoice);
        let refused = queue.submit("mutate".into(), json!({})).err().unwrap();
        assert_eq!(refused.outcome, "not_executed");
        queue.close_choice(false);
        let after = run(&queue, "mutate");
        release.send(()).unwrap();
        for pending in [first, change, after] {
            assert!(pending.receive().is_ok());
        }
        assert_eq!(queue.request_close(), CloseRequest::Allow);
        assert!(queue.shutdown());
    }

    #[test]
    fn active_write_survives_a_dropped_caller_until_an_explicit_exit() {
        let (started, ready) = sync_channel(1);
        let queue = Dispatch::start(TEST_COMMANDS, move |req, stop| {
            started.send(()).unwrap();
            let (_tx, rx) = sync_channel::<()>(1);
            let failure = bridge_io::receive(
                &rx,
                Instant::now() + Duration::from_secs(3),
                stop,
                "response",
            )
            .unwrap_err();
            Err(req.uncertain(failure))
        });
        let change = run(&queue, "mutate");
        ready.recv_timeout(Duration::from_secs(2)).unwrap();
        drop(change);
        assert_eq!(queue.request_close(), CloseRequest::Ask);
        queue.close_choice(true);
        assert!(queue.submit("mutate".into(), json!({})).is_err());
        queue.close_choice(false); // The platform rejected the first close request.
        assert_eq!(queue.request_close(), CloseRequest::Ask);
        queue.close_choice(true);
        assert_eq!(queue.request_close(), CloseRequest::Allow);
        assert!(queue.shutdown());
        assert_eq!(queue.status.writes.load(Ordering::Acquire), 0);
    }

    #[test]
    fn attention_is_reserved_for_unconfirmed_mutations() {
        let failure = |outcome| {
            Err(BridgeError::new(
                "failed", "offline", "id", "mutate", outcome,
            ))
        };
        assert!(uncertain_write(true, &failure("unknown")));
        assert!(uncertain_write(
            true,
            &Ok(json!({"ok":false,"outcome":"unknown"}))
        ));
        assert!(!uncertain_write(false, &failure("unknown")));
        assert!(!uncertain_write(true, &failure("not_executed")));
        assert!(!uncertain_write(
            true,
            &Ok(json!({"ok":true,"data":{"outcome":"unknown"}}))
        ));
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
        assert_eq!(queue.request_close(), CloseRequest::Allow);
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
            queue: Mutex::new(Admission::default()),
            finished: Mutex::new(Completion::Waiting(receiver)),
        };
        assert!(queue.submit("read".into(), json!({})).is_err());
        assert!(!queue.shutdown());
        assert!(!queue.shutdown());
    }

    #[test]
    fn bridge_error_serialization_contract() {
        let unsupported = BridgeError::new(
            "unsupported",
            "Native operation is not supported.",
            "native-1-unsupported",
            "unsupported",
            "not_executed",
        );
        let expected_unsupported = serde_json::json!({
            "ok": false,
            "code": "unsupported",
            "message": "Native operation is not supported.",
            "request_id": "native-1-unsupported",
            "operation": "unsupported",
            "outcome": "not_executed",
            "error": {
                "state": "unsupported",
                "recovery": "Correct the request or repair the coordinator connection. The operation was not executed."
            }
        });
        assert_eq!(
            serde_json::to_value(&unsupported).unwrap(),
            expected_unsupported
        );

        let refused = BridgeError::new(
            "temporarily_unavailable",
            "Coordinator did not return a confirmed outcome. Check persisted state before retrying.",
            "native-2-read",
            "read",
            "not_executed",
        );
        let expected_refused = serde_json::json!({
            "ok": false,
            "code": "temporarily_unavailable",
            "message": "Coordinator did not return a confirmed outcome. Check persisted state before retrying.",
            "request_id": "native-2-read",
            "operation": "read",
            "outcome": "not_executed",
            "error": {
                "state": "temporarily_unavailable",
                "recovery": "Correct the request or repair the coordinator connection. The operation was not executed."
            }
        });
        assert_eq!(serde_json::to_value(&refused).unwrap(), expected_refused);

        let unknown = BridgeError::new(
            "temporarily_unavailable",
            "Coordinator did not return a confirmed outcome. Check persisted state before retrying.",
            "native-3-eval",
            "eval",
            "unknown",
        );
        let expected_unknown = serde_json::json!({
            "ok": false,
            "code": "temporarily_unavailable",
            "message": "Coordinator did not return a confirmed outcome. Check persisted state before retrying.",
            "request_id": "native-3-eval",
            "operation": "eval",
            "outcome": "unknown",
            "error": {
                "state": "temporarily_unavailable",
                "recovery": "Check persisted operation state before retrying. Use this request ID in Diagnostics."
            }
        });
        assert_eq!(serde_json::to_value(&unknown).unwrap(), expected_unknown);

        assert!(
            std::mem::size_of::<BridgeError>() < 128,
            "BridgeError must be under 128 bytes on x64"
        );
    }
}
