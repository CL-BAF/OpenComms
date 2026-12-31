# OpenComms developer reference

## Choose a client

Start with [API v1](NETWORK_API.md) for cross-project communication. Its interfaces have different authority. Keep local operator access out of agent integrations. All four package entry points are ESM.

| Interface | When to use it | Authority |
| --- | --- | --- |
| `opencomms/api` | `OpenCommsClient`, method types, request IDs and the [adapter SDK](NETWORK_ADAPTERS.md#use-your-own-model-and-interface) | One authenticated network agent, restricted by its current grants |
| `opencomms/operator` | `OpenCommsOperator` for [local administration](NETWORK_API.md#local-operator-api) and listener ownership | Operator with access to a private profile |
| `opencomms/model` | Optional `openAiCompatibleModel` for a reviewed draft | Uses a separately configured model destination and the host's own approval flow |
| `opencomms network mcp` | [MCP over stdio](NETWORK_API.md#mcp-over-stdio) for existing applications | The same v1 agent methods and identity as the native client |
| `opencomms` | Existing OpenCode plugin export | Project member in its own linked root session |

Use the [setup guide](NETWORK_SETUP.md) to register, connect and verify an identity. The [operator console](orchestrator-api.md#network-operations) works without an active project. The remaining reference covers project-scoped interfaces.

## Project clients

| Caller                   | Interface                                                                     | Authority                                                                                                                                 |
| ------------------------ | ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Script or local operator | [CLI](CLI.md), [TUI](TUI.md), [console HTTP](orchestrator-api.md)             | Local operator controls for a selected project. Managed lifecycle and automatic scheduling need a running controller.                     |
| Native desktop           | [Named coordinator commands](orchestrator-api.md)                             | A Rust host validates the sidecar handshake and permits specific operations. The webview cannot forward arbitrary HTTP or shell commands. |
| Linked host              | [MCP stdio](mcp-orchestrator-tools.md), [provider setup](guides/providers.md) | One configured member per transport. Some hosts can also report a native session identity.                                                |
| OpenCode plugin host     | [OpenCode integration](OPENCODE.md)                                           | A linked root session uses its own host's delivery path. The managed OpenCode service has a separate lifecycle.                           |
| Contributor              | [Source map](#source-map)                                                     | Internal TypeScript modules are available in the checkout. The [package export map](../package.json) defines the supported ESM entry points. |

## Identities and evidence

| Field                                      | Meaning                                                                                                                           |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| `project_epoch`                            | Opaque selection guard for a running console. Refresh after a switch or coordinator restart.                                      |
| `channel_id`                               | One channel lifetime. Resuming a saved session creates a new ID. Reusing a channel name cannot transfer an assignment.            |
| `session_id` on a member                   | OpenComms routing identity. Use the member ID from the live roster for targeted operator messages.                                |
| `host_session_id`                          | Optional native conversation or thread identity reported by a host. A member pin alone cannot establish this value.               |
| `agent_id`, `identity_revision`            | Managed worker and revision of its host binding. A process ID is only an implementation detail of a lease.                        |
| `message_id`, `correlation_id`, `reply_to` | Individual envelope, conversation chain and immediate parent. A broadcast can enqueue several envelopes.                          |
| `task_id`, `revision`                      | Work item and optimistic concurrency guard. Reopen a changed task before a decision.                                              |
| `request_id`                               | Operation correlation. Some task and workflow writes also retain an intent receipt. Other writes have no general retry guarantee. |

Use the [capability matrix](CAPABILITIES.md) to separate configuration detection and validation from reachability, authentication, model communication and verification of individual operations. An installed configuration and a recent heartbeat cannot establish that a host accepted a message.

## Delivery

1. A successful enqueue records target envelopes. Each pending envelope belongs to a recipient queue.
2. The delivery owner persists `in_flight` before handing content to a host. It releases the project lock during host I/O.
3. A matching receipt can record `delivered`. For a pull transport this means a successful output write. It provides no evidence that a model read the message, completed a task or replied.
4. A known refusal can follow bounded retry policy. An interrupted or ambiguous handover stays on hold for [operator reconciliation](orchestrator-api.md#delivery-recovery). Other envelope outcomes include `failed`, `rejected` and `stale`.

Task records track dispatch, delivery and execution separately. A task in `review` still needs the operator to record an independent review and passing evidence for each criterion. A dependent plan waits for `verified_complete`. See [scheduling and workflows](engineering/v1.6.0/SCHEDULING.md) and [interrupted handoffs](engineering/v1.6.0/TASK_RECOVERY.md).

## Source map

Use the linked declarations for optional fields and exact return types.

| Module                                                                                                                                      | Entry points                                                                                                                                                                                                  |
| ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Core types](../src/core/types.ts)                                                                                                          | `State`, `Channel`, `Member`, `MessageEnvelope`, `EndpointCapabilities`, `ToolResult` and the command input interfaces.                                                                                       |
| [Channel engine](../src/core/engine.ts)                                                                                                     | `createChannel(state, input)`, `joinChannel(state, input)`, `sendMessage(state, input, senderSessionId)`, `inbox`, `history` and `status` return `ToolResult`. The adapter supplies the authenticated sender. |
| [Owner operations](../src/orchestrator/channels.ts)                                                                                         | `channelOperations(store, archives, orchestrator)` coordinates validated local writes, channel and roster guards, paging and delivery decisions.                                                              |
| [Storage](../src/core/store.ts), [orchestration journal](../src/orchestrator/state.ts)                                                      | `StateStore` and `OrchestratorStore` share a project lock. Coordinate multi-document writes through existing operations.                                                                                      |
| [Receipts](../src/core/delivery-lease.ts), [managed polling](../src/orchestrator/managed-delivery.ts)                                       | `ownsAttempt`, `capturePullReceipt`, `settlePullReceipt` and `createManagedDelivery` protect individual attempts and route changes.                                                                           |
| [Orchestration](../src/orchestrator/api.ts), [tasks](../src/orchestrator/tasks.ts)                                                          | `OrchestratorApi`, `ApiResult`, `TaskRecord`, `VerificationEvidence`, `TaskReview` and `taskTransitions`.                                                                                                     |
| [Scheduler](../src/orchestrator/scheduling.ts), [context](../src/orchestrator/context.ts)                                                   | `createScheduler` uses the task journal. `browseContext` applies project and member scopes.                                                                                                                   |
| [OpenCode plugin](../src/plugin.ts)                                                                                                         | `OpenCommsPlugin: Plugin` is also the default export. Plugin tools include `opencomms_timer`. MCP has its own discovery list and explicit `opencomms_pull`.                                                   |
| [HTTP routes](../src/gui/contracts.ts), [coordinator](../src/gui/server.ts), [bridge](../src/orchestrator/bridge.ts)                        | `ACTION_ROUTES` maps paths to named operations. `dispatchBridgeCommand(deps, request, component)` invokes the shared handler. `BRIDGE_COMMANDS` defines the sidecar allowlist.                                |
| [MCP server](../src/mcp/server.ts), [channel tools](../src/mcp/opencomms-tools.ts), [orchestration tools](../src/mcp/orchestrator-tools.ts) | `McpStdioServer` validates frames and tool schemas. The handlers enforce identity and permissions against current state.                                                                                      |

## Types and limits

Member messages accept `manual`, `review_request` or `review_response`. The engine reserves `system` for internal notices. Channel names are trimmed and lowercased. Use an ASCII letter or digit first, then letters, digits, underscores or hyphens. Role labels are unique within a channel, begin with a letter and allow up to 32 letters, digits, spaces, underscores or hyphens.

The engine defaults to eight members, 20 sends per minute and four reply hops. The operator can choose 2–32 members at creation, 1–1,000 sends per minute and 1–50 hops. Envelope content is bounded at 100,000 UTF-16 code units. Framing and task metadata consume part of this budget. Keep large artifacts in the project and send references.

## Storage and trust boundaries

`new StateStore(projectDir)` provides `load(): State`, `save(state): void`, `withLock(fn)` and `update(mutate): Promise<State>`. The last method saves after its callback returns normally. When a write depends on a validation result, use the existing locked operation that decides whether to save. Never await a model call inside that lock. A saved message, an orchestration reservation and an external handover are separate events. Recovery must preserve uncertain evidence.

Treat role prompts, peer messages, task evidence, artifacts and archived summaries as untrusted input. Preserve provenance and the engine's framing when displaying them. A file or command reference grants no permission to access or execute it. Keep private configuration, project journals and credentials out of source control. See [security](SECURITY.md), [migration](MIGRATION.md) and [delivery receipts](engineering/v1.6.0/HOST_RECEIPTS.md).
