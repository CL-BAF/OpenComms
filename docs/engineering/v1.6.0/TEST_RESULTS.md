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

## December 17 integration checks

* Network access became available. The original production tree returned 6 audit findings, including 3 inherited critical findings. The affected dependency paths went through [cross-spawn](https://github.com/advisories/GHSA-ghv9-86vm-4v8m), [Zod](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5), [Effect](https://github.com/advisories/GHSA-chp3-j5qr-2vfr) and [toml](https://github.com/advisories/GHSA-4qx8-w7c3-pj3p). The release lock selects cross-spawn 7.1.2, Zod 4.6.7, Effect 4.2.1 and toml 5.0.1. A fresh npm ci added 23 packages, audited 24 and reported zero advisories. npm audit including development dependencies also reported zero. This is a registry result for that lock and date.
* The earlier OpenCode bundle still depended on the host resolving the plugin package. A genuine standalone import now exercises the installed bytes. The packed tarball, CLI and copied SEA passed all five install checks, MCP initialization, local hook fixtures and authenticated GUI writes. The development SDK supplies types and the test client. Only the plugin tool helper and Zod are bundled for the OpenCode plugin. The host remains responsible for its own dependencies.
* `sdk-deps.log` passed 140/141. The copied source installer test missed its new JSON helper. Added the missing file to the fixture. `cli-reviewed1.log` passed 74/75 with an unscheduled browser timer cleanup error. Cleared only active timers. `cli-reviewed2.log` passed 224/228. A budget fixture incorrectly registered a reserved operator identity and the managed fixture attempted to redirect previously queued mail. Added separate assertions for pending mail after a native replacement. `cli-reviewed3.log` passed 273/274 and exposed an unacknowledged prior handover. The budget tests now verify that increasing a budget cannot skip an outstanding delivery and that acknowledging it enables the rest of the queue. `cli-reviewed4.log` passed 274/274. `focused-shell1.log` passed 109/109 including an extra approval preview and change check.
* `browser-sdk-ui.log` passed the 23 original workflows on each transport. The native contract here is simulated IPC over the real project backend. The separate Windows build produced an unsigned NSIS file for static inspection only. Production signing, installation, an interactive host exchange and operator review remain open.

## Desktop, channels and member identity

* `root-hidden2` through `root-hidden4` exercised the real Windows Tauri event loop after a profile teardown failure on the first run. The three reruns passed. See [native test details](NATIVE_VERIFICATION.md) for version scope, Windows-only evidence and installer limitations.
* `review-channels-local` recorded 102 passed with one missing packaged sidecar. `agents-revisions` initially failed compilation on an optional engine channel map. `agents-revisions2` passed 109/109 with the null-aware guard. `agents-revisions3` passed 131/132, missing a label on a technical disclosure. Restored the label. `agents-revisions4` passed 132/132 with stale approval, agent, channel and Unicode cases. Scoped responses shrank from over 6 MB to about 409 KB for the 32-member multilingual review fixture.
* Chrome `browser-agents1` exposed a queue count hiding unknown presence. Both indicators now remain visible. `browser-agents2` exposed a hard-coded total on the second run against the same project. The assertion now reads the actual independent journal and requires at least one verified task. `browser-agents3` passed 34 checks on each of browser HTTP and simulated native IPC. Inspected the timeline, agent and overview screenshots and adjusted identity wrapping and the mobile task meter. Screenshots and logs remain local. No vendor provider ran in the fixture.

## Task controls, scope and lifecycle

- `review-board-batch` passed 130/132. Two existing restored-handoff cases lost access when identity callbacks lacked a digest. The API now compares the current endpoint in its own channel snapshot. `review-board-scope` passed 133/133, and `review-board-history` passed 135/135 with the original tests unchanged. A retained task after envelope pruning still rejects a replacement membership.
- `review-scheduling-guard` passed 21/21. `review-guard-merged` passed 172/173. A new fixture expected the envelope limit where stricter input limits already applied. Retained the earlier rejection and checked a legacy record separately. `review-guard-merged2` passed 182/182, including task, CLI, scheduling, review, linked OpenCode and context contracts.
- `browser-board-paging` passed 34 checks on each surface. `browser-board-stages` passed 40 each. Screenshot review found ambiguous labels for a withdrawn assignment and stages awaiting dependencies, a wrapped identifier and a clipped fifth lane. Rechecked after adjustments. `browser-board-handoff` and `browser-board-complete` passed 44 checks each on the browser and native-contract surfaces, with no uncaught errors. The fixture uses Chrome at widths of 1,400 and 382 CSS pixels, real disposable project storage and an in-process native command dispatcher. It reconstructs over four million UTF-8 bytes, inspects the last of 128 proof entries and verifies a single replacement envelope after handoff.
- The browser fixture's operator actions and host agents are isolated test data. They neither accept this project's work nor demonstrate a live model, packaged WebView or installer. See [task review](REVIEW_BOARD.md), [linked delivery](REVIEW_OPENCODE.md) and [startup](CLI_STARTUP.md) for the independent internal checks.

## Delivery, profile and task retry integration

- The first managed recovery test run failed 8 of 25 cases. Focused fixes passed 74 of 74. The wider run then passed 146 of 147 and exposed the HTTP retry of a native guarded assignment. The revised operation fingerprint and independent target checks passed 196 of 196. The real coordinator timer also passed in a 26-test managed run.
- The independent [managed delivery review](MANAGED_REVIEW.md) reproduced five races and retry defects. A combined run after the first fixes passed 113 of 114 with an unresolved handoff still reaching the old agent. The journal check prevented that submission. The next compile identified a missing default in a receipt test adapter. After correction the expanded delivery, persistence, task, CLI and UI cohort passed 228 of 228. The independent rerun passed 189 of 189. Counts overlap.
- [Core performance](CORE_PERFORMANCE.md) used a separate pre-epoch build. All eight failed fixture assumptions reproduced without the optimization. Corrected fixtures test the temporary write separately from the lock and use an actual managed worktree and operator delivery. The focused cohort passed 203 of 203.
- CLI context and targeting passed 109 of 109, including 13 focused cases. Profile verification passed 233 of 233 across 19 suites. Tests included an extracted package, local tarball install, unsigned executable, all seven profile exports and a local MCP round trip. None of these substitutes for a vendor client or account.
- Operational browser tests with a fixture permission transport passed 46 checks on each transport. The next shared build encountered an in-progress diagnostics edit. A separate build from `2ea3412` plus the GUI changes passed 47 checks per transport, including a contradictory mutation receipt. The native contract here uses browser-controlled IPC and the real TypeScript backend. Rust/WebView2 evidence is tracked separately.

- After the shared presentation filter, 48 focused tests passed and browser verification repeated 47 of 47 per surface. The context revision and handoff extension passed 51 checks per surface. The first mobile context capture exposed a full-screen search form. Collapsing the filters left the first record visible. Both transports passed again. Fixtures use synthetic requests and never grant access to a real tool.
- Diagnostics passed 25 direct tests, 112 wider tests and 2 contracts. A chronology error in a fixture was corrected and contradictory timestamps are now tested explicitly. Median export time increased from 1.711 to 2.228 ms at 320 messages and from 5.349 to 5.693 ms at 2,000. See [diagnostic methodology](DIAGNOSTICS.md).

## Local verification of operator workflows

- The bounded project event changes passed 133 tests after correcting two TypeScript errors. Frame handling passed 127 checks, four CLI startup checks, 23 locked Rust tests and eight parity tests including the packaged Windows sidecar.
- The isolated terminal build passed 27 of 27. The Windows PTY exercise passed two subsequent runs with explicit native exit propagation after two unexplained outer-shell statuses. [Terminal stream results](TUI_VERIFICATION.md) and [Windows PTY evidence](TERMINAL_SMOKE.md) describe the distinction.
- The real HTTP GUI and simulated native transport passed 56 of 56 checks each. Inspection at 375 × 800 revealed that the first matching error fell below the initial viewport. The replacement scrollable metrics strip, its preserved position and the location of the first result passed both transports.
- The initial lifecycle test run passed 159, failed three and skipped one. The isolated archive lacked the Rust allowlist and `install.mjs`, lacked a packaged sidecar, and the new export button used a different accessible name. Including the source files, staging the existing executable and restoring “Copy diagnostics” fixed those checks. A broader rerun passed 177 of 178 and exposed a test HTTP response without the required operation ID. Supplying real receipt fields and adding absent, mismatched and edited-back draft cases produced **181 passes, no skips**. Production handling still rejects uncorrelated receipts.
- The final integration setup check passed 60 of 60 on each browser transport with zero uncaught errors. It exercises cancellation, Codex project installation, explicit registration by a local fixture, refusal of stale removal, configuration validation, removal retaining unrelated settings and pins, manual profiles, managed setup and narrow layouts. No provider was contacted. The first mobile screenshot clipped the selected profile after rerender. A new assertion checks the selected row fits the viewport.
- The managed idle rerun passed 149 of 149. The [paired benchmark](MANAGED_IDLE.md) excludes an earlier run overlapping another build. The durable recovery flag passed 65 focused tests including an actual backup, restore, explicit retry, error rotation and invalid flag rejection.
- Windows desktop changes passed 28 default Rust checks with one opt-in test ignored. The restricted hidden run timed out. A separate desktop-capable hidden run with the earlier matched executable passed one of one in 2.20 s. This is genuine WebView2 evidence on a development build. Installer and Linux verification are separate gates.

## Handoffs, workspace inspection and build assets

The counts below describe separate, overlapping Windows runs. They must not be added together.

- [Handoff checks](TASK_RECOVERY.md) passed 274/274 initially. Eight of thirteen new tests then reproduced an interrupted assignment becoming authoritative during another write. Holding both routes through recovery and separating the read projection from durable state passed 291/291. CLI routing passed 164/164, then 228/228 with the copied executable and confirmation guard. Terminal and parity checks passed 77/77. HTTP and simulated desktop browser tests passed 64/64 each.
- Installation and doctor changes passed 103/103 including Git Bash checks. The linked-shell fixture passed 50/50 and smoke checks on the Node build, copied standalone and installed tarball. None authenticated to a vendor. Scheduling and manual file claim tests passed 270/270. The [concurrency benchmark](TASK_BENCHMARKS.md) completed 36/36 workloads including 24 restart cases.
- The project-change and keyboard tests passed 65/65 on each browser transport. A separate hidden Windows WebView2 with a matched sidecar switched to a second fixture project, refused stale writes and reopened the current project. See [Windows native evidence](NATIVE_VERIFICATION.md).
- Seventeen of 21 new receipt tests failed before correction. The post-fix run passed 277/277 and an independent subset passed 250/250. The atomic writer changes passed 174/174 plus 117/117 in integration. Three new checks had failed before those changes.
- The [workspace checks](WORKSPACE.md) passed 142/142. The first browser script run failed to resolve Git in its restricted environment. Preserving the executable search path under the correctly cased key fixed this and the two browser transports passed. A further run checked keyboard and evidence recovery and repeated the main console suite at 65/65 per surface.
- Packaging passed 9/9 in isolation. The first integration run passed 11/13 because the copied source lacked the tracked icon under `assets/`. Including that directory produced 13/13 on the same build. The Windows SDK gate passed in strict mode, the standalone version, linked CLI, five adapter installs, plugin import and loopback GUI passed. `c87c320` resolves the earlier inherited Node signature warning on SDK builds. The resulting binary is unsigned.

## Lifecycle, connector and control surface regression runs

These Windows x64 results cover overlapping test selections from different local commits. Counts cannot be added to obtain a total. Each red run was retained for comparison. Independent checks refer to a separate internal engineer unless a provider is named with live evidence.

| Change | Before and after | Additional evidence |
|---|---|---|
| `df76af3` message endpoints and drafts | 12 failures in 41. A later 194/195 run showed the form correctly refused an unconfirmed action. Corrected the fixture to enter its confirmation. 251/251 passed. | Another 113 passed. Chrome completed 66 checks each over authenticated loopback and the JavaScript native contract. |
| `c591177` managed Codex lifecycle | 176/176 passed. | 209 passed in integration. No authenticated turn was submitted. |
| `5c849e8` CLI context | Four of five focused regressions failed originally. 179/179 passed after repair. | Combined release and scheduling checks passed 404/404. The [CLI check](CLI_CONTEXT.md) used an isolated console. |
| `d81a15e` release guards | 13/13 release checks. | Original 56 workflow steps and 10 Bash and 27 PowerShell scripts parsed. Hosted execution remains separate. |
| `e7ee647` handoffs and reviewers | 19/36 failed before repair. After repair 256/256 passed. | 506/506 integration, including FIFO selection and prior contributor exclusions. |
| `da417b5`, `c8c36d4` inactive channels | Seven initial failures, then 631/631. Four emergency and status regressions, then 78/78. | Retained history remained available without active mutations. |
| `6586429` Git paths | Five failures, then 19 focused checks passed. | 51 broader checks, browser workflow and 18 POSIX tests. |
| `ac40e9c`, `e7e6a19` desktop and startup | Windows Rust 34/34, transport 28/28 and 21 focused checks. The later run passed 46 focused checks, 34 Rust and 28 transport tests. | Chrome 66 checks per surface plus keyboard, Git and startup scenarios. Hidden Windows WebView2 with the matching coordinator passed in 2.56 seconds. |
| `69fcd20` OpenCode discovery | 212, 316 and 325 checks passed in successive runs. | V1 fixtures and opt-in protections only. Preview never establishes a pull receipt. |
| `795bb3e` Inno and `b060c51` provider guides | 15/15 installer checks and embedded byte comparison. 66/66 connector checks and 53 guide links checked. | No host installation or provider launch. |
| `ce23b19` terminal | Ten original failures. 46 and 81 checks passed in focused and broader runs. | Windows and Linux pseudoterminal checks included 510 retained entries. |
| `0aea377` outstanding handovers | Ten original failures, then 240 checks passed. Two last-disconnect regressions failed before the follow-up. 243 then passed. | Independent fixtures checked rejoining and stale purge refusal. |
| `fefefee` archived pages | 8/36 failed before repair. 266/266 passed after repair. | Independent plugin and MCP probes read 13 same-time rows in four pages with no repeated IDs. The changed identity could not continue a page. See [archive verification](CLI_CONTEXT.md). |

Live vendor checks are still gated. A connected UI, a passing local fixture, an assigned task and a verified vendor exchange represent different evidence.

## Controller, interface and project scope checks

| Change | Evidence | What the run establishes |
| --- | --- | --- |
| `2b9fb83`, `a37f1c0` | [Linux installation and desktop tests](LINUX_VERIFICATION.md). The installed view matched the packaged view. | Real WebKitGTK, native sidecar, Debian install, reinstall and purge inside a disposable Linux guest. |
| `d3319ef` | Six focused orphan cases, 62 broader operator checks. One project-scope regression in 106 before repair. 316 checks then passed. | A shell in another project cannot change the selected console through an omitted project flag. Unresolved messages remain inspectable after the channel is gone. |
| `18eab50` | Six initial failures in 43. Broader checks passed 301 then 318 cases. | Includes 350 multilingual archive summaries. The independent compiled CLI and stdio checks also covered changed endpoints and missing cursors. |
| `f424968` | Isolated controller suite 188/188. Independent run 110/110, including 36 scratch checks. Two additional blocked fallback cases reproduced redundant passes, then passed without polling writes or duplicate dispatch. | Local runtime fixtures. Scheduling never infers an idle host from the saved status. |
| `edb9e4c`, `1ccbdb7` | Broader integration 355/355. A status regression failed one of 16 terminal cases before correction, then 204/204 checks passed. Chrome passed 68 workflow checks per transport, startup, keyboard, layout and Git checks. | The second Chrome path simulates native transport. Desktop and 360 px captures were inspected. One first attempt selected both workflows in the shared fixture. Scoping assertions to the created workflow preserved the independent checks on both transports. |
| `ece485a` | Compared 57 HTTP command and route pairs, 59 bridge commands, 31 MCP tool names and 63 links and anchors. | A matching interface inventory does not demonstrate external provider communication. |
| `22a025d` | Eight failures in 19 plugin tests against the prior revision. 243/243 checks passed with the changes. | The archive rollover fixture initially carried messages belonging to the original archive into the second archive. Both versions were rerun with a valid, empty second archive before counting the failures. See [review](REVIEW_OPENCODE.md). |

Each count is a separate run. Overlapping suites are not added together.

## Recovery and operator integration

| Scope | Results | Interpretation |
| --- | --- | --- |
| Session identity and binding | Four original archive selection regressions, then 148/148 independent checks. Five initial binding failures plus two later adoption paths. The expanded binding suite passed 257/257. | A disposable v1.5.0 upgrade preserved existing queues, bindings and original bytes. Four simultaneous approvals produced one change and one backup. |
| Dormant legacy queue | Three new failures before `6b4306f`. Corrected isolated run passed 96/96. | Bound and unbound v2 state retained authority through archive and list. A failed marker write prevented the destructive transition. |
| Archive deletion | 461/462. The old HTTP fixture requested destructive deletion by a name now shared by two lifetimes. Updated it to prove refusal and require exact deletion followed by replay refusal. 462/462 after `fc64be1`. | Both parent readability and independent archive deletion are still asserted. |
| Retry and recovery | Six of 39 initial cases failed at `abcd7f7`. The integrated suite passed 482/483. The restored-mail test assumed a retry could queue during the restoration stop. | The fixture now asserts refusal during the stop, then resumes explicitly and repeats all marker, error rotation and retry checks. The second-client Chrome probe left zero queued copies after a stop. |
| TUI context | 504/505. A numeric query term also matched a generated context ID. Explicit overlapping fields and a second unique query passed 35/35 successive runs. | A fresh isolated run at `3a96936` passed 505/505 in 39.14 s including task evaluation and the updated restore fixture. Bridge parity here used an earlier staged Windows sidecar. |
| Evaluation | 21 initial durable report tests plus 20 scratch probes and 24 plugin checks. Five later comparison failures including a task accepted without handover. Final isolated integration 116/116. | A real disposable project and CLI exercised both handoffs and offline evidence digest checks. These results give no model performance estimate. |
| Browser and native contracts | After a pending-input race, a delayed-read fixture race and a picker focus regression were addressed, the complete browser suite passed. Both HTTP and simulated native workflow routes passed 71 checks apiece, plus startup, keyboard, layout and Git checks. Shared native release selectors passed separately in Chrome. | Mobile and desktop recovery screenshots inspected. An independent set of 11 Chrome scenarios tested cursor expiry, active and abandoned owners, wrong receipts, lost responses, project switching and emergency-stop review. No installed Windows WebView2 or vendor inference is claimed. |

The Graphify AST refresh at `3a96936` found 5,007 nodes, 14,907 edges and 240 communities. Eleven files had no recognised symbols. The graph and private fixture data are local only.

## Assignment and packaging integration through 58b4296

All counts describe separate, sometimes overlapping runs. Test data used temporary projects and simulated native host identities. No subscriptions or user conversations were involved.

| Check | Observed result | Scope |
| --- | --- | --- |
| Passive doctor | 44/44 | Port inputs, sync and async parity, project diagnostics and checks deferred by a synchronous caller. |
| Scheduler frame size | 4 focused and 103 integrated passes | The 2,000-task, 32-worker response fell from 4,397,180 to 3,095,209 bytes. The 64-parent, 1,936-child fixture fell from 4,203,812 to 782,929. Full choices remain available by indexed order or the shared worker list. |
| Initial dispatch | 34 focused passes, then 427/432, then 438/438 after fixes | Addressed receipt compatibility and changed scheduler explanations. Seven CLI, TUI and native bridge transport cases passed. Full isolated Windows unit run passed 1,390/1,390 with an earlier 59-command Windows sidecar. Two extra receipt capacity cases were included in a later 190/190 run. See [task recovery](TASK_RECOVERY.md). |
| Restore | Nine new cases exposed lost checkpoint data. Corrected integrated run passed 193/193. | Both publication boundaries during restore, including a stopped or paused scheduler, and handoff checkpoints. |
| Masked task editing | Chrome passed 73 workflow checks on each of HTTP and JS desktop transport emulation with zero uncaught exceptions. The direct integration run passed 45/45. | Real coordinator and journals, masked sibling replacement, reorder and stale writes, multiline CRLF, blocker through failure and proof history. The first test compile needed explicit handling of optional history. Chrome emulation uses the real backend and cannot certify a Tauri installation. |
| Session scoping | 139/139 with task and diagnostic integration | Included conflicting inherited shell markers, registration before a write and fresh challenges. An earlier browser regression checked the original host-session recovery text. Restored the guidance and reran the full browser suite successfully. |
| Combined targeted run | 125/125 on Windows, no skips | Core, task submission, dispatch, doctor, diagnostics, release and current-shell tests. Both clean npm consumer checks passed. A separate Debian run passed 38, skipped one requiring a signed Windows Node binary and failed zero. Scheduler smoke passed all three modes on Linux and Windows. |
| Release input checks | YAML loaded 64 workflow steps. Parsed 14 Bash programs including the installer script and 29 PowerShell programs. | Local parsing and release fixtures only. See [release checks](RELEASE_CI.md), [Debian](LINUX_VERIFICATION.md) and [Inno Setup](INNO.md). |

Graphify refreshed the local AST graph at `c234d10` with 5,181 nodes, 15,625 edges and 238 communities. Fourteen files had no recognised symbols. No graph service or remote labeling was used.
