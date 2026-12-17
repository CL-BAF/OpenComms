# Developing OpenComms

These instructions cover the public MIT project on `release/v1.6.0`. The [baseline audit](engineering/v1.6.0/AUDIT.md) identifies the original `v1.5.0` checkout at `8a6d8de`. Review the [architecture](ARCHITECTURE.md) and [project boundaries](SECURITY.md) before changing a transport, shared store or operator action.

## Build from a clean checkout

Use Node.js **22.14.0** to reproduce CI and build a standalone executable. The npm runtime supports Node.js 22.14.0 or later. The OpenCode integration targets V1 from 1.18.0 up to, but excluding, 2.0.0. A local build needs no provider login.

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

Run `npm run audit` for production dependencies and `npm audit` for the full root dependency tree. For desktop builds, run `npm ci --prefix desktop` and `npm audit --prefix desktop`. Dependency installation and current advisory checks need access to their respective sources. Record a missing advisory service as a blocked audit.

## Verify the changed path

| Area            | Check and evidence                                                                                                                                                                                                                                  |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CLI and backend | Exercise the compiled command against a temporary project. Check failure exit codes, `--json` output, wrong-project refusal and recovery after restart. See the [operator API](orchestrator-api.md).                                                |
| Terminal        | Follow the [TUI guide](TUI.md) and [terminal checks](engineering/v1.6.0/TERMINAL_SMOKE.md). Verify input, resize, confirmation, cancellation and terminal restoration on the target OS.                                                             |
| Browser         | `npm run test:browser` uses Playwright with the installed Chrome channel by default. `OPENCOMMS_BROWSER_CHANNEL` selects another available channel. Inspect the screenshots and `.verification/browser-workflows.json`.                             |
| npm package     | `npm run test:package` packs a temporary tarball, checks inventory and integrity, installs it without lifecycle scripts and exercises the public command, plugin import, copied adapters and local console. See `.verification/npm-artifacts.json`. |
| Native shell    | Check the matched frontend, sidecar, locked Rust tests and real WebView using the [desktop guide](../desktop/README.md). Test the actual installer separately.                                                                                      |
| Scheduling      | After a build, `node scripts/benchmark-tasks.mjs dist --smoke` exercises local scheduling and interruption cases. See [measurements and workload](engineering/v1.6.0/TASK_BENCHMARKS.md).                                                           |

The package consumer defaults to offline installation from the checkout's `.npm-cache`. With registry access authorised, `npm run test:package -- --online` allows missing dependencies to be fetched. Keep unrelated archives outside the package root. Inspect the packed contents after changes to paths, entry points or bundled dependencies.

Browser tests exercise HTTP and a simulated desktop transport. Files named `native-contract-*` describe that simulation. A passing browser result leaves the native installer gate open. The [GUI action audit](GUI_ACTION_AUDIT.md) distinguishes those checks.

### Restored history stress test

After `npm run build:test`, run `node --test dist-test/test/fixtures/retained-history.js` in a disposable environment with sufficient memory. The fixture creates a 34.8 MB journal, starts a loopback console and launches local CLI readers. It checks refusal of incomplete data, continuity across pages, exact backup bytes and recovery after the first trim. It prints page duration and peak memory for the test process, which includes the coordinator. It does not launch a provider.

### Host verification

Use the [connector matrix](CAPABILITIES.md) and [host setup guide](guides/providers.md). Keep a linked conversation in its original worktree. Check a fresh targeted challenge and correlated reply through the intended endpoints. Record provider login, model response and verified operations only when independently observed. A locally staged profile, tool listing or queued message provides different evidence.

`npm run test:live` and `npm run test:vendor` require separate, explicitly authorised disposable setups. `npm run test:all` includes both alongside the unit and contract suites. They can create provider sessions, spend quota and leave history. Read the [live prerequisites](INTEGRATION_VERIFICATION.md#opt-in-live-verification) first. Keep user-owned conversations out of those tests.

## Verify a platform build

Use the [Windows release guide](WINDOWS_RELEASE.md) for the portable executable and the two installer formats. Run the Linux release checks on a disposable Linux x86_64 host with the locked source build available.

```sh
npm run build:release
node scripts/test-linux-release.mjs
node scripts/test-standalone-artifacts.mjs dist-release/opencomms
OPENCOMMS_TEST_STANDALONE=1 python3 scripts/test-terminal-linux.py
```

The Linux release archive is `dist-release/opencomms-linux-1.6.0-x86_64.tar.gz`. For a read-only inventory and checksum check on an already extracted archive, run `node scripts/test-linux-release.mjs --check-payload <extraction-root>`. The directory must contain just the top-level `opencomms/` payload. Execution, Unix permissions and service behavior need separate checks. The [Linux record](engineering/v1.6.0/LINUX_VERIFICATION.md) identifies the source snapshots tested, including separate Debian desktop exercises.

Copied standalone checks write `.verification/standalone-artifacts.json`. Inspect generated evidence for private data before sharing any excerpt. Keep credentials, local member and conversation IDs, console keys, project journals and private transcripts out of Git.

### Record a private inventory

After building from a clean Git revision, select only the files actually staged in `dist-release/`. Choose a new output name for each run. For example, to inspect a Windows coordinator and its two installers, run

```sh
node scripts/record-verification.mjs --out .verification/windows-1.6.0.json --artifact windows-cli --artifact windows-installer --artifact windows-desktop
```

The other selectors are `linux-cli`, `linux-tar`, `linux-desktop`, `npm-package` and `desktop-extension`. The latter Desktop selectors refer to `OpenComms Tauri Desktop GUI_1.6.0_amd64.deb` and `opencomms-desktop-1.6.0.mcpb` under `dist-release/`. Only copy reviewed local artifacts into that directory. Preparing local artifacts leaves the public release asset set unchanged. The [inventory script](../scripts/record-verification.mjs) hashes committed Git blob bytes for the listed release inputs, checks for local changes to those inputs and records the chosen artifacts separately. The local Git objects must be available and fit the 64 MiB batch limit. Use a local filesystem supporting hard links. Existing reports and `SHA256SUMS` are preserved. An observed PE certificate table does not establish trust. Record test results, build provenance and signature verification separately.

## Prepare a review

Record the commit, working tree changes, operating system, toolchain, commands, outcome and skipped or blocked checks. Reproduce a defect before fixing it where practical, add a regression case and have a second engineer inspect the change. Record unresolved findings and link the relevant [test evidence](engineering/v1.6.0/TEST_RESULTS.md). Operator task acceptance, branch push, merge and publication are separate decisions. Obtain the operator's independent review before pushing this candidate.

Keep the numeric version `1.6.0` aligned across the root and desktop package manifests and lockfiles, `src/version-constants.ts`, the Claude Desktop manifest, the Inno fallback, the Tauri configuration and the desktop Cargo package and lockfile. Use `v1.6.0` for the release tag and [the matching release notes](releases/v1.6.0.md). Update [the changelog](../CHANGELOG.md) and include upgrade steps, evidence and remaining limitations in the release notes. Retain the MIT notice.

- The [Linux workflow](../.github/workflows/linux-release.yml) and [Windows workflow](../.github/workflows/windows-release.yml) can verify a branch. Leave `retain_artifacts` unchecked for verification alone. The optional Linux `verify_desktop` job checks WebKit and a Debian package.
- The [reviewed release workflow](../.github/workflows/publish-release.yml) runs manually on `main`. It requires the exact tag, the independently reviewed 40-character main commit SHA, a matching remote head and nonempty release notes. An existing draft or release blocks it. Leave `publish` unchecked for verification.
- Only explicit publication approval permits a publishing run. It rebuilds the artifacts, checks the tag target, verifies the five draft downloads and publishes the GitHub release. The npm package and Linux desktop packages have separate distribution decisions.

Consult the [release workflow checks](engineering/v1.6.0/RELEASE_CI.md) and [open gates](engineering/v1.6.0/KNOWN_LIMITATIONS.md) before making a readiness claim. Repeat the necessary checks on the exact reviewed commit.
