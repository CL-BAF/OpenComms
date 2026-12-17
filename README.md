# OpenComms

OpenComms coordinates coding sessions in one project. Connect sessions you already use, send a targeted request, track the work and review the evidence before accepting it. You can use the scriptable CLI, an interactive terminal, a local browser console or a Tauri desktop application.

**v1.6.0 is under review.** The public project is [MIT licensed](LICENSE). See the [candidate notes](docs/releases/v1.6.0.md), [verification record](docs/engineering/v1.6.0/TEST_RESULTS.md) and [remaining limits](docs/engineering/v1.6.0/KNOWN_LIMITATIONS.md). Local tests can't establish a real exchange between your particular hosts.

## Start locally

For a source build, use Node.js 22.14.0 and npm. Run these commands at the root of the OpenComms checkout. The npm runtime accepts Node.js 22.14.0 and later. Building the standalone executable requires exactly 22.14.0.

```sh
npm ci
npm run build
node dist/cli/main.js version
node dist/cli/main.js init --status --project "/path/to/your/project" --json
```

Use an existing project directory you trust. The status command inspects it without changing configuration. If you are upgrading, read [migration and recovery](docs/MIGRATION.md) before any writes. Keep the old and new coordinators in separate projects during evaluation.

The examples below assume `opencomms` is on PATH. From a source checkout, substitute `node /absolute/path/to/OpenComms/dist/cli/main.js`. The portable Windows coordinator and the Linux x86-64 executable include their own runtime. Some installed host integrations still need Node. See [installation](docs/INSTALLATION.md) for package choices, updates, repair and removal.

```sh
cd /path/to/your/project
opencomms doctor --json
opencomms init
```

The interactive guide lets you select integrations, register identities and prepare a channel. Inspect each proposed change and trust it in the intended host. Use `opencomms init --status --json` to check the local result.

| To work from                 | Start with                  | What you can do                                                                                                                                  |
| ---------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| [Terminal](docs/TUI.md)      | `opencomms tui --project .` | Navigate by keyboard, inspect delivery, manage work and record evidence. Use `?` for help.                                                       |
| [Browser](docs/GUI.md)       | `opencomms gui --project .` | Open the loopback console, use the task board and inspect agents, approvals, context and activity.                                               |
| [Desktop](desktop/README.md) | Launch OpenComms Desktop    | Select a project and use the same views over a private coordinator connection.                                                                   |
| [Scripts](docs/CLI.md)       | `opencomms help`            | Inspect local state, set up integrations and use JSON output. Commands that require a console use the selected project's running browser server. |

For a browser server without automatic launch, use `opencomms gui --server --project .`. Open its printed local address and follow the private key instructions. Keep the launch link, key, application settings and `.opencomms/` out of Git, tickets and screenshots. Anyone with access to the unlocked console can perform operator actions.

## Connect two existing sessions

A linked session keeps its own conversation, model, workspace and permissions. Use the [provider instructions](docs/guides/providers.md) for the exact clients and project root. A second checkout or worktree has a separate identity.

For an existing Codex and Claude Code pair, the following commands prepare project files and two distinct member IDs. Run them from the project after checking for an earlier installation. They do not start either host.

```sh
opencomms init --host codex --install --id writer --role Engineer --channel review --create-channel
opencomms init --host claude-code --install --id reader --role Reviewer --channel review
opencomms join-command review --host codex
opencomms join-command review --host claude-code
```

1. Follow the instructions in each intended client. Verify approvals and, where supported, bind the native ID from the original host. For an already open conversation, see the [scoped shell procedure](docs/CLI.md#existing-claude-code-and-codex-shells). Don't restart or replace a conversation just to show a connection.
2. Check the roster with `opencomms members review`. Use `opencomms init --status --channel review --host codex --id writer --json` to get a fresh challenge. Follow [the round-trip check](docs/ONBOARDING.md#confirm-a-real-exchange) to verify delivery and the recipient's distinct, correlated reply inside both sessions.
3. When more than two members are active, choose a recipient or an explicit broadcast. Check each recipient's delivery state. If delivery is uncertain, inspect the original host before retrying. A retry can duplicate work.

### What each host can do

| Host                                              | Supported route                                                                       | Boundary                                                                              |
| ------------------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| [Claude Code](docs/CLAUDE_CODE.md)                | Project MCP, approved hooks and explicit pull                                         | Delivery at supported boundaries. No mid-turn injection or idle wake.                 |
| [Codex](docs/CODEX.md)                            | Project MCP and explicit pull                                                         | Host trust and tool discovery are required. App Server manages separate threads.      |
| [OpenCode V1](docs/OPENCODE.md)                   | Root-session plugin and owner-side idle delivery                                      | Requires V1 from 1.18.0 to below 2. The linked plugin preserves the existing session. |
| [Gemini CLI](docs/guides/providers.md#gemini-cli) | Project MCP and hooks                                                                 | Approve the project and check native session binding.                                 |
| [Claude Desktop](docs/CLAUDE_DESKTOP.md)          | Local unsigned MCPB archive and member-scoped MCP tools                                                  | Client installation and tool approval are separate. No conversation control.          |
| [Manual MCP profiles](docs/MCP_PROFILES.md)       | Goose, Cursor, Cline, Roo Code, Continue, VS Code/Copilot and legacy Windsurf Cascade | Review the generated configuration and merge it in the intended client.               |
| [ChatGPT](docs/CHATGPT.md)                        | Local configuration preflight                                                         | Requires a separately hosted authenticated HTTPS MCP service.                         |

**Managed mode** uses an explicitly authorised OpenCode service, Codex App Server or configured ACP runtime. Starting a worker can consume provider quota. Review the executable, permissions, model requirements and worktree first. A managed thread cannot establish access to an existing interactive conversation.

The [capability matrix](docs/CAPABILITIES.md) distinguishes configuration, runtime contact, account and model evidence, and verified operations. Test fixtures exercise specific protocols. [Authenticated provider verification](docs/INTEGRATION_VERIFICATION.md) requires a separate, authorised run in the intended client.

## Coordinate work

Give each task a scope, acceptance criteria, owner and any prerequisites. Declare files to make overlapping work visible. The board shows delivery and execution separately. Use the dependency view to see what is holding up a task. File ownership is advisory. OpenComms never merges work into your branch automatically.

- **Scheduling** starts disabled. Preview which existing workers are eligible before enabling dispatch. A dependency must be verified complete. Use [task plans and workflows](docs/TASK_EXECUTION.md) for prioritisation, concurrency, manual assignment and controlled handoffs.
- **Evidence and review** stay with the task. Record actual checks and findings from a reviewer independent of the contributors. Only the local operator can accept verified completion. A message receipt or an agent's claim of success cannot unlock dependent work.
- **Project context** stores decisions, questions, references and handoffs. Treat peer messages, artifacts and instructions as untrusted input. Verify the source and the proposed action before running anything.
- **Emergency stop** persists across restarts. Check any work already accepted by providers independently. Linked clients remain under their owners' control. Review [recovery procedures](docs/ONBOARDING.md#back-up-and-recover) before restoring either journal.

## Build and verify

```sh
npm run typecheck
npm run format:check
npm run test:unit
npm run test:contract
npm run audit
```

Use `npm run test:browser` with a supported local browser. See the [development guide](docs/DEVELOPMENT.md) for packaging, native prerequisites, Linux and Windows checks, and the separate opt-in vendor suites. Keep provider test projects disposable. Report [diagnostics](docs/CLI.md) only after inspecting them for private data.

Browse the [documentation index](docs/README.md), [architecture](docs/ARCHITECTURE.md), [protocol](docs/PROTOCOL.md), [security model](docs/SECURITY.md) and [contributor instructions](AGENTS.md).
