# v1.6.0 engineering report, orchestrator cycle

Cycle: 2026-12-18. Branch `release/v1.6.0`, local only. Orchestrator: Claude Code. Workers: two linked OpenCode V1 sessions, a Builder on a local model and a Reviewer on a hosted model. Coordination ran on a separate stable v1.5.0 build. Records: [ledger](TASK_LEDGER.md#orchestrator-handover), [test results](TEST_RESULTS.md), [benchmarks](BENCHMARKS.md#final-candidate-re-measurement), [Claude review](REVIEW_CLAUDE.md), [persistence review](REVIEW_PERSISTENCE.md), [known limitations](KNOWN_LIMITATIONS.md).

## Starting point

The Codex lead session had ended at `771e077`, 189 commits after v1.5.0, with 11 uncommitted files implementing per-stage workflow roles. The ledger's open gates were a live Claude collaboration, an independent Claude review, final performance measurement and operator review. The baseline built and type-checked cleanly. Ten unit tests failed only when run inside Claude Code (TEST-01), and the format check failed only on stale working-copy line endings.

## Delivered

| Area | Result | Commits |
| --- | --- | --- |
| Workflows, terminal, browser | Optional role per workflow stage, return to the originating live channel, documentation | `52ef776` |
| OpenCode plugin | `/OpenComms` registered (HOST-16), results accepted by OpenCode (HOST-17), linked role inside the existing system message (HOST-15) | `6849223`, `02867ff`, `e161439` |
| Security | Disguised framing markers neutralised (SEC-01), managed worktrees proven hook-free (TEST-02), two independent reviews | `d73605b`, `eeb4d26`, `04f2f53`, `fed96e2` |
| Tests | Hook and identity fixtures isolated from the contributor's session (TEST-01) | `4ea5fe4` |
| Documentation | Delegation between linked sessions, release notes, OpenCode evidence, stranded-lock recovery | `045507f`, `98ca3c6`, `524f674`, `2460458` |
| Independent reviews by the second engineer | Persistence and locking, per-stage roles, dispatch recovery: no P0 to P2 defects | `fed96e2`, `d061001`, REVIEW-05 |
| Measurement | Paired comparison against the frozen v1.5.0 build (PERF-06) | `8199257` |

The three OpenCode plugin defects also exist in the released v1.5.0 plugin. Live checks with OpenCode 1.19.6 confirmed each cause and fix.

## Collaboration

Two existing OpenCode root sessions were linked to the Claude Code orchestrator, and each returned a fresh challenge with a correlated reply. A worker acted on assignments only after the operator authorised them in that worker's own session. Peer framing alone correctly granted no authority. The workers delivered nine tasks. Every change was reviewed against the source and re-run before integration. Review found two tests that passed without their fix, and one documentation claim that a command's output did not support. The workflow uncovered HOST-15, HOST-16, HOST-17 and a live v1.5.0 replay of an in-flight assignment (OBS-04), which is the failure mode v1.6.0's uncertainty handling addresses. No Codex and Claude exchange happened, because the Codex session had ended.

## Verification

The release-candidate gate at `d73605b` passed from a clean build: build, typecheck, format, production audit (0 vulnerabilities), 1680 of 1681 unit tests with one platform skip, contract 2/2, the installed npm tarball check, four browser suites and native selectors. The gate passed again at `8d176f8` after the last code changes, with 1693 of 1694 unit tests and one platform skip ([results](TEST_RESULTS.md#final-release-candidate-gate-at-8d176f8)). Throughput is about 17–21% below v1.5.0 and about 12–14% above the previous v1.6.0 snapshot. Idle CPU is lower, and task, writer and memory costs remain higher.

## External review

An independent DeepSeek review arranged by the operator confirmed the gates and found one high and six medium items ([dispositions](REVIEW_DEEPSEEK.md)). The handoff deadlock (H1), archive framing (M2), C1 controls (M3) and plugin manifest version were fixed in `6755003`, `ebd0e14` and `e471405`. The deliberate integration lock (M1) was kept. M4 to M6 remain P3 policy and documentation items. Afterwards the gate passed at `c469640` with 1697 of 1698 unit tests and one platform skip ([results](TEST_RESULTS.md#gate-after-the-deepseek-fixes-at-c469640)). A re-review at `4adad07` found that the H1 fix missed confirmed handoffs, which have no checkpoint (NEW-1). That was fixed in `8970231`, and the gate passed at `dcb4aec` with 1699 of 1700 unit tests and one platform skip ([results](TEST_RESULTS.md#gate-after-the-new-1-fix-at-dcb4aec)). Claude Code's solo pre-publication review found no private data, local paths, session identifiers, tracked local state or large binaries in the branch.

## Remaining before release

1. Operator review of the branch, then a decision on push. Nothing has been pushed, merged, tagged or published.
2. The operator decides whether to rewrite the attribution of earlier builder commits before any push (see [handoff](HANDOFF.md)).
3. This cycle rebuilt and verified no native installers or signed binaries, ran nothing on Linux, ran no managed-mode session and made no vendor run beyond the linked OpenCode sessions.
4. Open items: MIG-03 and CLI-11 (P3), and the P3 notes from REVIEW-03 and REVIEW-05. LOCK-03 was integrated in `a8553a8`.

## Recommended next work

Live verification of Codex, Gemini CLI and Claude Desktop in their intended clients; native packaging and Linux runs; the P3 persistence items; and a profile of the task and writer workloads, which account for most of the remaining performance gap.

This report is an engineering summary. It does not claim production readiness or operator acceptance.
