# Scheduling and managed runtime review

An internal Codex reviewer inspected the integration working tree on `release/v1.6.0` on 2026-12-17. The review began at `63f1ab4` with local changes. The review covered the coordinator API, managed delivery loop, durable agent records, ACP stdio, OpenCode HTTP transport and managed Codex App Server. Implementation and regression tests had different owners. Existing user sessions, vendor software and credentials were left untouched. Claude review, authenticated interoperability and final operator acceptance remain separate gates.

## Findings and acceptance criteria

The reviewer reproduced 20 failing regression cases during integration, grouped below. The runtime owner received RR-01 through RR-09 and RR-12. The coordinator owner received RR-10 and RR-11. Paths below are relative to `src/orchestrator/`.

| ID | Priority | Cases | Observed behaviour | Required outcome |
|---|---|---:|---|---|
| RR-01 | P1 | 3 | `api.ts` delivered a permission response after asynchronous handle lookup raced an engine stop, recovery flag or member replacement. | Recheck both stores and the current binding immediately before forwarding the decision. |
| RR-02 | P1 | 1 | `runtimes/acp.ts` let an answer for a previous prompt satisfy a new prompt with the same native RPC number. | Allocate a unique one-time approval handle per request and invalidate stale handles. |
| RR-03 | P1 | 2 | `runtimes/opencode.ts` accepted a conflicting response directory and an HTTP 200 body signalling failure. | Verify the returned session scope and require an acknowledgement appropriate to each operation. |
| RR-04 | P1 | 1 | `managed-delivery.ts` marked a fresh ACP worker stale when another controller had no local connection. | Check active ownership. A passive poll must leave the owner's status and heartbeat alone. |
| RR-05 | P1 | 2 | `runtimes/codex.ts` recorded authentication and model evidence from a completion received before a conflicting turn acknowledgement. A second case exposed a pending permission for the unacknowledged turn. | Correlate thread and turn before exposing approvals, recording evidence or reporting completion. Keep conflicting delivery uncertain. |
| RR-06 | P1 | 1 | Codex health remained verified after the managed member changed even though delivery was refused. | Invalidate reachability and downstream evidence for the old binding. |
| RR-07 | P1 | 2 | `runtimes/codex-approvals.ts` offered approval for a hard-linked patch target and accepted an answer after a link appeared. | Decline shared targets. Recheck the reviewed file at decision time. |
| RR-08 | P1 | 4 | `api.ts` reassignment bypassed role, model, capability and workflow reviewer independence checks applied by scheduling. | Enforce the same hard requirements during reassignment. Preserve the original owner and queued work on refusal. |
| RR-09 | P1 | 1 | Explicit agent replacement cleared managed channel references but left the old engine membership receiving mail and blocking the replacement. | Retire the actual route safely and require an explicit join for the new member. |
| RR-10 | P2 | 1 | `state.ts` restored a stopped agent with an interrupted restart marker that kept blocking further recovery. | Clear the interrupted operation on explicit backup restore. Keep the native identity and coordination stop. |
| RR-11 | P1 | 1 | Durable record validation accepted malformed model, role, native identity, generation and timestamp fields. | Reject malformed present fields before backfilling optional legacy data. |
| RR-12 | P2 | 1 | The OpenCode adapter used the selected model at creation and then substituted the environment default on both created and resumed handles. The API usually supplies the same default, masking this behaviour. | Retain the explicit model on the handle for every delivery. |

## Verification method

All fixtures use disposable local projects. No fixture accepts an operator task in a live workspace. The workflow test seeds a previously verified dependency in its own store. The ACP peer is a local Node child. Codex runs against in-memory protocol streams. OpenCode uses test-scoped HTTP responses. The hard-link tests use two paths inside one disposable test directory. No patch is applied.

- [Coordinator, ACP, OpenCode and recovery tests](../../../test/unit/core/review-runtime.test.ts) cover RR-01 to RR-04 and RR-09 to RR-12.
- [Codex protocol and patch tests](../../../test/unit/core/review-runtime-codex.test.ts) cover RR-05 to RR-07.
- [Scheduling and handoff tests](../../../test/unit/core/review-runtime-scheduling.test.ts) cover RR-08.

Four positive controls passed during review. They cover a valid decision on a resident handle, a matching OpenCode project with an explicit handover, a correctly correlated early Codex completion, and a preference override between two eligible workers with exactly one pending dispatch. The ACP passive observer test was subsequently strengthened to require a live local owner during the poll. It also checks expired heartbeats before and after the owner shuts down. Four additional controls verify that replacement cannot release pending, in-flight or uncertain messages and that a failed launch restores the reserved route. A ninth control starts a separate Node process to check ownership. The competing coordinator must respect the original process, allow the same synthetic agent ID in a different project and recover an abandoned claim after the owner exits.

To reproduce on a local checkout with dependencies installed, compile and run the three suites. Use a separate output directory from an active development coordinator.

```sh
node node_modules/typescript/bin/tsc -p tsconfig.test.json --outDir dist-review-runtime
node --test --test-timeout=15000 --test-concurrency=1 dist-review-runtime/test/unit/core/review-runtime.test.js dist-review-runtime/test/unit/core/review-runtime-codex.test.js dist-review-runtime/test/unit/core/review-runtime-scheduling.test.js
```

## Retest

On Windows x64 with Node 22.14.0 the working tree at `2682f51` plus the integration changes compiled with `tsconfig.test.json`. Scoped Prettier checks passed for all three test files. All 20 previously failing cases and nine controls passed.

The reviewer ran the three suites alongside `codex-runtime`, `acp-runtime`, `opencode-runtime`, `safe-runtime`, `scheduling-workflows`, `managed-delivery`, `tasks` and `orchestrator` from the same isolated build. In total **156 of 156 tests passed** with zero failures, skips or cancellations. The runs used temporary application settings, local protocol peers and loopback fixtures.

These results cover the tested Windows filesystem and simulated provider behaviour. Live provider authentication, a real model response, native installer behaviour and Linux runtime verification require separate evidence.
