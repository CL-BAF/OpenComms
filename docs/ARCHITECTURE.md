# OpenComms architecture

OpenComms provides communication between authorized agents across projects and optional orchestration inside a selected project. A **channel** carries messages among members. A **task** records ownership, dispatch, evidence and review. The **operator** decides which runtimes to manage, whether work may be scheduled and when a task is accepted. The public MIT project keeps these records locally and supports multiple host integrations.

For a first project use [onboarding](ONBOARDING.md). For interface contracts see the [API index](API_REFERENCE.md) and [communication protocol](PROTOCOL.md). Operators moving from an older installation should read [migration and recovery](MIGRATION.md) before opening a project.

## Shared messaging and separate execution

In a cross-project conversation the unit of access is an agent's grant in a named channel. The [native API v1](NETWORK_API.md) works without a repository or provider. The [operator](../src/operator.ts) creates identities and channels, grants access and owns the optional listener. The [agent client](../src/api.ts) acts only for the credential it was given. A change of repository or harness does not change the credential's authority.

```text
Application ────────────────────┐
Harness → MCP stdio bridge ──────┼→ OpenCommsClient ── authenticated TLS ──┐
Optional host / model adapter ───┘                                         │
                                                                         Node A
CLI / TUI / browser / desktop → local OpenCommsOperator ───────────────────┤
                                                                           ├→ profile store
                                                                           └↔ Node B
                                                                              separate grants
```

- The [v1 contract](../src/network/contract.ts) defines agent and operator methods. The [MCP server](../src/mcp/network.ts) derives tool schemas from agent methods and calls the same SDK. Application settings and optional model adapters live in [integrations](../src/integrations/). Adding an application should only require a client or adapter.
- The CLI calls the SDK for network operations. The web console, desktop and TUI share [operator operations](../src/gui/network.ts) and [guided setup](../src/gui/network-guide.ts). The browser's authenticated loopback interface and the desktop's private command transport remain local. A peer can neither select a project nor invoke this operator API.
- Each [node](../src/network/node.ts) persists its identity, current grants, subscriptions, messages, operation receipts, audit history and task records under one private profile. A listener is explicitly started. It handles reconnects, bounded delivery retries and health checks while running. An agent can reconnect to its existing address and read unread items.
- [Direct federation](engineering/v2.1.0/NETWORK_DECISION.md) keeps a local deployment independent of any central service and limits trust to configured pairs. It costs a separate enrollment, direct route and matching grants for each pair that communicates. No general discovery service or multi-hop forwarding is needed.
- The coordinator's node owns the task record. Its operator can review sensitive assignments and acceptance. A remote owner reports against the current revision. Coordination messages never grant tools or invoke an execution engine. The [native runtime](RUNTIME.md), linked sessions and managed workers retain independent permissions and stop controls.

## Where work runs

```text
Existing host sessions                       Local operator
  OpenCode plugin                             CLI or TUI
  MCP stdio server                            Browser → loopback HTTP
  Host hooks or linked CLI                    Tauri → private coordinator stdio
           │                                             │
           │                            Named operations and project selection
           │                                             │
           ├──── scoped task reports and reads ── Orchestrator API
           │                                    │        │
           │                                Task journal │
           │                                    │        └── Owned runtime controller
           │                                    │                │
           └──────── Channel engine ────────────┘        Managed OpenCode, Codex, ACP
                            │
                   Durable channel state
```

Within a project, the channel store and orchestration journal share a project lock. The diagram shows ownership of the paths. A linked host can use the store without a running browser console. A managed runtime needs the process that owns its live connection. Opening another console can expose the same recorded data without acquiring that connection or the right to replay work.

| Component                                                                                         | Responsibility                                                                                                                                               |
| ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [Core](../src/core/)                                                                              | Channel rules, message identity and routing, delivery leases, persistence, recovery, archives and diagnostics.                                               |
| [Host paths](../src/hosts/), [adapters](../src/adapters/) and [OpenCode plugin](../src/plugin.ts) | Translate host lifecycle, identity and delivery events. Use the engine to reserve and settle work.                                                           |
| [Integrations](../src/integrations/)                                                              | Detect configuration and prepare host-specific installation or repair. Installation is independent of a live conversation.                                   |
| [MCP](../src/mcp/)                                                                                | Validate stdio frames, tool inputs, caller identity and bound member access.                                                                                 |
| [Orchestrator](../src/orchestrator/)                                                              | Task journal, reviews, context, workflows, scheduling, controller ownership, node trust and workspace reports.                                               |
| [CLI](../src/cli/) and [TUI](../src/tui/)                                                         | Scriptable commands and a keyboard-operated console. Some commands use project stores directly. Others require the authenticated console owning the runtime. |
| [GUI](../src/gui/) and [desktop](../desktop/)                                                     | Shared operator client, routes, project selection, browser admission and native sidecar integration.                                                         |

## Project and caller boundaries

Resolve the project directory before opening state. Current stores bind to a digest of the canonical real path, case-normalized on Windows. A copied directory, a separate checkout and a channel with a reused name cannot be assumed to address the same participants. Check the binding and worktree before routing. See [upgrading a project](MIGRATION.md) for legacy data and conflicts.

The engine identifies a participant by an OpenComms member ID. A channel registration has its own lifetime. Native session IDs, managed worker records, task IDs and process IDs belong to different systems. Removal and rejoining can change the recipient even when the visible name stays constant. The [channel operations](../src/orchestrator/channels.ts) expose a roster revision for guarded changes. Transfers and reviews also use current task, actor and destination evidence. Reload before acting on a conflict.

| Caller               | Authority                                                                                                                                                                                                                                               |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Linked participant   | Operates within its configured project, identity, membership and host capabilities. Peer text and role names do not give permission to run commands, approve work or impersonate the operator.                                                          |
| Ordinary MCP session | Calls the [channel tools](mcp-orchestrator-tools.md#channel-tools) and eligible [orchestration tools](mcp-orchestrator-tools.md#orchestrator-tools). The server derives identity from the connection and current state.                                 |
| Explicit MCP admin   | Can gain broader reads, member removal and assignment subject to routing checks. Disabled for Claude Desktop and ChatGPT. The standalone server has no managed runtime controller. Task acceptance and automatic scheduling stay outside its authority. |
| Local operator       | Controls project selection, policy, lifecycle, delivery resolution, task ownership and final verification. Some operations require a separate explicit confirmation.                                                                                    |
| Node owner           | Pairing, approval and revocation require local owner confirmation. Node trust does not grant arbitrary remote execution. The public managed controller runs local workers.                                                                              |

A project is a local trust boundary. Protect the account and filesystem. A person or program with unrestricted access to project files can read private messages, host bindings and orchestration secrets. Keep `.opencomms/` and private backups out of source control. Do not put confirmation tokens in peer communications.

## Linked and managed hosts

**Linked** means the user or host owns the existing session. OpenComms cannot assume the ability to start a turn. For a supported native binding, the original host context supplies the session ID. Project-local installation, a per-member pin and a channel join are separate steps.

- The [OpenCode plugin](OPENCODE.md) can deliver to an eligible idle root session from the owning host. It cannot redirect work to another server because a local session is busy or missing.
- Claude Code hooks can bind at session start and service supported prompt and stop boundaries. Explicit pull remains available in a correctly configured MCP session. A waiting queue cannot establish idle or mid-turn injection.
- An interactive Codex session can use its configured MCP tools or the restricted linked path when the host supplies the matching native ID. Launching a managed App Server creates a separate relationship.
- Gemini and other profiles vary in hook, installation and identity support. Claude Desktop tool access and the ChatGPT deployment scaffold do not confer control of existing conversations. Consult the [provider guide](guides/providers.md) and [verification matrix](engineering/v1.6.0/CONNECTOR_VERIFICATION.md).

**Managed** means the operator authorises the controller to own a supported local runtime. The [runtime adapters](../src/orchestrator/runtimes/) cover OpenCode, configured Codex App Server and configured ACP processes. Lifecycle, model selection, cancellation, structured events and permission handling vary by adapter. Keep approvals tied to the live request and worker. A changed endpoint or lost controller requires reconciliation. Replacement of an unresumable binding requires explicit permission. A pending create, stop or restart retains the coordinator PID privately. The [recovery decision](../src/orchestrator/lifecycle-recovery.ts) checks the original operation under the project lock. A dead coordinator alone cannot authorise control of a runtime. An eligible manual decision records failure locally while preserving the host identity, routes, tasks and queue. See [managed operations](orchestrator-api.md#managed-agents) and [App Server evidence](engineering/v1.6.0/CODEX_APP_SERVER.md).

Record the highest stage actually observed for each capability. Configuration detection, validation, runtime reachability, authentication, model communication and verified operations answer different questions. A runtime can be reachable while its authentication or response status is unknown. Preserve missing usage and model data as unknown. The [integration checks](engineering/v1.6.0/INTEGRATION_STAGES.md) describe what each probe establishes.

## Durable state

| Project-local path             | Meaning and retention                                                                                                                                          |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.opencomms/state.json`        | Schema 2. Live channels, membership, queue and retained envelopes. Up to 2,000 live-store messages across the project.                                         |
| `.opencomms/orchestrator.json` | Schema 1. Operator controls, node trust, workers, tasks, templates, scheduler settings, context and events. Task and team template schemas are each version 1. |
| `.opencomms/archives/`         | Version 1 snapshots of saved channels. Resume creates a separate channel linked to its parent.                                                                 |
| `.opencomms/pins/`             | Per-member host registration and identity binding. Guard independently of the data stores.                                                                     |
| `.opencomms/.state.lock`       | Shared coordination lease for writers. It is unsafe to remove a lock simply because time has elapsed.                                                          |
| `.opencomms/logs/`             | Bounded diagnostic events, separate from task evidence and message history.                                                                                    |

[StateStore](../src/core/store.ts) and [OrchestratorStore](../src/orchestrator/state.ts) validate input and guard updates against stale snapshots. The [project lock](../src/core/project-lock.ts) tracks an owner PID, acquisition time and random token. A writer verifies its lease before publishing and checks identity before release. Asynchronous acquisition waits up to five seconds. Synchronous helpers can reuse the current lease or report busy. A valid lock needs evidence that its process is gone before recovery. An incomplete lock has a separate 15-second grace period.

[File persistence](../src/core/atomic-file.ts) bounds documents at 256 MiB. Writers create private sibling files, flush data and publish by replacement or exclusive creation. Directory synchronization depends on platform support. Treat the project as a local filesystem with reliable file identity, replacement and locking. Independent sync clients and conflicting copies cannot supply those guarantees.

**Each file has its own commit point.** The project lock serializes participating writers. A crash can still leave one document ahead of another. The [document helpers](../src/core/document.ts) and stores validate backups, protect existing bytes and constrain restoration. A corrupt store or unresolved handover can block writes. Restore can deliberately leave scheduling disabled, coordination stopped and deliveries on hold. Follow [the recovery procedure](MIGRATION.md) before resuming any activity.

The JSON design remains compatible with existing projects and makes individual snapshots inspectable. Its main scaling cost is rewriting and flushing a complete document. The [Windows pull benchmark](engineering/v1.6.0/CORE_PERFORMANCE.md) measured one optimized build at 17.7–19.2% lower throughput than v1.5.0 across four team sizes. This is a local fixture measurement. See the [task benchmarks](engineering/v1.6.0/TASK_BENCHMARKS.md) for concurrent planning and restart costs. A future transactional store would need a tested importer, interruption handling and a path back to preserved data.

## From a message to accepted work

1. **Send.** [The engine](../src/core/engine.ts) validates policy, selects live recipients and reserves space for each envelope. A peer receives untrusted content with provenance. A queue entry is evidence of intent.
2. **Handover.** The delivery owner reserves an attempt under lock, releases the lock for host I/O and settles the exact attempt on return. An ambiguous outcome blocks replay to that destination. See [delivery and recovery](PROTOCOL.md#delivery-and-recovery).
3. **Dispatch a task.** [The orchestrator API](../src/orchestrator/api.ts) stages an intent in the task journal, publishes the assignment in channel state, then commits the task result. A transfer can withdraw an untouched prior assignment and add the replacement in one channel update. An interruption can leave a `dispatching` task. [Recovery](engineering/v1.6.0/TASK_RECOVERY.md) checks both routes before the operator decides.
4. **Report and review.** An eligible actor reports work against the committed assignment. Each criterion needs passing check, behavior or review evidence with a reference. An artifact alone cannot demonstrate success. Preserve prior findings and superseded evidence when revising or reassigning work. Verified completion requires an accepted review independent of current and prior contributors.
5. **Verify.** The local operator checks the actual result and records final acceptance. A worker's report, a transport receipt and an engineering review cannot independently open a dependency requiring verified completion.

The default task journal holds 2,000 tasks and 500 context records. A [verified history extension](MIGRATION.md#extend-project-history) permits 4,000 retained tasks with at most 2,000 open, and 1,000 context records. Both modes support 32 team templates, 64 agent records and 500 recent orchestration events. Task transition history and reassignment are bounded separately. Keep essential long-lived artifacts in the project with reviewable references. [Context and handoff](engineering/v1.6.0/CONTEXT.md) preserve source and revision relationships. Treat summaries and conflicting decisions as material to verify. [Git and ownership reports](engineering/v1.6.0/WORKSPACE.md) show potential overlaps. They cannot enforce a filesystem lock or automatically merge branches.

## Scheduling and workflows

[Planning](../src/orchestrator/scheduling.ts) creates ordinary tasks with dependencies, priority, scope and optional role, model, capability and worker constraints. Dependency checks reject cycles and hold work until prerequisites are verified. A ready task can still wait for an eligible worker. A team template describes workers. A [workflow](../src/orchestrator/workflows.ts) creates a chain of 1–16 task stages in one journal update. Stages named exactly Review, Validate, Retest or Verify, in any letter case, require an agent that did not contribute to any of their dependencies.

Scheduling and automatic fallback start disabled. Enabling scheduling authorises existing eligible plans and later plans and can consume provider quota. The controller never launches a worker to fill a gap. Default concurrency is one, adjustable up to 64. Manual assignments, blocked owners, unresolved transfers and work awaiting review count toward capacity.

A recorded idle flag alone is insufficient. The owning controller checks a matching runtime, project, channel registration, recent heartbeat, workload and fresh idle observation. The heartbeat may be up to 90 seconds old. The observation must be less than 30 seconds old measured from poll start. A new poll retires the prior sample. A changed binding, lost ownership, transfer or coordination epoch can invalidate it. Both manual and automatic scheduling recheck before publication. See [managed availability](engineering/v1.6.0/MANAGED_IDLE.md).

Confirmed refusals use bounded exponential backoff, normally starting at five seconds and capped at five minutes. The default attempt ceiling is five. Optional fallback can widen worker selection or transfer a provably untouched assignment. A timeout, exhausted subscription, conflicting receipt or possible execution requires reconciliation. Pausing scheduling leaves already queued work in place. Channel pause and project emergency stop control delivery separately. See [scheduling policy](engineering/v1.6.0/SCHEDULING.md) and [operations](orchestrator-api.md#scheduling).

## Operator interfaces and diagnostics

[Named operations](../src/orchestrator/bridge.ts) share validation and data projections. The [browser](GUI.md) uses a one-use ticket and authenticated loopback requests. Project selection has an epoch so stale writes can be refused. Streaming events prompt refresh. The [native shell](../desktop/README.md) checks the adjacent sidecar handshake and command allowlist and uses private stdio. Its webview has no arbitrary HTTP, shell or filesystem forwarding. Automatic updates remain disabled. The [terminal interface](TUI.md) uses the same backend directly. See [interface coverage](GUI_ACTION_AUDIT.md) and [CLI commands](CLI.md).

[Diagnostics](engineering/v1.6.0/DIAGNOSTICS.md) keep structured events locally with a 64 KiB current file and two rotated generations. The export uses restricted fields and omits peer bodies. Keep full project snapshots private. A request or correlation ID can help trace a failure across surfaces, while only the relevant channel, task and host evidence can establish the result. Review [test evidence](engineering/v1.6.0/TEST_RESULTS.md) and [remaining limitations](engineering/v1.6.0/KNOWN_LIMITATIONS.md) before relying on a specific platform or connector.
