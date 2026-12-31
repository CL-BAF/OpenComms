# OpenComms Tauri desktop

The native shell bundles the offline console and sends named operations to
the local coordinator through newline-delimited JSON over private child
process pipes. The webview can call `orchestrator_invoke` and `pick_project`.
Only Rust launches the coordinator. The webview receives no shell, filesystem,
updater or generic network permission. Its script policy allows bundled code
only. The shared console still requires inline CSS.

## Startup and project selection

The first operation starts the coordinator in bootstrap mode with a dedicated
per-user storage directory. The shell never infers project membership from
its executable directory. The backend resolves the active workspace. Choose
a directory in the project picker to request a change. Backend validation,
project boundaries and operator approval checks apply to every request.
The folder dialog is attached to the desktop window where the platform
supports it. If no picker is available, enter the absolute directory path.
If the window itself cannot open, an interactive launch attempts to show
recovery instructions. Check WebView2 on Windows, WebKit and the display
on Linux, and profile permissions on either platform.

The shell remembers normal window dimensions and whether it was maximized.
It centers the restored window and limits its size to the current display.
The settings file contains no project path, account, message or token.
Invalid settings fall back to defaults.

| Platform | Desktop data directory                                                                  |
| -------- | --------------------------------------------------------------------------------------- |
| Windows  | `%LOCALAPPDATA%\OpenComms\bridge-runtime`                                               |
| Linux    | `$XDG_STATE_HOME/OpenComms/bridge-runtime` or `~/.local/state/OpenComms/bridge-runtime` |

The directory holds `window.json` and `logs/bridge.log`. The lifecycle log
retains up to 50 lines and 16 KiB. It records connections, clean or failed shutdown and locally
generated request IDs for connection failures. It excludes request bodies,
provider responses and command arguments. Check user profile permissions and
links if storage initialization fails. The shell will not substitute a shared
temporary directory.

## Leaving the desktop open or closing it

Minimizing the window keeps its coordinator running. An unconfirmed change
while another window has focus can request taskbar attention. The operating
system controls how that appears. OpenComms sends no message text or project
path with the attention request.

On an interactive desktop, closing while a change is queued or running asks
whether to wait. **Wait** (Yes on Windows) and Cancel keep the window open.
New changes are blocked until you answer. **Close now** (No on Windows)
may interrupt the change. Inspect the project and operation history before
retrying. Dismissing the prompt keeps the window open. You can close again
once the pending changes finish. Read-only refreshes allow an ordinary exit.

Closing the main window ends the desktop coordinator. There is no hidden
tray service. Linked host sessions remain under their owners' control.
Check the installed version against [public OpenComms releases](https://github.com/CL-BAF/OpenComms/releases)
manually. The desktop does not contact an update server on startup.

## Transport and recovery

The first frame must identify `opencomms-coordinator`, protocol 1, the exact
desktop release version and the complete set of unique operations listed in
`src-tauri/src/main.rs`. Rust checks these fields before sending
`{"hello_ok":true}`. An outdated sidecar requires repair with a matching build.
The handshake establishes protocol compatibility. Publisher verification
requires a separately trusted installation source.

- A 10 second deadline covers reading and acknowledging the greeting.
- A single worker processes requests in order with at most 16 waiting requests.
  The 120 second operation deadline includes waiting, startup, writing and reading.
- Greetings are limited to 16,384 bytes. Transport frames are limited to
  4,000,000 bytes including the newline. Requests also have a 1,000,000 UTF-16
  code unit limit excluding the newline.
- Every result must identify the expected request and operation and provide
  a boolean outcome. Workspace changes temporarily block new operations.
- A broken transport invalidates requests waiting behind it. A later explicit
  request may reconnect. Operations are never replayed automatically.
- `not_executed` means the operation was prevented. For `unknown`, inspect
  persisted state before retrying a mutation. Keep the request ID when
  reporting problems.
- On exit the worker stops accepting work, cancels pending requests and
  closes stdin. It gives the coordinator up to two seconds to release resources
  before terminating and reaping that child. The shell waits up to four
  seconds for worker shutdown.

## Development

Install the repository's pinned Node build toolchain and a Rust toolchain.
Windows builds also need Visual Studio C++ Build Tools and WebView2. Linux
builds need the Tauri WebKit and GTK prerequisites.

Run the following from the repository root.

```sh
npm ci
npm ci --prefix desktop
npm run build
npm run dev --prefix desktop
```

The development configuration omits the packaged binary from the bundle.
A debug build may use `node dist/cli/main.js bridge` from this checkout when
the bundled coordinator is absent. Release builds require the adjacent
coordinator binary. A missing or linked executable fails closed.

## Packaging

The sidecar builder targets Windows x64 and Linux x86_64. The manual release
workflow targets a Windows x64 GUI installer, an npm terminal archive and a Linux x86_64 command archive. The Windows installer includes its private coordinator. Use the separate [terminal package](../docs/INSTALLATION.md#windows-cli) to run `opencomms tui`.
The native packaging hook compiles the
shared offline frontend, then verifies the release checksum, version,
protocol, operation list and clean shutdown in an isolated temporary profile.
It replaces the generated target-specific binary only after successful checks.

On Windows x64, use the [Windows prerequisites and checks](../docs/WINDOWS_RELEASE.md). From the repository root after installing both sets of dependencies, run the following.

```powershell
npm.cmd run build:gui-installer
cargo test --locked --manifest-path desktop/src-tauri/Cargo.toml
node scripts/test-desktop-bridge.mjs --coordinator dist-release/opencomms.exe
```

This stages `dist-release/OpenComms-GUI-Setup-2.1.0.exe` without installing it. The Windows sidecar builder checks `dist-release/opencomms.exe.sha256`. Keep both the internal executable and its receipt out of the public release. On Linux, follow the platform-specific steps below.

The sidecar target can also be supplied explicitly with
`--target x86_64-pc-windows-msvc` or `--target x86_64-unknown-linux-gnu`.
Cross-compiling an unverified sidecar is unsupported. Generated binaries
stay out of Git. Automatic updates remain disabled until release provenance,
signatures and safe rollback can be verified.

### Windows coordinator builds

Use the exact Node version in `package.json` under `engines.buildNode`.
For a signed Node distribution, the release builder needs Windows SDK
SignTool in the versioned Windows Kits directory. To verify a standalone
build in a fresh directory without invoking an installer, run
`node scripts/build-exe.mjs --out test/output/unsigned-check --require-unsigned`.

The builder follows the [Node SEA procedure](https://nodejs.org/download/release/v22.24.0/docs/api/single-executable-applications.html)
on a new private copy of Node. It removes the inherited signature using
[SignTool](https://learn.microsoft.com/en-us/windows/win32/seccrypto/signtool#remove-command-options)
before injection, checks the resulting executable for a remaining certificate
table and runs its version command. It leaves the installed Node binary alone.
If the SDK is unavailable, `npm run build:exe` permits a local-only build
with a warning. The Windows release command stops when it cannot produce a
clean unsigned image. Neither command signs OpenComms or verifies its publisher.

### Linux desktop packaging

On a Linux x86_64 build host, prepare the [Tauri system dependencies](https://v2.tauri.app/start/prerequisites/#linux)
and development dependencies above. Run these commands from the repository
root. The frontend hook generates [RGBA icons](https://v2.tauri.app/develop/icons/)
from the project drawing automatically. The first command can also be run
alone to prepare the icons before a direct Cargo check.

```sh
node scripts/make-icon.mjs --linux
npm run build:release
node scripts/build-shell-asset.mjs
node scripts/test-native-assets.mjs
node scripts/build-desktop-sidecar.mjs --target x86_64-unknown-linux-gnu
cargo test --locked --manifest-path desktop/src-tauri/Cargo.toml
npm run tauri --prefix desktop -- build --target x86_64-unknown-linux-gnu --bundles deb,appimage -- --locked
```

Tauri merges `src-tauri/tauri.linux.conf.json` on Linux. The four generated
PNGs under `desktop/src-tauri/icons` stay out of Git. The existing Windows
ICO assets remain untouched. Check the Debian and AppImage outputs on Linux,
including project selection, WebKit rendering, coordinator startup and exit.

### Extracted Debian desktop smoke test

After building, keep the matching unbundled GUI under
`desktop/src-tauri/target/x86_64-unknown-linux-gnu/release` and the standalone
`dist-release/opencomms`. Use a disposable Linux x64 guest as a non-root
user with the [hidden Linux workflow](#hidden-linux-workflow) prerequisites,
an executable `/tmp`, procfs, `dpkg-deb`, `desktop-file-validate`, `xdpyinfo`,
`xwininfo`, `xprop`, Python 3 with ctypes and libX11. Leave display `:98` free.
Set `DEB` to the freshly built package and `DEB_SHA256` to its digest from
the trusted build. The optional capture requires `xwd` and a new output file.

```sh
node scripts/test-linux-desktop.mjs --deb "$DEB" --sha256 "$DEB_SHA256" \
  --capture "$PWD/test/output/desktop.xwd"
```

The test checks metadata and extracted files, accounts for Tauri's Debian
bundle marker, and starts only the verified GUI and adjacent coordinator in
an empty private profile on authenticated Xvfb with a new session bus. It
matches window and process identities before capture and normal close, then
checks saved geometry and coordinator shutdown. Review the captured window
for visual defects. The smoke test runs no package maintainer scripts.

For an additional installation check, use a fresh, disposable Debian or
Ubuntu guest. Transfer the same reviewed package and the matching checkout.
Verify its SHA-256 against the original build record before installing it.
After the package manager has installed it, run the same command as an
unprivileged user with `--installed`. Use a new capture name or omit the
capture option. The harness compares the package database, file ownership,
permissions and bytes of all seven installed files with the trusted package.
Only then does it open the installed window and check its coordinator.
Reinstall, repeat the check and remove the package inside the guest. Verify
that personal project state and preferences survive. This mode requires
`dpkg-query` but does not need a copy of the build's target directory.

The Linux release smoke workflow has a manual `verify_desktop` option. It
tests the extracted Debian package. It never uploads the desktop build or
installs it. Keep WebKit sandboxing enabled. If the test runner cannot
provide an isolated display or the required sandbox support, use a
compatible guest. See the [Linux verification record](../docs/engineering/v1.6.0/LINUX_VERIFICATION.md).

### Local Windows builds without an installer

The NSIS bundler consumes the target-suffixed file under
`desktop/src-tauri/binaries`. A raw `tauri build --no-bundle` can leave the
helper under `release/build` with Cargo 1.100.0 and tauri-build 2.6.3.
The desktop executable only starts an adjacent coordinator. It never searches
build folders or the current working directory. Use the following PowerShell
commands from the repository root after preparing the Windows release
executable and its checksum manifest. They create a new isolated directory
for the pair and leave existing installations untouched.

```powershell
npm.cmd run tauri --prefix desktop -- build --target x86_64-pc-windows-msvc --no-bundle -- --locked
if ($LASTEXITCODE -ne 0) { throw "Desktop compilation failed" }
$source = 'desktop/src-tauri/binaries/opencomms-coordinator-x86_64-pc-windows-msvc.exe'
$gui = 'desktop/src-tauri/target/x86_64-pc-windows-msvc/release/opencomms-desktop.exe'
$pair = New-Item -ItemType Directory -Path ('desktop/src-tauri/target/local-' + [guid]::NewGuid().ToString('N'))
Copy-Item -LiteralPath $gui -Destination $pair.FullName
$adjacent = Join-Path $pair.FullName 'opencomms-coordinator.exe'
Copy-Item -LiteralPath $source -Destination $adjacent
if ((Get-FileHash -LiteralPath $adjacent).Hash -ne (Get-FileHash -LiteralPath 'dist-release/opencomms.exe').Hash) {
    throw "Local coordinator differs from the verified release"
}
$pair.FullName
```

This local pair still requires WebView2. Do not distribute an unsigned test build.

## Verification

```sh
npm run build:test
node --test dist-test/test/unit/core/desktop-bridge-native.test.js dist-test/test/unit/core/bridge-parity.test.js
cargo fmt --manifest-path desktop/src-tauri/Cargo.toml -- --check
cargo check --locked --manifest-path desktop/src-tauri/Cargo.toml
node scripts/test-desktop-bridge.mjs
```

The offline Rust harness compiles the actual framing, queue, child lifecycle
and storage modules in a temporary crate using cached dependencies. It uses
a local Node fixture for pipe tests and never launches an AI vendor. When a
locked crate is unavailable, `--cached-deps package@locked.version.number`
permits a cached compatible version in the temporary harness only. It reports
all substitutions and leaves the production lockfile unchanged.

After the standalone build, include the adjacent coordinator test on Windows
with `node scripts/test-desktop-bridge.mjs --coordinator dist-release/opencomms.exe`.
Use a trusted local executable and matching compiled JavaScript. The harness
checks startup, project switches, stale requests, restart and clean shutdown
in a temporary profile. Before selecting a project it also verifies node
creation, registration, API settings, channel creation, history and task
access. It checks the same node survives a coordinator restart and neither
project acquires network state. It never runs an installer.

### Hidden Windows workflow

Windows x64 hosts with WebView2 can exercise the bundled UI without an
installer. Stage the frontend and verified sidecar first. Then run the
following in a dedicated PowerShell process at the repository root.

```powershell
$env:OPENCOMMS_TEST_HIDDEN_WEBVIEW = '1'
node.exe scripts/test-desktop-bridge.mjs --coordinator dist-release/opencomms.exe --webview
```

Both the flag and environment variable are required. The ignored Rust test
uses the actual named IPC handlers, a hidden window, an adjacent coordinator
and a disposable browser profile. It provisions a loopback node in the Network
view without starting a listener, verifies its identity after project selection,
and exercises the channel form, diagnostics, refusal of an unknown command,
recovery, window settings and shutdown.
The launcher allows 65 seconds for the test process, checks for
exactly one passing workflow and checks cleanup. Keep normal WebView2
permissions and sandboxing enabled. The test requires desktop access even
though no window is displayed.

The separate `scripts/test-native-release.mjs` smoke test runs a real NSIS
installation and uninstall. Use a disposable Windows account and set
`OPENCOMMS_DISPOSABLE_WINDOWS_PROFILE=1` there only. A temporary folder
alone cannot isolate Windows installer records. See the
[verification record](../docs/engineering/v1.6.0/NATIVE_VERIFICATION.md)
for prerequisites, commands and remaining release checks.

### Hidden Linux workflow

Use a disposable Linux x86_64 environment with GTK 3, WebKitGTK 4.1,
software rendering, normal WebKit sandbox support and a non-root account.
The test expects `xvfb-run`, `Xvfb`, `xauth`, `dbus-run-session`,
`dbus-daemon` and GNU `timeout` in `/usr/bin`. Leave local display `:99`
unused. The harness starts its own authenticated Xvfb without TCP and a
private session bus. It sets separate XDG and browser directories and does
not inherit the account's display, bus settings or sandbox overrides.

Prepare the Linux icons, frontend and matching sidecar using the
[Linux packaging steps](#linux-desktop-packaging). Cache the locked Linux
dependencies first. Run from the repository root.

```sh
OPENCOMMS_TEST_HIDDEN_WEBVIEW=1 node scripts/test-desktop-bridge.mjs \
  --coordinator dist-release/opencomms --webview
```

The harness compiles the ignored Tauri test offline for
`x86_64-unknown-linux-gnu`. It waits for WebKit's initial page load and
checks the bundled `tauri://localhost` page through the same workflow as
Windows. The test process has 135 seconds before timeout, with 155 seconds
for the outer launcher including teardown. Compilation runs separately.
If prerequisites are missing, record the explicit failure and run the
transport-only command without `--webview` for narrower coverage. Test
Debian and AppImage installation separately on a disposable host.

The TypeScript tests cover native permissions, version parity and package
probe behavior. The bridge parity tests additionally exercise backend routing
and include an optional packaged Windows probe. Browser workflow tests use
a transport seam. Full release verification still requires the Tauri build,
an actual packaged WebView, installer and uninstall checks on each target,
plus separate authenticated connector evidence.
