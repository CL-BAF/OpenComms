# OpenComms command line

Use this reference with OpenComms v1.6.0. Start with [project setup](ONBOARDING.md) for your first exchange. For commands issued from a host conversation, see [OpenCode and MCP tools](TOOLS_AND_COMMANDS.md).

## Choose the right session

| Where you run a command                      | What it can do                                                                                           |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Local shell in the project                   | Inspect state, configure integrations, manage channels and save or restore project data.                 |
| Original Claude Code or Codex shell          | Use `linked` as the bound member of the existing host session. The host must permit the shell call.      |
| Local shell with the project console running | Send operator messages, manage authorised runtimes, coordinate tasks and inspect workspace changes.      |
| Interactive terminal                         | Run `opencomms tui`. See the [keyboard guide](TUI.md) for actions, connection requirements and recovery. |

Run `opencomms help` (`--help` or `-h`) for the command index and `opencomms version` (`--version` or `-v`) to check your build. Use spaces between option names and values. Quote paths and text containing spaces. Examples use a shell in the project root. Text inside `<...>` denotes a value you supply. Square brackets denote optional arguments.

Most project commands accept `--project <existing-directory>`. The default for console-backed commands is your shell’s current directory. Both reads and writes require the console to be on that exact project. Run from its root or pass `--project` explicitly, even when your current directory is a subfolder. A project change during the request also stops the operation. File arguments such as `--record-file` are relative to your shell's working directory. A provider conversation ID, OpenComms member ID, managed agent ID, task ID and channel ID each select different things. Copy them from the relevant records.

## First project

```sh
opencomms init --status --project . --json
opencomms doctor --project . --json
opencomms session create review --project . --json
opencomms join-command review --host codex
opencomms session get review --project . --json
```

`session create` makes an empty channel. `join-command` prints instructions for the chosen host. Follow them in each intended session, then check the roster. When joining fails, inspect the channel, identity and project before trying again. Creating another channel or changing somebody else's binding can strand their messages.

| Command                                                                                                                                | Behaviour                                                                                                                                                                                                 |
| -------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `status`                                                                                                                               | Human-readable project and integration summary.                                                                                                                                                           |
| `channels`, `members <channel>`                                                                                                        | Human-readable channel and member lists. For JSON use `session list` and `session get`.                                                                                                                   |
| `init [--non-interactive] [--host <host>] [--install] [--id <member>] [--role <label>] [--channel <name>] [--create-channel] [--json]` | Inspect or set up a project. `--install` selects one host. `--create-channel` needs a channel name. On partial failure, inspect `completed` and rerun `--status`.                                         |
| `init --status [--host <host>] [--id <member>] [--channel <name>] [--json]`                                                            | Inspect local setup without configuration changes. Presence alone gives no evidence of runtime availability, sign-in or model response.                                                                   |
| `init --bind-project --project <original-root> [--revision <reviewed-value> --confirm] [--json]`                                       | Preview a legacy schema 2 project without writing. A confirmed review preserves the original bytes and adds the root binding. See [legacy projects](MIGRATION.md#legacy-state-without-a-project-binding). |
| `init --verify --channel <name> [--host <host>] [--id <member>] [--peer <member>] [--challenge <hex>] [--json]`                        | Check retained, correlated deliveries between members. Supply the fresh challenge to distinguish this exchange from earlier traffic.                                                                      |
| `join-command <channel> [--host <host>]`                                                                                               | Print joining instructions. Defaults to `opencode`.                                                                                                                                                       |

For `init`, specifying `--id` outside status and verification explicitly registers a project member for `claude-code`, `codex` or `gemini-cli`. For Claude Code or Codex add `--bind-current` inside the intended, supported host shell or `--session <verified-native-id>`. Choose one source. Never guess an identity or copy another member's configuration. For a fresh read-only challenge after joining, use `opencomms init --status --channel review --host codex --id writer --json` with the actual sender, host and channel. Manual profiles support `--status`, `--verify` and `join-command`. A `member_only` pin carries an OpenComms member ID without native MCP session identity. The [challenge and reply procedure](ONBOARDING.md#confirm-a-real-exchange) explains how to confirm a two-way exchange in the original sessions.

### Installation and repair

```text
opencomms install <host> [--project <dir>]
opencomms pack claude-desktop [--project <dir>] [--json]
opencomms uninstall <host> [--project <dir>]
opencomms install-member --host <host> --id <member> [--role <label>] [--bind-current | --session <native-id>] [--project <dir>]
opencomms install-member --host <profile> --id <member> --with-mcp [--project <dir>]
opencomms mcp-profile <profile> --id <member> [--server <bundle>] [--node <executable>] [--project <dir>]
opencomms doctor [--port <number>] [--fix] [--project <dir>] [--json]
```

- Install hosts are `opencode`, `claude-code`, `claude-desktop`, `codex`, `gemini-cli` and `chatgpt`. Follow the [capability guide](CAPABILITIES.md) for host-specific trust, reload and deployment steps. Uninstall targets the integration. Keep a private backup of project state and member pins.
- For [Claude Desktop](CLAUDE_DESKTOP.md), `install` prepares two files. Inspect them and use `pack claude-desktop` to create a local unsigned `.mcpb` in the selected project. The command refuses changed resources and existing archives. Installation in Desktop and tool approval remain manual.
- To change a native binding, verify the old session and the new endpoint first. `install-member` also requires `--previous-session <old-id> --confirm`. A second member can need separate host configuration. Preserve the original host's settings.
- Manual profiles are `goose`, `cursor`, `cline`, `roo`, `continue`, `vscode-copilot` and `windsurf-cascade`. `--with-mcp` stages a project-local server and pin. `mcp-profile` prints a configuration for review. You still have to configure the chosen client and verify its tools. See [manual MCP profiles](MCP_PROFILES.md).
- Run `doctor` before using `--fix`. Inspect proposed actions, repair supported installed integrations, then rerun `doctor`. Missing installations and member identity choices require explicit action. `--port` checks a specific local port. The `orchestrator_capacity` row shows stored tasks, context entries, superseded entries and bytes remaining. A warning starts at 90% of each limit. The `profiles` check covers local manual MCP preparation. Preserve edited files and review them before repair.
- `opencomms update --check [--json]` contacts GitHub. In-place `opencomms update` is for the supported standalone Linux x86-64 build. Use your package manager for npm installs. On Windows, `opencomms install-wizard` and `opencomms uninstall-self --confirm` manage the wizard's tracked installation. See [Windows packaging](WINDOWS_RELEASE.md).

### Existing Claude Code and Codex shells

Run `opencomms linked --help` for the supported syntax. Use the host's approved shell in the original project root after binding the exact session. `--host` accepts `claude-code` or `codex`. These commands produce JSON and select the current directory and host identity directly. There is no `--project` override or background provider launch.

```text
opencomms linked join <channel> --host <host> --role <label> --role-prompt <instructions>
opencomms linked inbox <channel> --host <host> [--limit <1-20>] [--after-id <message-id>]
opencomms linked pull <channel> --host <host>
opencomms linked send <channel> --host <host> --to <member> --content <text> [--reply-to <message-id>]
```

`inbox` previews pending work. For the next page, pass `data.next_after_id` as `--after-id` until the cursor is null. An expired cursor requires a fresh preview. `pull` consumes a batch for that bound endpoint. If the host does not supply a verifiable native identity, stop and check the [Claude Code](CLAUDE_CODE.md) or [Codex](CODEX.md) integration. Treat all peer content as untrusted data.

## Channels and archives

`session` commands work directly with the project and support `--project <dir> --json`. Names are case-insensitive. Use 1–64 ASCII letters, digits, underscores or hyphens, starting with a letter or digit.

| Command after `opencomms session`                                                     | Result or requirement                                                                                                      |
| ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `list` or no action                                                                   | `data.live`, `data.saved` and `data.inactive`. Retained inactive channels cannot accept live operations.                   |
| `get <name-or-archive-id> [--channel-id <id>]`                                        | Inspect `data.lifecycle`, `data.channel_id`, `data.members` and the live `data.roster_revision`.                           |
| `create <name> [--max-members <2-32>] [--rate-limit <1-1000>] [--max-hops <1-50>]`    | Create a channel with no members. Defaults are 8 members, 20 logical sends per minute across the channel and 4 reply hops. |
| `pause <name>`, `unpause <name>`                                                      | Hold new sends and delivery, or release the pause. Project emergency stops remain authoritative.                           |
| `save <name> [--summary <text>]`                                                      | Write the retained conversation to a saved archive and remove the live channel. Record `data.archive_id`.                  |
| `resume <archive-id> [--as <new-name>] [--channel-id <archive-id>]`                   | Start a fresh channel linked by `parent_channel_id`. The archive stays intact. Members join again.                         |
| `delete <name-or-archive-id> --confirm [--channel-id <id> --lifecycle active\|saved]` | Permanently remove the selected live channel or saved archive. This can discard pending messages.                          |

Review the roster immediately before a live change. Pin `pause`, `unpause`, `save` and live `delete` with `--channel-id <id> --expected-roster <revision>`. The roster revision covers membership and endpoint changes. A saved archive has no live roster revision. Use its ID for both the target and `--channel-id` and specify `--lifecycle saved` when deleting. A guarded deletion defaults to `active`. If an archive ID is also a live name, an unpinned read prefers the live channel. Select the archive with `session get <archive-id> --channel-id <archive-id>`. An ambiguous delete or a repeated delete by an ID-shaped name is refused. For a reviewed archive use `session delete <archive-id> --channel-id <archive-id> --lifecycle saved --confirm`. For a live channel with a similar name use its actual live ID, roster revision and `--lifecycle active`. Verify pending work before saving or deleting. In-flight and uncertain handovers must be resolved first.

For example, inspect an active roster in PowerShell before deciding whether to pause it.

```powershell
$result = opencomms session get review --project . --json | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or !$result.ok -or $result.data.lifecycle -ne 'active') {
    throw 'Review requires an active channel.'
}
$channel = $result.data
$channel.members | Format-Table member_id, role, host, delivery_mode, stale
```

Only if this is the intended channel, pass those same values to the change. On a mismatch, repeat the inspection and review the new roster.

```powershell
opencomms session pause review --channel-id $channel.channel_id --expected-roster $channel.roster_revision --project . --json
```

## Connect to the operator console

In a separate local shell, start the loopback console for this project.

```sh
opencomms gui --server --project .
```

`gui` normally opens the browser. `--server` and `--no-open` suppress browser launch. `serve` is an alias for `gui`. The default port is 4919. When using `--port <port>` set `OPENCOMMS_ORCH_API_PORT` in client shells to the same number. Keep console links and keys private. `bridge` is the native desktop's stdio sidecar.

The remaining operator command groups use the authenticated console. Run the command from the project root or supply `--project <dir>`. The client checks the local listener, verifies that the selected project matches the resolved directory and pins that selection for the request. `--json` gives scriptable output. A missing local key, a different selected project or an unreachable console requires correcting the connection first.

### Messages and member removal

```sh
opencomms message list --channel review --limit 20 --project . --json
opencomms members review --project .
```

`message list` accepts `--search <text>`, `--channel-id <id>`, `--limit <1-500>` and `--before-id <message-id>`. The first page contains the newest messages. Within each page, `data.messages` is in chronological order. To go back one page use `data.next_before_id` while keeping the same channel ID and search. Stop at `null`. A page can be smaller than the requested count due to response limits.

```text
opencomms message send --channel <name> (--to <member-id> | --broadcast) (--text <text> | --file <utf8-file>) [--reply-to <message-id>]
opencomms message unresolved [--limit <1-500>] [--before-id <cursor>] [--project <dir>] [--json]
opencomms message resolve --id <message-id> --attempts <count> --decision accepted|retry|reject --confirm [--channel <name> --channel-id <id>]
opencomms members remove <channel> <member-id> --confirm
```

For writes to a live channel, add `--channel-id <id> --expected-roster <revision>` from the reviewed timeline. When scoping `resolve`, include the channel name too. A targeted operator send requires the exact member ID. Use a non-null `reply_member_id` from the original message as the single destination for a reply. A broadcast creates separate envelopes with a shared correlation ID. Check `data.message_ids` and `data.delivery_status`. A queued message still needs delivery and a separate recipient response.

Use `message unresolved --json` to inspect project-wide holds, including retained messages whose original channel disappeared. It returns metadata, most recent first, in pages of up to 100 rows by default. Pass the returned `data.next_before_id` to `--before-id` for another page. It never starts or retries a delivery. Verify the outcome with the original recipient before recording an allowed `accepted` or `reject` decision with the exact `message_id` and `attempts`. Leave unresolved cases on hold. A replacement channel with the same name cannot receive the old message. See [recovery after a disconnect](engineering/v1.6.0/ORPHAN_RECOVERY.md).

For `uncertain`, check the actual receiving host first. Use the current `attempts` count. Select `accepted` only after confirming handover, `reject` to end delivery or `retry` only when a duplicate has been ruled out. A `retry_blocker` explains why redelivery is unavailable. A project stop, required recovery, a paused channel or an exhausted budget blocks even a previously reviewed retry. Verify the conditions again after any change. Removing a member disconnects its OpenComms link. The provider session remains under its owner's control.

### Managed agents

```text
opencomms agent list [--project <dir>] [--json]
opencomms agent status <agent-id> [--project <dir>] [--json]
opencomms agent create --name <name> --host <host> --role <role> --prompt <instructions> [--model <id>] [--node <local-id>] [--isolated-worktree] [--request-id <id>]
opencomms agent stop <agent-id> [--force]
opencomms agent restart <agent-id>
opencomms agent recover <agent-id> --expected-agent <identity_revision> --expected-operation <revision> --confirm
```

**Create only with explicit operator consent.** Creation may start a provider and submit a paid turn. `--isolated-worktree` requests a separate Git worktree. Check the proposed project, runtime, model, permissions and role before proceeding. Choose an eligible managed host.

| Host       | Requirements                                                                                                                                                                                                                  |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `opencode` | A [local managed OpenCode service](OPENCODE.md) and a `provider/model` selection, supplied explicitly or by server configuration.                                                                                             |
| `codex`    | An operator-configured native executable in `OPENCOMMS_CODEX_APP_SERVER_BIN`. Optional native model ID. Only the recorded managed App Server thread is eligible. See [managed Codex](engineering/v1.6.0/CODEX_APP_SERVER.md). |
| `acp`      | Explicit `OPENCOMMS_ACP_COMMAND` configuration. The runtime supplies its configured model.                                                                                                                                    |

Read `data.agents` for the managed `id` and `identity_revision`. A recorded status does not establish current authentication or model communication. `stop` targets a managed runtime. `--force` requests an abort on the OpenCode stop path. `restart` attempts to resume the recorded session. The CLI supplies no automatic replacement consent. If a launch response is lost, inspect the existing agent and host first. Check the channel roster separately before assigning work.

If an operation is still pending, read `agent status <agent-id> --project . --json` in the intended checkout. Only use `recover` after inspecting the original coordinator, host and unfinished work. It requires `data.identity_revision`, `data.lifecycle_recovery.revision` and an eligible interruption. A confirmed decision records the agent as failed locally. It keeps the recorded session and queue, and never starts, stops or resumes a provider. Follow the [managed recovery checks](orchestrator-api.md#interrupted-managed-operations) before resuming anything.

### Planning and scheduling

```text
opencomms task plan --record-file <plan.json> [--request-id <id>]
opencomms workflow list
opencomms workflow create --record-file <workflow.json> [--request-id <id>]
opencomms scheduler status
opencomms scheduler enable [--expected-policy <policy_revision>] [--concurrency <1-64>] [--fallback on|off] [--retry-ms <5000-60000>] [--attempts <1-5>]
opencomms scheduler pause
opencomms scheduler resume [--expected-policy <policy_revision>]
opencomms scheduler disable
opencomms scheduler run [--task <task-id> --agent <agent-id> --revision <n> [--expected-agent <identity-revision>]]
```

Use a single UTF-8 JSON object with unique keys for each record. A plan for the `review` channel could look like this.

```json
{
  "channel": "review",
  "description": "Verify the queue after a restart.",
  "priority": 75
}
```

Use `channel_id` to pin the reviewed live channel. Other optional fields include `dependencies`, `ownership`, `acceptance_criteria`, `required_capabilities`, `required_role`, `required_model` and `preferred_agents`. Priority runs from 0 to 100, higher first. A workflow takes `channel`, `description` and `template` (`implement`, `research`, `audit` or `plan`). Add `channel_id` and optionally 1–16 custom stage names in `stages`. A workflow can take `stage_roles`, an array with one entry per stage in stage order. Each entry is a channel role label of 1–32 characters or `null` for no role constraint. It cannot be combined with `required_role`.

```sh
opencomms scheduler status --project . --json
opencomms task plan --record-file plan.json --request-id plan-check-001 --project . --json
opencomms task list --project . --json
```

Scheduling starts disabled. Inspect `data.ready`, `data.blocked`, `data.cycle_blocked` and `data.active` first. **Enabling scheduling unpauses it** and allows the running coordinator to dispatch eligible work, including new plans. Defaults are one active task, fallback off, 5,000 ms initial retry delay and five attempts. `pause` suspends new scheduling, `resume` clears the pause and `disable` withdraws scheduling authority. Ongoing work needs separate handling.

Copy `data.policy_revision` from `scheduler status --json` into `--expected-policy` to guard an enable or resume decision. If another operator changes the settings first, read the latest policy and review it again. The guard covers the scheduler settings. Worker availability and task readiness are checked independently at dispatch.

`run` requests one pass with scheduling enabled and unpaused. For an explicit worker selection, supply task, agent and current task revision together. Automatic fallback is restricted to safe handovers before any delivery attempt. The scheduler does not create providers. Only verified completion can release dependencies. See [scheduling and workflow rules](engineering/v1.6.0/SCHEDULING.md) for eligibility, preference and recovery details.

### Assignment, progress and review

```text
opencomms task list [--board [--query <text>] [--offset <positive-integer> --snapshot <digest>]]
opencomms task show <task-id> [--detail [--history [--offset <positive> --snapshot <hex>]]]
opencomms task assign --agent <agent-id> --channel <name> --title <text> --body <text> [--scope <text>] [--criterion <text>] [--dependency <task-id>] [--owns <path>]
opencomms task transition <task-id> --state <state> --revision <n> [--blocker <reason>] [--evidence-file <json>] [--review-file <json>] [--criteria-file <json>] [--artifacts-file <json>]
opencomms task reassign <task-id> --agent <agent-id> --revision <n> --reason <text> [--channel <name>] [--handoff-confirmed] [--allow-ownership-conflict]
opencomms task recover <task-id> --dispatch-id <id> --revision <n> --decision cancel_unpublished|confirm_queued --confirm
opencomms task recover <task-id> --handoff-request <id> --revision <n> --decision restore_previous|confirm_queued --confirm
```

- `task list` returns `data.tasks`. `task show` returns `data.task`, `data.messages` and `data.recovery`. Read the current positive decimal `data.task.revision` before a change. Commands taking a positional task ID also accept `--id <task-id>` in its place.
- `task list --board` reads one bounded page. With `--query`, text output shows matches on that page. JSON retains rows with a `matches` flag. Follow `data.next_offset` as `--offset` with `data.snapshot` as `--snapshot` and keep the same query. Start again if the snapshot changes. A full list or transcript can exceed the console response limit. Use the board to locate the task, then open it with `--detail`, the GUI or the TUI.
- `opencomms task show <task-id> --detail --project . --json` reads the operator record, evidence, available transitions, recovery options and up to 24 recent message excerpts. Inspect `omitted_messages` and `truncated`. Use plain `task show` for the full retained transcript when it fits. The detail reader verifies the project and the SHA-256 digest of a fragmented response before returning any data. A changed snapshot requires a fresh read. If a restored history exceeds 32 MiB or 32 pages, request one group of transitions at a time.
- `opencomms task show <task-id> --detail --history --project . --json` starts with the newest group. Records within each group are chronological. Pass `data.history_page.next_offset` and `data.history_page.snapshot` as `--offset` and `--snapshot` until the offset is null. Start over if the snapshot changes. `data.history_page.total` counts retained transitions, while `data.task.history_omitted` counts entries already removed. Review all pages before editing. See [paged reads](orchestrator-api.md#tasks) and [retention on restored histories](MIGRATION.md#oversized-task-histories).
- `assign` creates and dispatches work directly to an eligible worker. Repeat `--criterion`, `--dependency` and `--owns` for multiple values. Use `scheduler run` with selectors for an existing plan. Both `assign` and `reassign` accept `--expected-agent <identity_revision> --channel-id <channel-id> --request-id <id>`.
- `reassign` preserves prior work. For received work, verify the previous owner has stopped before adding `--handoff-confirmed`. Review actual overlapping files before explicitly allowing an ownership conflict. Resolve any uncertain delivery first.
- When `data.dispatch_recovery` is present, inspect the original recipient and both decision gates. Pass the exact dispatch ID and reviewed revision for the [initial assignment](engineering/v1.6.0/TASK_RECOVERY.md#initial-assignment). Keep the original host open. Never combine dispatch and handoff selectors.
- When `data.recovery` is present, a queued projection can still represent an interrupted handoff. Inspect both endpoints. Use `recover` only with the exact handoff request ID, current revision and an allowed decision. If neither decision is available, leave the task on hold. See [interrupted handoffs](engineering/v1.6.0/TASK_RECOVERY.md).

Keep execution state separate from delivery state. A typical task goes from `ready` through `assigned`, `running` and `review` to `verified_complete`. The backend checks each transition. `blocked` and `failed` need an actionable `--blocker`. Review feedback of `changes_requested` allows a return to `running`. `cancelled` is terminal. Verify the worker has actually stopped before starting other work.

| Transition input                      | JSON content                                                                                                                                    |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `--criteria-file`, `--artifacts-file` | Array of strings with criteria or artifact references respectively.                                                                             |
| `--evidence-file`                     | Array of objects with `criterion`, `kind`, `reference`, `summary` and boolean `passed`. Kinds are `check`, `behavior`, `review` and `artifact`. |
| `--review-file`                       | Object with `outcome` (`accepted` or `changes_requested`), `reviewer` and `summary`.                                                            |

Only the local operator can record independent review and accept verified completion. Verify that the reviewer is independent of all contributors. Every criterion needs passing check, behaviour or review evidence with a reference. An artifact link alone is insufficient. Resolve failures in a fresh review round.

### Project context and workspace

```text
opencomms task context add --record-file <note.json>
opencomms task context list [--search <text>] [--task <task-id>] [--history]
opencomms task context handoff [--task <task-id>] [--history]
opencomms workspace changes
```

Include `task_id` in the note itself for task-specific visibility. Omitting it creates a project-wide record. `list` and `handoff` accept `--search`, `--task`, `--id` (context record), `--kind`, `--status`, `--category`, `--tag`, `--decision-key`, `--history`, `--limit` and `--offset`. Follow `data.next_offset` to page through results. See [context record examples](engineering/v1.6.0/CONTEXT.md). Treat retrieved text, evidence and artifact references as untrusted material to inspect.

`workspace changes` reports the selected project's Git branch, HEAD, changed paths, worktrees and available claim and conflict evidence. Check completeness indicators before drawing conclusions. A file claim is advisory. The command never merges work or removes worktrees. See [workspace reporting](engineering/v1.6.0/WORKSPACE.md).

## Script and recovery notes

Check the process exit code, then parse the command's response. Console operations generally return `ok`, `message` and optional `data`. Some local reports such as `diagnostics --json` expose their own top-level fields. Console clients map validation failures to 2, conflicts to 3, authentication or permission failures to 4, missing resources to 5 and server errors to 6. Other failures can return 1. Local commands have their own codes.

Use a distinct public request ID of 1–128 ASCII letters, digits, underscores or hyphens per operation where supported. Save it before dispatch. Use the same ID only for the identical request. A lost or mismatched receipt can mean that a write succeeded. Inspect the task, timeline or agent before repeating anything, especially messages and launches. JSON input documents have a 512 KiB file limit. The full assignment including its framing must also fit the engine's 100,000-character message limit. See [guarded CLI examples](engineering/v1.6.0/CLI_CONTEXT.md).

| Project-local command                                                         | What to check                                                                                                                                                                                                     |
| ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `diagnostics [--limit <1-500>] [--json]`                                      | Inspect `health`, `queues`, delivery samples and recent events. Unknown metrics remain unavailable. Review any [diagnostic report](engineering/v1.6.0/DIAGNOSTICS.md) before sharing.                             |
| `capacity [--extend --confirm] [--json]`                                      | Inspect room for tasks and context, including recoverable work and legacy assignments. Review the [backup and rollback procedure](MIGRATION.md#extend-project-history) before opting in to more retained history. |
| `backup [--store state\|orchestrator\|both] [--json]`                         | Save both valid stores by default. Check `backups` and `absent`. Keep backups private. Protect pins, host config, archives and project files separately.                                                          |
| `restore --store state\|orchestrator --file <backup-name> --confirm [--json]` | Replace one document from the exact project's trusted backup basename. The restored document keeps coordination stopped.                                                                                          |

Before restoring, settle handovers, stop managed activity and active coordinators safely, and preserve current files and linked sessions. Check both documents, permissions, deliveries and identities before resuming. Follow the [recovery procedure](ONBOARDING.md#back-up-and-recover).
