//! Per-user desktop state. No webview path or project path enters this module.
use serde::{Deserialize, Serialize};
use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

const WINDOW_STATE: &str = "window.json";
const MAX_LOG_BYTES: u64 = 16_384;
static SEQUENCE: AtomicU64 = AtomicU64::new(1);

pub fn is_link(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes() & 0x400 != 0 // includes junctions
    }
    #[cfg(not(windows))]
    {
        metadata.file_type().is_symlink()
    }
}

fn private_directory(path: &Path) -> io::Result<()> {
    let builder = fs::DirBuilder::new();
    #[cfg(unix)]
    let builder = {
        use std::os::unix::fs::DirBuilderExt;
        let mut builder = builder;
        builder.mode(0o700);
        builder
    };
    match builder.create(path) {
        Err(error) if error.kind() != io::ErrorKind::AlreadyExists => return Err(error),
        _ => {}
    }
    let metadata = fs::symlink_metadata(path)?;
    if !metadata.is_dir() || is_link(&metadata) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if metadata.permissions().mode() & 0o022 != 0 {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
    }
    Ok(())
}

fn prepare(base: &Path, install: &Path) -> io::Result<PathBuf> {
    if !base.is_absolute() || base.parent().is_none() {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    fs::create_dir_all(base)?;
    let base = fs::canonicalize(base)?;
    let install = fs::canonicalize(install)?;
    let product = base.join("OpenComms");
    let runtime = product.join("bridge-runtime");
    if runtime.starts_with(&install) || install.starts_with(&runtime) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    private_directory(&product)?;
    private_directory(&runtime)?;
    Ok(runtime)
}

/// Never infer a project from the app executable's directory. Never fall back
/// to a shared temporary directory if per-user storage is unavailable.
pub fn runtime_directory() -> Result<PathBuf, String> {
    let user = |name: &str| {
        std::env::var_os(name)
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
    };
    let base = if cfg!(windows) {
        user("LOCALAPPDATA")
            .or_else(|| user("USERPROFILE").map(|p| p.join("AppData").join("Local")))
    } else {
        user("XDG_STATE_HOME").or_else(|| user("HOME").map(|p| p.join(".local").join("state")))
    }
    .ok_or("Cannot locate per-user application data. Check your profile and restart OpenComms.")?;
    let exe = std::env::current_exe().map_err(|_| "Cannot locate the desktop executable.")?;
    prepare(&base,exe.parent().ok_or("Missing installation directory.")?)
        .map_err(|_|"Cannot open private desktop storage. Check profile permissions and links in OpenComms/bridge-runtime, then restart.".into())
}

fn read_limited(path: &Path, limit: u64) -> io::Result<String> {
    let meta = fs::symlink_metadata(path)?;
    if !meta.is_file() || is_link(&meta) || meta.len() > limit {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut content = String::new();
    fs::File::open(path)?
        .take(limit + 1)
        .read_to_string(&mut content)?;
    if content.len() as u64 > limit {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(content)
}

fn replace(path: &Path, body: &[u8]) -> io::Result<()> {
    if let Ok(current) = fs::symlink_metadata(path) {
        if !current.is_file() || is_link(&current) {
            return Err(io::ErrorKind::InvalidData.into());
        }
    }
    let temporary = path.with_extension(format!(
        "tmp-{}-{}",
        std::process::id(),
        SEQUENCE.fetch_add(1, Ordering::Relaxed)
    ));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut output = options.open(&temporary)?;
    let result = (|| {
        output.write_all(body)?;
        output.sync_all()?;
        drop(output);
        fs::rename(&temporary, path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(temporary);
    }
    result
}

/// Messages are fixed lifecycle labels. Never pass coordinator output,
/// command bodies, paths or provider data to this function.
pub fn log(directory: &Path, event: &'static str) {
    log_request(directory, event, "");
}

pub fn log_request(directory: &Path, event: &'static str, id: &str) {
    let folder = directory.join("logs");
    if private_directory(&folder).is_err() {
        return;
    }
    let path = folder.join("bridge.log");
    let existing = read_limited(&path, MAX_LOG_BYTES).unwrap_or_default();
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let mut lines: Vec<_> = existing.lines().rev().take(49).collect();
    lines.reverse();
    let generated = id
        .strip_prefix("native-")
        .and_then(|rest| rest.split_once('-'))
        .is_some_and(|(pid, seq)| pid.parse::<u32>().is_ok() && seq.parse::<u64>().is_ok());
    let entry = if generated {
        format!("[{now}] {id} {event}")
    } else {
        format!("[{now}] {event}")
    };
    lines.push(&entry);
    let mut next = lines.join("\n") + "\n";
    if next.len() as u64 > MAX_LOG_BYTES {
        next = entry + "\n";
    }
    let _ = replace(&path, next.as_bytes());
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct WindowState {
    pub width: u32,
    pub height: u32,
    pub maximized: bool,
}

impl Default for WindowState {
    fn default() -> Self {
        Self {
            width: 1280,
            height: 800,
            maximized: false,
        }
    }
}

impl WindowState {
    pub const MIN_WIDTH: u32 = 720;
    pub const MIN_HEIGHT: u32 = 480;
    pub fn valid(&self) -> bool {
        (Self::MIN_WIDTH..=8192).contains(&self.width)
            && (Self::MIN_HEIGHT..=4320).contains(&self.height)
    }

    pub fn load(directory: &Path) -> Option<Self> {
        let text = read_limited(&directory.join(WINDOW_STATE), 256).ok()?;
        serde_json::from_str::<Self>(&text).ok().filter(Self::valid)
    }

    pub fn save(&self, directory: &Path) -> io::Result<()> {
        if !self.valid() {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let bytes = serde_json::to_vec(self).map_err(io::Error::other)?;
        replace(&directory.join(WINDOW_STATE), &bytes)
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    pub(crate) struct Fixture(pub PathBuf);
    impl Fixture {
        pub(crate) fn new() -> Self {
            let folder = std::env::temp_dir().join(format!(
                "opencomms-desktop-test-{}-{}",
                std::process::id(),
                SEQUENCE.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir(&folder).unwrap();
            Self(folder)
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let dir = fs::canonicalize(&self.0).unwrap();
            assert_eq!(
                dir.parent(),
                Some(fs::canonicalize(std::env::temp_dir()).unwrap().as_path())
            );
            assert!(dir
                .file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("opencomms-desktop-test-"));
            fs::remove_dir_all(dir).unwrap();
        }
    }
    #[test]
    fn storage_rejects_relative_and_install_directory_paths() {
        let tmp = Fixture::new();
        assert!(prepare(Path::new("relative"), &tmp.0).is_err());
        assert!(prepare(&tmp.0, &tmp.0).is_err());
        assert!(!tmp.0.join("OpenComms").exists());
    }
    #[test]
    fn bootstrap_storage_is_separate_from_the_installed_sidecar() {
        let tmp = Fixture::new();
        let install = tmp.0.join("app");
        fs::create_dir(&install).unwrap();
        let runtime = prepare(&tmp.0.join("profile"), &install).unwrap();
        assert!(runtime.ends_with("OpenComms/bridge-runtime"));
        assert_eq!(fs::read_dir(install).unwrap().count(), 0);
    }
    #[test]
    fn window_state_is_bounded_and_recovers_from_corruption() {
        let tmp = Fixture::new();
        let state = WindowState {
            width: 1280,
            height: 800,
            maximized: false,
        };
        state.save(&tmp.0).unwrap();
        assert_eq!(WindowState::load(&tmp.0), Some(state));
        assert!(WindowState { width: 0, ..state }.save(&tmp.0).is_err());
        assert_eq!(WindowState::load(&tmp.0), Some(state));
        for invalid in [
            "{".to_string(),
            "x".repeat(257),
            r#"{"width":800,"height":600,"maximized":false,"path":"other"}"#.to_string(),
        ] {
            fs::write(tmp.0.join(WINDOW_STATE), invalid).unwrap();
            assert!(WindowState::load(&tmp.0).is_none());
            state.save(&tmp.0).unwrap();
        }
    }
    #[test]
    fn diagnostic_log_rotates_by_line_and_byte_limits() {
        let tmp = Fixture::new();
        for _ in 0..55 {
            log(&tmp.0, "connected");
        }
        let path = tmp.0.join("logs").join("bridge.log");
        assert_eq!(fs::read_to_string(&path).unwrap().lines().count(), 50);
        fs::write(&path, "x".repeat(20_000)).unwrap();
        log(&tmp.0, "disconnected");
        let after = fs::read_to_string(path).unwrap();
        assert_eq!(after.lines().count(), 1);
        assert!(after.contains("disconnected"));
        log_request(&tmp.0, "connection failed", "native-12-34");
        log_request(&tmp.0, "connection failed", "native-secret-token");
        let records = fs::read_to_string(tmp.0.join("logs").join("bridge.log")).unwrap();
        assert!(records.contains("native-12-34"));
        assert!(!records.contains("secret-token"));
    }
}
