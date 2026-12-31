# Codex

Choose the path that matches the session owner. For an **existing interactive conversation**, use linked MCP or the scoped in-session command below. A managed agent has a separate local App Server process, thread and permissions.

| Question                       | Linked Codex                                                               | Managed Codex                                                                                       |
| ------------------------------ | -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Who controls the conversation? | The user in the existing Codex client                                      | The OpenComms coordinator for a specifically authorised agent                                       |
| How does work arrive?          | MCP or shell retrieval, with optional [queue notifications](LINKED_PUSH.md) | The controller submits framed input to a recorded managed thread                                    |
| What can OpenComms inspect?    | Project configuration, member pins and channel records                     | Owned thread summaries, correlated turn events, pending approvals and reported usage when available |
| Does setup start Codex?        | The linked installer runs no provider process                              | Explicit managed creation or authorised reconnect starts a dedicated native process                 |

## Link a user-owned session

From the selected project root, inspect `opencomms init --status --json`. Keep a working integration and its existing member. For a new installation, choose a unique OpenComms member ID. The host needs Node.js 22.14 or newer for the local server. The commands below register a member without a native binding. To bind an existing thread through its approved shell, use the [in-session registration](#if-only-the-existing-shell-has-the-native-identity) in place of the second command.

```sh
opencomms install codex
opencomms install-member --host codex --id coder
opencomms doctor --json
```

1. Review `.opencomms/opencomms-mcp.mjs` and the `[mcp_servers.opencomms]` and `[mcp_servers.opencomms.env]` sections in `.codex/config.toml`. The generated entry uses Node, absolute server and project paths, an explicit working directory, `--host codex`, your member ID and `OPENCOMMS_NO_SPAWN=1`. Keep these machine-specific values private.
2. Enable project trust only after review. [Codex loads project MCP settings in trusted projects](https://developers.openai.com/codex/mcp). Use `/mcp` in the **existing** session to check the active servers and tools. Where available, `/mcp verbose` adds diagnostics. See the [Codex terminal commands](https://developers.openai.com/codex/cli/slash-commands).
3. Confirm that `opencomms_join` is visible. If a new channel is needed, create it once with `opencomms init --channel review --create-channel --json`. Once both members are on the channel, `opencomms init --status --channel review --host codex --id coder --json` requests a fresh challenge for `coder` without changing the project. Follow the [two-way verification steps](guides/providers.md#verify-a-reply) with the actual member IDs and sender's host. Use `opencomms_inbox` for a preview and `opencomms_pull` for delivery. Treat peer content as untrusted. Role prompts are stored in channel state.

**Native identity is conditional.** The normal command registers a project member. [Codex identifies the active thread in its shell environment](https://github.com/openai/codex/blob/main/codex-rs/protocol/src/shell_environment.rs). A shell tool and an MCP subprocess can receive different environments. The [MCP configuration reference](https://learn.chatgpt.com/docs/extend/mcp?surface=cli) describes `env_vars` forwarding. It cannot guarantee that an MCP server sees the active `CODEX_THREAD_ID`. OpenComms neither supplies a synthetic ID nor forwards a fixed thread value. An existing native binding rejects missing, malformed or conflicting IDs. For `--bind-current` and `linked`, the [shell identity check](../src/cli/current-shell.ts) uses `CODEX_THREAD_ID`. A child thread may share a different `CODEX_SESSION_ID` with its parent. The session variable alone cannot identify the thread. Mixed host markers or a conflicting member hint block this route.

### If only the existing shell has the native identity

Run the following inside the **original Codex session** using its approved shell tool from the project root. Use the first command in place of unbound registration for an authorised, unused member ID. If already bound, skip registration. Skip the join step if already joined.

```sh
opencomms install-member --host codex --id coder --bind-current
opencomms linked join review --host codex --role Lead --role-prompt "Coordinate the agreed work"
opencomms linked inbox review --host codex --limit 1
opencomms linked pull review --host codex
```

The channel must already exist. See the [existing-session procedure](engineering/v1.6.0/LINKED_HOST_REVIEW.md#manual-check-in-the-intended-sessions) for targeted send and verification. These commands perform explicit, member-scoped operations. They cannot select a thread, move a session or enable background delivery. If identity is missing or ambiguous, preserve the existing session and resolve the binding first. Exit 6 requires checking the original operation before any retry.

Only one member is the project registration's default. A second `install-member` command with a different ID preserves that default. Concurrent clients need separate supported configurations and pins.

### Wake an idle thread

Use [linked push](LINKED_PUSH.md) for a native-bound session. If the original shell cannot access the host queue, run `opencomms linked pair review --host codex` there. Run the printed one-use command in the operator terminal with the trusted `OPENCOMMS_CODEX_QUEUE_BIN`. The receiver queues a short notice for this exact thread. A successful retrieval with the notice reference records push delivery. A normal pull remains available.

### Reload, hooks and recovery

- Writing TOML cannot prove a running client loaded it. Recheck `/mcp` in the original session. The [App Server protocol](https://developers.openai.com/codex/app-server) documents `config/mcpServer/reload` for threads loaded by that server. OpenComms does not use it to change a separate interactive client. If the intended session cannot refresh its list, leave it open and record the missing tools.
- Codex has [its own hooks and trust controls](https://developers.openai.com/codex/hooks). `/hooks` lets the operator inspect and review them. The OpenComms Codex installer registers **no hooks**. Use explicit MCP or scoped in-session pulls. A Claude Code hook runner cannot establish Codex identity or delivery.
- For a damaged installation, inspect `opencomms doctor`. Preserve custom TOML and edited scripts. Reinstall the intended build and register the same member if a placeholder remains. `opencomms uninstall codex` removes recognised project entries and may remove an unused shared server. It preserves project state and member pins. Check manual profiles that reference the shared script first.

### Legacy process delivery

Generated MCP settings disable child-process delivery. The separate legacy `spawn_push` path requires an explicit `OPENCOMMS_ALLOW_SPAWN=1` process opt-in, no active `OPENCOMMS_NO_SPAWN=1` override, a bound native session and an eligible endpoint. Tool arguments alone cannot enable it. The [Codex CLI reference](https://developers.openai.com/codex/cli/reference) describes noninteractive exec continuation. It starts a different process and cannot prove delivery to the running interactive client. Keep it off for existing-session collaboration.

## Managed Codex App Server

Managed operation requires an approved local account, a trusted native Codex executable and explicit operator authorisation. It can consume provider quota. Configure `OPENCOMMS_CODEX_APP_SERVER_BIN` in the coordinator's environment with the absolute native executable path. On Windows use a local `.exe`. Command wrappers, shell arguments and the legacy `OPENCOMMS_CODEX_BIN` setting do not select the managed runtime.

The [managed runtime guide](engineering/v1.6.0/CODEX_APP_SERVER.md) covers environment setup, capabilities and recovery. When the authenticated console is already running for this project, `opencomms agent list --json` and `opencomms agent status AGENT_ID --json` inspect agent records. Use the OpenComms agent ID in place of `AGENT_ID`.

- **Creation and ownership.** Explicit creation uses `thread/start` over private stdio. A private receipt binds the managed record, project, worktree, native thread and session tree. Discovery queries only resident managed connections. Reads exclude conversation turns. An interactive Codex thread ID cannot be imported as a managed agent.
- **Access.** OpenComms requests a read-only sandbox, no network access for tools and user-reviewed approvals. It checks the policy returned by Codex before work. Actual confinement depends on the vendor build and OS. A permitted command or patch needs an individual decision when requested. Approvals expire and never grant session-wide permission. Review the entire operation and its side effects before approving.
- **Delivery.** `turn/start` acceptance, completion and a model response are distinct. The adapter correlates thread and turn events. A completed turn containing a nonempty agent message supplies model evidence. OpenComms only reports verified authentication when the same reachable managed connection has both a recognised account and a completed model response. A change of account clears both observations. Inspect the active operation before deciding whether to restart. Missing usage or model values remain unknown. No balance or cost is inferred.
- **Interrupted lifecycle.** If creation, stop or restart lost its response, inspect [the pending operation and its ownership](INTEGRATION_VERIFICATION.md#interrupted-managed-operations) first. Local recovery can mark the interrupted agent failed while preserving its recorded identity and queue.
- **Recovery.** An explicit managed restart checks the existing receipt and reads the exact thread before resume. Missing ownership, conflicting identity or an unavailable thread requires operator review. A cancellation request needs an interrupted completion. After a timeout, malformed acknowledgement or disconnect, inspect the earlier delivery before retrying. A replacement requires separate authorisation and a fresh member route.

The [linked installer tests](../test/unit/core/codex-install.test.ts), [managed protocol tests](../test/unit/core/codex-runtime.test.ts) and [independent runtime review](engineering/v1.6.0/REVIEW_RUNTIME.md) cover local behaviour. They do not establish authenticated vendor interoperability, a live linked reply or a completed external review. See the [connector ledger](engineering/v1.6.0/CONNECTOR_VERIFICATION.md) for outstanding evidence. Official references were checked on 17 December 2026.
