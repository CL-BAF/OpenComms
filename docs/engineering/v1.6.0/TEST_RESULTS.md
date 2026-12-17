# Verification results

## 8a6d8de baseline, Windows x64

Node 22.14.0, npm 10.9.2, Git 2.56.1. The host executable search path was constrained during local tests to keep vendor CLIs out of provider detection. Local v1.5.0 distribution and logs are held in ignored test output.

| Check | Result | Evidence |
|---|---|---|
| npm ci --prefer-offline --fetch-retries=0 --no-fund | Passed with warning | 35 packages. ini 7.0.0 engine warning. |
| npm run build | Passed | tsc and self-contained esbuild adapters |
| npm run typecheck | Passed | strict tsconfig |
| npm run format:check | Failed | 124 files on a CRLF checkout. Rechecking with end-of-line auto passed. |
| npm run test:unit | Passed with one skip | 439 tests, 438 passed, 0 failed, 1 missing packaged Windows sidecar, 19.260 s |
| npm run test:contract | Passed | 2/2 host-neutrality tests |
| npm run audit | Blocked | npm security endpoint request failed in restricted network, exit 1. No vulnerability count available. |
| node scripts/test-browser-workflows.mjs | Passed with probe warning | Real Chrome with real local state, 23 checks per surface, browser and emulated native contract. No uncaught page errors. OpenCode executable version detection logged EEXIST trying to initialise user config. No development agent or authenticated model launched. |
| test:live and test:all | Not run | Full test depends on an authorised OpenCode server, credentials, disposable OPENCOMMS_LIVE_PROJECT and a model for idle exchange. The combined script includes the live suite. |
| test:vendor | Not run | Needs explicit OPENCOMMS_VENDOR_LIVE opt-in, host, disposable project and authenticated runtime. No such opt-in. |
| Graphify | Unavailable | No checked-in graph, CLI or Python module. Source inspection and search used instead. |

Historical release CI, live model interoperability, browser automation, native IPC fixtures and installed desktop execution are separate gates. A skipped check is never a pass.

## Stabilisation, first review pass

* STORE-01/02. Concurrent first launch and recovery on Windows exposed two transient lock errors. File descriptor and path device numbers can differ. Deletion can also be pending when a new writer arrives. Fixed both and repeated 40 rounds of 46 checks successfully, including six concurrent writers, eight first-launch owners and an interrupted child process. Logs are local under `test/output/store-stress-*.log`.
* MSG-01/02/03. 128/128 targeted tests passed in `delivery3.log`. The previous run caught an unclassified SDK error, corrected before retesting.
* HOST-01. 91/91 hook, identity and MCP checks passed in `hooks2.log` after updating the migration expectation. A new native session cannot claim an old inbox without explicit confirmation. Includes subprocess hook fixtures and output failure. No live Claude round trip.
* Internal workstream results pending combined rerun include 14 packaging checks, 101 integrations checks, 101 runtime checks, four native contracts and 20 Rust bridge tests. The offline Rust harness uses locally cached dependencies with a compatible syn version. It does not build the complete Tauri application.

## Integration checks and review findings

* `peer-review-core` initially failed nine of ten negative cases. Fixed emergency state migration, invalid byte sequences, stale or cloned saves, pending pruning, cross-rejoin retries, ambiguous pins, in-flight recovery and pipe closure. Expanded set passed 12/12. The delivery follow-up passed 4/4.
* `mcp1` passed 115/123. Seven subprocess checks inspected delivery before stdout completion, and another expected old diagnostic text. The tests now synchronize with a follow-up ping. Recovery parsing was corrected. `mcp2.log` passed 130/130.
* `install1.log` passed 123/123 focused checks before final release workflow edits. Git Bash exercised installer ownership and concurrent edits on Windows. Full Linux installation remains a separate check.
* `cargo fmt --manifest-path desktop/src-tauri/Cargo.toml -- --check` passed. The cached bridge harness ran 20 Rust tests on the real transport modules with a Node fixture. Its local compatible dependency differed from the locked version. The normal desktop build remains blocked by unavailable dependencies.
* `runtime1` passed 113/115. Adjusted reconnect backoff and preservation of safe ENOENT diagnostics. `runtime2.log` passed 115/115. Scheduler workstream reported 127/127 including 15 groups for workflows and scheduling. Diagnostic workstream reported 42/42. Terminal workstream reported 22/22. Integrated reruns and user review remain pending.

## Integrated operator and runtime checks

* `review-identity-red.log` failed 16/16 as reproduced. New cases passed after binding fixes. `identity2.log` passed 159/160 while parallel edits also temporarily broke typechecking. Restored the documented trimming of environment member IDs. `idcli3.log` then passed 239/240 with one packaged-sidecar skip and a clean build.
* `gui1.log` exposed an incomplete dispatcher fixture, a linked CLI member incorrectly used for a managed assignment, and stale pause expectations. A mocked handler was lost on project refresh, so the pending test was interrupted and its mock scope corrected. `gui2.log` left one missing operator confirmation. `gui3.log` passed 76/77 with the sidecar skip. Browser runs additionally exposed a revoked-queue expectation and a race between a new file watcher and pagination. Both surfaces passed the original workflow suite in Chrome after corrections (`browser-gui4.log`, 23 checks each, real HTTP and simulated native IPC).
* `backend1.log` passed 174/174 after independent runtime review. The final groups include 29 independent cases and seven more ownership fixtures. This includes managed protocol fixtures, Git operations in disposable local repositories, and no live provider.
* `clicontrol1.log` passed 94/95 with the packaged-sidecar skip. Compiled CLI children used an ephemeral authenticated console and an unrelated loopback listener. Checks include project mismatch, broadcast pagination with timestamp ties, reply correlation, idempotent plans, workflows and scheduler lifecycle. The independent reviewer ran 13 authorization tests six times successfully.
* The first internal Windows x64 standalone executable reported version 1.6.0 and schema 2. The copied-executable check passed all five adapter installations, Node MCP and hook startup, and authenticated GUI channel creation (`standalone-suite.log`). Authenticode reported NotSigned. The [Node 22.14 SEA instructions](https://nodejs.org/download/release/v22.14.0/docs/api/single-executable-applications.html) document the postject signature warning when embedding into a copy of a signed Node executable. This preliminary output is local and requires rebuilding after the UI changes.
