# Task execution and verification

An OpenComms task records work, its delivery and the evidence used to accept it. A worker can submit work for review. A reviewer checks it independently. **Only the local operator can record verified completion.** Receiving a message, passing one check or posting a reply cannot accept a task.

See the [CLI](CLI.md), [TUI](TUI.md), [operator API](orchestrator-api.md#tasks) and [MCP worker tools](mcp-orchestrator-tools.md#orchestrator-tools) for the available controls. The examples below use the installed CLI. From a built source checkout, substitute `node dist/cli/main.js` for `opencomms`.

## Prepare the project

Start the local controller in the intended project. Leave it running. CLI task and scheduling commands use its authenticated HTTP interface. The desktop and TUI have their own in-process access to the backend.

```sh
opencomms gui --server --project . --port 4919
```

In another terminal at the same project root, inspect the workers and the intended channel. Replace `team` with its live name.

```sh
opencomms agent list --project . --json
opencomms session get team --project . --json
opencomms scheduler status --project . --json
opencomms task list --project . --json
```

The CLI checks the listener proof, selected project and project epoch. For a different port, set `OPENCOMMS_ORCH_API_PORT` in the client terminal. Never enter a console key into a peer conversation.

For large journals use `opencomms task list --board --project . --json`. Add `--query "filters"` for a case-insensitive search of task details, including bodies, file claims and acceptance criteria. A page contains compact previews. Use `task show` to inspect a full record privately.

Text output shows matches on the current page. In JSON, filter `data.tasks` by `matches: true`. The server marks matches and counts **all rows** in `data.total`. Even a page with zero matches can have a continuation. Repeat the same project and query with `--offset <next_offset> --snapshot <snapshot>` from `data` until `next_offset` is `null`. If the server reports `snapshot_changed`, discard the partial traversal and restart without either cursor flag. Keep sensitive text out of command arguments.

Choose a previously authorised managed worker and link its managed session to the channel through the console if needed. Verify its project or worktree, role, host and model requirements. Copy the agent ID, `identity_revision` and `channel_id` from the reviewed records. A linked user-owned session can participate in channel discussions without becoming a managed worker. See [managed agents](orchestrator-api.md#managed-agents).

## Assign now or plan for later

Choose one path for each unit of work. Replace all angle-bracket values before using a command. Keep the request ID and exact input privately for reconciliation.

### Direct assignment

```text
opencomms task assign --project . --agent <agent-id> --expected-agent <identity-revision> --channel team --channel-id <channel-id> --title "Preserve filters on refresh" --body "Keep the selected activity filter when new messages arrive." --criterion "The chosen filter survives a refresh" --owns src/gui --request-id filter-refresh-1 --json
opencomms task show <task-id> --project . --json
```

Direct assignment targets that managed endpoint without enabling automatic scheduling. Repeat `--criterion`, `--dependency` and `--owns` when needed. Dependencies must already be verified. Ownership names literal project-relative files or directories. Review overlap before proceeding. Claims help coordinate edits but grant no permissions and provide no filesystem isolation.

### Scheduled assignment

Review the policy first. Scheduling starts disabled. If it is already running, pause it before adding plans that should wait. Save the following example as `plan.json` with the actual channel ID.

```json
{
  "channel": "team",
  "channel_id": "<channel-id>",
  "description": "Keep the selected activity filter when new messages arrive.",
  "priority": 75,
  "required_capabilities": ["status", "identity"],
  "acceptance_criteria": ["The chosen filter survives a refresh"],
  "ownership": ["src/gui"]
}
```

```sh
opencomms task plan --project . --record-file plan.json --request-id filter-plan-1 --json
opencomms scheduler status --project . --json
```

A plan receives a durable task ID with no owner or queued prompt. Use existing task IDs in a later plan's `dependencies` array. The scheduler reports ready work, blocked reasons, cycles, active assignments and eligible workers. A plan can be in execution state `ready` while still waiting on dependencies.

**Enabling or resuming scheduling can immediately queue work and consume provider quota.** Inspect all existing plans and worker permissions before authorising it.

```sh
opencomms scheduler enable --project . --concurrency 2 --fallback off
```

A running console, desktop or TUI controller drives automatic passes. The CLI command `opencomms scheduler run --project .` requests one additional pass while enabled and unpaused. A pass can succeed without assigning anything. Use `scheduler pause`, `scheduler resume` or `scheduler disable` to change dispatch policy. Already queued or running work can continue. For a broader interruption use the coordination emergency stop.

Selection considers priority, verified dependencies, channel identity, ownership, role, model, capabilities, current workload and a fresh idle observation from the owning controller. Unknown capabilities cannot satisfy a requirement. Match both worker ID and identity revision when reading availability. Saved idle status alone cannot prove availability after a restart. See [selection, backoff and overrides](engineering/v1.6.0/SCHEDULING.md#selection-and-recovery).

### Workflows

A workflow creates an ordered set of ordinary tasks. Save a record such as `{"channel":"team","template":"audit","description":"Check the filter persistence fix."}` in `workflow.json`. Include `channel_id` to guard the selected lifetime.

```sh
opencomms workflow create --project . --record-file workflow.json --request-id filter-audit-1 --json
opencomms workflow list --project . --json
```

Choose `implement`, `research`, `audit` or `plan`. Override the default sequence with one to sixteen single-line `stages`. Every stage needs verified completion before the next can run. The names Review, Verify, Validate and Retest trigger an independent-worker check, ignoring case. A contributor to a direct prerequisite cannot take that stage. A custom name such as “Peer check” has no automatic independence rule. An engineering review stage still needs its own task acceptance.

Pass relevant references to the next worker through authorised [project context](#project-context). Dependency IDs alone grant no access to another worker's task records. See [workflow templates](engineering/v1.6.0/SCHEDULING.md#workflows).

## Read task state

| Field             | Meaning                                                                                                                                                                                 |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dispatch_state`  | `planned` awaits selection. `dispatching` reserves an operation. `sent` records publication to the local queue. `failed` and `legacy` distinguish failed publication and imported work. |
| `delivery_state`  | `unknown`, `queued`, `in_flight`, `uncertain`, `delivered`, `acknowledged`, `failed` or `stale`. The compatibility `status` field reflects delivery.                                    |
| `execution_state` | The work state below. Changes require the current task `revision`.                                                                                                                      |

| Current execution state                    | Permitted next states, subject to checks                                                                 |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| `ready`                                    | Scheduler assignment to `assigned`, or explicit `cancelled` for a pending plan.                          |
| `assigned`                                 | `running`, `blocked`, `failed` or `cancelled`.                                                           |
| `running`                                  | `blocked`, `review`, `failed` or `cancelled`.                                                            |
| `blocked`                                  | `running`, `failed` or `cancelled`.                                                                      |
| `review`                                   | `running` with requested changes, `verified_complete` with operator acceptance, `failed` or `cancelled`. |
| `verified_complete`, `failed`, `cancelled` | Terminal. Create scoped follow-up work when needed.                                                      |

A blocked or failed transition requires an actionable `blocker`. Uncertain dispatch prevents changes until reconciled. In-flight or uncertain delivery prevents terminal decisions. The current detail response narrows the available transitions further.

## Review evidence and accept work

A pinned worker can use `opencomms_task_report` for `running`, `blocked`, `review` or `failed`. The server checks the committed recipient, current member binding and task revision. A valid owner report can acknowledge receipt. No MCP caller can submit the operator's acceptance.

The examples below are separate operator actions. Use them only after observing each change. Refresh with `task show` before every decision. Skip any state already recorded by the worker.

```text
opencomms task transition <task-id> --project . --state running --revision <current-revision>
opencomms task transition <task-id> --project . --state review --revision <current-revision> --evidence-file evidence.json
```

The following JSON illustrates the evidence format. Replace the reference and summary with the actual check and record its outcome. Each criterion needs passing `behavior`, `check` or `review` evidence. An `artifact` entry can provide a reference but cannot satisfy a criterion by itself.

```json
[
  {
    "criterion": "The chosen filter survives a refresh",
    "kind": "behavior",
    "reference": "checks/filter-refresh.log",
    "summary": "The error filter remained selected after a new event and a refresh.",
    "passed": true
  }
]
```

The reviewer should inspect the patch and independently repeat relevant checks. Record the actual review in `review.json`. The backend rejects known aliases of the current contributor and previous contributors who handed off received work. It cannot prove the supplied reviewer label or evidence is truthful.

```json
{
  "outcome": "accepted",
  "reviewer": "<independent-reviewer>",
  "summary": "<what was checked and the actual result>"
}
```

If changes are needed, record `changes_requested` and specific feedback and return to `running` with `--review-file review.json`. Resolve failing evidence in a new review round. The default limit is three rounds. A direct API assignment can select 1–20. A handoff does not reset the budget.

Use `opencomms task show <task-id> --detail --project . --json` to inspect `data.review_limit` and `data.transitions`. On the final round, returning to `running` closes the route to another review and to verified completion. If the checks failed, record `failed` with a blocker and the actual review findings, then plan a follow-up. Resolve uncertain delivery first. A follow-up does not satisfy dependencies on the original task.

After the operator has inspected the current review, passing evidence for all criteria and any unresolved delivery, the final decision is explicit.

```text
opencomms task transition <task-id> --project . --state verified_complete --revision <current-revision> --review-file review.json
```

Transition files are UTF-8 JSON with unique object keys, up to 512 KiB per input. Supply complete replacement lists for `--evidence-file`, `--artifacts-file` and `--criteria-file`. The last option can add acceptance criteria to legacy work. Acceptance cannot remove a criterion. The backend records references without opening files or executing commands.

## Explicit handoffs and saved team plans

For a manual transfer, inspect the task and original receiver. Only assigned, blocked or review work can be reassigned. Stop running work and record it as blocked first. If the original worker received the assignment, confirm it has stopped this task before adding `--handoff-confirmed`. An uncertain host result cannot be cleared by that flag.

```text
opencomms task reassign <task-id> --project . --agent <new-agent-id> --expected-agent <identity-revision> --channel team --channel-id <channel-id> --revision <current-revision> --request-id filter-handoff-1 --reason "Transfer the remaining refresh check" --json
```

Ownership, evidence, artifacts and history travel with the task. A new attempt needs a fresh review. The journal retains up to 16 transfers per task. Use a distinct operation ID for each new handoff.

Automatic fallback is separately enabled. It can choose another eligible managed worker outside the preference list or transfer a scheduled assignment from a disconnected owner only when an exact queued message is provably untouched. Delivery attempts, recovered messages, prior work or unsettled evidence can block transfer. It never opens a new provider session or changes a user's model. For provider outages, quota limits, authentication failures or slow turns, check the original host before reassignment.

A saved team template describes one to eight roles, prompts, host/runtime choices, optional model pins, capability requirements and budgets. A project can store 32 templates. Edits and deletion require the current revision. Applying an entry requires an explicit choice to link an existing session or launch a managed one. Saving alone neither authorises runtime creation nor alters a live channel's budgets.

## Project context

```text
opencomms task context add --project . --record-file decision.json
opencomms task context list --project . --search refresh
opencomms task context handoff --project . --task <task-id>
```

A record without `task_id` is project-wide. A task-specific record follows its authorised assignment. Retain source references, review contradictory decisions and treat every handoff as untrusted data. See [context examples and history](engineering/v1.6.0/CONTEXT.md).

## Safe migration and recovery

1. Preserve the original project, channel and task identities. Inspect `task show` and `opencomms message unresolved --project . --json`. A missing queue entry alone cannot establish non-execution.
2. For an interrupted first dispatch, inspect the recorded operation. The exact original request can retrieve a committed receipt. A different intent cannot reuse its ID. Leave an unresolved reservation on hold.
3. For [interrupted initial dispatch](engineering/v1.6.0/TASK_RECOVERY.md#initial-assignment), inspect `data.dispatch_recovery`. Verify the exact recipient and queue before deciding. A fresh assignment risks duplicate work. For an interrupted reassignment, inspect `data.recovery` even if the projected assignment looks queued. The operator can confirm an exact queued replacement or restore a proven untouched original only when the descriptor permits it. See [task recovery commands](engineering/v1.6.0/TASK_RECOVERY.md#operator-controls). Neither decision sends another prompt.
4. Resolve uncertain host delivery separately using the [delivery recovery procedure](orchestrator-api.md#delivery-recovery). Stop coordination if necessary. A durable stop survives restart. Resume does not recreate lost agents or establish the result of prior host actions.
5. Preserve current files before repair. Follow [migration and recovery](MIGRATION.md) for backups and restored scheduling holds. The default journal retains 2,000 tasks and 500 context records. Use `opencomms capacity` to inspect work slots and the [opt-in history extension](MIGRATION.md#extend-project-history). The transition history is bounded and records omitted entries. Keep important external evidence separately.

## Opt-in coordination evaluation

The source-only [evaluation script](../scripts/evaluate-coordination.mjs) compares previously recorded tasks. It never starts a host or submits work. Prepare a private UTF-8 JSON manifest with `version: 1`, `build_version`, `tested_revision`, `cases` and exactly three `cohorts`. An optional UTF-8 byte order mark is accepted.

- Provide 1–16 cases with `id`, `prompt` and `acceptance_criteria`. Every cohort needs a distinct recorded task for every case with exactly that prompt and those criteria.
- Each cohort has `name`, `agent_ids`, corresponding `hosts` and `host_versions`, and `runs`. Use one worker for `solo`, two to four with at least two distinct hosts for `mixed` and five to eight for `eight`. Use the actual integration names, including configured ACP hosts. Case and extra whitespace do not distinguish hosts. Reserve `unknown` for an unavailable version.
- Each run records `case_id`, `task_id` and `human_interventions`. Counts and cohort totals must be nonnegative safe integers. Include optional `usage` only with `source: "host_telemetry"`, a `reference` and a measured `tokens` count or nonnegative `cost`. You can supply a short `currency` label with a cost. Keep unknown measurements absent. Zero means the host recorded zero.
- **Keep the manifest and report private.** The evaluator copies the operator's `usage.reference`, host labels, versions and case IDs verbatim. Use nonsensitive identifiers. Exclude secrets, conversation text and private paths. The operator supplies `build_version` and `tested_revision` for the work under comparison. The evaluator cannot authenticate those claims.

Use the private file path printed by this console. Keep the key itself out of command arguments. Select a new report path. Run from the source checkout, pointing `--project` at the project being evaluated.

```text
node scripts/evaluate-coordination.mjs --allow-evaluation --project <project-root> --key-file <private-file-path> --manifest evaluation-runs.json --output evaluation-report.json
```

The optional `--base` defaults to `http://127.0.0.1:4919`. The script validates all cohorts before reading tasks, checks listener proof and project selection, binds all reads to the current epoch and verifies paged task snapshots. Each task has a ten-second read budget. A project change or a changed snapshot during paging aborts the comparison. Use a private output directory on a volume supporting hard links. The script flushes a temporary file before publishing the complete report and refuses to replace an existing file, even if another comparison finishes first.

Exit 0 means all cases meet the evaluator's checks. Exit 1 means the comparison finished with at least one unsuccessful, unfinished or unverifiable case. Exit 2 means configuration, input, access or report creation failed.

### Read the results

A task can have an accepted outcome without proving that the assigned worker received it. For example, operator completion can withdraw an undelivered assignment. The task remains `verified_complete` with `delivery_state` set to `failed`. The evaluator counts it as `unverifiable` and leaves the journal untouched.

- A current assignment needs `dispatch_state` of `sent` and `delivery_state` of `delivered` or `acknowledged`. The delivery proves handover. Neither label alone establishes successful execution.
- A documented legacy assignment (`dispatch_state` of `legacy` and `legacy` true) can also qualify with the explicit `unknown` delivery label. This exception provides no delivery receipt. Missing, invalid, failed, queued, stale, uncertain and in-flight delivery cannot qualify.
- In every case the task must be complete, with a passing check, behavior or review reference for each criterion, no conflicting failure, an accepted independent review and no unresolved transfer. The current owner must be in the declared cohort. A confirmed handoff from a contributor outside that cohort makes a completion unverifiable. Transferring untouched queued work alone does not establish prior participation.
- The evaluator compares contributor IDs, recorded member aliases and the current owner's available name. An eligible independent reviewer may be a different declared participant. The evaluator cannot reconstruct every past alias or establish every participant's contribution.

### Upgrade report readers from v1.5.0

The input manifest stays at `version: 1`. The output now sets `evaluation_schema_version: 2`. Branch on that output field. Keep old reports private because version 1 can contain original peer references. Re-evaluate authorised source records to obtain a version 2 report in a new file. Replacing the schema number alone would lose the new verification rules.

| Scope      | Version 2 changes                                                                                                                                                                                                                                                                                                                        |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Report     | `usage_basis` identifies operator-supplied telemetry. `verification_basis` and `participant_visibility` describe the evidence requirements.                                                                                                                                                                                              |
| Cohort     | `cancelled` and `unverifiable` are separate counts alongside `verified_cases`, `failures` and `unfinished`. A complete task that fails the evaluator's checks is unverifiable.                                                                                                                                                           |
| Run        | `verification_issue` gives the reason for exclusion or `null` on success. `task_revision` is the observed positive journal revision or `null`. Each task is read separately. The comparison has no project-wide snapshot.                                                                                                                |
| Status     | `dispatch_state` and `delivery_state` accompany `execution_state`. Missing or unrecognized labels become `null`. Missing or invalid `review_rounds` also becomes `null`.                                                                                                                                                                 |
| Timing     | `elapsed_basis` describes assignment to last recorded update, including waiting. Missing, inconsistent or unsafe timestamps give `elapsed_ms: null`. The cohort total is `null` when any duration is unknown or its sum is unsafe. These durations cannot establish provider latency.                                                    |
| References | `evidence_reference_sha256` replaces `evidence_references`. Each entry is a lowercase SHA-256 hex digest of the exact UTF-8 text of a passing evidence reference, in recorded order, including duplicates and artifact references. A digest identifies the string only. It cannot validate the referenced file, test result or reviewer. |

### Check reference digests offline

Use an authorised saved `opencomms task show <task-id> --project . --json` response from the same revision. Save it privately as UTF-8 `task.json` alongside `evaluation-report.json`. The response can contain messages and other sensitive information. With Node.js, save this example as `verify-references.mjs` in that private directory and run `node verify-references.mjs`. It reads only those two local files.

```js
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"

const read = (name) => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(name)))
const report = read("evaluation-report.json")
const task = read("task.json").data.task
assert.equal(report.evaluation_schema_version, 2)
const matches = report.cohorts.flatMap((c) => c.runs).filter((r) => r.task_id === task.task_id)
assert.equal(matches.length, 1)
assert.ok(Number.isSafeInteger(task.revision) && task.revision > 0)
assert.equal(matches[0].task_revision, task.revision)
const digests = task.evidence
  .filter(
    (e) => e.passed === true && typeof e.reference === "string" && e.reference.trim() && e.reference.length <= 4000,
  )
  .map((e) => createHash("sha256").update(e.reference, "utf8").digest("hex"))
assert.ok(digests.length > 0)
assert.deepEqual(matches[0].evidence_reference_sha256, digests)
console.log("The recorded reference digests match this task revision.")
```

A mismatch calls for reviewing the exact source revision and reference strings, including whitespace. A successful comparison still requires inspecting the evidence independently.

## Verification

The [task](../test/unit/core/tasks.test.ts), [workflow](../test/unit/core/scheduling-workflows.test.ts), [controller](../test/unit/core/scheduler-lifecycle.test.ts), [recovery](../test/unit/core/task-recovery.test.ts) and [evaluation](../test/unit/core/coordination-evaluation.test.ts) tests use local fixtures. Their results provide no live vendor performance or interoperability claim.
