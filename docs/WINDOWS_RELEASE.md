# Windows releases

OpenComms targets Windows x64. These are the expected names for the v1.6.0 candidate. Check the [release workflow](../.github/workflows/publish-release.yml) and the [verification record](engineering/v1.6.0/RELEASE_CI.md) for the release process. A local build can have the same name as a published download.

## Choose the package

| File                            | Use                                                                                              |
| ------------------------------- | ------------------------------------------------------------------------------------------------ |
| `opencomms.exe`                 | Portable CLI, terminal interface and browser console. The coordinator includes its Node runtime. |
| `OpenComms-Setup-1.6.0.exe`     | Inno Setup per-user installer for the standalone executable and browser-console shortcuts.       |
| `OpenComms-GUI-Setup-1.6.0.exe` | NSIS installer for the Tauri desktop app with its matching coordinator. Requires WebView2.       |

The Inno default location is `%LOCALAPPDATA%\Programs\OpenComms`. It includes the MIT notice, icon and launcher. Start Menu and desktop shortcuts run `OpenComms.vbs gui` through `wscript.exe`. The desktop shortcut is selected by default. Adding the installation directory to the user PATH is optional.

Open a real project outside the installation directory. The browser console opens with a one-use ticket. With `gui --server`, open the printed loopback address and use the private key file shown by that process. Keep the key out of URLs, messages, screenshots and logs. See the [console guide](GUI.md). Host-side MCP and hook runners can still need Node.js 22.14.0 or later.

### Check a download and upgrade

Obtain the matching release's `SHA256SUMS` from a trusted source. Compare the exact filename and digest before running a download. For example, in the download directory use PowerShell.

```powershell
Get-FileHash -Algorithm SHA256 -LiteralPath .\OpenComms-Setup-1.6.0.exe
Get-Content -LiteralPath .\SHA256SUMS
```

Stop on a missing, duplicate or mismatched entry. A matching digest establishes consistency with the manifest. Publisher identity requires separate evidence. The standard builds are unsigned.

Follow the [migration guide](MIGRATION.md) to preserve project journals and existing host configuration. Close the relevant application and coordinator before upgrading. Use the matching installer family for Inno or NSIS. For a portable copy, replace the closed executable. For a wizard installation, use the reviewed replacement executable's `install-wizard` command. The Windows CLI supports `update --check` for a network version check. In-place self-update is available only for the standalone Linux x86_64 executable. Native automatic updates are disabled.

Remove an installed application with its uninstaller. Verify the shortcuts and any opt-in PATH change. Keep project-local `.opencomms` data and archives. Host integration removal is a [separate operation](CLI.md).

## Build the standalone executable and Inno installer

Use a clean checkout of the reviewed commit, Node **22.14.0** x64, npm and Inno Setup 6. Point `ISCC_EXE` at a trusted compiler if it is outside the standard locations. Record the actual compiler version. Signed Node distributions require the Windows SDK SignTool. The release builder strips the inherited signature from a private copy before injecting the single executable application. It stops if it cannot produce the required unsigned input.

Complete the [source checks](DEVELOPMENT.md) first. Run from the repository root and stop on each failure.

```powershell
npm.cmd run build:release
if ($LASTEXITCODE -ne 0) { throw "Windows release build failed" }
node scripts/test-standalone-artifacts.mjs dist-release/opencomms.exe
if ($LASTEXITCODE -ne 0) { throw "Copied standalone checks failed" }
```

The Windows build writes `opencomms.exe`, `OpenComms-Setup-1.6.0.exe`, their individual `.sha256` files and a platform-only `SHA256SUMS` in `dist-release/`. The copied executable checks write `.verification/standalone-artifacts.json`. The [Inno build record](engineering/v1.6.0/INNO.md#four-file-notice-check) covers a previous compiler run and extracted payloads. Repeat the checks on the exact candidate.

## Build the native desktop installer

Start with the same Windows release output. Install the locked desktop dependencies using `npm.cmd ci --prefix desktop` and follow the [desktop build guide](../desktop/README.md) for the Rust toolchain, Visual Studio C++ build tools and WebView2. Keep the frontend and coordinator at the same revision. Run from the repository root.

```powershell
node scripts/build-shell-asset.mjs
if ($LASTEXITCODE -ne 0) { throw "Desktop asset build failed" }
node scripts/test-native-assets.mjs
if ($LASTEXITCODE -ne 0) { throw "Desktop asset checks failed" }
node scripts/build-desktop-sidecar.mjs --target x86_64-pc-windows-msvc
if ($LASTEXITCODE -ne 0) { throw "Coordinator staging failed" }
cargo test --locked --manifest-path desktop/src-tauri/Cargo.toml
if ($LASTEXITCODE -ne 0) { throw "Rust tests failed" }
node scripts/test-desktop-bridge.mjs --coordinator dist-release/opencomms.exe
if ($LASTEXITCODE -ne 0) { throw "Desktop bridge checks failed" }
Push-Location -LiteralPath desktop -ErrorAction Stop
try {
  node node_modules/@tauri-apps/cli/tauri.js build --target x86_64-pc-windows-msvc --bundles nsis -- --locked
  if ($LASTEXITCODE -ne 0) { throw "NSIS build failed" }
} finally {
  Pop-Location
}
```

The [sidecar builder](../scripts/build-desktop-sidecar.mjs) checks the release checksum, version and bridge contract. Require exactly one fresh installer under `desktop/src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis/`. The reviewed release workflow gives it the final `OpenComms-GUI-Setup-1.6.0.exe` name after the installed application passes its smoke test. See [native verification](engineering/v1.6.0/NATIVE_VERIFICATION.md) for the scope of earlier WebView2 tests.

## Verify installation and removal

**Use a fresh disposable Windows account or VM for each installer test.** Even a temporary destination can affect the account's registry and shortcuts. Keep `OPENCOMMS_DISPOSABLE_WINDOWS_PROFILE` unset in an everyday account. In the isolated account, set it to `1` for the chosen test only and clear it afterwards.

- **Inno.** Run `npm.cmd run test:windows-release` after building the matching executable and installer. The [test](../scripts/test-windows-release.mjs) refuses pre-existing Inno registration, shortcuts, PATH markers and incomplete profile data. It compares all four installed payloads, version and shortcut targets on a spaced path after installation and same-version reinstall. It checks the authenticated loopback console, uninstall and survival of a separate project and an unrelated file. Save the exit status. A failure preserves the disposable files for inspection.
- **User PATH.** Leave `OPENCOMMS_TEST_INNO_PATH` unset for the first run. The unexpanded user value, type and presence must stay unchanged. After a successful uninstall, a second run with both disposable consent and `OPENCOMMS_TEST_INNO_PATH=1` explicitly selects the optional PATH task. This **changes the disposable account's PATH**. The test requires one owned addition, checks for duplicates after reinstall and verifies exact restoration on uninstall. Clear both settings afterwards. Use separate fixtures for cross-version upgrades, cancellation and concurrent PATH edits.
- **NSIS.** Follow the Windows job in the [reviewed release workflow](../.github/workflows/publish-release.yml). It uses `tauri-driver` 2.2.0 and [prepares the matching WebView2 driver](../scripts/prepare-webview-driver.ps1) in a fresh directory. The [native test](../scripts/test-native-release.mjs) accepts `--installer`, `--native-driver` and `--powershell` executable paths. Use `--driver` if the Tauri driver is outside its default Cargo location. It checks the installed GUI and coordinator, a real WebView session, permitted operations, clean shutdown, window state and uninstall with retained project data.

Inspect `.verification/native-release-summary.json` and `.verification/native-release-driver.log` locally. A failed run can also write these files. Require a successful exit, the expected version and file identities, completed checks and zero failures. Check for leftover processes, shortcuts and installer records before discarding the account.

The [Windows smoke workflow](../.github/workflows/windows-release.yml) tests the installed npm command and plugin before building the standalone executable and checking both Inno PATH selections. The [reviewed release workflow](../.github/workflows/publish-release.yml) also exercises NSIS. Leave artifact retention and publication disabled for verification alone. Follow the [review gates](DEVELOPMENT.md#prepare-a-review) before any distribution.
