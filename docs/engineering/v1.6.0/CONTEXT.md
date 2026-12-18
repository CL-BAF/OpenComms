# Project memory and task handoff

OpenComms keeps up to 500 project context records by default, or 1,000 after an [operator-approved history extension](../../MIGRATION.md#extend-project-history), in the project-local journal. Existing entries retain their project-wide visibility. New entries can belong to one durable task. The operator records decisions and findings. Members read through their pinned OpenComms identity.

Treat every title, summary, evidence reference, artifact and peer report as untrusted data. A reference is a string. Reading context never opens it, executes a command, launches a provider, changes a task, grants permission or records operator acceptance. Verify the underlying evidence separately.

## Record a decision

Connect the CLI to the running local console for the intended project. Supply `--project` to check the selected workspace. In a project using a non-default console port, set `OPENCOMMS_ORCH_API_PORT` to that local port.

Save an operator-reviewed record in a local JSON file such as `decision.json`. Keep credentials, personal details and private conversations out of project memory.

```json
{
  "kind": "decision",
  "status": "accepted",
  "title": "Keep durable work in the project journal",
  "body": "Read current delivery receipts before resuming an interrupted task.",
  "category": "Architecture",
  "tags": ["persistence", "recovery"],
  "decision_key": "task storage",
  "references": ["docs/engineering/v1.6.0/SCHEDULING.md"],
  "request_id": "record-task-storage-v1"
}
```

```sh
opencomms task context add --record-file decision.json --project .
opencomms task context list --tag recovery --category Architecture --project . --json
opencomms task context handoff --decision-key "task storage" --project .
```

Use a new request ID for each distinct change. An identical operation can be retried with the same ID. Reusing an operation ID for different content returns an error. The journal stores a digest of the operation ID. The public read projection leaves that digest out.

| Kind         | Status     | Purpose                                                     |
| ------------ | ---------- | ----------------------------------------------------------- |
| `proposal`   | `proposed` | A suggested direction awaiting review                       |
| `decision`   | `accepted` | An operator-recorded choice                                 |
| `constraint` | `accepted` | An agreed limit                                             |
| `finding`    | `verified` | A recorded observation with at least one evidence reference |
| `question`   | `open`     | An unresolved question                                      |
| `rejected`   | `rejected` | A rejected alternative and its rationale                    |

A title can contain up to 200 characters and the body up to 8,000. Supply up to 32 references of at most 4,000 characters each. A new record must fit in 192 KiB of encoded JSON. Optional metadata includes a category of up to 48 characters and 12 distinct tags of up to 32 characters each. Decisions and constraints can specify a `decision_key` of up to 100 characters.

## Track history and scope

- Add `task_id` to restrict a record to an existing task. Omission creates a project-wide entry. A task reference in free text does **not** make a project-wide record private.
- Add up to 16 older IDs in `related_context`. A project record can refer to other project records. A task record may additionally refer to records in that task.
- To replace an earlier decision, append a record with the earlier record's ID in `supersedes`. Up to eight preceding records of the same kind and task scope may be superseded together. Read `historical`, `superseded_by` and `supersedes` to trace changes. The original text remains available. Duplicate IDs, missing tasks, forward links, cycles and links into another task's private context are rejected.
- A review hint appears when current accepted records of the same kind and task scope have the same normalised topic but different text. The topic is the explicit decision key or the title. Topic matching ignores case and repeated whitespace. Body comparison preserves case. These hints do not establish a semantic contradiction. Review each source, then explicitly supersede prior decisions if appropriate. Up to eight IDs are shown per link direction with totals for longer histories.

Use the real IDs returned by the task and context commands in place of the example variables below.

```sh
opencomms task context list --task "$TASK_ID" --project .
opencomms task context handoff --task "$TASK_ID" --history --project .
opencomms task context list --id "$CONTEXT_ID" --project .
opencomms task context list --search "storage recovery" --limit 10 --offset 0 --project .
```

## Search and resume

The coordinator builds an index from the caller's current visible snapshot. Metadata filters are intersected before matching text, so another task's private records cannot influence counts or conflict hints. Search is case-insensitive and uses Unicode compatibility normalisation. All search terms must occur across the record's body, title, metadata, IDs or references. No regular expressions or filesystem reads are involved. The query limit is 200 characters and 16 distinct terms.

| Named operation   | HTTP route                              | Result                                                           |
| ----------------- | --------------------------------------- | ---------------------------------------------------------------- |
| `context_add`     | `POST /api/orchestrator/context`        | Authenticated operator append, returning `record` and `replayed` |
| `context_list`    | `GET /api/orchestrator/context`         | Newest entries first in `records`, including history by default  |
| `context_handoff` | `GET /api/orchestrator/context/handoff` | Current `context`, `active_tasks` and links to detail operations |

Both read operations support `query`, `id`, `task_id`, `kind`, `status`, `category`, `tag`, `decision_key`, `include_history`, `limit` and `offset`. The CLI uses `--search`, `--task`, `--decision-key` and `--history` for the corresponding fields. Selecting an exact context ID includes its history unless explicitly disabled.

Lists default to 50 records and allow up to 100. Handoffs include up to 12 context summaries and 12 active task summaries, prioritising uncertain dispatch, blockers and review work. A selected closed task appears separately as `selected_task`. Each task summary can include execution and delivery states, revision, ownership, workflow stage, visible dependencies, acceptance criteria, recent evidence, artifact references and review status. Inspect the detailed task before acting.

List data is capped at 384 KiB and handoff data at 64 KiB to stay within the native transport limit. Follow `next_offset` until it is null to continue through records. Inspect `omitted_tasks` and the task list for additional work. Counts and truncation flags distinguish excerpts from a full record. Older large records keep their original references in the journal. If the project changes while paging, restart the search to obtain the latest ordering.

## Member access and verification

The MCP tool `opencomms_project_context` is read-only. Pass `handoff: true` for summaries. In normal member mode the server derives identity from the trusted host pin and current channel memberships. Caller-supplied identities are rejected. A live project member can read shared records. A private record requires the exact routing member and immutable channel ID of the committed assignment. A task handoff becomes visible to the destination only after the existing task journal reconciles with the channel envelope. An interrupted write alone grants no access.

A paused channel keeps read access and suppresses delivery. Saved channels and stale members cannot grant access. Reusing a channel name does not restore a previous channel's task authority. Existing explicit operator administration retains its broader project read scope.

The deterministic fixtures in [context-history.test.ts](../../../test/unit/core/context-history.test.ts) and [context-transports.test.ts](../../../test/unit/core/context-transports.test.ts) cover durable history, isolation, local OpenComms MCP stdio, CLI console verification, authenticated loopback requests and named native command dispatch. They exercise no paid models. A native command fixture establishes backend behaviour only. Installed desktop behaviour and authenticated provider interoperability require separate verification.
