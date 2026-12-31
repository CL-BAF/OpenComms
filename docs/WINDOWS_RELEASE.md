# Windows releases

OpenComms targets Windows x64. The [v2.1.0-beta.1 source build](../README.md#start-locally) includes the browser console. The Windows desktop installer is still pending. The [release workflow](../.github/workflows/publish-release.yml) publishes only after review. A filename alone cannot establish where a package came from.

## Choose the package

| Goal | GitHub release file | How to start |
| --- | --- | --- |
| Desktop GUI | `OpenComms-GUI-Setup-2.1.0.exe` | Run setup, then open OpenComms Tauri Desktop GUI from Start. Requires WebView2. |
| Terminal interface, CLI and SDK | `opencomms-2.1.0.tgz` | [Install the command](INSTALLATION.md#windows-cli), open a terminal and run `opencomms tui`. |
| Check either download | `SHA256SUMS` | Match the exact filename and digest below. |

The desktop app bundles its own coordinator. Leave it in the application directory. The terminal uses the `opencomms` command and has no Windows setup wizard or Start shortcut. To open the browser console with that command, see the [console guide](GUI.md).

### Check a download and upgrade

Obtain the matching release's `SHA256SUMS` from a trusted source. Compare the exact filename and digest before running a download. For example, in the download directory use PowerShell.

```powershell
Get-FileHash -Algorithm SHA256 -LiteralPath .\OpenComms-GUI-Setup-2.1.0.exe
Get-FileHash -Algorithm SHA256 -LiteralPath .\opencomms-2.1.0.tgz
Get-Content -LiteralPath .\SHA256SUMS
```

Stop on a missing, duplicate or mismatched entry. A matching digest establishes consistency with the manifest. Publisher identity requires separate evidence. The standard builds are unsigned.

Follow the [migration guide](MIGRATION.md) to preserve project journals and existing host configuration. Close the relevant application and coordinator before upgrading. Use the GUI setup for an NSIS desktop upgrade. For an older standalone CLI or Inno installation, preserve its settings and use the [terminal migration instructions](INSTALLATION.md#windows-cli). The Windows CLI supports `update --check` for a network version check. In-place self-update is available only for the standalone Linux x86_64 executable. Native automatic updates are disabled.

Remove an installed application with its uninstaller. Verify the shortcuts and any opt-in PATH change. Keep project-local `.opencomms` data and archives. Host integration removal is a [separate operation](CLI.md).

## Build the native desktop installer

Use a clean checkout of the reviewed commit. Follow the [desktop build guide](../desktop/README.md) for the Rust toolchain, Visual Studio C++ build tools and WebView2. Use the exact Node build version in `package.json` with Windows SDK SignTool available. Review [dependency qualification](engineering/v2.1.0/DEPENDENCIES.md) before distribution.

Run these commands from the repository root on Windows x64.

```powershell
npm.cmd ci --cache .npm-cache
if ($LASTEXITCODE -ne 0) { throw "Dependency installation failed" }
npm.cmd ci --prefix desktop
if ($LASTEXITCODE -ne 0) { throw "Desktop dependency installation failed" }
npm.cmd run build:gui-installer
if ($LASTEXITCODE -ne 0) { throw "Windows GUI packaging failed" }
cargo test --locked --manifest-path desktop/src-tauri/Cargo.toml
if ($LASTEXITCODE -ne 0) { throw "Rust tests failed" }
node scripts/test-desktop-bridge.mjs --coordinator dist-release/opencomms.exe
if ($LASTEXITCODE -ne 0) { throw "Desktop bridge checks failed" }
```

The build produces `dist-release/OpenComms-GUI-Setup-2.1.0.exe`. It never runs the installer. The [packaging script](../scripts/build-gui-installer.mjs) checks for a fresh x64 NSIS output matching the desktop product and version. The [sidecar builder](../scripts/build-desktop-sidecar.mjs) checks the private coordinator checksum, version and bridge contract. The script uses the [project-local Tauri tools cache](https://v2.tauri.app/reference/config/#uselocaltoolsdir) under `desktop/src-tauri/target`. Its first use may require access to the upstream tools.

For the terminal alone, run `npm.cmd run build:terminal`. The package test uses the local `.npm-cache` directory. If you need to fetch missing npm archives, run `npm.cmd run test:package -- --online --retain` first. For both packages, run `npm.cmd run build:release` after installing the root and desktop dependencies. The combined Windows build writes local checksums for the GUI installer and the verified command archive. The coordinator `dist-release/opencomms.exe` and its private `opencomms.exe.sha256` file are build inputs. The public checksum manifest is generated separately after the release jobs finish. Only the tested GUI installer belongs in the public Windows executable slot.

Before release, run the [Windows push recovery check](DEVELOPMENT.md#windows-push-recovery) against the installed npm package. It covers notification recovery in both linked clients with disposable identities. The Windows release job enables this extra check before building the private desktop coordinator.

### Legacy standalone compatibility

The following build and Inno tests remain available for maintainers checking older installations. The public GUI packaging path works independently of Inno Setup.

Use a clean checkout of the reviewed commit, Node **22.24.0** x64, npm and Inno Setup 6. Point `ISCC_EXE` at a trusted compiler if it is outside the standard locations. Record the actual compiler version. Signed Node distributions require the Windows SDK SignTool. The release builder strips the inherited signature from a private copy before injecting the single executable application. It stops if it cannot produce the required unsigned input.

Complete the [source checks](DEVELOPMENT.md) first. Run from the repository root and stop on each failure.

```powershell
npm.cmd run build:legacy-windows
if ($LASTEXITCODE -ne 0) { throw "Windows release build failed" }
node scripts/test-standalone-artifacts.mjs dist-release/opencomms.exe
if ($LASTEXITCODE -ne 0) { throw "Copied standalone checks failed" }
```

Only the compatibility build writes `opencomms.exe`, `OpenComms-Setup-2.1.0.exe`, their individual `.sha256` files and a platform-only `SHA256SUMS` in `dist-release/`. The copied executable checks write `.verification/standalone-artifacts.json`. The [Inno build record](engineering/v1.6.0/INNO.md#four-file-notice-check) covers a previous compiler run and extracted payloads. Keep these compatibility outputs out of the GitHub release.

## Verify installation and removal

**Use a fresh disposable Windows account or VM for each installer test.** Even a temporary destination can affect the account's registry and shortcuts. Keep `OPENCOMMS_DISPOSABLE_WINDOWS_PROFILE` unset in an everyday account. In the isolated account, set it to `1` for the chosen test only and clear it afterwards.

- **Inno.** Run `npm.cmd run test:windows-release` after building the matching executable and installer. The [test](../scripts/test-windows-release.mjs) refuses pre-existing Inno registration, shortcuts, PATH markers and incomplete profile data. It compares all four installed payloads, version and shortcut targets on a spaced path after installation and same-version reinstall. It checks the authenticated loopback console, uninstall and survival of a separate project and an unrelated file. Save the exit status. A failure preserves the disposable files for inspection.
- **User PATH.** Leave `OPENCOMMS_TEST_INNO_PATH` unset for the first run. The unexpanded user value, type and presence must stay unchanged. After a successful uninstall, a second run with both disposable consent and `OPENCOMMS_TEST_INNO_PATH=1` explicitly selects the optional PATH task. This **changes the disposable account's PATH**. The test requires one owned addition, checks for duplicates after reinstall and verifies exact restoration on uninstall. Clear both settings afterwards. Use separate fixtures for cross-version upgrades, cancellation and concurrent PATH edits.
- **NSIS.** Follow the Windows job in the [reviewed release workflow](../.github/workflows/publish-release.yml). It uses `tauri-driver` 2.2.0 and [prepares the matching WebView2 driver](../scripts/prepare-webview-driver.ps1) in a fresh directory. The [native test](../scripts/test-native-release.mjs) accepts `--installer`, `--native-driver` and `--powershell` executable paths. Use `--driver` if the Tauri driver is outside its default Cargo location. In a fresh installation it checks for exactly the desktop app, private coordinator, license and uninstaller. It compares the user and system PATH before and after setup and removal. It also verifies the installed binaries, a real WebView session, permitted operations, clean shutdown, window state and retained project data.

Inspect `.verification/native-release-summary.json` and `.verification/native-release-driver.log` locally. A failed run can also write these files. Require a successful exit, the expected version and file identities, completed checks and zero failures. Check for leftover processes, shortcuts and installer records before discarding the account.

The [Windows smoke workflow](../.github/workflows/windows-release.yml) tests the installed npm command and plugin before building the legacy executable and checking both Inno PATH selections. Its optional retained artifact contains only the terminal archive. The [reviewed release workflow](../.github/workflows/publish-release.yml) checks the NSIS GUI installer and the terminal package. The [release checker](../scripts/release-downloads.mjs) pins local documentation links in the release notes to the reviewed commit. It checks the draft text and the label and size of every download before and after verification. Leave artifact retention and publication disabled for verification alone. Follow the [review gates](DEVELOPMENT.md#prepare-a-review) before any distribution.
