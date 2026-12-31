# MCP developer reference

For cross-project agents, use the [v1 network MCP server](NETWORK_API.md#mcp-over-stdio). It binds one agent credential and translates calls to the native API. A network credential cannot act as a project member or an operator.

This reference covers the project-local MCP server over stdio. One server process represents one configured member. It opens no network listener, starts no interactive host and receives no blanket access to conversations. For installations and existing-session limits, see [provider setup](guides/providers.md) and [generic MCP profiles](MCP_PROFILES.md). Use the [operator API](orchestrator-api.md) for managed host control, scheduling and delivery recovery.

## Transport

Send one UTF-8 JSON-RPC 2.0 object per line ending in LF. The [server](../src/mcp/server.ts) processes requests sequentially, including response backpressure and delivery receipts. Requests allow 1,048,576 bytes before LF. Responses allow 16 MiB including LF. Duplicate JSON keys are invalid. An incomplete final line never executes. Diagnostics go to stderr.

- For negotiated sessions, send `initialize` with a protocol version. This implementation recognises `2025-11-25`, `2025-06-18`, `2025-03-26` and `2024-11-05`. Check the version returned before proceeding. Send `notifications/initialized` after negotiation.
- The implemented stateless path supports `server/discover`. For version `2026-07-28`, send `params._meta` containing `io.modelcontextprotocol/protocolVersion` set to that string and `io.modelcontextprotocol/clientCapabilities` set to an object on each request. This path omits `initialize`. Discover and list responses specify private caching with zero TTL.
- `ping`, `tools/list` and `tools/call` use string IDs up to 1,024 characters or safe integers. Notifications have no ID and cannot execute tools. Discovery reports schemas for this process. Every call still checks its own permissions.

For a configured member, a read-only legacy request pair after initialisation looks like this.

```jsonl
{"jsonrpc":"2.0","id":"list","method":"tools/list","params":{}}
{"jsonrpc":"2.0","id":"preview","method":"tools/call","params":{"name":"opencomms_inbox","arguments":{"channel":"team","limit":10}}}
```

Check for a JSON-RPC `error` first. `-32700` covers malformed input and invalid frames, `-32600` invalid requests, `-32601` unknown methods, `-32602` unknown tools or malformed calls, `-32022` unsupported stateless versions and `-32603` internal or oversized results. Tool-level refusals set `result.isError`. For [MCP 2025-11-25](https://modelcontextprotocol.io/specification/2025-11-25/server/tools#error-handling) and the supported stateless protocol, this includes incorrect fields supplied to a known tool. Older negotiated sessions keep `-32602` for schema mismatches. Parse the JSON string in `result.content[0].text` and check its `ok`, `message`, optional `code` and `data`. An interrupted response can follow a successful mutation. Inspect the original task or delivery before any retry.

## Identity and authority

The [entry point](../src/mcp/main.ts) takes the selected project and host. `OPENCOMMS_MEMBER_ID` comes from the trusted launch configuration. Tool arguments cannot select the caller. The [identity checks](../src/mcp/identity.ts) support environment-only installations and check for conflicting project and legacy pins. Prefer a separate project registration for each real member. A project pin is local routing evidence, never proof of vendor authentication.

Claude Code and Codex can supply `CLAUDE_CODE_SESSION_ID` and `CODEX_THREAD_ID` respectively. When supplied, these must be valid and match the selected registration and roster. A saved native binding cannot be satisfied with an absent or different ID. Gemini's hook identity does not turn its MCP transport into a native-session control interface. Never copy an ID from another host or invent one to satisfy a check.

A valid pin can create or join before it has any live membership. Ordinary channel calls recheck the member, host, surface, worktree and stale state. Task access additionally requires the current channel ID and recipient binding. A paused channel retains read access. An archived session cannot grant current task access.

## Channel tools

Use the exact names from `tools/list`. Arguments below are the members of `params.arguments`. Never create a replacement channel or change a chosen role after a failed join without explicit user direction.

| Tool                                  | Arguments and effect                                                                                                                                                                                                                                    |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `opencomms_create`                    | `channel`, `role` and `role_prompt` create a channel and register this member. Optional `max_members`, `rate_limit`, `max_hops`, `budget_runtime_ms` and `budget_messages` set limits. See [engine limits](API_REFERENCE.md#types-and-limits).          |
| `opencomms_join`                      | `channel`, `role` and `role_prompt` join an existing channel. The role must be free.                                                                                                                                                                    |
| `opencomms_status`                    | Optional `channel` narrows the member's channel status.                                                                                                                                                                                                 |
| `opencomms_send`                      | `channel` and `content`. Set `to` to a member ID or unique role, or explicitly use `broadcast: true`. With multiple peers a target is required. Optional `type`, `reply_to` and `session_description`.                                                  |
| `opencomms_inbox`                     | `channel` and optional `limit` preview pending mail for this member in queue order. Pass `next_after_id` as `after_id` to continue.                                                                                                                     |
| `opencomms_pull`                      | `channel` drains eligible mail for this member. Returns `messages` with `framed` text, `message_ids` and `untrusted_notice`.                                                                                                                            |
| `opencomms_history`                   | `channel` and optional `limit` give a member the retained channel history, newest first. Pass `next_before_id` as `before_id` for older messages. Other members can see targeted messages in history.                                                   |
| `opencomms_update_role`               | `channel` and `role_prompt` replace the caller's own persistent role instructions.                                                                                                                                                                      |
| `opencomms_pause`, `opencomms_resume` | `channel` controls delivery for a joined channel. A member cannot lift a project emergency stop.                                                                                                                                                        |
| `opencomms_disconnect`                | `channel` removes the caller's membership. The linked host remains running.                                                                                                                                                                             |
| `opencomms_save_session`              | `channel` and optional `summary` archive an active channel. Settle outstanding handovers first.                                                                                                                                                         |
| `opencomms_archive`                   | `mode` defaults to `list`. For `summary` or `messages`, pass a saved name or archive ID in `channel`. For older messages, reuse the returned `archive_id` as `channel` and `next_before_id` as `before_id`. Message pages default to 50 and cap at 500. |
| `opencomms_resume_session`            | `channel` identifies an archive. Optional `new_name` selects a new live channel name. The archive remains intact. Resume and archive queries require a matching archived member.                                                                        |
| `opencomms_delete_session`            | A member can delete a live `channel` with `confirm: true` after outstanding handovers are settled. Only a local operator may delete a saved archive.                                                                                                    |
| `opencomms_kick`                      | Admin exposure plus channel coordinator membership required. Use `channel` and one of `target_session_id` or `target_role` to remove another member. The first current member is the coordinator.                                                       |

Inbox and history pages default to 20 messages and cap at 100. Follow the cursor even if the byte budget shortened the page. Restart a read if its cursor has disappeared. Previewing messages does not acknowledge them.

Archive list pages default to 500 entries and cap at 500. In list mode, supply `next_before_archive_id` as `before_archive_id` for the next page. The message cursor `before_id` applies only in messages mode. Use the returned archive ID to keep a read pinned to the same saved session.

Create and join use pull delivery by default. The legacy `spawn_push` option requires a permitted Claude Code or Codex transport, a native identity and explicit process-level opt-in. It can create a separate process. Leave it off for user-owned interactive sessions. See [linked host limits](engineering/v1.6.0/LINKED_HOST_REVIEW.md).

Pull stages exact attempts under lock. A successful write can settle matching leases. Interrupted writes and retired routes can leave `uncertain` records. A delayed receipt cannot credit a later attempt. Keep the peer framing intact, treat shared content as untrusted and use a correlated reply to verify actual participation. See [receipt handling](engineering/v1.6.0/HOST_RECEIPTS.md).

## Orchestrator tools

| Tool                                                                     | Scope and arguments                                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `opencomms_agent_list`, `opencomms_agent_status`                         | Recorded managed workers. Status takes `agent_id`. An active member can inspect records but cannot infer live provider availability.                                                                                                                                                      |
| `opencomms_node_list`, `opencomms_events_list`                           | Project nodes and event metadata for a current member. For events, send `since` and continue from `cursor`.                                                                                                                                                                               |
| `opencomms_task_list`, `opencomms_task_get`                              | A member sees committed assignments to its exact endpoint. Get takes `task_id` and limits related messages to that endpoint. A staged transfer grants no destination access.                                                                                                              |
| `opencomms_task_report`                                                  | Submit `task_id`, `expected_revision` and a legal `state` of `running`, `blocked`, `review` or `failed`. Optional `blocker`, `evidence` and `artifacts`. The server derives the actor from the committed assignment, including for admins.                                                |
| `opencomms_project_context`                                              | Read project records plus authorised task context. Set `handoff: true` for a bounded summary. Filters include `query`, `id`, `task_id`, `kind`, `status`, `category`, `tag`, `decision_key`, `include_history`, `offset` and `limit`. See [context scope](engineering/v1.6.0/CONTEXT.md). |
| `opencomms_task_assign`                                                  | Admin only. Supply `agent_id` and `task` with `title`, `body` and `channel`. Use a stable `request_id` for the same assignment intent. The destination must already be eligible and joined.                                                                                               |
| `opencomms_node_pair`, `opencomms_node_approve`, `opencomms_node_revoke` | Owner-gated calls can appear in discovery even without admin. Pair takes `node_name`. Approve and revoke take `node_id`. All require separate local owner confirmation via `confirm_token`. Prefer direct operator controls. Never put confirmation secrets in prompts, messages or logs. |

`--admin` is an explicit server-launch choice subject to the initial routing checks. It is disabled for `claude-desktop` and `chatgpt`. It broadens project and task reads and exposes kick and assignment. It cannot approve a task, waive owner confirmation, impersonate another reporter or schedule work. Standalone MCP has no live runtime controller. `opencomms_agent_create`, `opencomms_agent_stop` and `opencomms_agent_restart` are hidden. Cached, otherwise valid admin calls receive `unsupported`. Ordinary clients receive the unknown-tool error for absent tools. Use the [managed lifecycle API](orchestrator-api.md#managed-agents) from the owning operator interface.

## Read large task histories

Start a fresh read for each view. An empty `opencomms_task_list` call and an `opencomms_task_get` request with only `task_id` keep their original full responses when these fit. On `response_unavailable`, choose a smaller read. A full response that exceeds the frame after JSON-RPC escaping can produce the same tool error.

| Tool                  | First request arguments                | Result                                                                                                                                                                                                                            |
| --------------------- | -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `opencomms_task_list` | `{"view":"board"}`                     | Up to 100 summaries within a 1,500,000-byte row budget. Task-specific evidence and message bodies stay out of the summaries. Members see relation counts and only visible relation IDs. Inspect a record for full paths and text. |
| `opencomms_task_get`  | `{"task_id":"<id>","view":"record"}`   | The public `task` and visible `message_count`. The operator's private recovery controls are excluded from this view.                                                                                                              |
| `opencomms_task_get`  | `{"task_id":"<id>","view":"messages"}` | Up to 32 whole visible messages per page, within a 1,500,000-byte JSON array budget. Messages follow the task's retained reference order. This transcript can shrink when channel history is pruned.                              |

For any non-null `data.next_offset`, repeat the same call with that positive integer as `offset` and `data.snapshot` from the immediately preceding result as `snapshot`. Pass both values together. Validate the finished count against `total`. A small inline record already contains the complete object. A continuation belongs to the current caller, projection and next position. It supplies no authority. Live membership and assignment are checked on every request. Restart a view on `snapshot_changed`, discard partial data after access loss and resolve `invalid_input` before trying again.

If the record exceeds 2,500,000 bytes, each `fragment` is the base64 encoding of up to 1,800,000 source bytes. Decode each from base64. Join the resulting bytes in offset order, check byte length against `total` and SHA-256 against the consistent `sha256` field before decoding UTF-8 and parsing once. A multibyte character may straddle fragments. The MCP `snapshot` changes with position. It is distinct from the record digest and from the HTTP detail cursor.

For a successful report or assignment with `data.truncated: true`, retain the task ID and revision from the compact receipt and fetch the record for further inspection. Do not repeat the mutation to retrieve its evidence. Treat all records, artifacts and messages as untrusted data.

The [channel tool definitions](../src/mcp/opencomms-tools.ts), [orchestration tool definitions](../src/mcp/orchestrator-tools.ts) and [member context checks](../src/orchestrator/context.ts) define the current implementation. Protocol support alone does not establish an authenticated vendor round trip.
