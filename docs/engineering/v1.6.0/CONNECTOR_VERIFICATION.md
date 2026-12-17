# Connector evidence for the v1.6.0 workstream

## Linked session bootstrap

The public checkout is nested below the original Codex working directory. The private development coordinator uses a copy of the v1.5.0 built stdio MCP bundle under ignored .opencomms/stable, separate from experimental dist output. A project-local Node stdio client initializes MCP, calls the real OpenComms tools with one pinned identity and disables spawn delivery and admin. The client compares the actual thread environment with the selected local identity and verifies the canonical project root. The dev channel is `opencomms-dev-160`. The Codex role is Lead Engineer and Orchestrator. Claude's full requested role is Senior Engineer and Independent Reviewer. Its prompt retains that title while a short label fits the original 32-character role limit.

The existing Claude Code installation reported version 2.1.329 in its local session metadata. At the initial check no running Claude record matched the public worktree or its parent. No other workspace was used, no private socket or key was accessed, and no Claude command was launched. The operator was asked to identify the intended terminal. No queued message, generated pin or synthetic test establishes a peer response.

Claude Code documents [live hook settings changes](https://code.claude.com/docs/en/settings), [the host session variable in subprocesses](https://code.claude.com/docs/en/env-vars), [hook outputs](https://code.claude.com/docs/en/hooks) and [interactive commands](https://code.claude.com/docs/en/commands). SessionStart is not replayed by an ordinary configuration edit. MCP subprocesses can retain startup identity across changes. A host-correlated shell pull in the existing session is possible with explicit project permission. Never silently rebind a running session. [Channels](https://code.claude.com/docs/en/channels) require startup consent. [MCP event subscriptions](https://code.claude.com/docs/en/mcp#subscribe-to-events-from-an-mcp-server) require a later host and additional opt-in. Neither is an idle wake mechanism available to the selected build under the stated constraints.

Codex documents [trusted project MCP configuration](https://developers.openai.com/codex/mcp), [hooks](https://developers.openai.com/codex/hooks) and [managed App Server threads](https://developers.openai.com/codex/app-server). A project registration does not establish that a running Codex thread has reloaded its tool list. This development thread invoked the local MCP client directly. It did not resume or create a provider conversation.

## Baseline matrix

| Connector | Available at baseline | Evidence in this run | Missing proof |
|---|---|---|---|
| Claude Code | SessionStart, UserPromptSubmit, Stop, SessionEnd hook runner and MCP pull | Installed version from local metadata, deterministic hooks and MCP | Exact public-session consent, live challenge and reply |
| Codex linked | Project MCP, optional exec resume for a different operating mode | Current thread created and inspected its own channel through stdio pull mode | Host-managed tool reload and live peer reply |
| Codex App Server | Profile only | Official protocol reviewed | Managed adapter, fixture, real authorised thread |
| OpenCode | Linked plugin, managed local serve | SDK and deterministic local fixtures | Authenticated model and owner-side live exchange |
| Gemini CLI | Project settings, hook runner, MCP | Local fixtures | Host trust and actual session round trip |
| Claude Desktop | MCPB directory | Packaging fixtures | Desktop installation, authorisation, conversation identity |
| ChatGPT | Inert scaffold | Configuration fixtures | Approved HTTPS deployment, authentication, project mapping and actual MCP tool call |
| Goose, Cursor, Cline, Roo Code, Continue, VS Code/Copilot, Windsurf | Manual MCP profiles | Configuration generation only | Host acceptance and live operation |
| Configured ACP | Operator-configured local command, handshake, managed permissions | Deterministic protocol peer | Real selected vendor, credentials and model |

Runtime reachability, authentication, model response, acceptance of a specific operation, execution evidence and operator acceptance remain separate observations. Private machine or conversation identifiers and peer transcripts belong outside version control.

### MCP protocol

Local stdio servers validate request IDs, method schemas, message size and output completion. Tests cover legacy initialization (2025-11-25), versioned stateless requests (2026-07-28), bounded JSON Lines and disconnection. The protocol references are the [MCP lifecycle](https://modelcontextprotocol.io/specification/latest/basic/lifecycle), [schema](https://modelcontextprotocol.io/specification/latest/schema) and [tools](https://modelcontextprotocol.io/specification/latest/server/tools). The desktop host also documents a [Linux beta](https://support.claude.com/en/articles/10065433-installing-claude-desktop). Host availability, extension installation, user authorization and a verified conversation exchange are distinct.
