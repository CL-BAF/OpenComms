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
