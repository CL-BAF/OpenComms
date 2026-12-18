# Release and CI checks for v1.6.0

## Selecting the verification path

| Workflow                                       | What it checks                                                                                | When files leave the runner                                                                                                                          |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `linux-release.yml`                            | Ubuntu 24.04 x86_64 source, contract, offline asset, tarball, installer and copied CLI checks | Only a manual run with `retain_artifacts` selected uploads the tarball and checksum, or failed source checks if available.                           |
| `windows-release.yml`                          | Windows x64 source, contract, Inno installer and copied CLI checks                            | Only a manual run with `retain_artifacts` selected uploads the standalone executable, installer and checksums.                                       |
| `publish-release.yml` with `publish` unchecked | Both platform builds and the Windows desktop checks for an independently reviewed commit      | No release files, verification artifacts or build caches are uploaded by these steps. Normal Actions logs remain available.                          |
| `publish-release.yml` with `publish` checked   | The same checks followed by a separate publication job                                        | Requires explicit authorization to publish. It uploads the platform artifacts, prepares a GitHub draft and verifies the downloads before publishing. |

The full verification path requires a manual dispatch on the public repository's `main` branch. Supply the full reviewed commit SHA and exact tag, for example `v1.6.0`. The workflow matches them against the checkout, current remote main reference and package version. It requires a nonempty `docs/releases/v1.6.0.md` and refuses an existing release or draft. It does not merge branches or decide whether a review was satisfactory. A branch under development can use the platform smoke workflows without placing that branch on main.

Only the explicitly requested publication job has `contents: write`. GitHub Actions must be enabled and repository rules must permit the relevant workflow, token permissions and tag creation. No new token or signing trust is configured. A later publication run rebuilds from the reviewed commit. Reverify its actual bytes even if an earlier verification-only run succeeded.

## Findings and safeguards

- [GitHub’s PowerShell runner](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#exit-codes-and-error-action-preference) checks the last native exit code. [PowerShell’s native error preference](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_preference_variables#psnativecommanduseerroractionpreference) defaults to false. A successful copied-executable test could previously mask an installed-release failure. Native commands now run in separate steps or check their own exit status before continuing. Linux piped source checks preserve individual exit codes and collect first-run output.
- The single-executable CLI has no checkout to search. The [esbuild compile-time definition](https://esbuild.github.io/api/#define) for CommonJS sets `import.meta.dirname` to `undefined` explicitly. ESM still resolves installed package resources. This addresses the CommonJS warning recorded during the [earlier unsigned build](NATIVE_VERIFICATION.md#release-asset-checks).
- Windows release builds require a clean unsigned executable. Direct Inno packaging rejects inherited certificate data before running the executable. A separately approved, intentionally signed input must supply `--signed-sha256` with its exact, independently reviewed lowercase digest and pass [Windows SDK verification](https://learn.microsoft.com/en-us/windows/win32/seccrypto/signtool#verify-command-options) for all signatures. The workflows never select this path. No signer or certificate is installed. The compiler must produce a fresh installer in a private output directory before the previous installer is replaced. The [Windows 2022 runner image](https://github.com/actions/runner-images/blob/main/images/windows/Windows2022-Readme.md) listed InnoSetup 6.7.1 when checked. Verify the actual runner tool versions on each release.
- Run installer tests only on a disposable Windows account. Inno and NSIS can modify per-user records and shortcuts even with a temporary destination. The runner jobs explicitly opt in to that test boundary. Never opt in on the operator's everyday account.
- Linux checks require an x86_64 host for execution. They verify the outer release checksums before extraction, require one checksum per expected payload file and compare the extracted executable to the current build before invoking it. The Linux desktop packages remain outside the published download set.

## Local checks without a Linux installation

After a trusted `npm run build`, inspect an already extracted Linux archive from any supported Node host. Pass a dedicated directory containing just the top-level `opencomms/` folder.

```sh
node scripts/test-linux-release.mjs --check-payload /path/to/extraction-root
```

This read-only check compares the exact file set and declared SHA-256 values. It never executes the payload. It cannot authenticate a publisher, verify Unix permissions, run systemd or establish Linux compatibility. For the full test without changing a local workstation, use an authorized run of the [GitHub-hosted Ubuntu x64 runner](https://docs.github.com/en/actions/reference/runners/github-hosted-runners) in the Linux smoke workflow. Leave artifact retention unchecked unless downloads are specifically needed.

## Evidence from the isolated checkout

The test checkout used `830d762` with these packaging changes, Windows x64, Node 22.14.0 and the matching dependency lock.

- The TypeScript test build and both release suites passed 13/13. Cases include a compiler interruption with an earlier output still present, inert PE headers, missing SDK refusal, an invalid input digest, ESM versus CommonJS lookup and synthetic Linux files with missing, duplicate, substituted and changed checksum entries. No fixture calls a real installer or verifies a signature against the Windows trust store.
- Three workflow documents parsed locally with 56 steps. Git Bash syntax-only mode passed on nine Bash run blocks and `scripts/install.sh`. The Windows PowerShell parser accepted 27 run blocks. These checks do not evaluate the Actions expression engine or execute hosted jobs.
- The isolated `--require-unsigned` Windows executable reported OpenComms 1.6.0, state schema v2. Its SHA-256 was `a4920f9f4bc5693499684ca36a58c4c78ab1ed8fe6d98b9fcb6063b660e8d762`. Both PE certificate fields were zero. The build emitted neither the inherited signature warning nor the CommonJS metadata warning. An isolated `doctor` finished with zero failures and left its empty project unchanged. The ESM lookup read the actual compiled plugin bundle.
- Hosted Actions, Linux execution, Inno compilation, installed applications and an intentionally signed input remain unverified by this run. No installers, publication jobs or signing operations ran during these checks.

## Additional Linux checks

Both Linux release paths now test interruption and restoration on real pseudoterminals. The separate opt-in `verify_desktop` job in the Linux smoke workflow prepares GTK, WebKit and software rendering on Ubuntu 24.04. It uses an explicit target and locked offline Cargo builds after fetching dependencies, verifies the real coordinator, runs an isolated WebKit workflow and checks one freshly built .deb by digest. It has read-only repository permissions and has no upload step. It leaves the public release asset set unchanged.

The revised three workflows parsed with 62 steps. Bash accepted 13 run blocks and the installer script. The Windows PowerShell parser accepted 27 blocks. The release, artifact and bridge suite passed 24/24. [Linux execution](LINUX_VERIFICATION.md) records what ran locally, including a separate Debian installation. An Actions runner has yet to execute this revision.

## Package consumer and matching release inputs

Run `npm ci` inside the clean source checkout before `npm run test:package -- --online`. The online flag allows npm to populate the isolated `.npm-cache` for the package consumer. Omit it for an offline check with the cache already available. The script packs without lifecycle scripts, checks the file set and SHA-512 integrity and installs with scripts disabled in a temporary prefix. It runs the generated command, checks the exact imported file and plugin exports through the package name, and exercises the copied adapters and local console. The direct CLI file remains useful for checking child process shutdown.

A regression fixture changed the npm command or plugin mapping while leaving the referenced JavaScript files intact. The earlier direct file checks passed. The new check rejects a changed mapping and an enclosing package resolving to itself. An extra scratch archive named `readme.tar` also failed inventory verification because npm included it. Keep build inputs outside the package root or choose names that are absent from the published inventory.

A Windows fixture inheriting dependencies from the parent directory produced a tarball 45 bytes larger than the clean Debian build at `c234d10`. The only compiled difference was the source path prefix in esbuild comments in `plugin.bundled.js`. A local `npm ci` in both clean directories produced matching SHA-256 `c9880061e13d2ae7c6fe0972a7a0b7bd3b28eebae49546484ac4815a8c325d82`. After pinning LF for the two additional verbatim copies in `58b4296`, both builds contained 182 files and 866,876 bytes with SHA-256 `5fccde694beb6b3f8ea166bc707bec98e729a035e712c2379d81abf52f9fd7d6`. These results apply to these source snapshots and Node 22.14.0 with npm 10.9.2. New release commits need new checks.

## Verification workflow inputs

Commit `c234d10` pins the checkout, Node setup, artifact, Rust toolchain and Rust cache actions by full commit. The Linux and publication checks include npm audits, a package consumer, Chrome workflow checks and the clean, before-publication and after-publication scheduler smoke. The Windows desktop gate uses `tauri-driver` 2.2.0 and [Microsoft's installed runtime detection](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/distribution). It downloads the exact x64 [WebView2-compatible driver](https://learn.microsoft.com/en-us/microsoft-edge/webview2/how-to/webdriver) and requires a valid Microsoft signature and matching product version before use.

A Windows x64 local preparation check matched version 159.0.4402.55 and SHA-256 `64382bcd55c6f1eac81a36f6fba454a407b0c8f405355621f4be277074d2a8c2` and refused a reused folder. It never launched the driver. A hosted run must verify the runner's own version. A missing exact download or a signature error blocks the native check. No workflow dispatch, upload or publication took place during local verification.

## Windows consumer and installer checks

At `04b91cb` the Windows release test and the Windows job of the reviewed publication workflow did not require npm command shim and plugin verification. A regression assertion failed on the missing step. `9a23c32` makes the Windows install check mandatory before either installer build. `d8576c3` adds an explicitly separate PATH opt-in smoke step after a successful opt-out installation and uninstall. Both live tests require a disposable Windows account. Only the second Inno step has PATH opt-in set. None of these changes enables publication.

Parsed three workflow files with 68 steps and 33 Windows PowerShell blocks. A clean Windows package check with the changes in `9a23c32` and a separate Debian build at `d8576c3` produced identical 193-file npm tarballs of 918,139 bytes with SHA-256 `bb9ef1c385d8592349b66b864da6af6386c632fb6ee1914bb457df19659913f8`. The Windows run allowed the package consumer to refresh its cache. Debian used a pre-populated cache offline. Both executed the installed command and package import. The hosted workflows have not run on this revision.
