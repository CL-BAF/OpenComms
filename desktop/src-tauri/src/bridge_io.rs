//! Bounded, correlated stdio framing. This module has no Tauri dependency.
use serde::de::{MapAccess, Visitor};
use serde::Serialize;
use serde_json::{Map, Value};
use std::collections::HashSet;
use std::io::{self, BufRead, BufReader, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{sync_channel, Receiver, RecvTimeoutError, SyncSender};
use std::time::{Duration, Instant};

pub const MAX_LINE_BYTES: usize = 4_000_000; // includes the terminating newline
const MAX_REQUEST_UNITS: usize = 1_000_000; // JavaScript UTF-16 units, excluding newline
const MAX_HELLO_BYTES: usize = 16_384;
const CANCEL_INTERVAL: Duration = Duration::from_millis(50);

/// Serialise directly into a bounded buffer without cloning the webview's
/// object or first allocating an unbounded intermediate string.
struct Frame(Vec<u8>);
impl Write for Frame {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if self.0.len().saturating_add(bytes.len()) >= MAX_LINE_BYTES {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "oversized frame",
            ));
        }
        self.0.extend_from_slice(bytes);
        Ok(bytes.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

pub fn encode_request(id: &str, cmd: &str, args: &Value) -> Result<String, String> {
    #[derive(Serialize)]
    struct Request<'a> {
        id: &'a str,
        cmd: &'a str,
        args: &'a Value,
    }
    if !args.is_object() {
        return Err("Operation arguments must be an object.".into());
    }
    let mut frame = Frame(Vec::with_capacity(256));
    let too_large = "Request exceeds the native bridge size limit.";
    serde_json::to_writer(&mut frame, &Request { id, cmd, args })
        .map_err(|_| too_large.to_string())?;
    let mut line =
        String::from_utf8(frame.0).map_err(|_| "Could not encode request.".to_string())?;
    if line.encode_utf16().count() > MAX_REQUEST_UNITS {
        return Err(too_large.into());
    }
    line.push('\n');
    Ok(line)
}

/// A duplicate wire field makes the outcome ambiguous. Reject it even if
/// JSON escapes give the second spelling a different byte representation.
fn envelope(raw: &str) -> Result<Value, serde_json::Error> {
    use serde::Deserializer;
    struct Fields;
    impl<'de> Visitor<'de> for Fields {
        type Value = Value;
        fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str("a bridge envelope")
        }
        fn visit_map<M: MapAccess<'de>>(self, mut fields: M) -> Result<Value, M::Error> {
            let mut result = Map::new();
            while let Some(name) = fields.next_key::<String>()? {
                if result.contains_key(&name) {
                    return Err(serde::de::Error::custom("duplicate envelope field"));
                }
                result.insert(name, fields.next_value()?);
            }
            Ok(Value::Object(result))
        }
    }
    let mut parser = serde_json::Deserializer::from_str(raw);
    let parsed = parser.deserialize_map(Fields)?;
    parser.end()?;
    Ok(parsed)
}

pub fn validate_hello(raw: &str, version: &str, allowed: &[&str]) -> Result<(), String> {
    let hello: Value = envelope(raw).map_err(|_| "Invalid coordinator greeting.".to_string())?;
    if hello.get("hello").and_then(Value::as_str) != Some("opencomms-coordinator")
        || hello.get("protocol").and_then(Value::as_u64) != Some(1)
    {
        return Err(
            "Coordinator identity or protocol mismatch. Repair the desktop installation.".into(),
        );
    }
    if hello.get("version").and_then(Value::as_str) != Some(version) {
        return Err(format!("Coordinator version mismatch. Install the coordinator bundled with OpenComms {version}."));
    }
    let announced = hello
        .get("api")
        .and_then(Value::as_array)
        .ok_or("Coordinator greeting lacks its operation list.")?;
    let mut expected: HashSet<&str> = allowed.iter().copied().collect();
    if expected.len() != allowed.len()
        || announced.len() != allowed.len()
        || !announced
            .iter()
            .all(|item| item.as_str().is_some_and(|name| expected.remove(name)))
    {
        return Err("Coordinator operation list mismatch. Repair the desktop installation.".into());
    }
    Ok(())
}

/// A single deadline covers queuing, writing and reading. Closing the window
/// interrupts these waits, including a blocked pipe writer.
pub fn receive<T>(
    receiver: &Receiver<T>,
    deadline: Instant,
    closing: &AtomicBool,
    phase: &str,
) -> Result<T, String> {
    loop {
        if closing.load(Ordering::Acquire) {
            return Err("OpenComms is closing.".into());
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(format!("Coordinator {phase} timed out."));
        }
        match receiver.recv_timeout(remaining.min(CANCEL_INTERVAL)) {
            Ok(value) => return Ok(value),
            Err(RecvTimeoutError::Timeout) => continue,
            Err(RecvTimeoutError::Disconnected) => {
                return Err(format!("Coordinator disconnected during {phase}."))
            }
        }
    }
}

pub struct WriteRequest {
    line: String,
    result: SyncSender<Result<(), String>>,
}

pub fn request_writer<W: Write + Send + 'static>(
    mut source: W,
) -> io::Result<SyncSender<WriteRequest>> {
    let (sender, receiver) = sync_channel::<WriteRequest>(1);
    std::thread::Builder::new()
        .name("opencomms-stdin".into())
        .spawn(move || {
            for request in receiver {
                let result = source
                    .write_all(request.line.as_bytes())
                    .and_then(|_| source.flush())
                    .map_err(|_| "Coordinator write failed.".to_string());
                let failed = result.is_err();
                let _ = request.result.send(result);
                if failed {
                    break;
                }
            }
        })?;
    Ok(sender)
}

pub fn write_frame(
    sender: &SyncSender<WriteRequest>,
    line: String,
    deadline: Instant,
    closing: &AtomicBool,
) -> Result<(), String> {
    if closing.load(Ordering::Acquire) || Instant::now() >= deadline {
        return Err("Coordinator request expired.".into());
    }
    if line.len() > MAX_LINE_BYTES
        || !line.ends_with('\n')
        || line[..line.len() - 1].contains(['\r', '\n'])
    {
        return Err("Invalid outbound bridge frame.".into());
    }
    let (result, receiver) = sync_channel(1);
    sender
        .try_send(WriteRequest { line, result })
        .map_err(|_| "Coordinator write queue is unavailable.".to_string())?;
    receive(&receiver, deadline, closing, "write")?
}

pub fn read_line_bounded<R: BufRead>(reader: &mut R, limit: usize) -> Result<String, String> {
    let mut line = Vec::new();
    loop {
        let available = reader
            .fill_buf()
            .map_err(|_| "Bridge read failed.".to_string())?;
        if available.is_empty() {
            return Err("Coordinator closed the bridge before a complete response.".into());
        }
        let newline = available.iter().position(|byte| *byte == b'\n');
        let count = newline.map_or(available.len(), |index| index + 1);
        if line.len().saturating_add(count) > limit {
            return Err("Bridge response exceeds the allowed size.".into());
        }
        line.extend_from_slice(&available[..count]);
        reader.consume(count);
        if newline.is_some() {
            return String::from_utf8(line).map_err(|_| "Bridge response is not UTF-8.".into());
        }
    }
}

pub fn response_reader<R: io::Read + Send + 'static>(
    source: R,
) -> io::Result<Receiver<Result<String, String>>> {
    let (sender, receiver) = sync_channel(1);
    std::thread::Builder::new()
        .name("opencomms-stdout".into())
        .spawn(move || {
            let mut reader = BufReader::new(source);
            let mut limit = MAX_HELLO_BYTES;
            loop {
                let line = read_line_bounded(&mut reader, limit);
                limit = MAX_LINE_BYTES;
                let failed = line.is_err();
                if sender.send(line).is_err() || failed {
                    break;
                }
            }
        })?;
    Ok(receiver)
}

pub fn validate_response(raw: &str, request_id: &str, operation: &str) -> Result<Value, String> {
    let response: Value =
        envelope(raw).map_err(|_| "Bridge response is not valid JSON.".to_string())?;
    if response.get("id").and_then(Value::as_str) != Some(request_id)
        || response.get("request_id").and_then(Value::as_str) != Some(request_id)
        || response.get("operation").and_then(Value::as_str) != Some(operation)
    {
        return Err("Bridge response correlation mismatch.".into());
    }
    if response.get("ok").and_then(Value::as_bool).is_none() {
        return Err("Bridge response lacks a boolean result.".into());
    }
    Ok(response)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::Cursor;

    #[test]
    fn bounded_reader_accepts_complete_frames_and_retains_next_frame() {
        let mut reader = Cursor::new(b"one\ntwo\n");
        assert_eq!(read_line_bounded(&mut reader, 4).unwrap(), "one\n");
        assert_eq!(read_line_bounded(&mut reader, 4).unwrap(), "two\n");
    }

    #[test]
    fn bounded_reader_rejects_oversized_partial_or_invalid_utf8_frames() {
        assert!(read_line_bounded(&mut Cursor::new(b"12345\n"), 5).is_err());
        assert!(read_line_bounded(&mut Cursor::new(b"partial"), 20).is_err());
        assert!(read_line_bounded(&mut Cursor::new(b"\xff\n"), 2).is_err());
        let huge = "a".repeat(MAX_HELLO_BYTES) + "\n";
        assert!(response_reader(Cursor::new(huge))
            .unwrap()
            .recv()
            .unwrap()
            .is_err());
    }

    #[test]
    fn greeting_requires_exact_identity_version_and_unique_operation_set() {
        let hello =
            json!({"hello":"opencomms-coordinator","protocol":1,"version":"1.6.0","api":["b","a"]});
        let check = |v: Value| validate_hello(&v.to_string(), "1.6.0", &["a", "b"]);
        assert!(check(hello.clone()).is_ok());
        for (field, value) in [
            ("hello", json!("other")),
            ("protocol", json!("1")),
            ("version", json!("1.5.0")),
            ("api", json!(["a", "b", "extra"])),
            ("api", json!(["a", "a"])),
            ("api", json!(["a"])),
            ("api", json!(["a", false])),
        ] {
            let mut altered = hello.clone();
            altered[field] = value;
            assert!(check(altered).is_err());
        }
    }

    #[test]
    fn response_must_match_request_and_operation_and_have_real_result() {
        let data =
            json!({"id":"a","request_id":"a","operation":"sample","ok":false,"message":"denied"});
        assert!(validate_response(&data.to_string(), "a", "sample").is_ok());
        for key in ["id", "request_id", "operation", "ok"] {
            let mut altered = data.clone();
            altered[key] = json!("credential-like-data");
            let error = validate_response(&altered.to_string(), "a", "sample").unwrap_err();
            assert!(!error.contains("credential-like-data"));
        }
        assert!(validate_response(r#"{"id":"b","ok":true}"#, "a", "sample").is_err());
        assert!(validate_response(r#"{"id":"a","data":{}}"#, "a", "sample").is_err());
    }

    #[test]
    fn ambiguous_wire_identity_and_outcomes_are_rejected() {
        let hello = r#"{"hello":"opencomms-coordinator","protocol":0,"protocol":1,"version":"1.6.0","api":["a"]}"#;
        assert!(validate_hello(hello, "1.6.0", &["a"]).is_err());
        for response in [
            r#"{"id":"a","request_id":"a","operation":"sample","ok":false,"o\u006b":true}"#,
            r#"{"id":"b","id":"a","request_id":"a","operation":"sample","ok":true}"#,
            r#"{"id":"a","request_id":"a","operation":"sample","ok":true}{}"#,
        ] {
            assert!(validate_response(response, "a", "sample").is_err());
        }
    }

    #[test]
    fn encoder_enforces_byte_and_utf16_limits_without_injecting_frames() {
        assert!(encode_request("one", "read", &json!([])).is_err());
        let line = encode_request("one", "read", &json!({"text":"one\ntwo"})).unwrap();
        assert_eq!(line.lines().count(), 1);
        assert!(encode_request("one", "read", &json!({"text":"🙂".repeat(500_000)})).is_err());
        assert!(
            encode_request("one", "read", &json!({"text":"x".repeat(MAX_LINE_BYTES)})).is_err()
        );
    }

    #[test]
    fn blocked_writer_has_an_independent_deadline() {
        struct BlockedWriter(Receiver<()>);
        impl Write for BlockedWriter {
            fn write(&mut self, data: &[u8]) -> io::Result<usize> {
                let _ = self.0.recv();
                Ok(data.len())
            }
            fn flush(&mut self) -> io::Result<()> {
                Ok(())
            }
        }
        let (release, pending) = sync_channel(1);
        let writer = request_writer(BlockedWriter(pending)).unwrap();
        let open = AtomicBool::new(false);
        assert!(write_frame(
            &writer,
            "request\n".into(),
            Instant::now() + Duration::from_millis(5),
            &open
        )
        .is_err());
        release.send(()).unwrap();
        drop(writer);
    }

    #[test]
    fn shutdown_interrupts_a_pending_read_without_waiting_for_command_timeout() {
        let (_writer, reader) = sync_channel::<()>(1);
        let stop = std::sync::Arc::new(AtomicBool::new(false));
        let closing = stop.clone();
        let start = Instant::now();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(10));
            closing.store(true, Ordering::Release);
        });
        assert!(receive(&reader, start + Duration::from_secs(5), &stop, "response").is_err());
        assert!(start.elapsed() < Duration::from_secs(2));
    }
}
