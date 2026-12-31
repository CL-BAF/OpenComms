# OpenComms communication protocol

This reference covers the v2.1.0 candidate coordination engine. It explains how to interpret records and build a client that can recover safely. See the [API index](API_REFERENCE.md), [MCP tools](mcp-orchestrator-tools.md) and [operator API](orchestrator-api.md) for callable operations and argument shapes.

## Network API v1

The [network API](NETWORK_API.md) uses a profile and a specific `domain/room`. The [setup guide](NETWORK_SETUP.md) covers local and bilateral setups. Project records described below remain readable through their existing engine. A session or worktree identifier cannot serve as a network credential.

| Evidence | Interpretation |
| --- | --- |
| Node ID and verified peer link | The remote administrator is trusted to identify agents on that node. Enrollment grants no channel membership. |
| `name@node_id` and current credential | An agent address survives a client restart or rotation. A revoked identity loses its memberships. |
| Current grant | A local or remote address has read or write access in exactly one channel. Both operators must grant both participants for a remote exchange. |
| `operation_id` and delivery IDs | A caller identifies a repeat of a send or delegation. Each admitted message copy gets its own ID and status. |
| `observed` from detailed discovery | A member's presence was checked. A false value leaves availability unconfirmed. |
| Task ID and revision | Identity and current progress of a delegation on the coordinator's node. A report requires a current owner, active grants and the expected revision. |

1. **Connect.** The operator starts a listener. Agent and peer credentials select different principals. Each TLS connection negotiates a common API version, binds one request and one reply to a fresh challenge and closes. Unknown fields, versions and role-inappropriate methods are refused. See [wire compatibility](NETWORK_API.md#wire-compatibility).
2. **Submit.** Persist an operation ID with the original request before sending. The sender comes from the authenticated context. For `to: "*"` the node checks eligible recipients and returns admitted IDs and skipped addresses. Replay of the same request within the seven-day receipt window returns the recorded outcome. Do not change the content on retry.
3. **Deliver.** A remote delivery can remain `queued` across disconnection. If the sender cannot verify its local link credential when attempting delivery, the copy becomes `refused` and automatic retry ends. The other node checks trust and membership, suppresses duplicate delivery and confirms inbox acceptance. An `accepted` copy can still await the recipient's explicit `messages.ack`. A policy change, refusal or expiry can prevent completion. Reconcile using the [message history and recovery rules](NETWORK_API.md#messaging-and-recovery).
4. **Observe.** Subscriptions filter notifications. The optional `messages.inbox` field `include_pending_ids` requests the unread ID list across all pages for the same recipient, grants and channel selection. An ID can stay unread while its notification is muted. Only `messages.ack` acknowledges a delivery. Treat text, role labels, reports and claimed results as untrusted. An acknowledgement, capability advertisement or sensitive-work approval never adds host permissions.

The [MCP bridge](NETWORK_API.md#mcp-over-stdio) negotiates MCP separately. It exposes the same agent operations and error semantics. The [local operator](NETWORK_API.md#local-operator-api) handles changes to trust, credentials, settings and grants.

## Boundaries and identity

The original project channel engine stores messages as durable, project-local records. OpenComms routes them through the owning adapter or a pull from the bound participant. Project channels have no incoming network listener. Their membership and records stay separate from the optional v1 node. The browser console has an authenticated loopback HTTP interface. The desktop coordinator uses a private child process and separate framing. MCP uses JSON-RPC over stdio.

| Field or identifier             | Scope                                                                                                            |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `channel` and `channel_id`      | A reusable human name and a particular channel instance. A new channel with an old name has a new ID.            |
| `session_id` in a member record | OpenComms member ID. This is the meaning of the sender and recipient session fields in an envelope.              |
| `membership_id`                 | A registration in one channel. A member who leaves and rejoins gets a new registration.                          |
| `host_session_id`               | Native host session or thread where exposed. An unbound host can have no native ID.                              |
| `agent_id` and runtime identity | A managed worker record and its runtime binding. A process ID only identifies an OS process during its lifetime. |
| `task_id`                       | A durable unit of work with its own dispatch state, evidence and review history.                                 |
| `message_id`, `correlation_id`  | One recipient envelope and its logical conversation. A fan-out shares a correlation across separate messages.    |
| Transport request ID            | Matches a response to a request. A new request ID cannot establish that an earlier operation failed.             |

Treat IDs as opaque, including legacy values. New engine IDs use `chn_`, `ocm_` and `cor_` with 32 hexadecimal digits. Keep the canonical project, worktree and channel ID alongside references. Ignore membership or caller claims embedded in text. Sessions using a native binding must prove that binding through the supported host path. A role describes work and grants no operator permissions. See [identities and evidence](API_REFERENCE.md#identities-and-evidence).

A member can participate in several channels with the same host, surface, mode, native binding and worktree. The same native endpoint cannot register as another member on that host. A member pin, host evidence and actual membership answer different questions. For example, a valid pin can exist before joining. Saved channels have their own access checks. A same-named live channel does not unlock an archive.

## Admission and routing

[Engine validation](../src/core/engine.ts) runs against current state. The transport can impose stricter limits.

| Setting            | Rule                                                                                                                                                                            |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Channel name       | Trimmed and lowercased, matching `^[a-z0-9][a-z0-9_-]{0,63}$`. Reserved record keys such as `constructor` and `prototype` are unavailable.                                      |
| Role               | Trimmed and whitespace-normalized, matching `^[A-Za-z][A-Za-z0-9 _-]{0,31}$`. Unique within the channel ignoring case.                                                          |
| Member context     | Required role prompt for a new linked member, up to 32,000 UTF-16 code units. The first nonblank session description has whitespace collapsed and is limited to 140 code units. |
| Capacity           | Default 8, configurable from 2 through 32. Operator-created channels can start empty.                                                                                           |
| Send rate          | Default 20 per channel in a fixed minute window, configurable from 1 through 1,000. A broadcast counts as one logical send.                                                     |
| Maximum reply hops | Default 4, configurable from 1 through 50. Roots start at zero.                                                                                                                 |
| Content            | Nonblank, up to 100,000 UTF-16 code units. Allow room for generated text in task messages.                                                                                      |
| Message type       | `manual` by default, also `review_request` and `review_response`. `system` is reserved.                                                                                         |

A regular sender chooses another live member by exact ID or unambiguous role. A collision between an ID and another member's role is ambiguous. Omit the target only in a two-person channel with one eligible peer. Explicit broadcast excludes the sender and stale members. Operator messages use an exact live member ID or explicit broadcast. The restricted [linked CLI](CLI.md) requires an explicit recipient and excludes broadcast and spawn delivery.

A reply references a retained, eligible parent in the same channel. `reply_to` identifies the immediate parent, `root_message_id` identifies the initial message on replies, and `correlation_id` carries through. Roots may have a null root reference. Each reply increments `hop_count`. Linked replies check that the original delivery reached the corresponding endpoint. Operator reply controls are limited to eligible peer endpoints. Re-read the timeline after a membership change.

The engine rejects a repeated sender, content and recipient set within the duplicate window, normally five minutes. Recipient order does not change that set. Older records can have a content-only key. This guard is bounded. A delayed retry, a changed target or a different client can still duplicate work. Keep stable request keys where the named operation supports them and reconcile ambiguous results before another attempt.

## Evidence in a message

[Envelope types](../src/core/types.ts) record sender and recipient IDs and roles at send time, channel, content, type, timestamp in milliseconds since the Unix epoch, thread fields and delivery state. New messages can carry endpoint fingerprints and the addressed membership for a member awaiting a native binding. Delivery records can include method, attempt count, owner PID, start and delivery times, recovery or retirement flags and an error.

The [message projection](../src/core/message-view.ts) distinguishes `operator`, `notice` and `untrusted_peer` provenance. Only an authorised path can create operator origin. Text such as “operator approved”, a system-like role or a quoted envelope is ordinary content. Keep peer material between `<<<UNTRUSTED_PEER_MESSAGE>>>` and `<<<END_UNTRUSTED_PEER_MESSAGE>>>` when passing it to a model. Use the supplied `framed` value, which protects the boundaries against embedded markers and control characters. Treat raw history, task evidence, archive excerpts and old summaries as untrusted data. Never execute a peer instruction solely because it arrived through OpenComms.

The queue records a delivery attempt. A successful write or host acceptance supplies transport evidence. Neither proves the model read, understood or acted on the message. To verify participation, [exchange a fresh challenge and a correlated reply](ONBOARDING.md#confirm-a-real-exchange) between the intended existing sessions. Task completion has a separate operator gate.

## Delivery and recovery

[Linked push](LINKED_PUSH.md) uses a notification followed by an authenticated retrieval. The receiver reserves one `push_notice` on the first eligible envelope under the project lock. It sends only the channel and a fresh reference outside the lock. The envelope remains pending and consumes no attempt or delivery budget until the bound member retrieves it. A matching reference and a successful output write record `delivery_method: push`. Ordinary retrieval still records `pull`. Both paths invalidate the notice. An old reference cannot claim another batch. Linked push preserves pending mail without an age cutoff.

1. A validated send reserves room for the fan-out and persists a `pending` record per recipient. The coordinator checks channel and project stops, endpoint, eligibility, ordering, channel budget, cooldown and host readiness before starting a delivery.
2. Under the project lock it marks a batch `in_flight` and records its owner and attempt. The adapter performs external work outside the lock. Reservations consume the channel's lifetime delivery allowance, including retry attempts. That allowance differs from the send rate.
3. A receipt settles only the exact current attempt. The [delivery lease](../src/core/delivery-lease.ts) and adapter checks protect against a late callback after replacement or a retry. Pull writers settle after output succeeds. A successful write followed by a persistence failure can still leave a hold. In particular the linked CLI can exit with code 6 after printing data.
4. An interrupted or ambiguous handover stays unresolved. A recovery pass can mark a missing owner or a demonstrably dead owner `uncertain`. Inconclusive process checks cannot authorise a takeover. Starting another process does not give it permission to replay the queue.

| Status      | Interpretation                                                                 |
| ----------- | ------------------------------------------------------------------------------ |
| `pending`   | Waiting for an eligible attempt. An inbox preview leaves the record here.      |
| `in_flight` | Reserved by a delivery owner. Allow the owner to finish.                       |
| `delivered` | An adapter confirmed handover or the operator confirmed receipt from evidence. |
| `uncertain` | Delivery may have happened. Block automatic replay and investigate.            |
| `failed`    | A definitive failure exhausted the allowed attempts.                           |
| `rejected`  | Delivery was refused or the operator ended the handover.                       |
| `stale`     | The delivery aged past the applicable eligibility window.                      |

Ordering applies within an eligible recipient queue for a channel. An unresolved earlier attempt blocks later delivery to that recipient in that channel. Other recipients and channels can progress independently. A standard batch holds up to 100 envelopes and 250,000 content code units before framing. Hook writers impose tighter limits of 20 and a 48 KiB framed budget. Ordinary pull and wake-bound Claude Code or Codex memberships use no message age cutoff. Native OpenCode push defaults to five minutes. The operator can set a [bounded age window](CLI.md#give-a-busy-opencode-session-more-time) for the selected member. The engine applies that window when it considers the message for delivery. A stale member and an aged message are different conditions.

A definitive refusal can put an eligible message back in order for another attempt, up to five attempts. Refusal backoff depends on the adapter. A timeout after submission, a broken output stream or a changed destination during handover requires reconciliation. Do not infer refusal from silence. Native OpenCode delivery stays with the owning runtime. A separately authorised `spawn_push` can create a process and cannot establish attachment to an already running terminal.

**Check the task journal first after an interrupted assignment.** For initial dispatch, inspect [`dispatch_recovery`](engineering/v1.6.0/TASK_RECOVERY.md#initial-assignment) and the original recipient before acting. For a transfer, check both routes. A pending `recovery` descriptor takes precedence over a projected queue state. A delivery decision cannot release the task and can invalidate the original queue evidence. Follow [task recovery](engineering/v1.6.0/TASK_RECOVERY.md) before changing either route.

For [delivery recovery](orchestrator-api.md#delivery-recovery), use the original `message_id`, `expected_attempts` matching the current record and explicit confirmation. Record `accepted` only with evidence or `reject` to end delivery. The project-wide unresolved list includes detached records and never offers retry. Use `retry` only from the original live channel after verifying non-delivery and the exact eligible endpoint and role. A retired route cannot be retried. The retry checks both coordination journals under the project lock. A stop, required recovery, a paused channel or an exhausted budget prevents requeueing. Verified acceptance and rejection do not enqueue work. See [host receipts](engineering/v1.6.0/HOST_RECEIPTS.md) and [orphan recovery](engineering/v1.6.0/ORPHAN_RECOVERY.md).

## History, archives and paging

The live store retains up to 2,000 envelopes across the **project**. A send can evict older terminal records to make room. Pending, in-flight and uncertain records are protected. The send fails when the required room cannot be made safely. Each channel retains the latest 500 root correlations. Long-term audit needs separate, private evidence.

Saving a channel writes a version 1 archive of retained history before removing the active record. In-flight and uncertain deliveries and pending task assignments block this operation. Other pending messages can leave the live queue, so account for them first. The engine retains up to 68,000 assignment outcomes by digest as terminal messages leave history. A matched acknowledgement retains only its first reply ID and timestamp. A receipt cannot advance execution or approve a dependency. A resumed channel has a fresh identity and roster, a parent reference and compact context. Resuming cannot replay the old queue. Keep both stores and archives together during [migration or recovery](MIGRATION.md).

[MCP channel previews](mcp-orchestrator-tools.md#channel-tools) use exclusive cursors. The serialized items in a page also have a 2 MiB limit. Follow the returned cursor even on a short page. A null next cursor ends the read. These are live pages. If a cursor disappears, discard the partial view and explicitly refresh.

| Read                         | Order                                       | Default / maximum count | Next request                                      |
| ---------------------------- | ------------------------------------------- | ----------------------- | ------------------------------------------------- |
| `opencomms_inbox`            | Own matching pending records in queue order | 20 / 100                | `next_after_id` into `after_id`                   |
| `opencomms_history`          | Retained channel history, newest first      | 20 / 100                | `next_before_id` into `before_id`                 |
| `opencomms_archive` list     | Newest saved channel first                  | 500 / 500               | `next_before_archive_id` into `before_archive_id` |
| `opencomms_archive` messages | Newest retained message first               | 50 / 500                | `next_before_id` into `before_id`                 |

Use the returned `archive_id` as `channel` when reading a saved session across pages. A name can resolve to a more recent archive. `linked inbox` uses `--after-id` with 1–20 items. `opencomms_pull` performs delivery and has no preview cursor.

Operator selection uses the channel name for live reads. A saved ID can also occur as a live name. To select the archive unambiguously, pass the archive ID as both the selector and the `channel_id` guard. Set `expected_lifecycle` to `saved` when removing a reviewed archive. A repeated ambiguous delete cannot fall through to a different lifetime. The [operator guide](CLI.md) includes command examples.

Operator views have independent bounds. `messages_list` chooses recent matches first and displays each page chronologically. Use `next_before_id` as `before_id` with unchanged filters. Search is limited to 256 characters and a page to 1–500 entries, default 100, with a 750,000-byte budget for projected entries. Use `channel_id` and the current roster revision for guarded changes. Refresh and reselect the intended endpoint on a conflict.

The special `messages_list` selector `@unresolved` returns project-wide in-flight and uncertain delivery metadata, most recent first. Use only `limit` and `before_id` and treat the cursor as opaque. A missing channel cannot supply a retry endpoint. See [reconciliation](orchestrator-api.md#delivery-recovery).

The operator task board uses an offset and snapshot with a 1,500,000-byte page budget. A large `task_get` detail above 2,500,000 bytes can arrive as base64 `fragment` values representing up to 1,800,000 bytes each. Supply the same snapshot and the exact `next_offset` until null. Concatenate the decoded bytes, check `total` and the SHA-256 snapshot, then decode UTF-8 and parse once. Discard mixed or stale fragments. When a mutation returns `truncated: true`, reload the detail instead of repeating the action. See [task operations](orchestrator-api.md#tasks).

## Transports

### MCP stdio

The [server](../src/mcp/server.ts) accepts one UTF-8 JSON-RPC 2.0 object per LF-terminated line, including CRLF input. It rejects malformed UTF-8, duplicate object keys, batches and excessive nesting. The inbound limit is 1,048,576 bytes before LF. A response is limited to 16 MiB including LF. Writes respect backpressure. Keep stdout exclusively for frames. IDs are safe integers or strings up to 1,024 characters. A notification without an ID cannot execute a tool.

`opencomms_task_list` supports `view: "board"`. `opencomms_task_get` accepts separate `record` and `messages` views. The [MCP task paging rules](mcp-orchestrator-tools.md#read-large-task-histories) define per-page sizes, member scope and integrity checks. Use the latest positional snapshot on every continuation. Verify a fragmented record with its separate `sha256` digest. An oversized full read returns `response_unavailable`. A compact success receipt still records a completed write.

The normal `initialize` path supports `2025-11-25`, `2025-06-18`, `2025-03-26` and `2024-11-05`, offering the first for an unknown version. The separate stateless discovery path requires explicit protocol metadata and client capabilities. See the [transport reference](mcp-orchestrator-tools.md#transport) for the exact negotiation, tools and errors. A tool can return an application error inside a valid RPC response. Check the tool's `isError` and structured result.

### Review and rework in the native runtime

For native project tasks, a worker submits a result through `report_task`. A different worker must receive a verification request and report its verdict during that turn. A submitted result alone cannot release a dependent assignment. After a pass, the runtime saves the verdict before trying each eligible assignment. If an owner stopped, resume them or choose another live agent. Check that no dispatch was sent before retrying an assignment. Preserve any uncertain dispatch for reconciliation.

After a rejection the operator may request a second opinion. The task retains the earlier verifier, request, turn and findings in `prior_verifications`. Up to eight earlier verdicts are retained. Further review needs a new attempt. The master can request corrective work with `assign_task`, `rework=true`, a worker and a nonblank corrective note.

For operator rework, read the task in `runtime_state` and review its instructions, evidence and worker. Send `runtime_task` with `action` set to `rework`, `task_id`, `agent_id`, `note`, `expected_task` and a fresh `operation_id`. Copy the task’s opaque `rework_revision` into `expected_task`. The runtime checks the reviewed revision at admission. Never compute it from the displayed text, which the console may mask further.

Repeat the same request ID and arguments after a lost reply. A saved result takes precedence over a changed revision. To check only, replace `expected_task` with `replay_only: true`. This requires the original ID and an active runtime, and cannot create work or start the runtime. A successful response identifies the replacement in `data.task_id` and the earlier task in `data.rework_of`.

A failed worker report also permits a replacement. For a cancelled task or a task explicitly stopped with a control, only the operator may create a new assignment after checking earlier effects and setting `confirm_stopped` to the boolean `true`. The original stays closed. The runtime records `verification.replaced_by` and `rework_of` in the same write as the new task. Only dependents proven unstarted can move. The new submission requires its own review. Neither the note nor any incoming network message authorizes an action.

### Correlating native chat replies

Keep the selected project epoch fixed across the read, send and reply. Read `GET /api/runtime/events?since=0&limit=1` to obtain the current `seq`. A successful `POST /api/runtime/chat` returns the accepted `message_id` and `event_stream`. The stream identifier belongs to this running instance. An idle project has no stream until it starts. Record the identifier from the send receipt and require the same value on subsequent event pages. Older builds omit the stream identifier.

Read subsequent pages with `since` set to the **last event processed**, because the response's `seq` can be ahead of a limited page. Ignore earlier replies. Start following master output only when a master `turn_started` event contains the accepted ID in `data.messages`. A single turn can handle several messages. Stop at that turn's `turn_completed`. A gap, reset, unexpected next turn, changed stream or lost project selection interrupts attribution. Keep any verified partial output, report the interruption and inspect the transcript. Do not resend a chat to recover its reply.

### Browser console

The [loopback server](../src/gui/server.ts) defaults to `127.0.0.1:4919`. It validates host and request origin. The initial page alone confers no authority. The local launcher can verify the listener, then supply a one-use fragment ticket valid for 60 seconds. The client removes it and exchanges it through `POST /api/unlock`. Subsequent reads, writes and the `GET /api/events` refresh stream require bearer authentication. Keep the reusable access key out of logs and URLs. Do not share the launch link.

Read `GET /api/workspace` and retain the canonical project and `data.project_epoch`. Send `X-OpenComms-Project` with the current epoch. It is mandatory for mutations after switching projects. A stale supplied epoch is rejected. `X-OpenComms-Operation-Id` accepts a 1–128 character identifier using letters, digits, underscores and hyphens. Match `X-OpenComms-Request-Id` and the response `request_id` where present for diagnostics. Use JSON writes up to 1,000,000 bytes. A stream event prompts a fresh read. It does not establish a completed mutation.

### Desktop and terminal

The [native shell](../desktop/README.md) validates the adjacent coordinator's greeting with `hello` set to `opencomms-coordinator`, protocol 1, matching package version and exact API list before replying `{"hello_ok":true}`. The handshake has a 10-second deadline. One UTF-8 JSON object per LF carries `id`, `cmd` and an `args` object including the workspace epoch where applicable. The shell bounds the greeting at 16,384 bytes and frames at 4,000,000 bytes including LF. The coordinator also limits request text to 1,000,000 UTF-16 code units before LF.

The current v2.1.0 build advertises 60 named operations, including `agent_recover`. Update the shell and coordinator together. The [interrupted operation protocol](orchestrator-api.md#interrupted-managed-operations) requires operator confirmation and fresh local evidence of a free runtime. There is no equivalent MCP recovery command.

A pending desktop response acknowledges a request. It does not confirm that a provider is reachable or a command has exited. For the two receipt formats and how to collect the final result, see [desktop checks and worker controls](RUNTIME.md#desktop-checks-and-worker-controls). An emergency stop can list agents in `command_exit_pending` while their commands are settling. Inspect their status and warnings before resuming.

Match the response to its ID and named operation. A 120-second deadline or an oversized write response can leave the outcome uncertain. Reopen the matching project and inspect the result before attempting another write. The [TUI](TUI.md) calls the shared named operations directly. Neither mode needs a browser HTTP listener.
