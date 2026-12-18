# Recover interrupted task assignments and handoffs

## Initial assignment

An operator assignment or scheduler pass can stop after reserving a task, after staging its message or just after publishing the channel queue. The journal keeps a distinct dispatch ID for that attempt. It binds the initial task and recipient to the pre-publication queue version and the staged envelope when one exists. The operator sees the decision and supporting identifiers. Linked members cannot perform recovery.

A new assignment can be interrupted while the unchanged channel file still proves that publication did not happen. While that proof exists, the scheduler and managed queue reader hold new work, including unrelated dispatches, to preserve the decision. In the terminal, select **Workflows → Scheduler** and press `o`. In the GUI, choose **Workflows → Review interrupted assignment**. A hold is temporary. Unrelated operator or linked-host changes and receipts already in progress can change the queue revision. Loss of proof can lift the automatic hold while the original task still needs manual investigation.

1. Inspect the original workspace and receiving host before acting. Leave the journals intact. A published message may already be deliverable. Stopping delivery can change the channel file and invalidate proof that the queue was untouched. Prioritise a necessary stop over preserving a recovery option.
2. Use `opencomms task show <task-id> --project . --json`. If `data.dispatch_recovery` is present, match its owner, channel lifetime, message ID if present, dispatch ID and expected revision against the original operation. Read both reasons. A queued display can coexist with an outstanding decision.
3. Select only a decision whose `allowed` field is true. If neither is available, preserve the journals, inspect the original host and resolve outstanding transport evidence. A missing message, a stopped worker or a stale session alone proves nothing about publication.
4. Reinspect the task after the operation. If the response was lost, repeat only the **identical** decision on the original dispatch ID and expected revision. The durable resolution names the operator, decision, old and new revision and time. A replay returns that same receipt without another event or revision change.

| Decision | Required evidence | Effect |
| --- | --- | --- |
| `cancel_unpublished` | The exact queue file revision predating publication, unchanged staged task and owner, no matching message, correlation, queue entry or retained outcome | Records a cancelled task and failed dispatch. Dependants still require verified work. |
| `confirm_queued` | The original unattempted message appears once on the intended queue with matching immutable fields, endpoint and correlation, and no delivery outcome | Records the assignment as sent and queued. The current owner stays assigned. Automatic fallback cannot replace that reviewed assignment. |

Use only the applicable command. Substitute the returned IDs and revision.

```sh
opencomms task recover <task-id> --dispatch-id <dispatch-id> --revision <n> --decision cancel_unpublished --confirm --project .
opencomms task recover <task-id> --dispatch-id <dispatch-id> --revision <n> --decision confirm_queued --confirm --project .
```

In **Tasks**, use **Review assignment** in the browser or desktop. In the TUI use `4`, select the task, inspect the recovery record with `i`, return with Esc and use `a`. Review all identifiers and type `recover` to confirm. Either surface checks the original revision again. Neither decision publishes, retries, acknowledges or executes a message. Neither accepts the work.

An assignment already attempted follows [transport recovery](../../PROTOCOL.md#delivery-and-recovery). A live pending assignment prevents saving or deleting its channel. Successful delivery, failure, rejection, withdrawal on close and expiry can survive history rotation or channel retirement as a compact outcome keyed by the immutable assignment digest. A qualifying reply retains its first acknowledgement time and reply ID. These receipts contain no message text and do not prove completion. Older projects can lack this evidence. A changed or restored channel file can prevent proof of non-publication even after an unrelated write. Keep ambiguous attempts on hold.

## Interrupted transfers

A handoff reserves a request ID, stages the new assignment in the task journal, publishes the channel snapshot, then records success in the journal. The channel update withdraws the original pending message and adds its replacement atomically. A crash between those writes may leave the task marked `dispatching`.

## Operator procedure

1. Stop competing activity if needed. Inspect the original project and task, both owners and both delivery histories. Keep the existing coordinator, memberships and project journals intact.
2. Read `OrchestratorApi.getTask` as the local operator. Its `data.recovery` is null when no interrupted transfer remains. Otherwise it reports the handoff request ID, current task revision, source and target agents, both message IDs and the reason for each available decision. A read can already show the published assignment as queued while its final journal update is outstanding. Both sides of a checkpointed transfer stay on hold. A pending recovery descriptor takes precedence over the displayed queue state.
3. Verify the evidence independently. Select only the available decision. If neither is available, keep the task on hold. A missing queue, an absent worker or a failed process does not establish that the work never ran.
4. Confirm the decision once. Inspect the resulting owner, task history and handoff receipt. A stopped coordinator stays stopped. Existing queues remain unchanged. Once coordination is active, the normal controller can deliver the selected original or replacement assignment.

## Operator controls

- In **Tasks** in the browser or desktop console, open the task. Expand **Owners and delivery IDs** and review the recorded evidence. Choose **Review recovery** if available, verify both routes and select the confirmation checkbox before submitting.
- In the terminal, open **Tasks** with `4`, inspect the selected task with `i` and use Tab to reach **Recovery**. Close the reader with Esc, open actions with `a` and look for **Restore previous owner** or **Confirm queued replacement**. The confirmation word is `recover`.
- For the scriptable CLI, run the following against the same running project console. Replace each placeholder. Inspect `data.recovery` in the first response. Use the exact handoff request ID and revision displayed there. Choose only the decision marked `allowed`. Omit the second command entirely when neither decision is available.

```text
opencomms task show <task_id> --project <dir> --json
opencomms task recover <task_id> --project <dir> --handoff-request <id> --revision <n> --decision <restore_previous|confirm_queued> --confirm --json
```

A delivery-level retry, rejection or acceptance after backup restoration does not release a staged transfer. It may invalidate the pristine queue proof for both choices. Preserve the state and original host evidence for manual reconciliation if this happens. A retry of an identical handoff request can retrieve a proven queued receipt with an on-hold message. It cannot approve recovery. Avoid starting work from a projected assignment while recovery is pending.

## Operator API

The console route is `POST /api/orchestrator/tasks/<task_id>/recover`. The equivalent named native command is `task_recover`. The trusted operator boundary supplies `actor_id`. A peer cannot invoke recovery or provide an actor on the operator's behalf. Member-scoped `getTask` responses do not include the recovery descriptor. An authenticated transport request ID and an operation ID, when present, are distinct from the original handoff request ID.

```ts
await api.recoverTask(taskId, {
  actor_id: "operator",
  handoff_request_id: recovery.handoff_request_id,
  expected_revision: recovery.expected_revision,
  decision: "restore_previous",
  confirm: true,
})
```

| Decision           | Required queue evidence                                                                                                                                                             | Journal change                                                                                                                                                           |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `restore_previous` | The original operator assignment exists exactly once at its original destination, pending with zero attempts. No proposed ID, receipt or correlation evidence exists.               | Restore the original owner, routing, message references, prior execution state, blocker, review and schedule. Retain the failed handoff request and proposed message ID. |
| `restore_previous`, reserved | The handoff receipt was saved in its reserved form, without a proposed message ID or checkpoint, and no envelope for this task exists outside the task's references. The task still holds its exact previous owner, recipient, channel, message, execution state and blocker, the original envelope is present and not withdrawn, no delivery to the destination is unsettled, and no other unresolved handoff involves that destination. | Close the handoff as failed and record the resolution. The task's own assignment and delivery state are unchanged. |
| `confirm_queued`, reserved | The same reserved form and unchanged previous assignment, and exactly one envelope for this task outside its references: an unattempted operator assignment carrying this handoff's `Operation` ID, addressed to the intended destination and channel, created after the handoff and queued there exactly once. The original is not still queued. | Record that replacement as the assignment, owner and route. No queue is changed. |
| `confirm_queued`   | The original is withdrawn, absent from every queue and unattempted. The exact proposed envelope remains pending once at the intended destination with a matching correlation entry. | Confirm the replacement as assigned and queued. Host acceptance, execution and review remain outstanding.                                                                |

Success returns `data.task_id`, `task`, `reassignment`, `resolution` (`restored` or `confirmed_queued`) and `replayed`. The journal stores a bounded resolution on the original handoff with the actor, decision, time, reviewed revision and resulting revision. One `task_handoff_recovered` event is saved in the same write. A handoff without a checkpoint, such as a confirmed transfer of work the previous owner already received, stays in its reserved form in the task journal until the channel journal has been written. Before this release, an interruption there blocked the task permanently, including cancellation and any new handoff. The reserved rows above release it only on the stated evidence. For a restore, the operator also confirms that the destination host never received the assignment. Absence of an envelope alone is never sufficient. Retrying the same handoff ID, original revision and decision returns this receipt and the current task, even after a later handoff. A different decision or reviewed revision is refused.

After `outcome_uncertain`, inspect the task journal before retrying. Use the identical request to recover a lost response. Repeating the original assignment or issuing a fresh transfer can create separate work.

## Evidence and limits

- The project lock covers a fresh read of both journals, the proof checks and one guarded orchestration write. The recovery helper has no dispatch or channel-write callback.
- New eligible transfers retain the source generation and channel ID, endpoint digest, prior list of at most 256 message IDs, prior schedule when applicable, correlation ID, and SHA-256 consistency digests of both immutable envelope records and the staged task. The checkpoint is removed when the receipt is finalized. The existing task schema remains readable. A local consistency digest does not authenticate the writer.
- Recovery requires the latest unique pending receipt, matching project and managed session generations, active original channels, the same roles and native memberships, non-conflicting ownership and satisfied dependencies. The review and evidence history, artifact references, original request targets, and previous handoff receipts remain available.
- The checks reject older transfers lacking a checkpoint (apart from the unpublished case above), replaced or stale links, conflicting requests, inconsistent stop controls, duplicate queues, replies, delivery attempts, competing transfers and unsettled receipts. Aged-out correlation history can also make proof unavailable. Preserve both journals and verify both hosts when recovery is unavailable. Never edit a queue to force a decision.
- Restored or explicitly retried messages can show zero attempts. The durable `delivery_recovered` marker and any retained legacy resolution record prohibit treating them as pristine. Pending recovered mail remains on its original route. Independent, positively verified host delivery can later appear as delivered with matching timestamp and recipient evidence. That record does not establish execution.
- A recovered envelope is excluded from automatic fallback, even if the previous owner remains offline. After checking the owner's actual state, an operator can deliberately issue a separate eligible handoff with a fresh request ID. Previously enabled scheduling policies remain in force for other work.
- Task and context readers can recognize positive publication from the exact engine snapshot. An already finalized handoff needs no recovery operation. Delivery reconciliation and operator acceptance of completed work remain separate decisions.

## Verification on the local Windows checkout

`test/unit/core/task-recovery.test.ts` contains 12 deterministic groups. They exercise the actual project and orchestration stores with injected persistence interruptions, concurrent identical requests, request conflicts, endpoint and owner changes, cross-channel transfers, a full 256-entry reference list, missing and duplicated queues, role changes, retained legacy decisions, conflicting ownership, emergency stop, fallback retention, retry after lost write acknowledgement, and a real project backup and restoration followed by an explicit retry and removal of all 200 earlier error records. No provider session was started.

The initial multi-suite run exposed a context projection missing the queue snapshot, plus a separate delayed-draft test failure. The shared context reader now passes the complete engine snapshot. The delayed-draft correction was verified in the integrated rerun.

Isolated compilation used `node node_modules/typescript/bin/tsc -p tsconfig.test.json --outDir test/output/task-recovery/checks --pretty false`. Node 22.14.0 on Windows then ran 20 compiled test files with `--test-concurrency=3`, disposable profile directories, and host spawning and the wizard disabled. The final run passed **274/274** with no skips. This verifies local backend and fixture behavior. It supplies no authenticated provider, packaged desktop, or live operator-session evidence.

The regression set under `test/unit/core` comprised `task-recovery.test.ts`, `managed-review.test.ts`, `managed-delivery.test.ts`, `review-runtime.test.ts`, `review-runtime-scheduling.test.ts`, `review-opencode.test.ts`, `runtime-ownership.test.ts`, `opencode-runtime.test.ts`, `opencode-owner-delivery.test.ts`, `linked-delivery-cleanup.test.ts`, `tasks.test.ts`, `review-board.test.ts`, `scheduling-workflows.test.ts`, `gui-upgrade.test.ts`, `review-channels.test.ts`, `review-context.test.ts`, `mcp-principal.test.ts`, `context-history.test.ts`, `context-transports.test.ts`, `orchestrator.test.ts`.

### Interrupted publication under unrelated writes

The independent Codex review reproduced eight failures across thirteen additional regression cases. Read projections reflected a queued replacement, and a subsequent unrelated plan could persist those projections without a decision, event or revision change. An idle worker could also deliver the proposed replacement first. Journal writers now retain the exact staged record. The scheduler reserves both owners, managed delivery holds both message IDs and ordinary task changes and owner replacement remain blocked. Only explicit reconciliation commits the pending decision. Existing uncheckpointed transfers retain the original publication evidence rules.

The corrected Windows build passed 291/291 cases across 20 focused files with no skips. The new cases checked unrelated writes, missing correlation history, worker and operator transitions, a second handoff, concurrent plan and recovery, repeated identical requests, automatic fallback and managed ticks before and after confirmation. Synthetic managed handles recorded zero attempts during a hold and one acceptance on the confirmed route. The independent internal rerun also passed all thirteen added cases. The review also checked nine pairs of repeated requests for unchanged journals and operation counts. These checks did not contact vendor sessions.

### Operator surfaces

The CLI validation cases cover the inspected revision, decision, handoff ID, confirmation, stale or mismatched response, and replay. The TUI and parity run passed 77/77 cases. The real browser workflow passed 64 checks over loopback HTTP and the same 64 through a simulated native transport against the real backend, including the rerun after the journal fix. The browser verified the SHA-256 digest of the reassembled paged detail and rejected a syntactically valid altered fragment. These runs cover recovery dialogs and command mapping. The native-contract fixture does not exercise a packaged window or vendor session.

## Restore discipline

Restoring just the orchestrator document leaves coordination stopped, pauses and disables scheduling and disables fallback. It increments the revision and requires explicit confirmation for ordinary scheduled plans. A staged assignment or transfer already has its own hold. Rewriting its revision or schedule would invalidate the digest needed to review it. Preserve the original checkpoint and inspect both journals before resuming. A resume can change the queue version, closing the cancellation option even when the original assignment never appeared.

Restoring the channel document as well moves pending and in-flight messages to uncertain delivery. Use the original host to reconcile those outcomes. Neither restore authorises automatic fallback, replay or task acceptance. See the [restore regression suite](../../../test/unit/core/dispatch-restore.test.ts).
