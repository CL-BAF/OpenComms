# Native verification for v1.6.0

The locked Windows desktop application compiled and the NSIS installer was built without installing it. The installer, uninstall, signed release and visible WebView remain unverified. This checkpoint used Windows 11 x64 build 26200, Rust/Cargo 1.100.0 with the MSVC target, Tauri 2.11.5, tauri-build 2.6.3, Tauri CLI 2.11.4 and Node 22.14.0. No AI provider was launched.

## Results

| Check                                         | Outcome                | Evidence                                                                                                                                                                                                                                        |
| --------------------------------------------- | ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Initial offline Cargo run                     | Blocked, then resolved | The old local cache lacked `rfd 0.15.4` and `syn 3.0.5`. A first transport-only check substituted cached syn 3.0.10 in a temporary crate. All results below use the locked versions.                                                            |
| Dependencies                                  | Passed                 | Isolated locked downloads supplied the Windows graph. The shell plugin and 14 unused transitive packages were removed with a deletion-only diff. All 262 cached archives matching the new 489-entry all-platform lock had the expected SHA-256. |
| Locked Windows Cargo tests                    | Passed                 | 22 passed in 0.21 s with the updated SDK coordinator staged. The ignored hidden workflow was exercised separately.                                                                                                                              |
| Rust transport plus real coordinator          | Passed                 | 23 passed, 0 failed and 0 ignored in 1.05 s using the exact desktop lock. No WebView is required for this suite.                                                                                                                                |
| Native TypeScript tests                       | Passed                 | 5/5 in `test/unit/core/desktop-bridge-native.test.ts`, including the actual Node CLI bootstrap.                                                                                                                                                 |
| Frontend and sidecar staging                  | Passed                 | Bundled asset hashes, CSP, JavaScript syntax, IPC references, coordinator digest, version and 58 operation names matched.                                                                                                                       |
| Optimized desktop build                       | Passed                 | Initial clean build 1m 45s. The updated incremental release build completed in 47.69 s. The x64 PE contained the expected Tauri marker.                                                                                                         |
| NSIS packaging                                | Passed                 | The locked CLI verified the NSIS build tools and built one current-user installer. Static inspection of its generated instructions confirmed a coordinator adjacent to the GUI and removal of both executables on uninstall.                    |
| Hidden Windows WebView2                       | Passed                 | Three consecutive runs in 2.23 s, 2.19 s and 2.19 s using WebView2 159.0.4402.55. All three removed their private profiles.                                                                                                                     |
| Installer preflight                           | Passed                 | A missing disposable-profile opt-in, unknown argument, duplicate flag and missing installer each stopped before setup. The hidden workflow rejected missing consent, missing coordinator or cached-dependency substitutions.                    |
| Installed WebView, real uninstall and signing | Untested               | Require a disposable Windows account, final assets and a matching WebView2 driver.                                                                                                                                                              |
| Linux GUI and packages                        | Untested               | RGBA assets verified on Windows. Linux requires its system libraries, native sidecar, GTK/WebKit tests and package verification. The Linux CLI archive is a separate deliverable.                                                               |

## Private build inputs and results

All paths below are relative to an isolated copy of the checkout. The operator must repeat these checks after frontend or coordinator changes. These hashes identify unsigned engineering test inputs only. They are excluded from release manifests.

| Artifact                     |      Bytes | SHA-256                                                            |
| ---------------------------- | ---------: | ------------------------------------------------------------------ |
| Intermediate SDK coordinator | 86,230,528 | `bd0e9bfdf253476dd66c00976a4ba1b4c89aa219c29774bedf3e9b50e906c0f9` |
| Optimized GUI                |  9,131,008 | `9f310ad76f291cd1f744ce85ce4088eba1520bcb5b3aeb559cf71045e44663f2` |
| Intermediate NSIS installer  | 23,793,211 | `a61dbb939f1f78a4e17a6ac4058e2c4615730a72b2abdbee7d88315d789bd08c` |

The earlier Windows coordinator ran under a private profile, SHA-256 `be1e41b5d0ccec03e186d122de4b84bdbd5a2230b850719e73e4c769490c3d59`. Its build emitted a signature warning. Release provenance and signing require separate review.

The initial preflight failed with exit code 2 because a temporary project directory was absent. The packaging script now creates its private runtime before invoking the CLI. It supplies only the needed environment variables, checks the exact release digest again after the probe and moves the coordinator into staging only after clean EOF. The production launcher already creates its runtime directory.

## Reproduce with final assets

Use a clean, trusted Windows x64 build workspace with the matching root package and lockfiles. Complete `npm ci`, `npm run build` and `npm run build:release` there, or copy the matching verified Windows coordinator and its real checksum manifest into `dist-release`. Keep a separate Cargo cache and target directory when testing a development snapshot. Run these from the repository root.

```sh
npm ci --prefix desktop --ignore-scripts --no-audit --no-fund
cargo fetch --locked --target x86_64-pc-windows-msvc --manifest-path desktop/src-tauri/Cargo.toml
cargo fmt --manifest-path desktop/src-tauri/Cargo.toml -- --check
rustfmt --edition 2021 --check desktop/tests/standalone.rs
node scripts/build-shell-asset.mjs
node scripts/test-native-assets.mjs
node scripts/build-desktop-sidecar.mjs --target x86_64-pc-windows-msvc
cargo test --manifest-path desktop/src-tauri/Cargo.toml --offline --locked --target x86_64-pc-windows-msvc
node scripts/test-desktop-bridge.mjs --coordinator dist-release/opencomms.exe
```

To reproduce the unsigned build, run the following in `desktop/` from PowerShell. The temporary JSON file directs the [Tauri tool cache](https://v2.tauri.app/reference/config/#uselocaltoolsdir) to the isolated target. The NSIS bundler may need network access for [its verified build tools](https://github.com/tauri-apps/tauri/blob/tauri-cli-v2.11.4/crates/tauri-bundler/src/bundle/windows/nsis/mod.rs). Building never requires running the installer.

```powershell
node.exe node_modules/@tauri-apps/cli/tauri.js build --ci --no-bundle --no-sign --target x86_64-pc-windows-msvc -- --locked --offline
if ($LASTEXITCODE -ne 0) { throw "Desktop compilation failed" }
$cfg = New-Item -ItemType File -Path ('src-tauri/target/tools-' + [guid]::NewGuid().ToString('N') + '.json')
Set-Content -LiteralPath $cfg.FullName -Encoding ascii -Value '{"bundle":{"useLocalToolsDir":true}}'
node.exe node_modules/@tauri-apps/cli/tauri.js bundle --ci --no-sign --target x86_64-pc-windows-msvc --bundles nsis --config $cfg.FullName
if ($LASTEXITCODE -ne 0) { throw "NSIS packaging failed" }
Get-ChildItem -LiteralPath 'src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis' -Filter '*.exe' | Get-FileHash -Algorithm SHA256
```

The installer uses the staged `externalBin` path. Without bundling, the automatic copy can land under `release/build` on Cargo 1.100.0. The [desktop guide](../../../desktop/README.md#local-windows-builds-without-an-installer) shows how to stage a separate local pair with the correct filename and verify the digest. The installed smoke still needs to verify the actual bytes. NSIS uses the default WebView2 download bootstrapper when the runtime is missing. A bundled HTML frontend does not guarantee offline installation.

For local diagnosis only, an explicit `--cached-deps syn@3.0.5` permits Cargo to choose a compatible cached version in the temporary harness. The harness checks resolved dependency names and versions before compiling with `--offline --locked`. Use `--coordinator <trusted executable> --dist <matching compiled tree>` to include the Windows standalone probe. The default compiled directory is `dist`. Never pass substitutions to release verification.

The probe uses the production Rust startup, storage, dispatcher and pipe modules. Its adjacent child runs in a path containing spaces with separate temporary settings, profile and projects. It verifies the protocol 1 greeting, version 1.6.0 and 58 names, correlates replies, denies unsupported commands, and checks that diagnostics report no HTTP port. It creates an empty channel in each of two projects. After a project switch and a restart, stale writes fail and both state files retain their expected channels. Two clean EOF records and no project data under the installation or runtime directory are required. The test does not exercise every operation or establish vendor connectivity.

## Hidden Windows test

In a dedicated PowerShell process with the completed assets, local WebView2 and access to a Windows desktop session, opt in to the separate native test. This test runs offline and never starts the installer.

```powershell
$env:OPENCOMMS_TEST_HIDDEN_WEBVIEW = '1'
node.exe scripts/test-desktop-bridge.mjs --coordinator dist-release/opencomms.exe --webview
```

The test builds the locked Tauri test executable. The launcher checks a staged sidecar matching the supplied executable, runs the test from an isolated directory and requires exactly one successful workflow. The [Windows-only test](../../../desktop/tests/hidden_webview.rs) uses the same native handlers, window-close callback and bundled frontend as the application. The test disables automatic window creation, then uses a [Tauri window builder](https://docs.rs/tauri/2.11.5/tauri/webview/struct.WebviewWindowBuilder.html) on a separate thread with a hidden, unfocused window and a [dedicated WebView2 data folder](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/user-data-folder). It retains production capabilities and CSP. The [test script](../../../desktop/tests/hidden-webview.js) submits the project and channel forms, checks a private IPC response, requires refusal of an unknown operation and rechecks service health. Rust verifies one empty channel on disk, saved geometry and clean coordinator EOF. This checks the active workflow, without visual inspection or an installed copy.

Three restricted-session attempts hit the 65 second process timeout before the workflow completed. A desktop-capable session passed the hidden workflow in 2.19 s but the initial launcher failed cleanup with `ENOTEMPTY` because WebView2 recreated a profile file. The remaining file and empty fixture directories were verified and removed. The fixed launcher joins the Rust worker, releases window and app handles, allows late writes to finish and rechecks fixture ownership during a bounded cleanup loop. Three independent reruns then passed both the workflow and teardown. No external driver, client session, default user data folder or published binary was used.

## Release checks still required

1. Use a trusted build environment with the locked npm and Rust packages available. Prepare frontend and sidecar assets using the [desktop build instructions](../../../desktop/README.md). The [Tauri sidecar format](https://v2.tauri.app/develop/sidecar/) requires the target suffix on the staged executable.
2. Run `cargo test --locked --manifest-path desktop/src-tauri/Cargo.toml` and `node scripts/test-desktop-bridge.mjs --coordinator dist-release/opencomms.exe` on the Windows build. The manual workflow runs these before building the NSIS package. Verify the final release bytes again whenever the UI or coordinator changes.
3. Use only a disposable Windows account. The [external Tauri WebDriver route](https://v2.tauri.app/develop/tests/webdriver/) requires `tauri-driver` and a compatible Edge driver. The release workflow sets `OPENCOMMS_DISPOSABLE_WINDOWS_PROFILE=1` for the installed smoke step. Run `node scripts/test-native-release.mjs --installer <NSIS.exe> --native-driver <msedgedriver.exe> --powershell <pwsh.exe>` with the matching GUI, coordinator and offline assets available. The script checks hashes, project selection, persistent channel state, release identity, refusal of unknown commands, direct child ownership, clean shutdown, window settings and project preservation across uninstall. Inspect `.verification/native-release-summary.json`. This step changes the account's installer records.
4. Generate the PNGs and verify both Debian and AppImage packages on a Linux x86_64 host following the [Linux desktop build sequence](../../../desktop/README.md#linux-desktop-packaging). Include installed icon discovery and launch from the desktop environment.

## Operational decisions

The webview retains only the project picker and named orchestration calls. The strict script policy and local IPC remain unchanged. Ambiguous top-level response keys, incomplete frames and mismatched replies close the connection. A worker startup failure cannot report successful shutdown on a later attempt. The bounded lifecycle log distinguishes clean EOF from a forced or unsuccessful exit. Inspect the affected operation before retrying an uncertain write.

Closing the main window still stops the coordinator. [Tauri system tray support](https://v2.tauri.app/learn/system-tray/) requires the tray feature. Keeping a coordinator alive after close also needs explicit operator controls, a visible exit action and platform tests. No tray, background service or notification permission was enabled.

The updater stays disabled. [Tauri’s updater](https://v2.tauri.app/plugin/updater/#signing-updates) requires signed updates and a verification key. No signing trust root, approved update endpoint, release provenance verification or tested rollback is configured. Keep manual installation until those conditions are met.

## Release asset checks

These isolated checks used the `3363753` sources plus the packaging changes on Windows x64, Node 22.14.0 and Windows SDK 10.0.26100.0. They did not install software or produce a signed release.

### Windows executable

The original build passed the version smoke despite reporting a corrupted signature during resource injection. The output still contained the installed Node image’s [PE certificate table](https://learn.microsoft.com/en-us/windows/win32/debug/pe-format#the-attribute-certificate-table-image-only) entry at offset 83,334,144 with length 10,392. The local build now follows [Node’s SEA instructions](https://nodejs.org/download/release/v22.14.0/docs/api/single-executable-applications.html) and invokes [SignTool remove /s](https://learn.microsoft.com/en-us/windows/win32/seccrypto/signtool#remove-command-options) on a fresh, exclusive copy before postject. It checks the certificate directory again after injection.

1. `node scripts/build-exe.mjs --out test/output/unsigned-check --require-unsigned` ran successfully. Two isolated builds both returned `opencomms 1.6.0 (state schema v2)`. Each produced an unsigned 86,712,832-byte executable with SHA-256 `4f7cf426bc1af2b01fc4e45ffd02aa9e9de9c5d3635d1cb7c1122c39605c0292`. Independent header reads confirmed zero offset and length. The postject warning disappeared. The original Node binary retained its earlier SHA-256.
2. With the SDK directory unavailable to a child process, the same release gate stopped before compilation. The existing output hash stayed unchanged. With the developer-only fallback, the smoke ran with an explicit distribution warning and retained the original invalid certificate entry. Discard that output for any release.
3. The separate esbuild CommonJS warning for `import.meta.dirname` remains. Its anchor lookup is conditional on running outside SEA. No signing, publisher validation, installer test or provenance assertion follows from this smoke.

### Linux icons

[Tauri’s Linux platform configuration](https://v2.tauri.app/reference/config/) selects four PNGs generated from the existing project drawing. The [icon requirements](https://v2.tauri.app/develop/icons/) call for square RGBA files. With the Linux target selected for the frontend hook on Windows, `node scripts/build-shell-asset.mjs` and `node scripts/test-native-assets.mjs` passed. A separate System.Drawing decode verified 32, 128, 256 and 512 pixel squares, transparent corners, opaque dark tiles and green status dots. Both tracked ICOs retained their original bytes.

`node --test --test-concurrency=1 dist-test/test/unit/core/release-assets.test.js dist-test/test/unit/core/release.test.js` passed 9/9 after compiling to an isolated equivalent of `dist-test`. The fixtures cover repeat generation, PNG chunk checksums, dimensions, RGBA values, existing Windows artwork, malformed PE headers, SDK discovery, linked output refusal, the missing-SDK release guard, and existing release checks. No Linux runtime, AppImage or Debian package was exercised.

## Recovery after a workspace change

An old native view could remain labelled connected after a coordinator restart and could no longer successfully read or select a project. The named bridge now returns a typed workspace change reason without a new project identifier. The UI stops refreshing, shows Offline, prevents more writes and waits for explicit reload. A successful reload reacquires the current workspace before offering actions. A previously submitted operation with no verified receipt still requires inspection.

- Windows Node 22.14.0 built matched offline assets and an unsigned development coordinator with SHA-256 `05db5850d0e80a28f42655c75ced19bdcb38299df888637b1728732cbe02a632`. The sidecar check verified all 59 named operations. The isolated bridge, browser access and operator suites passed 83/83. The JS browser contract also exchanged coordinators and confirmed stale writes were blocked and explicit reload selected the replacement.
- The hidden Windows WebView2 workflow ran the real Tauri IPC test executable against that adjacent coordinator. It selected a disposable project, created a channel, verified diagnostics and an unsupported command, selected a second project directly through the coordinator and attempted to act from the old view. The test verified the offline prompt, no change from the stale write, explicit reload into the correct project, persisted first channel, clean IPC shutdown and removal of the private profile. The workflow passed in 2.35 seconds. This exercised the compiled test window with bundled assets. An independently installed application still needs acceptance testing.

## Linux follow-up

Subsequent [Linux command, native and packaging checks](LINUX_VERIFICATION.md) passed the real WebKit workflow, extracted package, installed desktop launch, reinstallation and purge on a disposable Debian target. The earlier Windows-only statements above describe their original checkpoints. The Linux result does not establish Windows installer compatibility.

## Managed recovery IPC gate

`be54b11` adds `agent_recover` to both 60-entry allowlists. The coordinator, shell and offline client must move together. The Rust standalone probe uses a disposable project and an exited Node fixture between launches. It checks the operation list, an unconfirmed decision, a valid receipt, replay refusal, failed status, retained identity and unchanged channels. See [the 364-case Windows and Linux run](TEST_RESULTS.md#bounded-reads-and-runtime-operation-recovery) at `c4a3baf`. Earlier 59-operation images cannot validate this contract.
