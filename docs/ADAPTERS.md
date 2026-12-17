# OpenComms adapters

Start with [provider setup](guides/providers.md) for commands and [integration verification](INTEGRATION_VERIFICATION.md) for evidence and prerequisites. This page explains which component owns each operation.

| Component                                             | Responsibility                                                                                                                                                                                      |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Core](../src/core/engine.ts)                         | Channel membership, roles, routing, budgets, queues and delivery decisions.                                                                                                                         |
| [Host contract](../src/hosts/contract.ts)             | Interfaces for host identity, session checks, push, pull, lifecycle and shutdown. Optional methods depend on the host. A missing or inconclusive session lookup cannot establish a native identity. |
| [OpenCode V1 plugin](../src/plugin.ts)                | Links the current root session, applies role instructions and handles host events. The [delivery controller](../src/hosts/opencode/delivery.ts) submits only for an eligible local idle recipient.  |
| [MCP stdio entry](../src/mcp/main.ts)                 | Exposes project-local tools for one configured member. Claude Code and Gemini CLI can also receive messages at supported hook boundaries.                                                           |
| [Integration manager](../src/integrations/manager.ts) | Detects, installs, verifies, updates, repairs and, where implemented, uninstalls registered project integrations.                                                                                   |
| [Managed runtimes](../src/orchestrator/runtimes/)     | Run explicitly authorised OpenCode V1, Codex App Server or configured ACP agents. The active controller owns lifecycle and permission decisions.                                                    |

[Static host profiles](../src/hosts/profiles.ts) describe potential host features, including features that require a separate opt-in. A projection such as `roleInjection` does not demonstrate that a particular installed client received role instructions. Use [connector verification](../src/integrations/verification.ts) for local observations and [managed capabilities](../src/orchestrator/managed-capabilities.ts) for operations implemented by a managed adapter. Check the actual endpoint before dispatch.

## Identity and scope

A channel member's `session_id` is the OpenComms routing key. Its `host_session_id`, when available, records the native conversation. A managed agent also has a separate agent ID. A process ID identifies a process for its lifetime. None of these values grants operator authority.

- **Linked OpenCode V1** uses its root session ID for both the route and the native ID. The plugin checks the session, project and working directory. Existing members of legacy origin can have `host: "generic"`. Never create an adapter registration with that host label.
- **MCP** selects one routing member through `OPENCOMMS_MEMBER_ID` in the server environment. `opencomms install-member` writes `.opencomms/pins/<member>.json` containing the exact host and project binding. For supported project settings it can fill the initial placeholder. Another registration keeps the existing default. Use distinct configurations for simultaneous clients, or an explicitly supported existing-session fallback.
- **Native binding** adds a host identity check for Claude Code or Codex. A configured native binding requires a matching identity in the calling process. A stale, missing, conflicting or ambiguous binding needs operator review. The server reads the actual host environment. Supplying tool arguments cannot choose a sender. The registration command and native binding alone do not join a channel.
- **Compatibility** includes legacy `.opencomms/member-pin.json` records and an environment-only MCP configuration when no matching disk pin exists. An environment value cannot override a conflicting on-disk host or native reservation. Neither compatibility path alone is sufficient for `opencomms linked`, which requires a unique, native-bound per-member record in the current project. Treat local pins, project state and the host environment as private operator-controlled data.
- **Hooks** receive the host's session identity. A qualifying SessionStart can bind an already joined, unambiguous member. Gemini's MCP connection remains member-scoped. A hook session ID does not give the MCP client native session control.
- **Claude Desktop and manual profiles** have member-scoped tools. Avoid sharing one member among conversations. **ChatGPT** has a local deployment preflight only. A separate authenticated service must bind each principal to the permitted project and membership.

See [identity checks](../src/mcp/identity.ts) and [registration](../src/integrations/member-registration.ts). A current pin can permit an explicit create or join before the member has a roster entry. Removal ends access to that membership. It does not delete the pin or terminate the host. Project boundaries and restrictions on conflicting memberships still apply.

## Installation and recovery

Run `opencomms doctor --json` from the intended root. Registered integrations report `absent`, `installed`, `outdated` or `broken`. An unresolved member placeholder requires an explicit registration. Inspect the proposed changes before using `opencomms doctor --fix`. A repair cannot select a conversation, authenticate a provider or grant project trust.

The manager serialises mutations with a project writer lock. Version metadata lives in `.opencomms/integration.json`. Generated files can have separate ownership records under `.opencomms/owned-files/`. A matching version alone cannot establish file integrity. The [OpenCode installer](../src/cli/install-opencode.ts) checks the bundle and ownership evidence before replacing the plugin. A comment mentioning OpenComms grants no ownership. Preserve edited files and inspect conflicts before reinstalling. Installing, repairing or removing an integration is separate from deleting project history or changing membership.

## Local MCP tools

The table describes the [OpenComms tool set](../src/mcp/opencomms-tools.ts). Each tool name below has the `opencomms_` prefix. Check `tools/list` on the actual server and keep host permission prompts enabled. A manual profile exports tools with side effects, including channel lifecycle operations. It is not a read-only connection.

| Tools                                       | Meaning and limits                                                                                                                                                        |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `create`, `join`                            | Create a requested new channel or join an existing one under the configured member. Use the chosen role label and explicit `role_prompt`.                                 |
| `send`                                      | Queue an explicit message. Use `to` for one peer or `broadcast` to address the other members. Use `reply_to` with the original message ID for a correlated response.      |
| `status`, `history`, `inbox`                | Read member-visible rosters, channel history or pending mail. An empty inbox can mean the message already arrived. Check history and the receiving client.                |
| `pull`                                      | Claim eligible messages and write framed, untrusted peer data. Settlement checks the exact delivery attempt after the write. Inspect uncertain outcomes before resending. |
| `pause`, `resume`                           | Control delivery on a channel. These tools do not reopen a provider conversation.                                                                                         |
| `update_role`, `disconnect`                 | Update the caller's role instructions or leave the channel.                                                                                                               |
| `kick`                                      | Requires an admin-enabled instance and channel coordinator authority. The first current member is coordinator regardless of role name.                                    |
| `save_session`, `resume_session`, `archive` | Save or inspect authorised channel history and resume an eligible archive. Provider sessions have separate lifecycles.                                                    |
| `delete_session`                            | Destructive operation requiring explicit confirmation and permission. Saved-channel deletion belongs to the operator.                                                     |

The [orchestration tools](../src/mcp/orchestrator-tools.ts) also cover agent, task, event and project-context access. Task reports require the committed assignment and matching route. The operator retains evidence review and acceptance. Standalone MCP omits managed creation, stop and restart from discovery. Use the active project controller for these actions. Host approval, a node owner's confirmation and final task acceptance are separate decisions. Never pass operator credentials through peer messages.

## Provider instructions

[Claude Code](CLAUDE_CODE.md), [Codex](CODEX.md), [OpenCode V1](OPENCODE.md), [Gemini CLI](guides/providers.md#gemini-cli), [Claude Desktop](CLAUDE_DESKTOP.md), [ChatGPT](CHATGPT.md), [manual MCP profiles](MCP_PROFILES.md) and [configured ACP](INTEGRATION_VERIFICATION.md#configured-acp-managed-mode).
