# Scheduling and project workflows

## Operator guide

Scheduling starts **disabled** in new and upgraded projects. A plan is an ordinary task with a stable ID, pending dispatch and no owner. Planning can take place while scheduling is disabled. Enabling scheduling authorises dispatch of existing eligible plans and future plans to **managed** agents joined to the selected project's channels. This can consume provider quota. The scheduler never creates a provider session, launches a host, resumes a disconnected process or takes ownership of a user's interactive session. Linked members keep their normal delivery path.

Use the Tasks view to plan work. The Workflows view shows readiness, blockers and scheduling controls. Keep scheduling paused while reviewing new plans or changing policy. Disabling or pausing future scheduling leaves work already sent or queued in place. Use the coordination emergency stop when delivery itself must stop.

These examples show named operations and their argument objects. They require the corresponding operator-authorised interface. The first example creates a plan while the scheduler is off.

```json
{
  "id": "plan-1",
  "cmd": "task_plan",
  "args": {
    "channel": "team",
    "description": "Document and verify the local recovery procedure.",
    "priority": 75,
    "required_role": "Reviewer",
    "required_capabilities": ["status", "identity"],
    "ownership": ["docs/recovery.md"],
    "acceptance_criteria": ["The recovery procedure succeeds in a disposable project."],
    "request_id": "recovery-guide-1"
  }
}
```

Use the returned `task_id` in a later plan's `dependencies` list. Each dependency must name a task that already exists in this project. A failed task, cancelled task, delivery receipt, review request or peer statement cannot satisfy a dependency. Every predecessor needs verified completion with passing evidence and an accepted independent review recorded by the local operator. Cycles and tasks downstream of a cycle stay blocked. Correct or cancel the plans before submitting replacements.

```json
{
  "id": "configure-1",
  "cmd": "scheduler_configure",
  "args": {
    "enabled": true,
    "paused": true,
    "concurrency": 2,
    "fallback": false,
    "retry_base_ms": 5000,
    "max_attempts": 5
  }
}
```

Inspect `scheduler_status` and its `ready`, `blocked`, `cycle_blocked`, `assignments`, `active` and `emergency_stopped` fields. Ready plans have eligible workers at the time of the snapshot. Pause, capacity and emergency gates still apply. Set `paused` to `false` using `scheduler_configure` to allow dispatch. `task_schedule` with an empty argument object performs one pass. Repeated passes use the same journal as automatic scheduling. A coordinator must be running to perform automatic passes.

### Running the controller

The browser console, desktop sidecar and TUI run the same managed delivery controller while open. To use the scriptable scheduling commands, start `opencomms gui --server --project .` in the intended project and leave it running. In another terminal for that project, use `opencomms scheduler status --project . --json` to inspect the local console. If it cannot be verified, check `OPENCOMMS_ORCH_API_PORT` and the selected project. The CLI authenticates to the running console. Including `--project .` checks that its selected project matches the current directory. A process with only a saved project snapshot cannot enable automatic dispatch or run a scheduling pass.

Review the plan and quota implications before running `opencomms scheduler enable --project . --concurrency 2 --fallback off`. This command starts automatic dispatch immediately. Use `opencomms scheduler pause --project .` and `opencomms scheduler resume --project .` for temporary holds or `opencomms scheduler disable --project .` to turn scheduling off. `opencomms scheduler run --project .` requests one additional pass while enabled and unpaused. A successful pass can queue zero tasks. Inspect the returned assignments and blocked reasons.

On activation, console and terminal controls bind consent to `policy_revision`. CLI users can pass `--expected-policy <policy_revision>` on enable and resume. The optional API field `expected_policy` is checked inside the project lock before any of the six settings change. On `snapshot_changed`, refresh the settings and reconsider any fallback and concurrency choices. The digest covers settings only. Every actual dispatch must still meet readiness and assignment gates.

When the controller marks the status `compact`, titles and reasons can be previews. `eligible_agents_preview` marks a shortened list, normally four agent IDs or a single ID for a larger board. Resolve `eligible_agent_order` against `workers` from the same response. Never treat a shortened preview as the complete ranking. Dispatch still uses the complete eligibility result.

The controller polls every 1.5 seconds with up to four concurrent managed observations or deliveries. It rotates across workers, backs off failed observations and never reconnects a disconnected host during a poll. When scheduling is enabled and work is pending, an idle reply triggers a pass without waiting on a slow sibling's acknowledgement. The next eligible delivery poll can pick up a queued assignment. These intervals are scheduling opportunities, with no delivery deadline or guarantee of execution.

`controller_active` reports whether the scheduler belongs to a running project controller. Each entry in `workers` gives `agent_id`, `identity_revision` and `availability`. Match both identifiers to the current agent record before displaying its status. Treat a mismatch as unknown and refresh. Readiness still depends on the task's project, channel and other requirements.

| Availability  | Meaning and next step                                                                                                                                                                                                                   |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `idle`        | The controller has a current idle observation, matching local process ownership, and no conflicting workload. Inspect task requirements if still blocked.                                                                               |
| `busy`        | The worker is running, has an assignment or has outstanding delivery work. Check the task and delivery records.                                                                                                                         |
| `unknown`     | The current controller lacks a qualifying observation. A check can still be in progress, or another controller may own the process. Check that the intended host and controller are running together.                                   |
| `unavailable` | The managed endpoint cannot be used, for example after a stop, stale heartbeat, failure or loss of the owned OpenCode service. Inspect provider status and reconcile any pending work before explicitly recovering the managed session. |

On restart the durable policy and task journal survive. Idle observations belong to one controller and start empty. Each worker needs a fresh passive check. Closing the controller prevents a pending pass from dispatching after it acquires the project lock. Already published messages remain in the queue. A different running controller with its own workers can still act under the saved policy. To hold scheduling across controllers, pause it before closing.

A pause or stop that wins the project lock blocks the background pass without generating a false GUI error. Explicit requests still receive a refusal. Genuine storage and dispatch failures remain visible in diagnostics. Delivered assignments alone do not trigger fallback passes. Both planned work and fallback transfers wait for the retry deadline and respect the attempt cap and required confirmations before waking the scheduler.

The controller checks ownership again when a status reply arrives. Losing ownership during a poll invalidates even an idle reply. Before handing a leased batch to the host, the controller rechecks the worker's heartbeat, current transport and ownership, coordination epoch and observation age. If these checks fail before submission, the controller withholds the batch and accounts for its leases. Ambiguous results after submission remain uncertain.

| Setting         | Default | Behaviour                                                                                                                       |
| --------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`       | false   | Grants project-local scheduling authority.                                                                                      |
| `paused`        | false   | Suspends new scheduler dispatches and fallback.                                                                                 |
| `concurrency`   | 1       | From 1 to 64 active tasks. Manual assignments, unresolved dispatches, blocked owners and work awaiting review consume capacity. |
| `fallback`      | false   | Allows selection outside preferred agents and tightly restricted transfer of an undrained assignment.                           |
| `retry_base_ms` | 5000    | From 5000 to 60000 milliseconds. Confirmed refusals use exponential backoff up to five minutes.                                 |
| `max_attempts`  | 5       | From 1 to 5 attempts per automatic series. Exhaustion requires explicit operator action.                                        |

## Selection and recovery

The scheduler checks the original channel ID and current channel state. Archiving and recreating a name cannot inherit a queued plan. Workers need a local managed runtime, exact session and member binding, matching project or validated worktree, an idle status with a heartbeat at most 90 seconds old, and no conflicting active work, queued messages or unresolved handoffs. The controller also requires a matching idle observation less than 30 seconds old, measured from the start of that poll. The next observation retires the previous sample before waiting for the host. A changed worker revision, heartbeat, channel membership, handover, coordination epoch or shared OpenCode process invalidates the sample. Both automatic and manual scheduling recheck the observation before publishing. Unsupported and unknown capabilities cannot satisfy requirements. A worker's model pin must exactly match any `required_model`. Capabilities describe adapter support and the recorded configuration. They provide no independent proof of vendor authentication.

Tasks are considered by descending priority from 100 to 0, then by planning time and task ID. The default priority is 50. Ownership paths must be project-relative. An overlapping file or directory prevents automatic assignment while an active task holds it. Unassigned plans do not hold files. File ownership remains advisory outside the scheduler.

`preferred_agents` accepts exact managed agent IDs in order. When fallback is off, a nonempty list limits automatic assignment to those agents. With fallback enabled, another eligible agent may be selected. A known refusal also lets a different eligible agent take the next attempt. Workers are checked again between sends and after the journal reservation. Backoff starts when a refusal is observed. If a manual selection outside the preference list fails while fallback is off, explicitly choose a worker again. The scheduler cannot retry automatically outside that list.

Observed results break ties only when every candidate has at least five acknowledged terminal tasks with no handoff attempts. The fraction uses verified completions divided by those completions plus failures. Each sample must still match its recorded channel, membership, host session and managed worker revision. A name, role or member ID alone cannot transfer the sample to another worker. Without comparable samples, selection uses the least recent assignment on a matching route and stable agent ID. Old evidence stays in the journal. No cost, quota or response time is inferred.

- For an initial assignment refusal, check the task blocker, attempt count, `retry_at` and `requires_confirmation`. An operator can select a pending plan with `task_schedule` and provide `task_id`, `agent_id` and the current `expected_revision`. This bypasses preference and retry delay, and resets an exhausted series. The normal safety, eligibility, dependency and capacity checks still apply.
- If a worker disconnects before delivery and fallback is enabled, the scheduler may transfer only an exact, pending operator envelope with zero delivery attempts. The assignment must have no acknowledgement, artifacts, evidence, review, execution history, confirmed prior stop or unresolved handoff. A later transfer with a fresh queue entry cannot hide previous work. The engine revokes the previous envelope and publishes the new one in a single queue save. The task retains its history. A confirmed refusal leaves the original assignment intact.
- Automatic transfer requires one matching queue entry, no conflicting receipt and one retained source correlation. Each channel keeps its most recent 500 root correlations. When the source is the oldest entry in a full history, a same-channel replacement would discard its proof. The scheduler holds that assignment before staging a message. Inspect the original delivery, confirm whether the worker stopped and use operator handoff only after reconciling both sides. A different destination channel has its own retention window.
- A refusal accompanied by a new envelope, a contradictory success receipt or a change in the prior envelope during staging stops the pass. The scheduler cannot publish another assignment from that uncertain snapshot. Check the original and proposed routes before any further action.
- If execution might have started, reconcile the host and message records first. Authentication failures, usage limits, slow turns and provider outages require the operator to establish what happened. An ambiguous dispatch or handoff blocks automatic replay. Use the existing operator reassignment procedure only after prior work and delivery are accounted for. Preserve failed tasks and create scoped follow-up work when necessary. Review exhaustion never silently renews the budget.
- A restored orchestration backup disables scheduling, pauses the scheduler and clears automatic fallback authority. Restored plans require explicit, revision-checked selection after the operator reviews later deliveries and resumes coordination.

## Workflows

`workflows_list` reports templates and actual project tasks grouped by workflow ID. `workflow_create` records all stages together under the same project lock.

```json
{
  "id": "workflow-1",
  "cmd": "workflow_create",
  "args": {
    "channel": "team",
    "description": "Validate the CLI installation instructions in a disposable workspace.",
    "template": "audit",
    "request_id": "installation-audit-1"
  }
}
```

| Template    | Default stages                          |
| ----------- | --------------------------------------- |
| `implement` | Implement → Review → Fix → Verify       |
| `research`  | Research → Validate → Summarise         |
| `audit`     | Audit → Prioritise → Remediate → Retest |
| `plan`      | Plan → Implement → Test → Document      |

Supply `stages` with 1–16 single-line names to replace the default sequence. Each stage depends on the previous stage's verified completion. Review, Validate, Retest and Verify require an agent that did not contribute to any of their dependencies, for scheduled and manual assignment alike. A workflow can specify `stage_roles`, an array with exactly one entry per stage in stage order, using the template defaults when `stages` is omitted. Each entry is a channel role label of 1–32 characters (letter first, then letters, digits, spaces, `-` or `_`) or `null` for no role constraint, and it cannot be combined with `required_role`. Each stage task stores its entry as `schedule.required_role`, and the workflow listing shows `required_role` per stage. If every entry is `null`, the field is omitted. Channel roles are unique, so giving such a stage the same role as the stage it checks leaves it unassignable. The scheduler holds it with an explanation. The local operator still controls task acceptance. An enabled scheduler may queue the first stage immediately.

The reviewer receives dependency IDs. Access to a subsequent task does not grant access to the previous worker's private messages or task context. Share the relevant evidence references explicitly with the reviewer. Peer-supplied material remains untrusted.

After a confirmed handoff, the prior contributor cannot independently review their own transferred work. Completion checks use recorded owner and member IDs plus aliases available from the current agent records. A historical display name or native session ID that changed without a recorded alias cannot be reconstructed. The operator must verify the reviewer's identity. If an older journal shows a contributor's recorded owner or member ID as its reviewer, the record remains readable but cannot release dependencies. The last permitted review can still be accepted with sufficient evidence. Reassignment cannot create another review round.

## Persistence and verification

The scheduler uses optional fields on the existing orchestration document and task records. Missing policy means disabled. A plan retains its identifier through assignment and handoff. The first stage owns the optional workflow request ID. Repeating a request ID with the same normalized intent returns the existing plan or workflow. A different intent is rejected. Include a unique request ID whenever a creation request might be retried.

Manual and automatic dispatch share `commitTaskDispatch`, `commitTaskHandoff`, `dispatchTaskEnvelope` and the project lock. The coordinator journals the reservation and exact message identity before publishing the engine queue. An interrupted commit can recover from the exact matching operator envelope. An absent or ambiguous result remains visible for inspection. Normal task state transitions, review records and the evidence gate remain authoritative.

Run the local integration tests from the source root.

```sh
npm run build:test
node --test --test-concurrency=1 dist-test/test/unit/core/scheduler-lifecycle.test.js dist-test/test/unit/core/scheduling-workflows.test.js dist-test/test/unit/core/tasks.test.js
```

These tests use real disposable state stores with deterministic clocks and local channel operations. Host status and failures are controlled fixtures. The suite covers concurrent scheduling, interrupted queue publication, known refusals, ambiguous handoffs, stale workers, dependency cycles, workflow validation, selection, fallback and backup recovery. Vendor availability and paid model behaviour require separate, authorised verification.

### Controller lifecycle regression evidence

In an isolated Windows build with Node 22.14.0, substituting the four controller and scheduler modules from `9490691` reproduced ten failures. Three restarted controllers assigned from saved idle records without a resident worker. Four dispatched before current running, failed, stale or stopped observations were applied. Another published after shutdown had begun while waiting on the project lock. The remaining two accepted store-only enablement and published after the fixture withdrew its idle confirmation during reservation.

Additional fixtures reproduced nine failures around the final delivery check, redundant fallback passes and diagnostics during a pause. Three more reproduced the loss and reacquisition of ownership during an idle poll. Finally, two refused handoffs each triggered three unnecessary scheduling passes while waiting for confirmation or the retry deadline. These cases were run before and after their respective changes.

The revised build passed 188 checks across `scheduler-lifecycle`, `scheduling-workflows`, `task-recovery`, `review-runtime-scheduling`, `managed-delivery`, `managed-idle`, `managed-review` and `tasks`. The lifecycle suite uses the actual controller timer callback with controlled turns. It also verifies delivery to a current idle owner, unchanged linked mail, independent controllers, observation expiry, shared process replacement and CLI guidance on failed console verification. The long-acknowledgement fixture uses the real interval.

The task smoke workload declared deterministic fixture workers. Four competing writers recovered two envelopes on a clean run, one envelope plus one held reservation after an interruption before publication, and two envelopes after an interruption following publication. The idle workloads took zero writer locks during unchanged observations with 2, 4, 8 and 16 workers. Heartbeat renewal still acquired locks. These smoke runs check queue and lock behaviour. They do not measure provider latency or verify a live session.

Run both checks after building the test tree.

```sh
node scripts/benchmark-tasks.mjs dist-test/src --smoke
node scripts/benchmark-idle.mjs dist-test/src --smoke
```

### Earlier scheduler regressions

In a Windows regression run, the expanded scheduling suite reproduced 19 failures in 36 cases against the `f4b06b0` orchestrator with the updated engine's named correlation limit. The revised orchestrator passed all 36. A broader isolated build based on `c591177` with the same engine and revised scheduler passed 256 checks in 15 suites covering assignments, recovery, channel identity, CLI, MCP, managed fixtures and task context. The duplicate-queue case separately confirmed store rejection and then supplied a contradictory in-memory snapshot. Refusals after staging and changes to a previous envelope were deliberately injected at the dispatch callback.

## File claims on manual and scheduled work

A file ownership entry is a literal project-relative file or directory. Paths accept a single trailing slash and either slash style. Use `src/gui` to cover the directory. Avoid globs. Both assignment paths reject absolute or drive-qualified paths, alternate streams, control characters, current and parent directory components and empty components. The limit is 64 entries of up to 2,000 characters each and a combined 12,000 characters including line separators after normalization.

The task envelope includes these advisory claims and dependency references for manual assignments and scheduled work. A file claim does not grant filesystem access. Conflicts are case-insensitive and respect component boundaries. Active historical claims containing `./` or repeated separators continue to match equivalent paths. A root claim or an ambiguous absolute or parent path from an old manual assignment is treated as overlapping all requested paths until its task releases ownership. Stored historical records and exact committed request fingerprints are preserved. Review the task before any manual conflict override.

An isolated Windows run passed 270/270 checks across the core, task, scheduling, runtime, CLI and Git fixture suites. Added cases cover rejected path forms before writes, canonical assignment receipts, legacy spelling, explicit directory conflicts and the actual queued text.

## Preserving initial assignment decisions

`scheduler_status.dispatch_hold` appears only while a journalled initial assignment still has the exact queue revision and matching evidence needed for cancellation. It supplies `task_id` and `reason`. Other plans may remain eligible, but no new automatic or named selection can use a free slot. A general scheduling pass reports no assignments and returns the hold. A named request is refused. The timer and managed queue reader check again under the project writer lock. An existing delivery can still report its result.

The hold is independent of the operator pause and emergency stop. Neither a policy change nor a fresh heartbeat proves publication. A change to the underlying queue can remove the cancellation evidence without confirming delivery. Recheck [recovery options](TASK_RECOVERY.md#initial-assignment) before touching that queue. A pending fallback retry also remains on hold after an explicit owner transfer. The previous attempt's evidence travels with the task.

The interrupted-assignment regression set recreates the spare-slot failure, restarts the controller, checks unrelated managed delivery, checks paused and explicit choices, then verifies separate unpublished, already published and receipt-in-progress outcomes. See [verification](TEST_RESULTS.md#assignment-holds-and-linked-setup).
