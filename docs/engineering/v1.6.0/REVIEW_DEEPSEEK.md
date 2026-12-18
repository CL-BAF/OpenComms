# Independent DeepSeek release review

The operator arranged an independent review by a DeepSeek model at maximum effort on 2026-12-18. It covered `release/v1.6.0` at `27edb89`. The reviewer ran its own gates: typecheck, format, 1693 of 1694 unit tests with one platform skip, contract 2/2 and the production audit. All matched the ledger. Its verdict: a solid candidate, with H1, M1, M2, M3 and the plugin manifest version to resolve before tagging. Claude Code checked each finding against the source and resolved it as follows. This is an engineering review and grants no operator acceptance.

## Dispositions

| Finding | Severity | Disposition |
| --- | --- | --- |
| H1: a crash after a handoff receipt is journaled, but before its checkpoint, deadlocks the task permanently | High | Confirmed. `6755003` fixed the unconfirmed case. The re-review found that a confirmed handoff without a checkpoint could still strand its task (NEW-1). The follow-up commit `8970231` keeps such a handoff in its reserved form until publication, and recovery either restores the previous assignment or confirms exactly one published replacement. See [task recovery](TASK_RECOVERY.md). |
| M1: integration file writes run inside the project lock | Medium | Declined. The lock deliberately serialises the eligibility recheck, the integration files and the marker rollback (INT-04, `287fbda`). The written files are project-local. A blocked file produces a lock timeout or "busy" refusal, not data loss. Recorded as CLI-11. |
| M2: archived context missed the SEC-01 neutralisation | Medium | Confirmed and fixed in `ebd0e14` with a shared helper. |
| M3: C1 controls (U+0080 to U+009F) passed the peer framing scrub | Medium | Confirmed and fixed in `ebd0e14`. |
| M4: a manual dispatch restarts the automatic retry budget | Medium | Partly confirmed. A manual dispatch restarts the budget, which is an operator policy choice. A crash during dispatch leaves the task held for operator recovery, so it cannot cause automatic retries. Open as P3 (SCHED-02) for a policy decision. |
| M5: the independence rule matches only exact stage names | Medium | Confirmed as designed. "Review 2" is not treated as an independent stage. Open as P3 (FLOW-03) to document or broaden. |
| M6: `status`, `channels` and `members` can migrate legacy state | Medium | Confirmed. Migration preserves the original and fails closed. Open as P3 (MIG-04) to document or make these commands inspect-only. |
| Claude Code plugin manifest at 2.0.0 | Low | Fixed in `e471405`. |
| Remaining low and informational notes | Low | Recorded for follow-up: spawn-delivery settlement without an attempt recheck, no Windows retry on lock-release unlink, resume ladder allowing nine instead of eight, crash leftovers (LOCK-02, documented), non-reentrant async lock, alias-based reviewer independence enforced only in the API, positional mutating-command slice, pre-escaped marker text, `unsafe-inline` styles with the global Tauri object, the folder picker reachable by any console key holder, project-wide agent reads for members, the Windows release job skipping the root audit, no CI on the release branch, a case-sensitive PATH comparison in the installer and the unused daemon key file permissions. |

## Re-review at 4adad07

The operator ran the same review again on the fixed branch. It re-ran the gates (1697 of 1698 unit tests with one platform skip, contract 2/2, audit 0) and confirmed `ebd0e14` and `e471405` as correct and complete. It agreed with the M1 decision and the P3 dispositions for M4, M5 and M6. It found NEW-1, a P1: the H1 fix did not cover confirmed handoffs, which have no checkpoint. That is fixed in `8970231`. NEW-2, documentation that implied the first fix was complete, is corrected in the same commit. NEW-3 is accepted: the marker check relies on the task suffix that every dispatch adds, and the destination and previous-owner checks limit its reach. The ARCHITECTURE.md independence wording now names exact stages. Two items carried over from v1.5.0 remain for the operator: `docs/research` contains historical message IDs, and `CODEX_APP_SERVER.md` shows a generic tool path. The one-line suggestions for the resume ladder and the Windows unlink retry remain deferred, to keep this candidate's change set small.

## Re-review at f89e1b9

The third pass re-ran the gates (1699 of 1700 unit tests with one platform skip, contract 2/2, audit 0) and traced every persisted handoff shape. It verified that `8970231` closes NEW-1, with tests that fail without the change, and found no P0 or P1. R1, a P2 that predates this cycle: a replacement delivered before recovery leaves both decisions unavailable in the checkpointed, reserved and initial dispatch paths. It is filed in [known limitations](KNOWN_LIMITATIONS.md) with operator guidance, and a delivered-replacement decision is planned. The commit message of `8970231` therefore overstates its coverage: it covers every interruption while the replacement is still undelivered. R2, for information only: a crash under a local build between `6755003` and `8970231` could leave a reserved handoff that recovery refuses. No published build produced that shape.

## Verification after the fixes

The new tests fail when each fix is removed, and pass with it. The full gate after the fixes is recorded in [test results](TEST_RESULTS.md).
