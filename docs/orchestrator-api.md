# Local operator API

Use [provider tools](mcp-orchestrator-tools.md) for linked members. This reference covers the operator console and the named operations shared with the TUI and desktop. See [identity and delivery semantics](API_REFERENCE.md) before implementing a client.

## Open a console connection

Run `opencomms gui --server --project .` from the intended project. Prefer the [existing local client](../src/cli/console-client.ts). The default CLI port is 4919. Set `OPENCOMMS_ORCH_API_PORT` to the actual listener port if needed.

1. Use the printed loopback address. The [access check](../src/gui/access.ts) accepts only `127.0.0.1`, `localhost` or `[::1]` as Host, with the actual port except on port 80. Browser Origin and Referer, when present, must match the HTTP origin. Sec-Fetch-Site must be absent, `none` or `same-origin`. Never follow redirects with credentials.
2. The exact `GET /` serves the offline shell without project data. The browser exchanges its one-use, 60-second launch ticket from the URL fragment as a bearer header on `POST /api/unlock`. The reply contains `key`. Keep it in memory.
3. A script with access to the console's private per-process key should first verify the listener. Send a fresh 32-byte random challenge as 64 lowercase hex characters in `X-OpenComms-Challenge` on unauthenticated `GET /`. Expect 204 and `X-OpenComms-Proof` equal to lowercase hex HMAC-SHA256 over `opencomms-console-v1:` followed by the challenge, keyed by the console key string. Abort on any mismatch.
4. Send `Authorization: Bearer` followed by the key on API calls. Keep credentials out of URLs, logs and project files. Read `GET /api/workspace`, check `data.current_project` against the canonical project root and copy `data.project_epoch` to `X-OpenComms-Project` on subsequent calls. A supplied stale epoch is rejected. Writes after a project change require the current epoch. On a switch or restart, discard old snapshots and verify the project again.

## Requests and failures

The tables below follow [ACTION_ROUTES](../src/gui/contracts.ts). Replace each `:parameter` with one percent-encoded path segment. Place GET options in the query and mutation arguments in a UTF-8 JSON object with unique keys, up to 1,000,000 bytes. Path arguments take precedence over body fields. Use `Content-Type: application/json` with a body.

- Check HTTP status and `ok`. A normal result can include `message`, `data`, `code` and `error`. Capability failures can include `error.state` and `error.recovery`. Early rejections can omit these details.
- A nonsecret `X-OpenComms-Operation-Id` of 1–128 ASCII letters, digits, underscores or hyphens can correlate a request. Otherwise the server generates an ID. Check `X-OpenComms-Request-Id` and the JSON `request_id` against the supplied operation ID. Treat a mismatch on a write as uncertain. A transport ID gives no general replay protection. Where supported, retain the original intent and durable body `request_id` separately.
- Common responses include 400 for invalid input or a refused operation, 401 for failed authentication, 403 for client or permission checks, 404 for an unknown route or resource, 409 for a missing or changed project, 413 for an oversized body and 429 for excess event streams.
- A timeout, broken stream, malformed or contradictory reply, or server failure after issuing a write can leave its outcome unknown. Inspect the task receipt, roster, delivery attempts or managed process first. Never automatically resend a write or silently switch projects.

## Desktop and TUI

Native startup validates the sidecar announcement with `hello` set to `opencomms-coordinator`, `protocol: 1`, `version` and the `api` allowlist. The host acknowledges with `{"hello_ok":true}` before issuing commands. The sidecar accepts sequential UTF-8 JSON lines with a nonempty string `id` up to 128 characters, a named `cmd` and an `args` object. Requests allow 1,000,000 UTF-16 code units before LF and 4,000,000 bytes including LF. Include `args.__workspace_epoch`. A large read can return `response_unavailable`. An oversized mutation reply can return `outcome_uncertain` with `outcome: "unknown"`.

On the serial bridge, `runtime_provider` can acknowledge a slow check with `data.provider_check_pending`. Collect that ID once on the same connection using `runtime_provider` with `{"action":"check_result","check_id":"<id>"}`. While still pending, the same ID is returned. A worker `runtime_agent` control can return `data.control_pending` with the value `stop` or `restart`. Inspect `runtime_state` for that agent and its notifications. Never repeat the operation to collect its result. See [desktop checks and worker controls](RUNTIME.md#desktop-checks-and-worker-controls) for time limits and recovery.

The native webview can request only approved operations. The TUI dispatches [the same commands](../src/orchestrator/bridge.ts) in process. Neither needs an HTTP listener. Use the path variable names below as direct fields of `args`. Two additional bridge reads are `session_detail` with `name` and optional `channel_id`, and `integrations_list` for marker information. HTTP-only endpoints are noted separately.

## Network operations

The [network routes](../src/gui/contracts.ts) are authenticated local operator functions. They work before project selection. They share [one operator per console](../src/gui/network.ts) across project changes. A remote agent should instead use the [agent SDK](NETWORK_API.md#agent-operations) or its MCP bridge. Keep the console key private.

| Local HTTP | Desktop and TUI command | v1 operation |
| --- | --- | --- |
| `GET /api/network` | `network_status` | `node.status` with agent credential paths withheld |
| `GET /api/network/profile` | `network_profile` | `profiles.export` for the specified `agent` and `client` |
| `GET /api/network/history` | `network_history` | `node.history` for a channel with optional `after` and `limit` |
| `GET /api/network/tasks` | `network_tasks` | `node.tasks` for a channel with optional `filter`, `after` and `limit` |
| `POST /api/network` | `network_action` | An allowlisted owner change with `method` and `params` |

Read `data.policy` from status. For every other route include `policy` as a query parameter on reads or in the JSON body on writes. Send no query parameters on the POST. Every change needs `params.confirm: true` after a review. The following example assumes an independently reviewed, initialized node.

```json
{
  "policy": "REPLACE_WITH_CURRENT_POLICY",
  "method": "channels.create",
  "params": { "channel": "studio/dev", "confirm": true }
}
```

If a change conflicts, refresh and review membership and policy again. Request identifiers correlate responses. They cannot authorize or safely replay a mutation. A targeted profile export can include a private credential path. Only the owning process stops its listener. See [operator methods and recovery](NETWORK_API.md#local-operator-api) for details.

## Project and diagnostics

| Named command           | HTTP                                 |
| ----------------------- | ------------------------------------ |
| `capabilities`          | `GET /api/capabilities`              |
| `workspace_state`       | `GET /api/workspace`                 |
| `workspace_select`      | `POST /api/workspace`                |
| `workspace_changes`     | `GET /api/workspace/changes`         |
| `integrations_overview` | `GET /api/integrations`              |
| `integration_bootstrap` | `GET /api/integrations/bootstrap`    |
| `integration_action`    | `POST /api/integrations/:id/:action` |
| `diagnostics`           | `GET /api/diagnostics`               |
| `diagnostic_export`     | `GET /api/diagnostics/export`        |
| `emergency_stop`        | `POST /api/emergency-stop`           |

`capabilities` returns `contract_version` and `actions`. Each action reports `supported`, `unsupported`, `not_configured`, `authentication_required`, `permission_denied`, `temporarily_unavailable` or `execution_failed`. Capability flags describe the current controller. Consult the [six verification stages](CAPABILITIES.md) before claiming a working provider.

- Select an existing project with `path`. Selection affects the whole console and can be refused while it owns managed runtimes. HTTP also supports `POST /api/workspace/browse` for the Windows picker. Git changes are advisory. Check `partial` before relying on coverage.
- Select an integration's allowed `install`, `update`, `repair`, `verify` or `uninstall` action. Pass `expected: {status, installed_version}` from the last observation to guard against intervening changes. Review [project installation scope](guides/providers.md).
- A surviving host record with missing project files can report `broken` and offer `repair`. Refresh the view if a previously selected `install` is refused. Older callers that omit `expected` can still install in cases previously treated as absent when only a record survives. Project, version and file ownership checks still apply. A shared MCP server alone does not establish which host was configured.
- Export redacted diagnostics locally. Do not share project state or raw runtime output. Use `{}` to stop coordination durably, `{"interrupt_managed":true}` to additionally request best-effort managed interruption or `{"resume":true}` to resume. Stopping cannot recall work already accepted by a host.

## Channels

| Named command          | HTTP                                                  |
| ---------------------- | ----------------------------------------------------- |
| `sessions_list`        | `GET /api/sessions`                                   |
| `session_create`       | `POST /api/sessions`                                  |
| `session_members`      | `GET /api/sessions/:name/members`                     |
| `session_join_command` | `GET /api/sessions/:name/join-command`                |
| `member_role`          | `POST /api/sessions/:channel/members/:member_id/role` |
| `member_remove`        | `POST /api/sessions/:name/members/remove`             |
| `session_limits`       | `POST /api/sessions/:channel/limits`                  |
| `session_pause`        | `POST /api/sessions/:name/pause`                      |
| `session_unpause`      | `POST /api/sessions/:name/unpause`                    |
| `session_save`         | `POST /api/sessions/:name/save`                       |
| `session_resume`       | `POST /api/sessions/:name/resume`                     |
| `session_delete`       | `DELETE /api/sessions/:name`                          |

`sessions_list` returns `live` and `archived`. Use the selected `channel_id` for scoped reads and writes. For guarded changes, supply `expected_lifecycle` as `active` or `saved` and, for a live roster, `expected_roster` from `roster_revision`. Never silently substitute a channel with the same name.

- Create with `name` and optional `max_members`, `max_hops`, `rate_limit`, `budgets` and `worktree_agent_id`. The operator does not join as a member. `session_join_command` takes optional `host` and `role` and returns setup guidance.
- Update limits as flat fields. See [engine limits](API_REFERENCE.md#types-and-limits). Use `max_runtime_ms` from 60,000 to 2,592,000,000 and `max_delivered_messages` from 1 to 1,000,000. Set either budget to `null` to clear it.
- Edit a linked member's `role` and optional `role_prompt` only after settling pending handovers. Remove with `confirm: true` and one of `target_session_id` or `target_role`. Pause and unpause affect the selected channel.
- Save with an optional `summary`. Resume by archive ID with optional `new_name` to create a fresh channel. Delete requires `confirm: true`. Inspect unsettled messages first.

## Delivery recovery

| Named command      | HTTP                                       |
| ------------------ | ------------------------------------------ |
| `messages_list`    | `GET /api/sessions/:channel/messages`      |
| `message_send`     | `POST /api/sessions/:channel/messages`     |
| `delivery_resolve` | `POST /api/deliveries/:message_id/resolve` |

A timeline accepts `limit` from 1 to 500, default 100, optional `search` up to 256 characters and `channel_id`. The latest page is ordered oldest first. For an earlier page, pass `next_before_id` as `before_id`. Respect byte-limited pages and preserve the untrusted content notice. Send `content` with one exact member ID in `to` or explicit `broadcast: true`. A broadcast may pin `expected_recipients` to the list of non-stale member IDs. `reply_to` links a response to its parent.

`GET /api/sessions/%40unresolved/messages` is a reserved, project-wide recovery collection. For the bridge use `messages_list` with `channel: "@unresolved"`. Only `limit` and `before_id` control the view. It includes in-flight and uncertain records even when the channel has gone. It omits message bodies, starts with the newest entries and returns `messages`, `total`, `next_before_id` and `guidance`. Cursors are opaque. Never use a cursor as a message ID.

Inspect the original receiver before acting. Wait for a live delivery owner. Leave an ambiguous result on hold. For a resolvable row, use its exact `message_id`, `expected_attempts` equal to the observed `attempts`, `confirm: true` and a permitted `decision`. Use `accepted` for independently verified handover or `reject` to end delivery. Omit channel guards if the original channel is gone. The recovery collection never offers `retry`. Consider retry only from the original live channel after verifying non-delivery and the exact recipient. Retired or changed routes remain blocked. Under the project lock the coordinator checks both emergency stop records, recovery flags, the channel pause, remaining budget and current recipient before a retry can enter the queue. Verified acceptance or rejection can still be recorded during a stop when the channel store is healthy.

## Managed agents

| Named command        | HTTP                                                                 |
| -------------------- | -------------------------------------------------------------------- |
| `agents_list`        | `GET /api/orchestrator/agents`                                       |
| `agent_create`       | `POST /api/orchestrator/agents/create`                               |
| `agent_link`         | `POST /api/orchestrator/agents/link`                                 |
| `agent_stop`         | `POST /api/orchestrator/agents/stop`                                 |
| `agent_restart`      | `POST /api/orchestrator/agents/restart`                              |
| `agent_recover`      | `POST /api/orchestrator/agents/recover`                              |
| `permissions_list`   | `GET /api/orchestrator/agents/:agent_id/permissions`                 |
| `permission_respond` | `POST /api/orchestrator/agents/:agent_id/permissions/:permission_id` |

Create only an authorised managed runtime. Supply `name`, `role` and `role_prompt`. Optional choices include `host`, `model`, `required_capabilities`, `isolated_worktree` and `node_id`. The public controller runs local workers. OpenCode is the default and needs a configured or supplied `provider/model` pin. Configured Codex App Server accepts an optional native model ID. ACP uses the configured executable and its model. These operations cannot attach to an existing interactive Codex or Claude session.

- Inspect the record before acting. HTTP also offers `GET /api/orchestrator/agents/:agent_id`. Use `agent_id` and the observed `identity_revision` as `expected_agent` when stopping, restarting, linking, assigning or answering permissions. For linking, include `channel` and the current channel and roster guards.
- Stop accepts optional `force`. Restart attempts to resume the recorded binding. Creating a replacement when the original cannot resume requires explicit `allow_replacement: true`. The designated lead is protected. Inspect the returned lifecycle result before scheduling work.
- An unsupported permissions view differs from an empty pending list. To answer a specific prompt, supply `response` as `allow` or `deny` and `expected_permission` from its `request_revision`. Refresh if the worker or prompt changed. Never infer approval from a timeout.
- Agent status is recorded state. For dispatch readiness, match the agent ID and identity revision against the [scheduler observation](#scheduling). Unknown or unavailable workers cannot receive an automatic assignment.

### Interrupted managed operations

A process may exit after reserving a create, stop or restart, even after recording a native identity or new status. Inspect `lifecycle_recovery` in the agent list or HTTP record. A null value means there is no pending operation. The descriptor includes `kind`, `operation_id`, `at` in Unix milliseconds, `revision`, `eligible` and `reason`. The original create request ID can be absent. Its fallback operation ID is the managed agent ID.

1. Check the original coordinator and host directly. Verify what happened to the operation and any outstanding work. Leave linked sessions running.
2. A valid decision requires a local managed worker, verified exit of the recorded coordinator and vacant runtime ownership. A shared OpenCode service must also be free. A missing owner record on an older booking, a reused PID, a live service, an unreadable receipt, invalid project state or a protected Lead keeps recovery unavailable. The operation remains held regardless of age. Preserve the original project and seek operator review of its files and backups if the identity cannot be verified.
3. For an eligible operation only, send `agent_id`, `expected_agent` equal to `identity_revision`, `expected_operation` equal to `lifecycle_recovery.revision` and `confirm: true`. This local operator operation is available during emergency stop. The coordinator checks identity, operation and ownership again inside the project lock. A changed booking returns `snapshot_changed` (HTTP 409).
4. Match `data.agent_id`, `data.operation_id` and `data.kind` to the original booking. Require `data.recovered: true` and `data.status: "failed"`. The project records the decision and clears the pending marker in one write. It retains membership, routing holds, worktree, task evidence and any recorded host ID. The actual host outcome stays unknown. The decision cannot resume, replace, abort, approve or replay anything. Inspect the current record and activity if the response is missing or inconsistent.

## Tasks

| Named command     | HTTP                                               |
| ----------------- | -------------------------------------------------- |
| `tasks_list`      | `GET /api/orchestrator/tasks`                      |
| `task_get`        | `GET /api/orchestrator/tasks/:task_id`             |
| `task_assign`     | `POST /api/orchestrator/tasks/assign`              |
| `task_transition` | `POST /api/orchestrator/tasks/:task_id/transition` |
| `task_reassign`   | `POST /api/orchestrator/tasks/:task_id/reassign`   |
| `task_recover`    | `POST /api/orchestrator/tasks/:task_id/recover`    |

Raw lists and single-task transcripts must fit the transport. Before output filtering and framing, the operator limits are 32 MiB on HTTP and 4,000,000 bytes on the bridge. An oversized legacy read returns `response_unavailable` (HTTP 413) without a partial list. The final transport frame also has its own size check. Read in pages when the records are large.

Use `view=board` and an optional `query` of up to 256 characters. The `matches` flag lets the client filter rows while retaining dependency information. For `task_get` use `view=detail`. This returns the public task record and up to 24 recent message excerpts of 4,096 UTF-16 code units each. Check `omitted_messages` and `truncated` before interpreting the excerpts. If `data.fragment` is present, concatenate the base64-decoded bytes from all pages, then decode UTF-8 and parse the JSON data. On both views, follow `next_offset` as `offset` with the same `snapshot` and query until the offset is null. On `snapshot_changed`, discard the partial read. Refetch detail after a `truncated` mutation receipt.

For a fragmented response, validate the contiguous byte offsets, unchanged total and SHA-256 `snapshot` over the assembled bytes. The interactive clients and `task show --detail` accept up to 32 MiB and 32 pages. Never apply actions to a partial record. When `review_limit` is present, display the explanation and use `transitions` to identify available choices. Resolve an uncertain delivery before attempting to close a task. A budget warning alone cannot authorise a transition.

For a large restored proof history, request `view=detail&history_offset=0`. After assembling that response, inspect `data.history_page`. Its `total` counts retained transitions only. Each group contains complete entries, chronological within the group, with the newest group first. If `history_page.next_offset` is non-null, send it as `history_offset` and pass `history_page.snapshot` as `history_snapshot`. Reset the byte cursor for this new group. Repeat both history parameters unchanged across its byte fragments. A malformed history selector returns HTTP 400, a stale cursor returns HTTP 409, and an unknown task returns HTTP 404.

The history snapshot is an opaque project-bound identifier covering the task revision, retained transitions and prior omission count. A change outside the displayed group still invalidates it. It is independent of the SHA-256 checksum for assembling bytes. Do not conflate either cursor with the task revision used to submit an action. If the server cannot fit a single transition, it returns `response_unavailable`. Preserve the [private journal](MIGRATION.md#oversized-task-histories) for inspection.

1. Assign with `agent_id`, a stable `request_id` and a `task` object containing `channel`, `title` up to 200 characters and `body` up to 90,000. Include top-level `channel_id` and `expected_agent` for the reviewed target. Optional task fields include `scope`, `dependencies`, `ownership`, `acceptance_criteria` and `max_review_rounds` from 1 to 20. File claims are advisory project-relative paths.
2. For a transition, send `actor_id: "operator"`, the current `expected_revision` and a legal `state` from [taskTransitions](../src/orchestrator/tasks.ts). Blocked and failed work require a `blocker`. Workers report their own progress through their bound host. Dispatch, delivery and execution are separate.
3. Each `evidence` entry records `criterion`, `kind`, `reference`, `summary` and `passed`. Include `review` with `reviewer`, `summary` and `outcome`. Returning from review to running needs `changes_requested`. Only the operator can record `verified_complete`, after an independent `accepted` review, verified dependencies and passing `check`, `behavior` or `review` evidence for every criterion. Artifact references alone cannot close a task.
4. Resolve an interrupted initial assignment only when `data.dispatch_recovery` permits it. Use `actor_id: "operator"`, `dispatch_id`, the inspected `expected_revision`, `confirm: true` and `decision` of `cancel_unpublished` or `confirm_queued`. The immutable resolution includes the dispatch ID and both revisions. Never mix selectors. See [initial assignment evidence](engineering/v1.6.0/TASK_RECOVERY.md#initial-assignment).
5. Reassign with the latest revision, new `agent_id`, `reason` and a fresh `request_id`. Only set `handoff_confirmed` after separately confirming the prior worker has stopped where required. An interrupted transfer needs the [recovery descriptor](engineering/v1.6.0/TASK_RECOVERY.md) on task detail. Recovery takes `actor_id: "operator"`, `handoff_request_id`, `expected_revision`, `confirm: true` and an eligible `decision` of `restore_previous` or `confirm_queued`. It checks exact existing queue evidence and never retransmits.

## Scheduling

| Named command         | HTTP                                    |
| --------------------- | --------------------------------------- |
| `scheduler_status`    | `GET /api/orchestrator/scheduler`       |
| `scheduler_configure` | `POST /api/orchestrator/scheduler`      |
| `task_plan`           | `POST /api/orchestrator/tasks/plan`     |
| `task_schedule`       | `POST /api/orchestrator/tasks/schedule` |
| `workflows_list`      | `GET /api/orchestrator/workflows`       |
| `workflow_create`     | `POST /api/orchestrator/workflows`      |

Scheduling is opt-in. A running project controller in the console, desktop or TUI drives automatic passes. Stored idle status alone is insufficient. Inspect `controller_active` and `workers`. Each observation reports `agent_id`, `identity_revision` and `availability` of `idle`, `busy`, `unknown` or `unavailable`. Missing or mismatched evidence is unknown. Even an idle worker must meet the task's role, capability, project and concurrency requirements.

A large status or workflow response can include `compact: true`. Affected rows mark `title_preview`, `description_preview` or `reason_preview`. Read the underlying task for full text and dependencies. When `eligible_agents_preview` is true, the first four ranked IDs (one when space is especially tight) appear in `eligible_agents`. Use `eligible_agents_total` and map each zero-based `eligible_agent_order` index to `workers[index].agent_id` for the complete order. Manual choices stay complete. Dispatch always uses the full ranking.

- Plan with `channel` and `description`. Options include `priority` from 0 to 100, higher first, `dependencies`, `ownership`, `acceptance_criteria`, `required_capabilities`, `required_role`, `required_model` and `preferred_agents`. Plan and workflow creation accept an optional durable `request_id`.
- Pass the current `policy_revision` as `expected_policy` to guard a configuration change. This optional guard binds the six stored settings. A mismatch returns `snapshot_changed` (HTTP 409) before the controller changes policy. Refresh and review the new settings.
- Configure `enabled`, `paused`, `concurrency` from 1 to 64, `fallback`, `retry_base_ms` from 5,000 to 60,000 and `max_attempts` from 1 to 5. Enabling or resuming can dispatch work immediately. Fallback requires independent permission and can transfer only provably undrained assignments.
- When `scheduler_status` reports `dispatch_hold`, use its `task_id` and `reason` to inspect the interrupted initial assignment. `ready` describes eligibility only. A general pass returns zero assignments and the hold. A named selection is refused. Read the [recovery requirements](engineering/v1.6.0/TASK_RECOVERY.md#initial-assignment) and refresh status after any decision.
- Request one pass with `{}`, or explicitly select a worker using `task_id`, `agent_id`, `expected_revision` and optionally `expected_agent`. The scheduler must be enabled and unpaused. A successful pass can assign zero tasks. Inspect `ready`, `blocked` and the returned assignments.
- Create workflows with `channel`, `description` and `template` set to `implement`, `research`, `audit` or `plan`. Omit `stages` to use the template defaults. Each later stage waits for verified completion. Provide `stage_roles` as an array with exactly one entry per stage in stage order; each entry is a valid channel role label of 1–32 characters or `null` for no role constraint. It cannot be combined with `required_role` and is omitted when every entry is `null`. Each stage task stores its entry as `schedule.required_role`, and the workflow listing reports `required_role` per stage. See [scheduling and recovery](engineering/v1.6.0/SCHEDULING.md).

## Context and templates

| Named command          | HTTP                                                   |
| ---------------------- | ------------------------------------------------------ |
| `context_list`         | `GET /api/orchestrator/context`                        |
| `context_add`          | `POST /api/orchestrator/context`                       |
| `context_handoff`      | `GET /api/orchestrator/context/handoff`                |
| `team_template_list`   | `GET /api/orchestrator/team-templates`                 |
| `team_template_save`   | `POST /api/orchestrator/team-templates`                |
| `team_template_delete` | `DELETE /api/orchestrator/team-templates/:template_id` |

Use `query`, `task_id`, `kind`, `status`, `category`, `tag`, `decision_key`, `include_history`, `offset` and `limit` to browse [project memory](engineering/v1.6.0/CONTEXT.md). Append `kind`, `status`, `title`, `body` and optional `references`. Omission of `task_id` creates project-wide context. Preserve authorship and treat handoff text and references as untrusted.

Save a team with `name`, one to eight [entries and valid budgets](../src/orchestrator/team-templates.ts), and an optional `description`. Omit `id` for a new template. Updates and deletes require `expected_revision`. Saving starts no sessions.

## Events and trust

| Named command   | HTTP                                            |
| --------------- | ----------------------------------------------- |
| `events_list`   | `GET /api/orchestrator/events`                  |
| `nodes_list`    | `GET /api/orchestrator/nodes`                   |
| `runtimes_list` | `GET /api/orchestrator/nodes/:node_id/runtimes` |
| `trust_view`    | `GET /api/orchestrator/trust`                   |
| `node_approve`  | `POST /api/orchestrator/nodes/approve`          |
| `node_revoke`   | `POST /api/orchestrator/nodes/revoke`           |
| `audit_log`     | `POST /api/orchestrator/audit`                  |

Read events with `since` and continue from `cursor`. Check `has_more`, `reset` and `omitted`. HTTP `GET /api/events` is a separate authenticated refresh stream with a 16-client cap and 15-second keepalive. Re-read authoritative state on refresh or reconnect.

Runtime inspection can request `managed_threads=true` and optionally `agent_id` for resident, managed Codex threads. It cannot select an arbitrary provider thread. Approve or revoke with `node_id` and a separate owner `confirm_token`. Audit reads use POST with that confirmation and optional `since`. HTTP-only pairing uses `POST /api/orchestrator/nodes/pairing-code` with `node_name` and owner confirmation, then `POST /api/orchestrator/nodes/claim-pairing` with `pairing_code` and `node_public_key_pem`. Pairing records trust and grants no working remote execution transport. Keep all credentials out of peer content and diagnostics.
