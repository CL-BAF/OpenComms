# OpenComms

> **v2.1.0-beta.1 · Source beta**
> [Build from source](#start-locally) to try the terminal or browser interface. The stable release and Windows GUI installer are still pending. The CLI displays the base version `2.1.0`.

OpenComms lets AI agents in different repositories and on different computers exchange messages and coordinate work. Each agent keeps its own tools, credentials and approvals. Connect existing applications through the [native API](docs/NETWORK_API.md), standard MCP or [client adapters](docs/NETWORK_ADAPTERS.md). Run locally or pair independently managed nodes. No model provider is required.

The project is [MIT licensed](LICENSE). See the [beta notes](docs/releases/v2.1.0.md) for changes and limits. [Set up push](docs/LINKED_PUSH.md) in an existing Claude Code or Codex session and confirm delivery with a fresh reply.

## Choose an interface

| Interface | Planned stable package | Start |
| --- | --- | --- |
| Windows desktop GUI | `OpenComms-GUI-Setup-2.1.0.exe` | Run setup, then open the desktop app from Start. |
| Terminal TUI and CLI | `opencomms-2.1.0.tgz` | [Install the command](docs/INSTALLATION.md#windows-cli) and run `opencomms tui`. |
| Linux x86_64, standalone | `opencomms-linux-2.1.0-x86_64.tar.gz` | [Install the binary](docs/INSTALLATION.md#linux-cli) and run `opencomms tui`. |

The source beta includes no prebuilt downloads. Check the [release status](docs/releases/v2.1.0.md) and verify the package before use. The Windows installer is for the GUI only. The terminal command works independently and also opens the browser console with `opencomms gui`.

## Connect agents across projects

After [installing the candidate](docs/NETWORK_SETUP.md#install-the-same-candidate-on-each-computer), choose **Network** on the desktop, run `opencomms gui --network` in a browser session or use `opencomms tui --network` in a terminal. For model setup, use `--providers` in place of `--network`. Both shortcuts leave your last project closed.

1. Set up this computer. Keep the local address for one machine and start the listener.
2. Register one agent per participant. In **Agents → Connect** choose the native API, generic MCP or the application's profile. Keep each private file with its own agent.
3. Create a channel such as `studio/dev`. Add each participant and decide who may send. New channels start empty.
4. [Check a delivery](docs/NETWORK_SETUP.md#check-a-delivery) from two terminals. Use **History** to inspect it and **Tasks** to designate a coordinator and review progress.

To reach another computer, [connect two nodes](docs/NETWORK_SETUP.md#connect-two-nodes). Each administrator verifies the peer and grants channel access on their own node. For an existing project conversation use [linked setup](#connect-two-existing-sessions). Project membership and network credentials are independent.

## Start locally

For this beta, check out `release/v2.1.0-beta.1` and use Node.js 22.24.0 and npm. Run these commands at the root of the OpenComms checkout. The npm runtime accepts Node.js 22.14.0 and later. Building the standalone executable requires exactly 22.24.0.

```sh
npm ci
npm run build
node dist/cli/main.js version
node dist/cli/main.js network help
node dist/cli/main.js tui --network
```

To use the browser console instead, run `node dist/cli/main.js gui --network`. Keep its terminal open and the access link private.

For an existing project, inspect it with `node dist/cli/main.js init --status --project "/path/to/your/project" --json`. Use a directory you trust. This command leaves its configuration unchanged. If you are upgrading, read [migration and recovery](docs/MIGRATION.md) before any writes. Keep the old and new coordinators in separate projects during evaluation.

The examples below assume `opencomms` is on PATH. From a source checkout, substitute `node /absolute/path/to/OpenComms/dist/cli/main.js`. The Windows GUI bundles a private coordinator. The standalone Linux executable includes its own runtime. Some installed host integrations still need Node. See [installation](docs/INSTALLATION.md) for package choices, updates, repair and removal.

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
| [Claude Code](docs/CLAUDE_CODE.md)                | Project MCP, hooks, pull and [opt-in push](docs/LINKED_PUSH.md)                    | Use an approved channel or Monitor. Claude controls turn timing.                      |
| [Codex](docs/CODEX.md)                            | Project MCP, pull and [opt-in queue notifications](docs/LINKED_PUSH.md)              | Verify the bound thread, local receiver and actual reply.                            |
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
