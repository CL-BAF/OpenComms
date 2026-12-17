# v1.6.0 task ledger

All IDs refer to [baseline evidence](AUDIT.md). Sales, publication, automatic merging and changes to other editions are out of scope. Engineering review and operator acceptance are separate. Independent human review is pending. No release branch push before that review.

| Work | Priority | Owner | Initial state | Acceptance and dependencies |
|---|---|---|---|---|
| LINK-00 | P1 | Codex + user-owned Claude | Waiting for matching session | Unique exchange via OpenComms in the existing sessions, with project and host IDs verified. Preserve v1.5.0 fallback. |
| BASE-00 | P1 | Codex | Audited | Baseline commit, ignored coordinator, audit, dependency graph, test gates and workload recorded. Internal reviewers inspected host, runtime and UI code. |
| SAFE-01/02, OPS-01 release | P0 | Codex, packaging | Open | No recursive install cleanup, wrong executable update or automatic release. Verify sentinel survival, Linux preflight and release workflow. |
| SAFE-03, HOST-01 | P0 | Codex, integrations | Open | Preflight malformed, foreign and symlinked targets. Preserve custom config. Install pins from empty project and confirm isolated MCP/hook identity. |
| STORE-01/02 | P0 | Codex, core | Open | Await lock, validate owner, serialized recovery, save validation and protected corrupt state. Verify via racing writers, fault injection and migration tests. |
| MSG-01/02/03 | P1 | Codex, core + delivery | Open | After STORE, test cross-channel isolation, retention, stale/dead-letter handling, exact target, uncertain handover and archive authority. |
| TASK-01/02, RT-01, TRUST-01 | P0 | Codex, orchestration | Open | Bind dispatch, stop, cancel and restart under lock. Prove no peer marker can dispatch or review work. Fail closed on unsupported remote control. |
| HOST-02, CONN-01 | P1 | Codex, providers | Open | After identity gates, test managed Codex lifecycle on local protocol fixture, safe host permissions and staged verification. Separate real vendor checks. |
| PLAN-01 | P1 | Codex, scheduling | Open | After dispatch gates, opt in, DAG, priorities, capability/availability selection, capacity, restart, pause, blocked work, manual fallback and retained evidence. |
| FLOW-01 | P2 | Codex, workflows | Open | Stage templates use task dependencies, handoff and conflict-aware context, read-only Git metadata. |
| TUI-01 | P1 | Codex, terminal | Open | After shared operations, validate interactive views, commands, filters, resizing, accessibility and terminal restoration. |
| GUI-01/02 | P1 | Codex, browser + native | Open | Validate project and human intent, disable native listener, upgrade navigation, timeline, task board and workflows. Real browser screenshots and separate native evidence. |
| CLI-01, OPS-01 diagnostics | P1 | Codex, CLI | Open | Test actual bin entry, project selection, init/doctor and credential-safe local export. |
| PERF-01 | P2 | Codex | Baseline measured | Re-run same throughput, latency, concurrency, memory and startup workloads after integration. |
| DOC-01, RC-01 | P3/P1 | Codex + independent reviewers | Open | Validate version, documentation, package manifests, artifacts, source control diff and blockers. No publish. |

## Progress

* 2026-12-17. Baseline `8a6d8de`, local review branch. The root work directory contains one public checkout. Initial status was clean. Codex created the development channel via isolated stdio MCP. The exact Claude terminal remained unidentified. Read-only internal Codex audit work did not constitute vendor collaboration.
* Audit checks and benchmarks are in [test results](TEST_RESULTS.md) and [benchmarks](BENCHMARKS.md). Subsequent entries supersede initial states. Commit IDs are local review references.
* STORE-01/02 implemented in `3674696`. All persisted project documents share a lock with explicit ownership. Updates use durable temporary files, conflict checks, quarantine and explicit restoration. Tested crash recovery, first launch and stale readers under contention. Review in progress.
* MSG-01/02/03 in `833112b`. Channel-scoped delivery, provenance, lifecycle checks, bounded retention and uncertainty handling now cover the engine, native plugin and opt-in process transport. MCP and hooks require separate transport tests. Operator adjudication is pending UI integration.
* SAFE-01/02/03, HOST-01, TASK-01/02, RT-01 and TRUST-01 under integration on the review branch. The internal Codex workstreams cover packaging and native IO, provider installers, and orchestration respectively. The lead owns Claude integration, shared identity, MCP, control surfaces and final integration. No external reviewer has signed off.

* STORE-01, MSG-02 and HOST-01 received an internal second pass in `df56cef`. A review using negative fixtures exposed lost stop state, discarded pending deliveries, unbound replays, malformed encodings and overlapping writes. Regression results are in TEST_RESULTS.
* SAFE-01/02 and HOST-01 in `9521226` protect project integration files and native bindings. Bounded MCP input, request validation, sequential handling and write-completion receipts now distinguish failed/uncertain output from successful delivery. See CONNECTOR_VERIFICATION.
* SAFE-03 and TRUST-01 in `63f1ab4` cover release dispatch, installer ownership checks, a bounded native bridge and persisted window placement. Native packaging still needs its own gate.
* TASK-01/02 and RT-01 are under integration. Explicit scheduling, managed Codex transport, durable handoff and diagnostic records have passed focused fixtures. A separate internal reviewer is testing these paths. Codex lead owns shared browser/desktop/terminal operations and console authentication. The terminal, onboarding and workspace workstreams have distinct file ownership. No third-party host has been launched to run these tests.

* HOST-02 / SAFE-04 in `2682f51`. The independent installer reviewer reproduced 16 cases. Registration, hooks and MCP now honor native reservations before a pin joins any roster. Member-only Gemini MCP remains separate from Gemini hook identity. The same bounded JSON reader rejects duplicate keys, invalid byte sequences and ambiguous files. Per-file rollback preserves unrelated operator edits.
* RT-01/02, TASK-01/02, GIT-01 and GUI-01 in `8ad9381`. Managed owner claims, Codex App Server, workflow plans, scheduling and eligibility checks are integrated. The transport has one operation dispatcher and one validated set of channel operations. Historical and live channel IDs remain distinct. See [review findings](REVIEW_RUNTIME.md), [workspaces](WORKSPACE.md), [scheduling](SCHEDULING.md), [managed Codex](CODEX_APP_SERVER.md) and [diagnostics](DIAGNOSTICS.md).
* CLI-01, SAFE-05, TUI-01 and GUI-02 in `dc694ac`. Explicit target validation happens before writes. Confirmed operator commands and agent management use authenticated local requests. Init, doctor, diagnostic export, backup, guarded restore and the interactive terminal are available. See [installer review](REVIEW_INSTALLER.md), [onboarding](../../ONBOARDING.md) and [terminal guide](../../TUI.md).
* Active follow-up. The lead owns browser UI, packaged CLI tests and integration. Internal Codex contributors own stage reporting, scoped context and native verification in separate files. No external reviewer or operator has approved the work. Claude attachment remains blocked pending identification of the intended existing terminal.

* CTX-01 in `c8121f6` adds bounded history, conflict hints, indexed filters and handoffs. The independent [context review](REVIEW_CONTEXT.md) reproduced an interrupted assignment exposing notes to an uncommitted recipient. Access now requires a committed assignment and matching active membership. [Context behavior](CONTEXT.md) describes the operator and member paths.
* HOST-03 in `97834b6` reports observed configuration, reachability, authentication, model communication and capability evidence separately. Inspection of integration stages cannot create an owner token or write recovery copies. See [verification details](INTEGRATION_STAGES.md).
* GUI-03 in `0b9c65a` separates the authenticated console into modules and adds workflow, scheduling and Git views. Full workflow acceptance remains under test. DEP-01 in `1ec7410` fixes the copied plugin dependency and audits both development and production locks.
* Operator review follow-up. `af29c50` binds known native recipients on enqueue, records original senders and blocks replacement with unresolved mail. `cfb9555` previews managed approvals in the TUI, rejects hidden or changed requests and restores Ctrl+C during a partial paste. `7b56eb0` selects positional tasks according to option schemas and reports ambiguous writes with a receipt. The engineering review is internal. No external or operator signoff.

* Native verification in `72cc8e1`. Windows Tauri builder, transport, isolated WebView2 and teardown tested against a copied coordinator. The unsigned NSIS packaging pass predates final UI changes. See [native verification](NATIVE_VERIFICATION.md).
* GUI-04 in `384cdee`. Operators can inspect active and archived channels, navigate message history, retain drafts, target a particular member, review a broadcast, resolve a specific uncertain delivery and inspect provenance. [Channel review](REVIEW_CHANNELS.md) reports the independent cases.
* GUI-05 in `176b64c`. Channel reads bound by identity use compact UTF-8-safe role previews. A stale roster or session prevents guarded mutations. The overview and agent pages separate membership, managed identity, presence, model and permission evidence. A separate reviewer is comparing performance from the frozen v1.5.0 tree and a candidate snapshot. No user acceptance is implied.

## Member continuity, task controls and delivery review

- HOST-03 / CLI-03, internal Codex review. Commits `bba3599`, `32e580d` and `0142879` separate profile and native verification, protect same-millisecond joins, preserve member-only follow-ups on the same join and reject contradictory mutation receipts. See [verification notes](CONNECTOR_VERIFICATION.md).
- PERF-01 / PERF-02, Codex and internal CLI reviewer. `2867df8` defines alternating baseline runs. `518a6fa` defers command-specific imports and preserves the synchronous CLI. Local Windows measurements and limitations are in [benchmarks](BENCHMARKS.md) and [CLI startup](CLI_STARTUP.md). Final candidate remeasurement remains open.
- TASK-03 / GUI-05, Codex with independent internal review, P1. `c9b5ae3`, `6ba0379` and `6fe6394` bind assignment, review and permission decisions to the displayed revision, channel and endpoint. Task access rechecks the engine membership. A reused member name cannot confer the old endpoint's evidence or imply an acknowledgement. Framing limits apply before journal creation. The [review](REVIEW_BOARD.md) includes interruption, oversized responses, retired members and stale request content.
- GUI-06, Codex, P2. `7bcba91` integrates board filters, list and Kanban layouts, keyboard navigation of task dependencies, review outcomes, prior evidence, explicit handoff and planning. Prerequisites are the shared task controls and authenticated operator surface. Acceptance includes a >4 MB record, two review rounds, an explicit channel change and all 44 scenarios on both browser transports. The final native package still needs verification.
- HOST-04, internal OpenCode reviewer, P1. `0b93c3b` narrows idle, deleted and stale lifecycle handling to the original linked memberships and checks the attempt before recording the result. [Linked OpenCode review](REVIEW_OPENCODE.md) records the SDK and in-memory transport evidence. No OpenCode development agent participated.
- RT-03, Codex, P1, in progress. Preserve the result of a managed delivery after temporary journal errors. A slow prompt must not monopolize scheduling or block a separate idle worker. Never deliver to an unpinned OpenCode model. Verify crash recovery, replacement and shutdown independently of linked delivery.
- POL-01 remains pending. No exact public-checkout Claude session was visible in the host metadata at the last recheck. A request for the operator's session confirmation is outstanding. No external engineering signoff, operator acceptance or push.

## Cross-controller delivery, onboarding and verification

| Work | Priority | Author and review | Change and acceptance |
| --- | --- | --- | --- |
| CLI-04 | P1 | Internal CLI engineer, Codex integration | `b35f4da` checks destination and revision, record scope, operation aliases and read-only filters. [CLI examples and limits](CLI_CONTEXT.md) include retry requirements. |
| HOST-05 | P1 | Internal host engineer, Codex integration | `01b4928` and `e964611` stage one project server for seven manual profile hosts and warn on policy or missing bundles. [Setup](../../guides/providers.md) requires separate client trust and a real reply. |
| PERF-03 | P2 | Internal runtime engineer, Codex integration | `e21122b` selects terminal history once per send, keeps broadcasts atomic and reduces validation passes. [Controlled measurements](CORE_PERFORMANCE.md) retain the v1.5.0 comparison. |
| TASK-04 | P1 | Codex, independent internal host reviewer | `000ff6a` accepts an unguarded retry for an already committed guarded operation. Contradictory targets are refused. Original destinations remain queryable after handoff. |
| RT-03 | P1 | Codex, independent internal host reviewer | `2ea3412` preserves exact acceptance receipts, delays known retries across restarts and limits each coordinator to four simultaneous observations. The real poll loop schedules and delivers to a sibling while a host prompt is outstanding. [Managed review](MANAGED_REVIEW.md) records five additional regressions and their resolution. |
| RT-04 | P1 | Codex, open | Provide an operator recovery path when a handoff is staged and the original queue still contains its undelivered envelope. Until a definitive record exists, no worker should receive that envelope. |
| PERF-04 | P2 | Codex, open | Measure managed idle polling with realistic retained history. Avoid work on unchanged documents without weakening the final status and submission checks. |

Internal review does not establish interoperability with the user's interactive Claude session. POL-01 and final operator review remain outstanding.

## Operator surfaces and diagnostics

- GUI-07, Codex, P1. `d0f2f22` enforces one inspected, unredacted permission request per allow action. A stale agent or permission revision prevents an answer. Browser receipts are verified separately from the native bridge's own request identifiers. The native host retains its own permission policy.
- GUI-08, Codex, P2. `323866d` connects the task board to project records, scoped search, possible conflicts, evidence, append-only revisions and compact handoffs. References stay inert. Browser evidence covers matching decisions and a selected completed task with retained independent review.
- OBS-02, internal runtime engineer, Codex integration, P2. `22fbbd2` includes bounded summary windows, queue ages, stable project-scoped references and observed transport timing. See [diagnostics and measurements](DIAGNOSTICS.md). A saved runtime state cannot establish current reachability.
- DEV-02, Codex. Initial local AST rebuild with [Graphify](https://pypi.org/project/graphifyy/) 0.9.130 detected 394 files, 4,217 nodes and 12,139 edges in 216 communities. Eleven files yielded no code symbols. No project state, test output or host bindings appeared in source references. The local graph is generated and ignored. Use source and tests to verify behaviour.

## Operator checks and handoff recovery

- OBS-03, Codex, P1. `e373597` bounds the operator event journal, handles expired cursors and preserves peer provenance. `ff3cae5` exposes the event pages, filters, local queue timings, owner audit and redacted export in both console transports. Unknown timings stay unknown. The diagnostics copy action retained its existing accessible name in `ddba44c`.
- RT-03, internal runtime review and Codex integration, P1. `bbb27f6` checks native and MCP frame boundaries. See [frame tests](FRAME_REVIEW.md).
- TUI-03, internal surfaces review and Codex integration, P1. `8c9f48f` validates and reassembles complete task details, respects action revisions, preserves settings across concurrent edits and handles Escape and paused activity. `baec1de` records the [interactive Windows exercise](TERMINAL_SMOKE.md).
- GUI-09, Codex, P1. `ddba44c` retains new or unconfirmed drafts, including an edit that returns to the previous text. Only a matching confirmed receipt can clear the submitted draft after navigation.
- INT-04, Codex, P1. `287fbda` rechecks the specific lifecycle operation under the project writer lease. An update can no longer reinstall a just-removed integration through the operator surfaces. `d3288c8` separates six project installers, three managed runtimes and seven manual profiles. Manual member commands are inert until the operator runs them. Tests use a disposable project and retain another setting and the member pin through removal.
- PERF-04, internal runtime engineer and Codex integration, P2. `a99efc8` groups idle delivery observations and bypasses writes only for unchanged, recent, quiet endpoints. See [Windows measurements](MANAGED_IDLE.md) for renewal and concurrency trade-offs.
- RT-04, Codex and internal hosts engineer, P1. `58881eb` retains recovery history on mail after explicit replay decisions and after error log rotation. Interrupted reassignment recovery must never infer an untouched assignment just from a zero attempt count.
- NATIVE-04, internal surfaces engineer and Codex integration, P2. `d0bbae2` restores a usable window and releases cancelled picker requests. See [native tests](NATIVE_UX.md). Matched release assets remain a separate gate.
