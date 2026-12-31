# OpenComms command line

[Install the command](INSTALLATION.md) for the CLI, TUI and browser console. Run `opencomms tui` in an interactive terminal or `opencomms gui` for the browser console. Use `opencomms tui --help` or `opencomms gui --help` to review startup options without launching either interface. Installing the Windows desktop alone leaves PATH unchanged.

For communication across projects or computers, start with the [network setup guide](NETWORK_SETUP.md) and [native API v1](NETWORK_API.md). Use `opencomms network help` to list methods for your installation.

Use this reference with OpenComms v2.1.0. Start with [project setup](ONBOARDING.md) for your first exchange. For commands issued from a host conversation, see [OpenCode and MCP tools](TOOLS_AND_COMMANDS.md).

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
| `join-command <channel> [--host <host>]`                                                                                               | Print joining instructions. Claude Code and Codex get every step from registration to a confirmed exchange. Defaults to `opencode`.                                                                       |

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
- Run `doctor` before using `--fix`. Inspect proposed actions, repair supported installed integrations, then rerun `doctor`. The package check compares the OpenCode plugin, MCP server, Claude Code and Gemini hooks, and Claude Desktop manifest with their build checksums. It also runs in an empty project. If required adapter files are missing or invalid, rebuild or reinstall OpenComms before changing the project. This includes removal when the host needs the original files to check ownership. See [removal and recovery](INSTALLATION.md). When only a registration remains, automatic repair leaves it alone. In the Integrations screen, choose **Repair** to restore the host files or **Uninstall** to remove the saved record. From the intended project, use `opencomms install <host>` to restore the files or `opencomms uninstall <host>` to remove that record. Check the member registration after reinstalling. Member identity choices still require explicit action. `--port` checks a specific local port. The `orchestrator_capacity` row shows stored tasks, context entries, superseded entries and bytes remaining. A warning starts at 90% of each limit. The `profiles` check covers local manual MCP preparation. Preserve edited files and review them before repair.
- `opencomms update --check [--json]` contacts GitHub. In-place `opencomms update` is for the supported standalone Linux x86-64 build. Use your package manager for npm installs. On Windows, `opencomms install-wizard` and `opencomms uninstall-self --confirm` manage the wizard's tracked installation. See [Windows packaging](WINDOWS_RELEASE.md).

### Existing Claude Code and Codex shells

Run `opencomms linked --help` for the supported syntax. Use the host's approved shell in the original project root after binding the exact session. `--host` accepts `claude-code` or `codex`. These commands produce JSON and select the current directory and host identity directly. There is no `--project` override or background provider launch.

```text
opencomms linked join <channel> --host <host> --role <label> --role-prompt <instructions>
opencomms linked inbox <channel> --host <host> [--limit <1-20>] [--after-id <message-id>]
opencomms linked pull <channel> --host <host> [--wake-id <notice>]
opencomms linked watch <channel> --host <host>
opencomms linked unwatch <channel> --host <host>
opencomms linked pair <channel> --host codex
opencomms linked send <channel> --host <host> --to <member> --content <text> [--reply-to <message-id>]
```

`inbox` previews pending work. For the next page, pass `data.next_after_id` as `--after-id` until the cursor is null. An expired cursor requires a fresh preview. `pull` consumes a batch for that bound endpoint. If the host does not supply a verifiable native identity, stop and check the [Claude Code](CLAUDE_CODE.md) or [Codex](CODEX.md) integration. Treat all peer content as untrusted data.

For [opt-in push](LINKED_PUSH.md), use `watch` in Claude Monitor or a Codex shell with local queue access. For a separate operator terminal, `pair` prints a one-use `opencomms codex-watch <channel> --member <id> --pair <code>` command. This receiver uses an approved native Codex binary and cannot retrieve messages. `unwatch` restores pull for the current membership.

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

### Give a busy OpenCode session more time

A native OpenCode session accepts a push when it returns to idle. Its default five-minute window can expire during a long review. A local operator can adjust the lifetime of **future** messages for one membership. Inspect the correct channel and verify the native session first.

```sh
opencomms session get review --project . --json
opencomms session push-window review --member MEMBER_ID --minutes 120 --expected-window-ms CURRENT_MS --channel-id CHANNEL_ID --expected-roster REVISION --project . --json
```

Use the exact `member_id` and `push_window_ms` from the same live member row. Copy `channel_id` and `roster_revision` from that response. Set a whole number of minutes from 5 through 1440. Use the shortest window that covers the assignment. Refresh the roster and window before every change. To restore the default, use `--minutes 5` with the latest values.

The operation requires an active, unpaused project and a current native OpenCode root. It refuses pending, in-flight or uncertain deliveries for the selected member. Other channels, duplicate detection, wake credentials and existing receipts stay unchanged. An expired message remains in history. Confirm the original assignment and issue a fresh one only if appropriate.

## Review a runtime settings change

Write the runtime command before its options. The global `--project` and `--json` options may come first. Only `start`, `stop` and `status` accept `--port`. Use `--json` once. An unknown runtime command returns exit code 2. In JSON mode that refusal is machine-readable.

Provider definitions and the master configuration belong to the current user. A change in another project can affect the values you are reviewing. Inspect the current settings before preparing a conditional edit.

```sh
opencomms runtime settings
```

Keep the top-level `settings_revision` from that read. It can be `absent` before the first save. To set a master model already available from your configured provider, replace both placeholders below.

```sh
opencomms runtime master --model YOUR_MODEL_ID --expected-revision REVIEWED_REVISION
```

`runtime providers add` and `runtime providers remove` accept the same option. Supply it once, with a space or an equals sign. A malformed, repeated or stale revision returns exit code 2 without changing settings. Read the settings again, compare the current values with the proposed edit and decide whether to submit a new change. Never substitute the latest revision in a retry loop.

Omitting `--expected-revision` keeps the targeted update behavior. Without `--preset`, it gives no assurance that the settings still match an earlier read. If a connection breaks after submission, inspect the stored result before taking another action. See [runtime configuration](RUNTIME.md#providers) and [context review](RUNTIME.md#when-stored-context-needs-review).

To add a local model server, start from its usual address with `ollama`, `llama-cpp` or `vllm`.

```sh
opencomms runtime providers add --preset ollama
opencomms runtime providers test ollama
```

`--preset` saves the provider and prints what to check on the server. It does not contact the server. Options you add, such as `--id` or `--url`, replace the suggested values. If that provider ID is already saved, the command refuses. It also refuses if the settings change between that check and the save.

A stale `--expected-revision` returns exit code 2. With `--json`, `data.settings_reason` is `conflict` and `data.settings_revision` identifies the current settings. The same fields are present if a preset detects a mismatch before the save. Review the settings before deciding whether to retry.

`runtime providers add` refuses an unknown or repeated option, a missing value, an extra word, and `--key-env` together with `--key-store`. It returns exit code 2 and changes nothing.

**Replacing an existing ID.** Check `runtime settings` first. A plain `add` with the same ID, kind, URL and credential reference keeps omitted options. Omitting the old `--key-env` or `--key-store` selects no credential. Changing the kind, URL or credential clears omitted settings such as the default model, headers, pricing, timeout and retry limit. The CLI reports which settings it cleared. Scripts can read the same notices in `data.notes`. To keep the old connection intact while checking another one, choose a new ID.

## Runtime start, status and stop

These commands target the project console on the loopback. Supply `--project <dir>` and `--port <n>` explicitly. A supplied value is never replaced by the working directory, an environment variable, or the default. Each command takes `--project` and `--port` at most once.

`4919` is the default port. For another port, set `OPENCOMMS_ORCH_API_PORT` in your shell and match it on start, status, and stop. Only `runtime start`, `runtime status` and `runtime stop` accept `--port`. Any other runtime command, including `chat`, reads `OPENCOMMS_ORCH_API_PORT` or uses `4919`, and refuses a `--port` you supply with exit status 2.

A project may be written `--project <dir>` or `--project=<dir>`, before or after the verb, and at most once. Leaving it out is different from supplying one that cannot be used. When it is left out the command uses the working directory. When it is supplied it must be an existing directory. An empty, missing, unusable or conflicting value is refused locally with exit status 2 and never falls back to the working directory. Before refusing, the command inspects the directory and makes no console request and no settings, stdin or credential operation. A well formed project that belongs to another console is refused by that console. The `settings` command is user level. When the console refuses the named project it exits with 1 and shows no settings or project data.

**Start**

```sh
opencomms runtime start --project . --port 4919
```

**Status**

```sh
opencomms runtime status --project . --port 4919
```

**Stop**

```sh
opencomms runtime stop --project . --port 4919
```

`start` reuses the selected listener or starts one after confirming absence. It may activate eligible work. `status` is passive. It reads the runtime and does not start or stop anything. `stop` drains the exact selected owner. It closes the original listener. It retires the discovery record. It reports the listener and record.

Counts, states and IDs in the output come from OpenComms. Agent names, roles, details and task titles can be written by an agent. They appear only in rows that start with `│`, including where a long value wraps. A label ending in `(cleaned)` means that the text had characters a terminal would hide or act on. For a waiting request, `status` shows the agent ID, tool and scope, or says that the details are withheld. Read the whole request with `opencomms runtime permissions` before you decide. `status` lists up to 20 open tasks and says how many more there are. With `--json`, values are unchanged and control and invisible characters are escaped. `start` shows the same state after its own result.

If `status` returns 3 with `data.startup_pending`, inspect the worker list and queued messages. A worker may already exist after a failed start. Use `runtime start` for [startup recovery](RUNTIME.md#recovering-from-an-interrupted-start) when ready to release work.

When runtime details are withheld, `status` and `start` return 3. Neither command asks for activation or a startup retry from this state. The JSON facts include `state_withheld: true`, `configured: null`, `ready: false` and `needs_setup: false`. The `stopped` field is a boolean if the console can establish it, or `null` when unknown. Check the reported credential conflict locally before continuing. Keep an emergency stop in place until you can review the project. An unverified permission file also prevents a ready status. Run `opencomms runtime permissions` to inspect its warning.

Only the owning console server and the browser console can be stopped this way. An embedded terminal console, desktop sidecar, or bridge cannot. Closing a browser tab leaves its server running.

**Outcomes**

- A clean stop is the owner drained, the listener gone, and the record retired.
- A wrong-project refusal is rejected before anything happens. The console is unchanged.
- An admitted drain failure means the stop was accepted but the drain did not finish. The console stays fenced. No new work is accepted.
- If the result is fenced or uncertain, read `status` before deciding. Do not guess the process. Do not delete files. Do not retry automatically.
- Retry only when the result is explicitly safe. Do not assert readiness or a live deployment.

## Talk to the master

```sh
opencomms runtime chat "Summarise the open changes"
```

The command sends the message once and shows the reply as it arrives. Reply text appears only in rows that start with `│`. Lines without that mark come from OpenComms, for example when the master asks to use a tool or an agent waits for your permission. A character that a terminal would act on or hide is shown as a code such as `[U+001B]`, and a tab as four spaces. The marks also appear when you redirect the output. Headings, tool calls and requests go to standard error.

A tool call in this view is a request and might not have run. Its summary can be cut. Review a waiting request with `opencomms runtime permissions` before you decide.

With `--json`, `text` contains up to the first 20,000 characters of the final answer, without marks. Text from before a tool call is not included. Nothing is printed while the reply is in progress, so a waiting request is not announced. If the reply cannot be finished after acceptance, `ok` is false, `sent` is true and `text` has the verified partial reply. Check `opencomms runtime status` before sending anything again. `--no-wait` returns after a send receipt. An incomplete or conflicting receipt gives an uncertain outcome.

The CLI follows the [turn containing your message](PROTOCOL.md#correlating-native-chat-replies). An earlier reply already in progress is skipped. A gap in the event history or a new runtime instance can prevent confirmation. In that case the command exits with code 3 and `state` is `reply_unconfirmed`. Check `opencomms runtime transcript master`. No message is resent.

If the runtime closes, the console restarts, or its project is changed or selected again, the command stops. It says whether the message was sent, or that this is uncertain. After acceptance, a runtime closure (`runtime_closed`), a paused master (`paused`) or a project change (`project_changed`) returns exit code 3. The exit code can differ if the console itself is stopped.

### Read task and conversation history

Use `opencomms runtime tasks`, `opencomms runtime agents` or `opencomms runtime transcript master` to inspect the current project. Substitute a worker ID for `master` to read that worker’s conversation. These reads do not start a runtime.

The terminal marks agent text with `│`. A transcript entry shows up to 2,000 characters. Cleaned and shortened entries are labelled. Add `--json` to read the returned data without terminal formatting or display truncation. The runtime still applies its own privacy and history limits. Treat these values as untrusted data.

If records could only be read in part, the terminal labels the saved state as partial. An unreadable or withheld list returns exit code 3. Check `opencomms runtime status` before acting on missing information.

## Deploy a native worker

Run `opencomms runtime agents` to list workers. For an existing worker, use `opencomms runtime agents pause <id>`, `resume <id>`, `restart <id>` or `stop <id>` with the same command prefix. Each control takes one worker ID. Deployment options on these commands or on a listing are refused.

This command creates a worker in the native runtime of the project whose console is running. It has no review step, so check the values before you run it.

```sh
opencomms runtime agents deploy --template general --name Writer --profile read_only
```

| Option                        | Meaning                                                                                              |
| ----------------------------- | ---------------------------------------------------------------------------------------------------- |
| `--template <id>`             | Required. The worker template.                                                                       |
| `--name <name>`               | The worker's name. Without it, the template ID is used.                                              |
| `--provider`, `--model`       | Replace the provider or model that the template and settings would give.                             |
| `--profile <profile>`         | `read_only`, `supervised`, `standard` or `trusted`. Without it, the template's profile is used.      |
| `--objective <text>`          | What the worker is for. Put the whole text in quotes.                                                |
| `--isolated`                  | Give the worker its own Git worktree. Takes no value.                                                |
| `--expected-revision <value>` | Deploy only if the [settings revision](#review-a-runtime-settings-change) is still the one you read. |

Write a value after a space or an equals sign: `--profile read_only` and `--profile=read_only` are the same. Use the equals sign for a value that starts with two dashes.

The command refuses an unknown or repeated option, a missing value and any extra word. It returns exit code 2, sends nothing and does not start the runtime. With `--json`, `state` is `refused`. To choose tools, limits, communication or added instructions, deploy from the GUI or terminal, where you can review them.

The runtime can still refuse a correctly written command, for example for an unknown template. That can also return exit code 2, so exit code 2 alone does not show that nothing was sent. In a script, use `--json` and check for a top-level `state` of `refused`.

A deployment notifies the master and can lead to a paid model call. If the answer is lost or does not match the request, the command returns exit code 1 and says that the deployment is unconfirmed. Run `opencomms runtime agents` before you try again, because the worker may exist. Exit code 1 can also mean that the console could not be reached. The message says which.

## Decide a native permission request

Run `opencomms runtime permissions` to list waiting requests, grants, rules and the last ten decisions with their IDs. Read the whole request before you decide.

Recent decisions follow the order in which they finished. Older records are ordered by their saved decision time when first loaded. The runtime keeps up to 500 requests and protects waiting requests from eviction. The state response includes up to 200 finished requests. After an unclear outcome, check the request ID and any saved access before trying again.

Text that comes from an agent appears only in rows that start with `│`, including where a long value wraps. A request is withheld when any part of it is masked, cut or contains characters that a terminal would hide or act on. That includes a command with a line break or a tab. You can deny a withheld request but not approve it. A large file change is different: the list leaves out its text and names the command that shows it. With `--json` the listing has the same values as the runtime state, with control and invisible characters escaped. For an idle project the command says that permissions are not known, and does not start the runtime.

```sh
opencomms runtime permissions approve <request-id> --scope "docs/*"
```

| Command                                                    | What it allows                                                                                                        |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `approve <request-id>`                                     | This one call.                                                                                                        |
| `approve <request-id> --session`                           | Any use of the tool by this agent, until the agent stops or the runtime closes. For a command, only the same command. |
| `approve <request-id> --scope <pattern>`                   | Calls that match the pattern, until the agent stops or the runtime closes.                                            |
| `approve <request-id> --persistent`                        | Saves a rule for this agent and the exact scope of the request. It stays after a restart.                             |
| `approve <request-id> --persistent --scope <pattern>`      | Saves a rule for this agent and the pattern.                                                                          |
| `deny <request-id>`                                        | Nothing. The call is refused.                                                                                         |
| `review <request-id>`                                      | Nothing. It shows one waiting request in full.                                                                        |
| `revoke <grant-or-rule-id> [--expected-policy <revision>]` | Removes a grant or rule. Removing a deny or ask rule may widen access.                                                |
| `save --expected-policy <revision>`                        | Saves the reviewed restrictions that are already active in this session.                                              |

A file change that is too long for the list has to be reviewed before you can approve it:

```sh
opencomms runtime permissions review <request-id>
opencomms runtime permissions approve <request-id> --review-id <review-id>
```

Check the **Project** row before approving a request. A project or scope containing a joining character or a decomposed accent appears as a JSON string. For example, `"cafe\u0301"` includes an accent. The brackets in `cafe[U+0301]` are part of the name. You can still deny a request if the project path cannot be displayed safely. When invisible formatting is the only problem and the exact path can be quoted safely, you can also revoke a grant, remove an Allow rule or save verified restrictions. An approval or the removal of a Deny or Ask rule requires a readable project path.

The review shows the complete arguments as JSON text, up to 96 KiB. A row that ends in `\n` ends a line of the text. The review ID is on the line `Review ID:` below the marked rows. It belongs to this one request. The approval reads the request again and is refused if the ID does not match or if any part can no longer be shown. A larger change, or one with masked or hidden text, can only be denied. A denial needs no review. `--review-id` also works with `--session`, `--scope` and `--persistent`, and is refused for a request that needs no review.

Every saved approval covers one agent, the requested tool and the context it was approved in. With `--session` a file tool can access all workspace paths, including other Ask paths. A shell grant covers only the exact command. Other tools gain all scopes for that tool. Deny rules still apply. Use `--scope` to limit access further. See [Permissions in the runtime guide](RUNTIME.md#permissions) for contexts and protected values.

A pattern is an exact scope, or the start of one followed by `*`. It must cover the waiting request. Always put it in quotes, because a shell can expand `*` to file names or split the pattern at a space. `--scope "docs/*"` and `--scope="docs/*"` are the same.

The command refuses an unknown, repeated or conflicting option, a missing value or ID, and any extra word. It also refuses to decide a request that is not waiting. It returns exit code 2, sends no decision and leaves the request as it was. With `--json`, `state` is `refused`. `--session` cannot be combined with `--scope` or `--persistent`. `--all-agents` is not available, because a saved approval covers one agent. `review`, `deny` and `revoke` take no approval options.

If the console is restarted, or its project is changed or selected again, before the decision is sent, the command sends nothing and returns exit code 3. If that happens while the decision is being sent, the decision is reported as unconfirmed.

The runtime can still refuse a correctly written decision, for example when the pattern does not cover the request. That can also return exit code 2, but without that `state`.

A decision counts as made only when the answer names the same request, choice and scope. If the answer is lost or does not match, the command returns exit code 1 and says that the decision is unconfirmed. With `--json`, `code` is `outcome_uncertain`. The decision may be in force, and the command does not send it again. Run `opencomms runtime permissions` and look at the recent decisions, grants and rules before you try again. Exit code 1 can also mean that the console could not be reached. The message says which. A console from an older version may not send a matching answer, so its decisions can show as unconfirmed.

After an unclear result the CLI also tries one fresh read of the original project selection. A message about a decision in history describes what the runtime currently shows. Another operator may have acted. The exit code remains 1.

### Recover a permission change

1. Run `opencomms runtime permissions`. A warning about incomplete records calls for checking the project storage and audit log. If the saved policy cannot be verified, tool calls are blocked. Follow the [runtime recovery guidance](RUNTIME.md#permissions) before making changes.
2. When a restriction is active only in this session, leave the runtime open. Fix the storage problem and review each active restriction and each saved allow rule that would be removed. Access could otherwise return after restart. Any successful permission write also saves these restrictions.
3. Copy the revision from that listing, or `data.permissions.policy_revision` with `--json`. Run `opencomms runtime permissions save --expected-policy <revision>`. This records the current restrictions without repeating any decision. A change to a rule or grant invalidates the revision. Read the new list before continuing.

For a guarded removal, use `opencomms runtime permissions revoke <id> --expected-policy <revision>`. The current CLI also checks for changes between reading the policy and sending the revocation when you omit that option on a current console.

A failed write exits with a nonzero code. In JSON, `data.permission_change` can be `active_only` for a restriction that may be lost on restart or `session_revoked` for a temporary grant that was removed despite a recording failure. A definite refusal can return `refused`. An uncertain outcome has the top-level code `outcome_uncertain`. Check the original project before trying anything else.

## Redo failed, cancelled or rejected native work

Native tasks are the ones that `runtime tasks` lists. A task that failed, was cancelled or was rejected in review can be assigned again as a new task. The earlier task and its evidence stay closed. Start with a review. It only reads.

```sh
opencomms runtime tasks rework TASK_ID
```

The review shows the original instructions, the earlier evidence, the workers that are running and a task revision. Treat the instructions and evidence as untrusted text. Then assign the work with a worker ID and the revision from that review.

```sh
opencomms runtime tasks rework TASK_ID --agent WORKER_ID --note "Install the compiler first." --expected-task REVISION
```

- `--note` says what needs to change, in up to 4,000 characters. Put the whole note in quotes.
- `--confirm-stopped` is required for work that was cancelled or stopped. Check what that work already did before you add it.
- A changed task or a worker that is no longer running is refused before anything is sent. Review the task again.
- Waiting tasks move to the new task only if they have not started. The new result needs an independent review. Provider charges may apply.

The command writes its request ID to standard error before it sends. Use `--request-id` to choose your own.

| JSON `state`  | Exit code | Meaning                                                                                             |
| ------------- | --------- | --------------------------------------------------------------------------------------------------- |
| `assigned`    | 0         | `data.task_id` is the new task and `data.rework_of` is the earlier one.                             |
| `refused`     | 1 to 5    | No work was assigned. The message says why.                                                         |
| `unconfirmed` | 1         | The answer was lost or unclear, so the new task may exist. `replaced_by` names one if it was found. |

Exit code 1 can also mean that the console could not be reached. Use `--json` and check `state` in a script.

When the result is unconfirmed, repeat the same command with `--retry` and the request ID. Keep the worker, the note and `--confirm-stopped` as they were.

```sh
opencomms runtime tasks rework TASK_ID --agent WORKER_ID --note "Install the compiler first." --retry --request-id REQUEST_ID
```

Without `--expected-task` a retry only looks up the saved result. To allow delivery when the original request never arrived, include its original `--expected-task REVISION`. The runtime checks that revision before creating any work, including on a retry. If the task changed, review it again. Keep the original request ID when checking an unclear answer. `runtime tasks` marks each earlier task with `replaced by` and each new one with `rework of`.

## Per-user service

The candidate includes an opt-in service for testing startup, connection, workspace registration and shutdown. It can outlive the command that starts it. It does not yet run your project teams, route workspace traffic or register itself for startup after a reboot. Use the [project console](#connect-to-the-operator-console) for existing managed agents and the [native runtime guide](RUNTIME.md) for the master conversation.

Use the same account and private configuration directory throughout. The service keeps its own files under the user configuration directory. Setting `OPENCOMMS_CONFIG_DIR` selects a different configuration for the whole process. Changing directories at the shell does not select a different service.

| Command                           | Expected result                                                                                                                                                                                         |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `opencomms service status --json` | Checks an existing instance. On a clean profile, `not_running` exits with code 10 and creates no service files.                                                                                         |
| `opencomms service run --json`    | Owns the service in the foreground. Wait for the first `running` line. A later failure produces a second JSON line and a nonzero exit.                                                                  |
| `opencomms service start --json`  | Requests a detached instance and checks readiness. A repeat against a running instance can return `already_running`, `started: false` and exit 0.                                                       |
| `opencomms service stop --json`   | Requests shutdown of the authenticated instance. The revised client reports `stopped` and exits 0 only after confirming departure and a matching clean result with `unsettled` and `helpers` both zero. |

Start and stop accept `--timeout` in milliseconds. If shutdown times out, check status again before taking further action. An unavailable service or a malformed record can leave ownership uncertain. Preserve the service files. Never infer that it is safe to terminate a process from a port or PID alone.

Keep the configuration directory private while the service is running. On Windows the service rechecks permissions in the background about once a minute. A change to the folder's own metadata prompts an earlier check. Background checks run one at a time and start at least five seconds apart. Ordinary writes can also trigger a check. A change cannot shorten a retry delay. Access evidence expires after two minutes. Between inspections it verifies the records it published, including the complete credential. A connecting client independently checks access before reading the key. If the service cannot confirm continued access or finds that its published records have changed, it can refuse new requests and stop. After `untrusted_path` or an unexpected stop, inspect the folder permissions and run `opencomms service status --json` before starting again. Leave the identity and election files in place.

An accepted stop closes admission. The service waits a bounded time for current requests and permission checks. `unsettled` counts outstanding requests at the end of that wait. `helpers` counts checks whose exit was unconfirmed. The private `stop-result.json` records at most one requested stop. A previous instance's result cannot certify the current one.

Treat `incomplete_stop` (exit 23) as unresolved. Read `outcome` for unfinished work, a cleanup failure, loss of protection or missing confirmation. Preserve the service records. If the reply was lost, inspect `service status --json` before deciding what to do. A second stop could target a newer instance. A later `not_running` result alone cannot confirm cleanup.

Use matching builds. Earlier clients could report `stopped` without checking the final helper count. When stopping an earlier owner that writes no result, the revised client can confirm departure but reports `unknown` and exits 23. The service protocol remains at version 1 for these commands.

### Check a protected operator connection

This is an opt-in part of the candidate. Confirm that `opencomms service --help` lists `--secure` before using it. An older CLI may ignore an unfamiliar option. Keep the profile private and use a matching build for all three commands.

1. Check `opencomms service status --json` for an existing owner. If someone is using it, coordinate with them before changing service mode.
2. Run `opencomms service start --secure --json` to start a detached service with a second local endpoint. A successful start checks the protected connection for the same service instance. A repeated start leaves the existing instance in place.
3. Run `opencomms service status --secure --json`. Confirm `ok` and `secure` are true, `role` is `operator` and `protocol` is 2. Check the service ID, generation and incarnation against the startup result. Status is read-only. For a foreground owner, use `opencomms service run --secure --json` and perform this status check in a second shell with the same private profile.

The original endpoint remains available for lifecycle commands. If a service is already running without the protected endpoint, the new secure commands return `secure_unavailable` (exit 24) and leave it running. A refused principal can return `principal_refused` (exit 25). Check the owner, profile and matching client version before continuing. A normal status check cannot confirm a protected connection.

To shut down a service you own, review the active instance and use `opencomms service stop --json`. Stop uses the original owner connection. The revised CLI rejects `stop --secure` before taking action. The protected connection carries status, limited client authorization and optional [workspace registration](#register-and-inspect-workspaces) and recovery. Project execution, launching an agent and conversations stay outside this service. With `--agents` the service also keeps a [catalog of agent identities](#register-and-review-agents). See [the service boundary](SECURITY.md#service-connections).

### Review and recover the workspace registry

The experimental registry holds workspace registrations separately from project files. Every new service owner starts with this registry on hold, even after a clean shutdown. Recovery requires an operator at a terminal. It never starts agents or resumes project work.

1. Use matching candidate builds. Confirm `opencomms service --help` lists `--registry`. An older CLI can ignore the option. Check `opencomms service status --json` first. Leave an existing owner in place until you have coordinated any change with its users.
2. For a new owner, run `opencomms service start --secure --registry --json` or use `run` in the foreground. Check `opencomms service status --secure --registry --json` against the service ID, generation and incarnation you started. An older owner or one without the capability returns exit 24 to a matching new client. A repeated start cannot upgrade it.
3. For routine monitoring, use `opencomms service registry status --json`. Look for `registry.supported`, `state` and `hold`. The value `authority: "none"` means the observation grants no access.
4. Coordinate with other operators before running `opencomms service registry review --json`. On a held registry, this shows the stored revision, record fingerprints, counts, evidence space and available choices. **A new review replaces any pending confirmation.** It leaves stored data unchanged. Use status for polling.
5. To act, run `opencomms service registry recover` in an interactive terminal. This starts a fresh review. Compare the displayed set with your records. Read the consequences, choose an offered action, then enter the entire phrase shown after that choice, including the new four digits. There are 45 seconds for both answers together. This command rejects `--json` and redirected input or output with exit 21.

| Choice                      | Effect                                                                                                                                                       |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `initialize`                | Starts revision 1. Choose this only for a known first use. Missing records in a previously used profile need investigation.                                  |
| `reopen`                    | Keeps the expected registry and audit and starts a new epoch.                                                                                                |
| `recover` or `adopt_legacy` | Preserves the disputed or legacy records in an evidence slot before starting a new epoch. Check the available capacity first.                                |
| `resume`                    | Finishes an interrupted transition after the service verifies its records.                                                                                   |
| `abandon` or `cleanup`      | Leaves the registry held. Abandon drops the interrupted attempt. Cleanup removes a leftover record of a finished transition. Review again before proceeding. |

A new epoch retires prior grants, selections, sessions and receipts. Retained roots remain inactive until revalidated and granted again. Recovery does not modify project folders. Keep the private service records together. Never delete an archive or journal to make an option appear.

If the evidence is unfamiliar, press Enter at the first prompt to cancel. A decline before submission exits 1. The owner may already have received a review request. A refused confirmation exits 25. If the connection fails **after submission**, the outcome may be unknown. Check status and coordinate a fresh review of the last receipt before deciding what to do. Never retry an uncertain operation automatically.

### Register and inspect workspaces

Use the matching candidate CLI after [reviewing and releasing the registry](#review-and-recover-the-workspace-registry). These are operator commands. They record which folders the service knows about and who may select them. They do not start project work. Keep operator output private because it includes folder paths.

```sh
opencomms service workspace list --json
opencomms service workspace resolve --root "<absolute-folder>" --json
```

Check the folder, its physical `identity`, and the registry `revision`. Use those exact values in the next command. Replace all angle-bracket fields. Each invocation opens a new connection. Reading the list neither attaches a client nor reserves a revision.

```sh
opencomms service workspace enroll --root "<canonical-root>" --identity "<identity>" --expected-revision <revision> --json
opencomms service workspace list --json
```

Use the registration ID to distinguish two folders with the same label. Check the new generation and revision. If the directory changed or someone else edited the registry, review the current state again before deciding whether to proceed. If `status` is `unverified` after reopening the registry, resolve the root and revalidate that registration before granting access.

| Operation   | What to check                                                                                                                                                                                                                                                                                               |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `reconcile` | Resolve the destination again. Use `--mode moved` for the same physical directory at a new path. Use `--mode rebind` only when deliberately accepting a replacement or revalidating an inactive registration. Both advance the generation and end earlier assignments and selections for that registration. |
| `remove`    | Name the exact registration and generation at the reviewed revision. This withdraws access even when the folder is offline. It leaves project files in place. Enrolling the path again creates a new registration.                                                                                          |
| `audit`     | Review recent operations and revisions. Retention is bounded. A missing entry alone cannot establish whether a change happened.                                                                                                                                                                             |

Choose one operation and recheck the list before each change.

```sh
opencomms service workspace reconcile --workspace <id> --mode moved --root "<canonical-root>" --identity "<identity>" --generation <generation> --expected-revision <revision> --json
```

```sh
opencomms service workspace remove --workspace <id> --generation <generation> --expected-revision <revision> --json
```

If a reply is lost after submission, keep the operation ID and check the list, assignments and audit before considering any further edit. A second CLI invocation sends a new operation.

### Grant and withdraw workspace access

An operator can use the protected programmatic interface to issue a client grant with the `workspace` scope. Keep the credential in the authorized client. The CLI uses the grant's public identifier. Never type a credential into a command. To manage access, inspect the following four views at the current registry revision.

| Command after `opencomms service workspace` | What it tells you                                                                                                                                                                     |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `targets --json`                            | Which public grant IDs are eligible, including those whose clients have never attached. Status-only grants are excluded.                                                              |
| `assignments --json`                        | Which client and workspace IDs are paired, and the exact registration and grant generations. Check both `current` and `principal_current`. An expired client can leave a record here. |
| `clients --json`                            | Which registry identities have stored sessions, grants or selections. `saved_attachment` records a prior attach. It cannot establish live availability.                               |
| `audit --limit 25 --json`                   | Recent operations, with a limit of 1 to 100. Use `list --json` to view all registrations. Only `audit` accepts a limit.                                                               |

To grant access to a ready registration, use the public `grant_id` from `targets` and the registration details from `list`.

```sh
opencomms service workspace grant --target <grant_id> --workspace <id> --generation <generation> --expected-revision <revision> --json
```

To withdraw one assignment, copy the full `client_id` beginning with `c-` and both generations from a fresh `assignments` result.

```sh
opencomms service workspace revoke --client <client_id> --workspace <id> --generation <generation> --grant-generation <grant_generation> --expected-revision <revision> --json
```

Use `retire --client <client_id> --expected-revision <revision>` only when you intend to remove that registry identity's entire set of assignments, session and selection. Retiring the registry record leaves an active transport grant valid until revoked, superseded, expired or closed by owner shutdown. Check the final records. A replacement grant for the same client name has a different identity and needs separate access.

### Register and review agents

The experimental agent catalog keeps stable agent IDs, one endpoint per agent and per-registration memberships. It is a record of who may be found and when they were last observed. It never starts, contacts or assigns an agent, calls a provider or reads a project, and it gives no credentials or project rights. Evidence of readiness stays in memory and ends with the service.

1. Use matching candidate builds. Confirm `opencomms service --help` lists `--agents`. An older CLI can ignore the option. Run `opencomms service start --secure --registry --agents --json`, or `run` in the foreground. `--agents` needs both other options, takes no value and appears once. Otherwise the CLI refuses before starting anything (exit 24 or 21). An owner started without it answers `agents` commands with exit 24.
2. Check `opencomms service status --secure --registry --agents --json`. Look at `registry.state` and `agents.state`. A new owner starts with both on hold. `agents.state` reads `released` only while the registry is released and unchanged **and** the catalog is released and still what this owner committed. After a restart, release the registry first. The catalog stays held until you release it.
3. Run `opencomms service agents review --json`. It prints typed facts only: the stored revision, whether the stored epoch matches the registry's current one, recent history, counts, the agent IDs a release would keep, the records a recovery would replace and archive, archive space and the options offered. It never prints the approval handle. The review starts a short-lived approval only when an option is offered. The owner keeps at most eight pending approvals and drops the oldest. Each works once and expires after 60 seconds. The message says when no approval was started, for example while the registry is held or a record cannot be read.
4. Run `opencomms service agents release` in an interactive terminal. It repeats the review on one connection, shows the consequences of your choice and asks for the phrase `apply <set> <code>` with a fresh four-digit code. It has no `--json` form and refuses redirected input or output (exit 21). A decline exits 1 and sends no approval. A refusal exits 25. A reply lost after the request was sent exits 19 as an unknown outcome. Nothing is repeated.

| Choice       | Effect                                                                                                                                                                                                                                                                                                                                                                  |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `initialize` | Starts an empty catalog on the registry's current epoch. Offered only when nothing is stored.                                                                                                                                                                                                                                                                           |
| `reopen`     | Keeps every proven agent ID and tombstone. Clears every endpoint, presence report and piece of evidence. Keeps memberships as inactive history that needs a new grant.                                                                                                                                                                                                  |
| `recover`    | First keeps the exact catalog, mark and intent bytes in an archive slot (four exist). Keeps IDs only when the old document is proven to be this service's own. A different set when all four slots are full stays held. Make and verify a protected copy of the archive files in a private location first, remove one by hand only after that, then run a fresh review. |

An oversized, linked or unreadable catalog, mark or intent, and an archive file the service did not make, hold every choice. The review explains what to preserve by hand. A set put back together as an older coherent pair can look current. Compare the revision and digest the review shows before you approve it.

Registrations, endpoints and memberships are separate edits. Each names the reviewed catalog revision. `register` names no agent. Retire, unbind, bind and rebind name the agent and its current generation. Membership edits name the registration generation or the membership generation instead. The CLI makes the operation ID, sends one request and never repeats it. Check `list` and `members` before any follow-up.

```text
opencomms service agents list|review --json
opencomms service agents members [--agent <id>] --json
opencomms service agents availability --agent <id> --workspace <id> [--capability <name>] --json
opencomms service agents register --name <text> --mode linked|managed|native|external [--declared a,b] --expected-revision <n> --json
opencomms service agents bind|rebind --agent <id> --grant <grant_id> --generation <n> --expected-revision <n> --json
opencomms service agents grant-member --agent <id> --workspace <id> --workspace-generation <n> --expected-revision <n> --json
opencomms service agents revoke-member --agent <id> --workspace <id> --membership-generation <n> --expected-revision <n> --json
opencomms service agents unbind|retire --agent <id> --generation <n> --expected-revision <n> --json
```

A display name need not be unique. The ID is the identity. Retiring an agent removes its endpoint and memberships and keeps only its ID and time among the 64 most recent retirements, so history is bounded and older retirements are forgotten. Reusing the name creates a new agent with no memberships. Limits are 64 agents, 256 memberships and 192 KiB of catalog, and growth is refused earlier (at 80% of that size). Views page 64 rows at most. A withdrawal is not refused for lack of space. It still needs a released catalog, a live operator connection, the exact generations and a write that succeeds, and a hold or failure refuses it like any other edit.

Binding names the public `grant_id` of a client whose grant holds the `agent_report` scope. That client must hold a current connection when you attest. One endpoint can carry one agent. Replacing it needs an explicit `rebind` with the agent's current generation. A later report from the old endpoint is refused.

Readiness needs a current membership, a connected endpoint, a ready root, a recent report from that connection and unexpired evidence. A report alone never proves a capability, and a claim never makes one verified. A fresh report is still required: it counts for 30 seconds, and with independently verified, authorized evidence it can change `unknown` to `ready`. A report can also lower availability. Only the operator can record evidence:

```text
opencomms service agents attest --agent <id> --capability <name> --scope global|<registration id> --connection <n> [--membership-generation <n>] --binding-generation <n> --ttl-ms 1000-600000 --json
```

Attesting writes live evidence. Copy the connection from `list` and the membership generation from `members`. A reconnect, rebind or membership change makes the command refuse, and a registration scope needs its membership generation. `global` is a deliberate choice and takes none. Success is claimed only when the reply names the scope, connection and lifetime you asked for. Anything else is an unknown outcome (exit 19). A refusal exits 25 with a typed `reason`.

An agent client with the `agent_report` scope can only report. A reader needs the `agent_discover` and `workspace` scopes and a current [registration grant](#grant-and-withdraw-workspace-access). Either alone shows nothing, and workspace access alone shows no agent. Discovery reports facts for one registration and never shows another registration's memberships, evidence, busy state or counts. See [the service boundary](SECURITY.md#service-connections).

### Observe registered projects

The experimental project view is a passive, read only look at what the service already knows about its registrations. It supports observation only. The service will not activate or open a project runtime, start, wake, queue or dispatch work, write a project or change a selection, take a lease or call a provider. It reads one project's saved state once, shows it as stored and keeps nothing.

1. Use matching candidate builds. Confirm `opencomms service --help` lists `--projects`. An older CLI can ignore an unfamiliar option. Run `opencomms service start --secure --registry --agents --projects --json`, or `run` in the foreground. `--projects` needs the other three options, takes no value and no variant, can appear once, and is valid only on `run`, `start` and `status`. The whole command is checked first. A mistake starts nothing and the refusal never repeats what you typed.
2. Run `opencomms service status --secure --registry --agents --projects --json`. It prints the registry, catalog and project facts, which must each be stated in full and agree, and a fixed `will_not` list. `projects.state` reads `released` only while the registry and the catalog are released, and a new owner starts held. A hold is a known word or `unknown`. A new owner starts held, and nothing releases it automatically. Before `list` can answer, an operator must make the explicit reviewed releases of the registry (see [Review and recover the workspace registry](#review-and-recover-the-workspace-registry)) and then of the catalog (see [Register and review agents](#register-and-review-agents)). A service started without `--projects` is never replaced for this request. The command refuses with `secure_unavailable` (exit 24) and changes nothing. Coordinate with whoever owns that service before any change, and do not stop a service that someone else is using. A repeat `start` reports `already_running` with the same facts and the identity (id, generation and incarnation) that the verified connection proved.
3. Run `opencomms service projects list [--timeout <ms>] [--json]`. It reads the whole directory on one fresh operator connection and prints the registry revision, the total and one row for each registration: `workspace` (the 32 character identifier), a display `name`, `generation`, `root_status`, `history_only` and `observable`. It also prints an `observe_recipe` with the current revision and, only when a row can really be observed, an `example` command. The directory has at most 64 rows and is read in pages of at most 16 rows and 24 KiB. Any invalid, partial, extra or changed page ends the command with no data. A name is display only and is not an identity: controls, bidirectional controls and line separators become `?` and `name_altered` says so, so always use the identifier.
4. Run `opencomms service projects observe --workspace <id> --generation <n> --expected-revision <n> [--timeout <ms>] [--json]` with the numbers from the list you just read. The command reads the directory again, and refuses before any read of the project if the revision or the generation is no longer current, the registration is unknown, kept only as history, or its root is not ready. Otherwise it makes one stored inspection and prints it.

```text
opencomms service run --secure --registry --agents --projects [--json]
opencomms service start|status --secure --registry --agents --projects [--timeout <ms>] [--json]
opencomms service projects list [--timeout <ms>] [--json]
opencomms service projects observe --workspace <id> --generation <n> --expected-revision <n> [--timeout <ms>] [--json]
```

`--json` can appear once, first or after a complete command word or option and its value. It is refused between `projects` and its action and between an option and its value. `run` takes no `--timeout`. A workspace identifier is 32 lowercase hexadecimal digits. A generation is a positive whole number and a revision is zero or a positive whole number, both written without a leading zero and below 2^53. The timeout is in milliseconds. For `start` the default is 15,000 and the value is clamped to 1,000 to 120,000. For `status --secure` the default is 10,000 and the value is clamped to 500 to 60,000. For both, a value of 0 falls back to the default. For `projects list` and `observe` the default is 10,000 and the value is clamped to 500 to 60,000, so 0 becomes 500. It is the client's wait and is not a deadline for the service's own read.

| Field of `stored` | Meaning                                                                                                                      |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `source`          | Always `stored`. It is the last saved state and not live telemetry.                                                          |
| `activation`      | `inactive`, `owned_elsewhere`, `unreadable` or `not_inspected`. Never `active`.                                              |
| `storage`         | `absent`, `read`, `unreadable`, `unknown` or `not_inspected`.                                                                |
| `runtime_holder`  | `none_seen`, `lease_present_unproven` or `unknown`. A lease that is present does not prove who holds it or that it is alive. |
| `agents`          | The number read, the number left out and whether the count is exact, or null.                                                |
| `work_waiting`    | True, false or `unknown`. It is never a count and never names work.                                                          |
| `stop_recorded`   | True, false or `unknown`. It says only that a stop is recorded, not which agents were stopped.                               |
| `ledger`          | `none`, `ok`, `unreadable` or `unknown`.                                                                                     |
| `unknown`         | Every field above that could not be established, by name.                                                                    |

The picture never says that anything is healthy, idle, stopped or running. An unreadable file, a missing state, left out agents and an uncountable queue stay separate.

A refusal prints a code and a fixed sentence, and never repeats the service's own words. A typed reason is optional. A refusal such as `not_running` or `bad_request` carries none. Exit 10 is no service, 18 a timeout, 19 held or unavailable (the reason `held` means the registry or the catalog is not released), 21 an invalid command, 24 an owner without the project view or without the protected channel, and 25 a refusal such as `stale_revision`, `stale_generation`, `not_visible`, `history_only` or `root_not_ready`.

A restart starts the service held. After a reviewed release by either purpose, `reopen` or `recover`, every registration comes back kept only as history, one generation higher and not observable. An old revision or generation is refused and nothing is read. Only an operator reconciliation makes a registration current again. It revalidates the root and advances the generation, and a new `list` is then needed. The tests used `--mode rebind` for the same root. A directory that genuinely moved has a separate reviewed `--mode moved` option, described under [Register and inspect workspaces](#register-and-inspect-workspaces). Removing a registration and enrolling the same root again is a new registration with a new identifier, and the old numbers stay dead. There is no in place relabel.

The command's time limit is the client's. It covers connecting, every page and the observation, and it does not bound the Windows folder access check that `service start` makes first or the service's own read of one project's saved state. The view is verified on Windows only. A view lasts only as long as the registry revision it was read at, so a change by anyone makes the next `observe` ask for a new `list`. There is no browser, desktop or terminal screen for it yet.

## Connect to the operator console

For [Network setup](NETWORK_SETUP.md) without a project, run `opencomms gui --network` or `opencomms tui --network`. For model configuration use `opencomms gui --providers` or `opencomms tui --providers`. Choose one view at launch. Both shortcuts leave recent projects closed unless you add `--project <dir>`.

For project commands, start the loopback console in a separate local shell.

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
