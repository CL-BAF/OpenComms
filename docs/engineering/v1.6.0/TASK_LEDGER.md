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
