# Developing OpenComms

These instructions cover the OpenComms v2.1.0 candidate. The [baseline audit](engineering/v1.6.0/AUDIT.md) identifies the original `v1.5.0` checkout at `8a6d8de`. Review the [architecture](ARCHITECTURE.md) and [project boundaries](SECURITY.md) before changing a transport, shared store or operator action.

## Build from a clean checkout

Use Node.js **22.24.0** to reproduce CI and build a standalone executable. The npm runtime supports Node.js 22.14.0 or later. The OpenCode integration targets V1 from 1.18.0 up to, but excluding, 2.0.0. A local build needs no provider login.

Keep experiments separate from the coordinator and project files serving active sessions. Use an isolated checkout for builds, a disposable project for coordination fixtures and a separate `OPENCOMMS_CONFIG_DIR` for test preferences. Leave live-provider opt-in flags unset. Preserve any existing work before switching branches.

If the checkout contains `graphify-out/graph.json`, use `graphify query "How does the coordinator dispatch a task?"` or a question relevant to your change. Verify the result against source and tests. After changing code, run `graphify update .` from the project root and inspect the generated diff. See [repository instructions](../AGENTS.md) for the graph workflow.

Run each command from the repository root. Check each result and investigate failures before relying on dependent checks. On Windows use `npm.cmd` when the shell cannot run npm's PowerShell shim.

```sh
npm ci
npm run build
npm run typecheck
npm run format:check
npm run test:unit
npm run test:contract
```

- `build` compiles TypeScript and bundles the OpenCode plugin, MCP server and hooks. A TypeScript-only build leaves standalone assets unverified.
- `format:check` covers TypeScript and the embedded console sources. `npm run format` rewrites those sources. Inspect the resulting diff.
- `test:unit` rebuilds the application and compiles tests into `dist-test/`. `npm test` runs the unit suite. The contract suite has a separate command.
- A focused run after `npm run build:test` can use `node --test dist-test/test/unit/core/cli-task-board.test.js`. Rebuild the application first for tests that load `dist/` or its copied adapters.

Run `npm run audit` for production dependencies and `npm audit` for the full root dependency tree. For desktop builds, run `npm ci --prefix desktop` and `npm audit --prefix desktop`. Dependency installation and current advisory checks need access to their respective sources. Record a missing advisory service as a blocked audit. The [2.1.0 dependency review](engineering/v2.1.0/DEPENDENCIES.md) lists the lockfiles, advisory checks and outstanding platform requirements.

## Verify the changed path

| Area            | Check and evidence                                                                                                                                                                                                                                  |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CLI and backend | Exercise the compiled command against a temporary project. Check failure exit codes, `--json` output, wrong-project refusal and recovery after restart. See the [operator API](orchestrator-api.md).                                                |
| Terminal        | Follow the [TUI guide](TUI.md) and [terminal checks](engineering/v1.6.0/TERMINAL_SMOKE.md). On 2.1.0, press Tab from Chat to reach Overview first. Verify input, resize, confirmation, cancellation and terminal restoration on the target OS.                                                             |
| Browser         | `npm run test:browser` uses Playwright with the installed Chrome channel by default. `OPENCOMMS_BROWSER_CHANNEL` selects another available channel. Inspect the screenshots and `.verification/browser-workflows.json`.                             |
| npm package     | `npm run test:package` packs a temporary tarball, checks inventory and integrity, installs it without lifecycle scripts and exercises the public command, plugin import, copied adapters and local console. See `.verification/npm-artifacts.json`. |
| Native shell    | Check the matched frontend, sidecar, locked Rust tests and real WebView using the [desktop guide](../desktop/README.md). Test the actual installer separately.                                                                                      |
| Scheduling      | After a build, `node scripts/benchmark-tasks.mjs dist --smoke` exercises local scheduling and interruption cases. See [measurements and workload](engineering/v1.6.0/TASK_BENCHMARKS.md).                                                           |

The package consumer defaults to offline installation from the checkout's `.npm-cache`. With registry access authorised, `npm run test:package -- --online` allows missing dependencies to be fetched. Keep unrelated archives outside the package root. Inspect the packed contents after changes to paths, entry points or bundled dependencies.

The full build writes `dist/adapter-checksums.json` after bundling the plugin, MCP server, both hooks and Desktop manifest. Both the npm package and the private Windows coordinator carry this file. Rebuild after editing an adapter. The checksums detect damaged or mismatched files. Verify release provenance separately.

Use `npm run build:terminal` for the archive you intend to distribute. The package check validates the npm inventory before staging, prepares the guides in a temporary directory, verifies the actual packed inventory and compares the installed guides under both dependency choices. Bundled pages keep their relative links. Source references point to the matching version tag. The release page continues to use the reviewed commit. The checkout’s `prepack` hook stops direct `npm pack` and `npm publish` runs with instructions for producing the verified archive. The build uses `--ignore-scripts` for inventory and staged packing only. A manually packed checkout with lifecycle scripts disabled is unsuitable for distribution. Before tagging, run `node scripts/test-npm-package.mjs --check-source-links <full-commit-sha>` from the reviewed checkout. Release preparation and publication both check the exact case and file type of each guide and linked source in that commit. Update both the `files` list and the guide allowlist in [the package test](../scripts/test-npm-package.mjs) when adding a guide or changing versioned paths.

When isolating Windows browser tests, give the disposable profile its own writable `USERPROFILE`, `HOME`, `APPDATA`, `LOCALAPPDATA`, `TEMP` and `TMP` directories. Mismatched profile paths can cause Edge to exit before a page opens. Keep the browser's user data separate from any existing session.

Browser tests exercise HTTP and a simulated desktop transport. Files named `native-contract-*` describe that simulation. A passing browser result leaves the native installer gate open. The [GUI action audit](GUI_ACTION_AUDIT.md) distinguishes those checks.

### Check a pair of local builds

Run [the two-node check](../scripts/test-network-pair.mjs) with two trusted OpenComms CLI paths. Use the installed `dist/cli/main.js` for an npm installation or the actual standalone executable. The test runs both programs locally. It creates fresh profiles and independent working directories, uses only loopback endpoints and removes its temporary profiles on exit. It never needs a provider key or a host login.

```sh
node scripts/test-network-pair.mjs dist/cli/main.js dist/cli/main.js
node scripts/test-network-pair.mjs dist/cli/main.js dist-release/opencomms.exe --ipv6
```

Use `dist-release/opencomms` for a Linux executable. The first command uses IPv4 twice. With `--ipv6` the receiver listens on `::1` and the sender on `127.0.0.1`. The programs swap roles for the return test. Each pass checks the generated MCP configuration, channel permissions on both nodes, presence, offline delivery, deduplication and the acknowledgement after restart. A host with IPv6 disabled can run the IPv4 check independently. Verify [routing between two computers](NETWORK_SETUP.md#connect-two-nodes) separately.

### Check three independent profiles

The [three-node check](../scripts/test-network-cluster.mjs) uses the public SDK, operator processes in separate project directories and a worker over MCP. The npm package test runs it from the installed package without optional providers. To use the local SDK after a build, run one of the following commands. The second uses the specified trusted Windows executable for MCP and puts the worker on IPv6 loopback.

```sh
node scripts/test-network-cluster.mjs
node scripts/test-network-cluster.mjs dist-release/opencomms.exe --ipv6
```

The lead has separate links to two nodes with identically named reviewers. Only one reviewer can see the assignment after operator approval. The check exercises read-only access, separate channels, status, subscriptions, group delivery, approval, pause and corrections. It restarts both ends of a queued delivery, acknowledges it once, rotates a credential and revokes one link. It checks the audit entries and continued delivery over the other link. It uses fresh temporary profiles and loopback only. Run the [two-computer procedure](NETWORK_SETUP.md#connect-two-nodes) separately for a physical network.

To include abrupt exits and simultaneous retries, append `--recovery` to either command.

```sh
node scripts/test-network-cluster.mjs --recovery
node scripts/test-network-cluster.mjs dist-release/opencomms.exe --ipv6 --recovery
```

This mode races two SDK clients on each operation. It checks 36 sends, 18 distinct deliveries, 18 acknowledgements and the urgent-only subscription. The test then terminates the receiver, queues a message and terminates the sender after the local receipt. It only interrupts child processes it created. It reserves the sender's port briefly to check recovery while the port is occupied, releases it and checks that the same reservation cannot be cleared twice. The clients reconnect with their original credentials. The ordinary run uses a clean shutdown.

### Rehearse a native runtime upgrade

The [upgrade rehearsal](../scripts/test-runtime-upgrade.mjs) imports code from an earlier build. Use only trusted local builds and disposable state. This optional check requires a separately compiled schema 1 runtime. The beta does not include earlier development revisions. Place the trusted build in `.verification/schema-1` and run these commands from the root of a built checkout.

```sh
npm run build:test
node scripts/test-runtime-upgrade.mjs .verification/schema-1
```

Stop on the first failure. The test creates two private projects and never needs a live account or an existing workspace. The old writer creates the initial records. The current reader must preserve four waiting messages, hold the original agents for review and retain evidence and dependencies. A scripted provider handles one new worker pickup and a separate usage check. The schema 1 reader must refuse each newer document without rewriting it. The default command exercises the original reader. See [rollback precautions](MIGRATION.md#return-to-an-earlier-build).

### Check intermediate native readers

If you have trusted local snapshots of earlier readers, append one `--reader HIGHEST_SCHEMA BUILD_ROOT` per build. Each build root must contain its own compiled `dist/runtime`. For example, to test readers whose highest supported native formats were 3 and 5, use the following command after preparing the earlier build above. Replace the example paths with directories you verified.

```sh
node scripts/test-runtime-upgrade.mjs .verification/schema-1 --reader 3 .verification/reader-3 --reader 5 .verification/reader-5
```

This imports local code with the test process's permissions. Use only trusted, independent builds. The argument is a native state schema number from 2 to 6, independent of the OpenComms release number. The test gives each reader a separate copy of each of six documents. It checks that a compatible reader opens the document and that a reader for an earlier format refuses it as unsupported. It compares the saved bytes after opening, closing or refusal. The original upgrade sequence continues with its own files. See [the recorded reader tests](engineering/v2.1.0/VERIFICATION.md#historical-runtime-checks).

### Restored history stress test

After `npm run build:test`, run `node --test dist-test/test/fixtures/retained-history.js` in a disposable environment with sufficient memory. The fixture creates a 34.8 MB journal, starts a loopback console and launches local CLI readers. It checks refusal of incomplete data, continuity across pages, exact backup bytes and recovery after the first trim. It prints page duration and peak memory for the test process, which includes the coordinator. It does not launch a provider.

### Windows push recovery

The Windows stage of the [release workflow](../.github/workflows/publish-release.yml) exercises the installed npm command with optional providers omitted. Run this check from a built copy with the locked npm packages cached, a private temporary directory and a local Rust compiler on PATH.

```powershell
npm.cmd run test:package -- --windows-linked-recovery
```

To repeat the push test for an existing package, point the test at a trusted installation. The directory must contain `dist/cli/main.js`. The test imports the engine and registration code from that same installation. It runs with your account's file access.

```powershell
node scripts/test-windows-linked-recovery.mjs --npm ".\node_modules\opencomms"
```

The test uses temporary Codex and Claude Code identities, local queue fixtures and a private sample channel. Replacing a listener must invalidate the old notice. Its successor must retrieve both messages in order, once each. A declined queue handover must stay uncertain without automatic resend until explicit pull. Check for two host results and one queue failure result with zero surviving test children. The test requires no model or live host. A normal npm install and `opencomms tui` require no Rust compiler.

The no-argument test still exercises a separately built `dist-release/opencomms.exe` with matching compiled sources for standalone compatibility.

### Host verification

Use the [connector matrix](CAPABILITIES.md) and [host setup guide](guides/providers.md). Keep a linked conversation in its original worktree. Check a fresh targeted challenge and correlated reply through the intended endpoints. Record provider login, model response and verified operations only when independently observed. A locally staged profile, tool listing or queued message provides different evidence.

`npm run test:live` and `npm run test:vendor` require separate, explicitly authorised disposable setups. `npm run test:all` includes both alongside the unit and contract suites. They can create provider sessions, spend quota and leave history. Read the [live prerequisites](INTEGRATION_VERIFICATION.md#opt-in-live-verification) first. Keep user-owned conversations out of those tests.

## Verify a platform build

Use the [Windows release guide](WINDOWS_RELEASE.md) for GUI packaging and terminal installation. On Windows, `npm run build:release` prepares the GUI installer and verified terminal archive. Use `npm run build:gui-installer` or `npm run build:terminal` to build one. The legacy Inno check uses `npm run build:legacy-windows` in an isolated workspace. Run the Linux release checks on a disposable Linux x86_64 host with the locked source build available.

```sh
npm run build:release
node scripts/test-linux-release.mjs
node scripts/test-standalone-artifacts.mjs dist-release/opencomms
OPENCOMMS_TEST_STANDALONE=1 python3 scripts/test-terminal-linux.py
```

The Linux release archive is `dist-release/opencomms-linux-2.1.0-x86_64.tar.gz`. For a read-only inventory and checksum check on an already extracted archive, run `node scripts/test-linux-release.mjs --check-payload <extraction-root>`. The directory must contain just the top-level `opencomms/` payload. Execution, Unix permissions and service behavior need separate checks. The [Linux record](engineering/v1.6.0/LINUX_VERIFICATION.md) identifies the source snapshots tested, including separate Debian desktop exercises.

Copied standalone checks write `.verification/standalone-artifacts.json`. Inspect generated evidence for private data before sharing any excerpt. Keep credentials, local member and conversation IDs, console keys, project journals and private transcripts out of Git.

### Record a private inventory

After building from a clean Git revision, select only the files actually staged in `dist-release/`. Choose a new output name for each run. To inspect the Windows GUI installer and the terminal package, run

```sh
node scripts/record-verification.mjs --out .verification/windows-2.1.0.json --artifact windows-desktop --artifact npm-package
```

Legacy Windows tests can record `windows-cli` and `windows-installer` separately. The other selectors are `linux-cli`, `linux-tar`, `linux-desktop` and `desktop-extension`. The latter Desktop selectors refer to `OpenComms Tauri Desktop GUI_2.1.0_amd64.deb` and `opencomms-desktop-2.1.0.mcpb` under `dist-release/`. Only copy reviewed local artifacts into that directory. Preparing local artifacts leaves the public release asset set unchanged. The [inventory script](../scripts/record-verification.mjs) hashes committed Git blob bytes for the listed release inputs, checks for local changes to those inputs and records the chosen artifacts separately. The local Git objects must be available and fit the 64 MiB batch limit. Use a local filesystem supporting hard links. Existing reports and `SHA256SUMS` are preserved. An observed PE certificate table does not establish trust. Record test results, build provenance and signature verification separately.

## Prepare a review

The [2.1.0 verification record](engineering/v2.1.0/VERIFICATION.md) identifies the tested local inputs, artifact hashes, separate desktop control and checks that remain open.

Record the commit, working tree changes, operating system, toolchain, commands, outcome and skipped or blocked checks. Reproduce a defect before fixing it where practical, add a regression case and have a second engineer inspect the change. Record unresolved findings and link the relevant [test evidence](engineering/v1.6.0/TEST_RESULTS.md). Operator task acceptance, branch push, merge and publication are separate decisions. Obtain the operator's independent review before pushing this candidate.

Keep the numeric version `2.1.0` aligned across the root and desktop package manifests and lockfiles, `src/version-constants.ts`, the Claude Code plugin, the Claude Desktop manifest, the Inno fallback, the Tauri configuration and the desktop Cargo package and lockfile. Use `v2.1.0` for the release tag and [the matching release notes](releases/v2.1.0.md). Update [the changelog](../CHANGELOG.md) and include upgrade steps, evidence and remaining limitations in the release notes. Retain the MIT notice.

Once qualification is complete, update the beta wording and the recorded limitations before selecting the final revision for review. GitHub uses the release notes from that revision, with local links resolved against the same commit.

- The [Linux workflow](../.github/workflows/linux-release.yml) and [Windows workflow](../.github/workflows/windows-release.yml) can verify a branch. Leave `retain_artifacts` unchecked for verification alone. The optional Linux `verify_desktop` job checks WebKit and a Debian package.
- The [reviewed release workflow](../.github/workflows/publish-release.yml) runs manually on `main`. It requires the exact tag, the independently reviewed 40-character main commit SHA, a matching remote head and nonempty release notes. An existing draft or release blocks it. Leave `publish` unchecked for verification.
- Have the reviewer inspect the GUI and TUI on the exact commit before requesting explicit approval to publish. The [download check](../scripts/release-downloads.mjs) accepts the Windows GUI installer, the terminal package, the Linux archive and their checksums. It checks labels, names and sizes. The workflow downloads each draft asset, compares its SHA-256 digest and rechecks the draft and commit before publication. Uploading the verified tarball to GitHub leaves the npm registry unchanged. Publishing to npm or distributing Linux desktop packages requires separate approval.

Consult the [release workflow checks](engineering/v1.6.0/RELEASE_CI.md) and [open gates](engineering/v1.6.0/KNOWN_LIMITATIONS.md) before making a readiness claim. Repeat the necessary checks on the exact reviewed commit.
