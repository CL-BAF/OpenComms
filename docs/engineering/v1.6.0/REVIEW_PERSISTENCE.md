# Independent persistence and locking review

Reviewer: the second linked OpenCode engineer (REVIEW-02), on a hosted model, assigned by the Claude Code orchestrator on 2026-12-18. The review was static: the reviewer read the source and existing tests, and ran no builds or suites, because another session was building in the same checkout. Claude Code checked the claims on save refusal and lock reaping against the source. This is an engineering review and grants no operator acceptance.

Scope: `src/core/project-lock.ts`, `atomic-file.ts`, `document.ts`, `json-document.ts`, `store.ts` and `src/orchestrator/state.ts`, plus direct callers in delivery, runtime, API, MCP, GUI and CLI code.

## Verdicts

| Question | Verdict |
| --- | --- |
| Can two writers both hold the project lock? | Sound |
| Can a fallback or empty document overwrite a readable original? | Sound |
| Is atomic replacement durable and crash-safe? | Sound on Linux; sound on Windows within the platform's missing directory sync |
| Are external calls kept outside the lock? | Sound in the reviewed scope |

**Locking.** A well-formed owner token is removed only when the process lookup returns `ESRCH`. Age never counts as proof, and the process's own ID never counts as gone (`project-lock.ts:39-48, 61-63`). A token left empty by a crash between creation and write is reaped only after 15 seconds. A delayed writer that still holds a superseded lease is refused at every persistence boundary, and its release cannot delete its successor (`project-lock.ts:128-153`, `document.ts:109, 196`). Reaping is serialised by a claim directory and rechecks the file identity and content before removal.

**No silent replacement.** A document is treated as missing only when the file is absent. Parse and validation failures mark the store `recovery_required`, and saving such a state is refused (`document.ts:100-101`). Fresh documents are published only when absent, and concurrent first readers cannot replace each other. Migration preserves unreadable legacy input and writes its decision marker before returning a snapshot. Restore validates the backup and keeps the current bytes first.

**Atomic writes.** Each write goes to a same-directory, exclusive, private staging file, which is flushed and then renamed, with directory sync on Linux. The v1.5.0 truncation fallback is gone: a failed rename throws. Size and symbolic link checks run before any I/O.

**Lock discipline.** Host prompts, process launches and worktree creation happen outside the lock. Inside it there are only state reads and writes, local receipt reads and signal-0 process probes.

## Findings

No P0 or P1 findings. The baseline STORE-01 and STORE-02 defects are fixed and covered by regression tests.

- LOCK-01, P2, availability. After a crash, a well-formed lock whose process ID has been reused by an unrelated process stays held until an operator removes it. This is a deliberate consequence of not trusting age, and it needs operator guidance.
- LOCK-02, P3. Crash leftovers (`.oc.*.tmp` staging files and `.reap-*` claim folders) are never cleaned up. They appear only after hard crashes.
- MIG-03, P3. While a legacy file is unreadable, the migration marker is never written, so every load retries migration and repeats the notice. The behaviour is fail-closed and read-only.
- LOCK-03, P3. If `release()` throws because ownership was lost, it can mask the original error from the locked function. It affects diagnostics only.
- CLI-11, P3. `opencomms install` writes host files while holding the project lock. These are local file writes only, but they extend how long the lock is held.

## Limits

The reviewer ran no suites. The release gate in [test results](TEST_RESULTS.md#release-candidate-gate-at-d73605b) covers them. The Windows rename and delete-pending behaviour comes from platform semantics, not a live fault test. The content recheck that protects reaping on filesystems that report no birth time has not been tested on such a filesystem.
