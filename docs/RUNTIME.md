# Native agent runtime

To use OpenComms solely for communication, [set up a network node](NETWORK_SETUP.md) and connect existing agents. You can leave the native runtime stopped.

OpenComms can also run its own agents on this machine. The native runtime starts a master AI and worker agents that OpenComms itself hosts, in the console process. It is separate from the managed workers (OpenCode, Codex and ACP), which OpenComms only launches and talks to. The runtime is managed through the project's loopback console: `opencomms runtime start` launches or reuses that console and may activate eligible work, `opencomms runtime status` is passive, and `opencomms runtime stop` drains the owning console and retires its discovery record. This guide is for the operator: how to start the runtime, what it can do, and how to read what it records.

## What the runtime is

The runtime is a master AI plus worker agents that OpenComms runs. The master plans and assigns work; the workers do it. All agents run inside the one runtime process, each with its own conversation, limits and permissions, and a worker's tools are limited to what its profile and the operator allow.

The runtime lives in the console process for a project. `opencomms runtime start` reuses the project console if one is already running. After confirming none is, it starts a detached background console. That console keeps running after the CLI, TUI or GUI window that started it is closed. An embedded runtime in a TUI or desktop runs with its host. One runtime serves one project at a time. It writes a lock file to `.opencomms/runtime/`. A second process for the same project is refused.

Chat refuses empty messages and messages made entirely of spaces, control characters or invisible formatting before taking the project lock. Direct runtime messages and broadcasts use the same visibility check. Messages can include indentation, emoji and joiners. Existing credential masking still applies.

One runtime message may contain up to 20,000 UTF-16 code units and 48,000 UTF-8 bytes. The complete queue entry, including JSON escapes and metadata, must fit in 96,000 bytes. Chat checks the original entry before taking the lock. The queue checks the original and masked versions before saving anything. If a message is too large, shorten it and send it again.

The `runtime_chat` operation always sends to the master. Supply `content` only. The bridge can include `request_id` and `operation_id` for correlation. Unknown options such as a different recipient or a dry run are refused before a project is opened.

**Opening a console or selecting a project does not start its runtime.** You can read state, history and settings, check a provider or use emergency stop without activating it. If messages are waiting, use `opencomms runtime start` or Start in the console when you are ready to run eligible work. The waiting count describes the queue at that moment. Messages can remain queued if a stop, pause or [context review](#when-stored-context-needs-review) applies. A project with nothing waiting can also start on its first message or deployment.

**Project shutdown in the Windows candidate.** `opencomms runtime stop` targets the exact selected console. For outcomes and retry guidance, see [Runtime start, status and stop](CLI.md#runtime-start-status-and-stop). Older builds left an ownership record and an entry for the old console. A restart on the same port left two entries. Check with `status` before acting. This is separate from the emergency stop, from linked sessions, from task completion, and from the [per-user service](CLI.md#per-user-service), which has its own shutdown command. For a foreground console you started, use Ctrl+C in its own terminal and check that work has settled before restarting.

### Recovering from an interrupted start

If startup fails after OpenComms has saved a worker, check **Agents** or `opencomms runtime agents` first. Deploying the worker again can create a second worker. A runtime can remain open for inspection with `startup_pending: true` and `ready: false`. In that state `runtime status` exits with code 3. Reading status never retries startup.

Review the queue before starting. Use **Retry startup** in Chat, **Ctrl+P → Start native runtime** in the terminal, or `opencomms runtime start`. Starting can deliver queued work and incur provider charges. The prompts refer to the observed attempt and queue. If those or your settings change, refresh before trying again. With an empty queue the next work request can also retry startup.

If you used emergency stop during the interruption, resume the stopped project or agents first. This lifts the stop while leaving queued work on hold. Check the queue again before confirming startup. Earlier work may already have run.

A request naming a missing agent or task does not start an idle runtime or retry an interrupted start. A waiting queue takes priority over these checks. Review it before activating the runtime. A refused first deployment or control can leave an empty `.opencomms/runtime/` directory. If a lock is temporarily busy, the console retries releasing it without starting agents. Leave the lock in place and check status again.

## Quick start with the CLI

Work from the project root. Settings and credentials work even with no console running, or in a console with no project selected, because they are per user, not per runtime.

Skip credential storage for an unauthenticated local model. For a hosted provider, the CLI accepts a pipe on standard input or a named environment variable. A provider can also refer directly to an environment variable using `--key-env`.

On macOS the Keychain writer passes a single command through standard input. It uses the [interactive input mode](https://github.com/apple-oss-distributions/Security/blob/main/SecurityTool/macOS/security.c) and [hexadecimal data option](https://github.com/apple-oss-distributions/Security/blob/main/SecurityTool/macOS/keychain_add.c) of `/usr/bin/security`. The value stays out of the process arguments. The writer accepts up to 1,900 UTF-8 bytes to leave space for the account name and command in the input buffer. Use `--key-env` for longer values. Verification on a live Mac remains a release check.

```sh
# Optional stored key from an already configured variable
opencomms runtime credential set anthropic_key --from-env ANTHROPIC_API_KEY
```

Choose one provider. Replace the example model name with an ID that your server or account supports. The first example uses a local OpenAI-compatible server ([setup for Ollama, llama.cpp and vLLM](#local-model-servers)). The second needs a stored key or `--key-env ANTHROPIC_API_KEY` in place of `--key-store anthropic_key`.

```sh
opencomms runtime providers add --id local --kind openai-compatible --url http://127.0.0.1:11434/v1 --model llama3.1:8b
opencomms runtime providers add --id anthropic --kind anthropic --url https://api.anthropic.com --key-store anthropic_key --model YOUR_MODEL_ID
```

For the local example, set the master, then start and check the runtime as shown below. For the hosted example, use `--provider anthropic` and the same model ID you configured. Start can run previously queued work.

```sh
opencomms runtime master --provider local --model llama3.1:8b
opencomms runtime start --project . --port 4919
opencomms runtime status --project . --port 4919
```

`4919` is the default port. If you use another port, set `OPENCOMMS_ORCH_API_PORT` to that number in your shell before running these examples. Match the port on start, status, and stop. Only `runtime start`, `runtime status` and `runtime stop` accept `--port`. Every other runtime command, including `chat`, does not take it. Without it these commands read `OPENCOMMS_ORCH_API_PORT` or use `4919`. If you supply `--port` to one of them, the command refuses with exit status 2 and changes nothing. Every runtime command takes an existing `--project <dir>` or `--project=<dir>` at most once and never falls back to the working directory for a value you supplied. `runtime settings` is user level and shows no settings when the console refuses the named project.

Chat with the master and stream its reply.

```sh
opencomms runtime chat "Summarise the open changes"
```

When you are finished, stop the console.

```sh
opencomms runtime stop --project . --port 4919
```

For outcomes and retry guidance, see [Runtime start, status and stop](CLI.md#runtime-start-status-and-stop).

When an agent needs a permission, decide it in the GUI, the TUI or with the `permissions` command, which also accepts `deny` and `revoke`, and `--session`, `--scope <pattern>` or `--persistent` for wider approvals:

```sh
opencomms runtime permissions approve perm_ab12cd34
```

## Editing settings across projects

The runtime reads user settings from a shared configuration. If two projects edit the same settings at once, check the stored result before resolving a conflict. In the [browser](GUI.md#review-changes-in-runtime-settings) you can choose which changes to apply. The [terminal](TUI.md#start-in-chat) asks for a fresh confirmation when the master configuration changes during editing.

For a conditional CLI update, read `settings_revision` from `opencomms runtime settings`. Pass that exact value once with [`--expected-revision`](CLI.md#review-a-runtime-settings-change) on the provider or master command. A saved setting is separate from approval to [resume earlier work](#when-stored-context-needs-review).

## Providers

There are two kinds: `openai-compatible` and `anthropic`. Both use the same base URL and credential model.

Use `none` if the server needs no key, `env` for a named environment variable or `store` for a named credential. Storage uses Windows DPAPI, the Secret Service on Linux or Keychain on macOS, subject to the [macOS size limit](#quick-start-with-the-cli). On Linux, `store` needs `secret-tool` in `/usr/bin`, `/bin` or `/usr/local/bin` and a working desktop Secret Service. If the helper is missing, state reads and `none` or `env` references still work. Stored credentials remain unavailable. A failed deletion leaves the cached credential active and reports an error. Keep raw values out of settings, headers and project files.

Use HTTPS for remote providers. OpenComms checks the address when you save a new connection and again when you use it. It refuses credentials over HTTP outside loopback, and rejects embedded credentials, queries and fragments in the base URL. Check the exact destination before sending any conversation data. A remote HTTP address with a key produces this message.

> Use https to send a credential to a provider on another host.

The adapters allow HTTP to `localhost`, `127.0.0.1` and `[::1]`. Confirm which local process owns the endpoint before using it.

**Repairing an old address.** An older version could save an address the adapters refused. OpenComms hides a URL containing credentials, a query or a fragment in settings views. Unrelated edits leave that entry in the file. Replace the provider under its existing ID with a clean base URL and specify its credential reference and model again. Review any custom headers, pricing, timeout and retry limit first. The replacement clears those settings unless supplied again. If a secret was ever included in the address, rotate it with the provider. Review the stored and proposed connection before confirming in the GUI.

Pricing is configured per model with `input_per_mtok` and `output_per_mtok`. Capability labels describe the adapter. OpenAI-compatible servers vary, so tool calls, structured output, reasoning effort, usage and context length are marked `unknown`. The Anthropic adapter declares these `supported`. Confirm the feature on the selected server and model before depending on it.

A consumer subscription (the Claude or OpenAI app) is not API access. The runtime calls the API with a provider key. If you do not have an API key for a host, the runtime cannot use it, even if you pay for the consumer product.

Test a provider with `opencomms runtime providers test <id>`: it reports latency and the available models. The CLI validates the health result against the provider contract (a finite numeric latency and a string list of model names; an empty list is healthy). The command exits 0 when the provider is healthy, 1 when the health result is failed, unavailable or malformed, and the standard transport codes for console errors (403 exits 4). `--json` prints the raw envelope.

`providers test` and `providers models` also work with no console open. They ask the server only for its model list and never start a chat. With no console, a key from `--key-env` is read from the shell that runs the command. If a console is running, its answer stands, even when it refuses.

A check can point to two common mistakes. After HTTP 404 it suggests an address ending in `/v1` when the configured one is clearly incomplete. After a passing test it names a configured model that the server does not list. This is advice only: nothing is changed, and the suggested address is not tried.

### Runtime status and conversation history

The native runtime sends operator instructions separately from a labelled status snapshot. The snapshot includes the agent's current task IDs and states. A master can also see worker IDs, availability and pending request IDs. Read the assignment or use the permitted inspection tools to see task text. A task title or permission request never authorizes a tool call.

When the master deploys a worker, its extra notes are data in that worker's snapshot. Only the operator's matching local template supplies system instructions for that deployment. If the local template has changed or disappeared, the old combined text stays in the data section. Review the configuration before relying on a replacement template. Operator deployments retain their explicit instructions.

The Anthropic adapter keeps each assistant turn's original content blocks and the changes to the status shown on that turn in the private conversation history. It checks the serialized system instructions, tool definitions, earlier messages and current blocks before sending saved blocks again. A change such as redacting a previous input can invalidate later blocks. For an affected turn, the adapter uses the saved public text and tool calls. This preserves ordinary history across an upgrade, though earlier reasoning may be unavailable. The local comparison detects changes and does not verify a provider signature. See [Anthropic's prefix checks](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks).

OpenAI-compatible endpoints receive current observations and ordinary conversation messages. The adapters keep tool results in order and exclude local comparison metadata from requests. Linked sessions continue to use their host's own conversation management.

### Local model servers

Ollama, llama.cpp and vLLM all use the `openai-compatible` kind. Start the server yourself. OpenComms does not start servers, search for them or download models.

| Server | Usual address | Set when you start it |
| --- | --- | --- |
| Ollama | `http://127.0.0.1:11434/v1` | The [context length](https://docs.ollama.com/context-length), for example with `OLLAMA_CONTEXT_LENGTH` |
| llama.cpp | `http://127.0.0.1:9931/v1`, or port 8080 as in its Docker examples | The context size with `-c`, and a short model name with `--alias`. See the [server guide](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md) |
| vLLM | `http://127.0.0.1:8000/v1` | `--host 127.0.0.1`, `--enable-auto-tool-choice` and the `--tool-call-parser` for your model. See [tool calling](https://docs.vllm.ai/en/latest/features/tool_calling/) |

Use the address printed by your server. Older builds and containers may use other ports. Keep the `/v1` suffix for these [OpenAI-compatible endpoints](https://docs.ollama.com/api/openai-compatibility).

Add the server, test it, then choose a model from the list it returns. The presets `ollama`, `llama-cpp` and `vllm` use the addresses above. Add `--url` if your server prints another one. In the GUI, use **Start from a local server** in **Runtime settings**.

```sh
opencomms runtime providers add --preset ollama
opencomms runtime providers test ollama
opencomms runtime master --provider ollama --model NAME_FROM_THE_LIST
```

**Match the context size.** OpenComms looks for a usable size in the selected model's listing. It reads `context_length`, `max_model_len` or `context_window` in that order. [vLLM](https://github.com/vllm-project/vllm/blob/main/vllm/entrypoints/openai/models/serving.py) can return `max_model_len`. The llama.cpp server guide describes `context_length` for router mode. Check the value after loading a model because the actual allocation can be smaller.

When no size is reported, OpenComms uses its fallback of 32,768 tokens unless you change it. That may be too large. For example, Ollama can allocate only 4k on a machine with less than 24 GiB of video memory.

1. Check the server's allocation. For Ollama, use `ollama ps`. Its [context guide](https://docs.ollama.com/context-length) recommends at least 64,000 tokens for agents if you have the memory.
2. To adjust the fallback, open **Runtime settings** → **Worker defaults and limits** → **context window**. Enter a whole number from 1,024 to 10,000,000. Allow room for tool definitions and replies. For an allocation of 64,000, try 48,000.

For terminal setup, run `opencomms tui --providers` from any directory.

For a saved connection, press **T** to review its address and credential source before requesting model names. Type `test` and press Enter. The request uses the saved connection including any custom headers. It sends no project files or chat. Use the arrow keys to choose a listed name or a manual ID, then Enter to open the master model draft. The picker omits duplicate and unsafe names and accepts up to 200 names. If the endpoint changes, review it and run a fresh check.

On the provider screen, press **N** to add a connection. Choose a saved provider and press **M** to set the master model by its exact ID. Press **C** to set the fallback context size. **Ctrl+S** opens a review. Read every page, type `save` and press Enter. Changes apply across projects. If another client saved first, review the refreshed values before submitting again.

The fallback applies to both the master and workers. A reported model size takes precedence. To set the same fallback from the CLI, read `opencomms runtime context` and use the revision it prints in `opencomms runtime context 8192 --expected-revision <revision>`. Replace `8192` with the token count your server supports. If the revision changed, read again before deciding whether to update it. With `--json`, read `data.context_window` and `data.settings_revision`.

**Use a model that supports tool calls.** The master sends its tool definitions with each request. A passing provider test does not check this.

**Keep the server on this computer.** Bind it to `127.0.0.1` unless you mean to share it. If it needs a key, add `--key-env` or `--key-store` to the provider. vLLM warns that its `--api-key` option [does not protect every endpoint](https://docs.vllm.ai/en/latest/serving/online_serving/openai_compatible_server/).

## Agents

The runtime ships with built-in templates that combine a role, instructions, tools and a permission profile. Operators can add, change, duplicate, import and export their own templates in settings; built-ins are read-only but can be duplicated.

The console hides text that resembles credentials. This can also affect ordinary phrases such as “basic checks”. Try “simple checks” if that matches your meaning. Settings changes and operator deployments reject redaction markers, including `[REDACTED]`, to avoid replacing stored text with a display value. Edit an unrelated field on its own, or use the complete original without secrets. When the master instructions are hidden, the console leaves their editor empty. Only **Replace all instructions** changes them.

Templates with hidden text are listed separately from the export and cannot be copied or deployed from that view. To replace one, import a complete template with the same ID. The deployment form shows the selected template and your additional instructions separately. Both consoles require a readable provider address and model. The deployment API also checks for unexpected invisible formatting in the selected template, additions, identity and destination. Remove invisible tags, direction overrides or extra zero-width characters in the named field before trying again.

| id         | role                   | tools                | profile   |
| ---------- | ---------------------- | -------------------- | --------- |
| developer  | Developer              | read, write, execute | standard  |
| reviewer   | Code reviewer          | read                 | read_only |
| researcher | Researcher             | read                 | read_only |
| security   | Security analyst       | read, execute        | standard  |
| tester     | Tester                 | read, write, execute | standard  |
| writer     | Technical writer       | read, write          | standard  |
| planner    | Planning agent         | read                 | read_only |
| verifier   | Verification agent     | read, execute        | standard  |
| general    | General-purpose worker | read, write, execute | standard  |

The tool groups are: `read` = `read_file`, `list_directory`, `search_files`, `git_status`, `git_diff`; `write` = `write_file`, `edit_file`; `execute` = `run_command`.

Choose a template and a worker name. You can also supply an objective or override a default.

```sh
opencomms runtime agents deploy --template developer --name alice --provider anthropic --model claude-sonnet-5-5 --objective "Fix the failing auth test"
```

The local operator API accepts `runtime_agent` with `action` set to `deploy`. Supply `name` and `template`. Send the reviewed `settings_revision` as `expected_revision` to refuse a changed configuration. Optional fields are `role`, `objective`, `instructions`, `provider`, `model`, `reasoning_effort`, `permission_profile`, `communication`, `execution_mode`, `limits`, `isolated`, `tools` and `tools_mode`. Use a JSON boolean for `isolated`. Unknown options and malformed limits are refused.

Omit optional fields to inherit defaults. A top-level `null` is refused. Only `role`, `objective` and `instructions` accept an empty string for the default. A model ID must contain text with no surrounding whitespace. An empty `tools` list deliberately removes tools.

For an existing worker use `runtime_agent` with `action` set to `configure`, the worker’s `agent_id` and one or more of `provider`, `model`, `permission_profile`, `execution_mode` and `limits`. Omitted fields keep their current values. Within `limits`, `null` clears one optional cap. The required `max_steps_per_turn` must be a whole number. A misspelled or invalid field rejects the entire update. A change to the provider, model, profile or mode cancels pending permission requests for that worker. Review any standing grants and operator rules separately.

An idle project checks the worker under its runtime lease before starting the master. A refusal releases the lease. A failure after the worker was created can return `outcome_uncertain`. Check the agent list before retrying. A request ID alone cannot prevent a duplicate worker.

Worker configuration is saved before success is reported. If the response is `outcome_uncertain`, inspect the worker and its pending permissions before repeating the update.

An explicit provider or model takes precedence over the template. Remaining defaults come from the current master settings, then the provider's default model. The master model applies only on the same provider. Clearing a default also removes it for future workers, even if an older value is visible in the project history.

Omitting `tools` inherits the workspace tools and the reporting tools. A list of workspace tools also includes reporting, memory and messaging unless you specify `tools_mode: "listed"`. An empty list grants no tools. Naming a communication tool in an explicit list makes that list exact by default. With `communication: "none"` the runtime removes `send_message`. Check `agent.effective_tools` on the deployment receipt. A deployed worker stays idle until assignment or a message. An operator deployment notifies the master and can trigger a model call.

To change an individual budget, send a partial `limits` object. Omitted fields keep the inherited limits. `max_steps_per_turn` needs a whole number. The other fields accept a number or an explicit `null` to remove the cap. The table shows the built-in defaults.

| limit              | default      |
| ------------------ | ------------ |
| max_tokens         | 2,000,000    |
| max_cost           | null (unset) |
| max_tool_calls     | 500          |
| max_runtime_ms     | 4 hours      |
| max_steps_per_turn | 40           |

Worker defaults lower `max_tokens` to 1,000,000 and `max_tool_calls` to 300. The runtime also caps how many agents exist at once (default 8), how deep deployment can nest (default 1), and how many model calls run concurrently (default 3).

A custom template inherits every worker limit it omits or sets to `null`. An explicit step count in a saved template still applies. If you saved templates with an older build, check for an unintended `"max_steps_per_turn": 40`. Remove that field to inherit your worker setting. The master can request a tighter limit when assigning a worker. Only an operator can raise it at deployment.

In `autonomous` mode the configured permission profile applies. In `supervised` mode the default profile asks about file access, commands, MCP and orchestration but allows communication. Operator rules and grants also affect the decision. For direct messages, `master_only` limits a worker to the master, `team` allows other agents and `none` disables sending.

An agent moves through these lifecycle states: `created`, `initializing`, `idle`, `running`, `waiting_message`, `waiting_permission`, `paused`, `blocked`, `failed`, `completed` and `terminated`.

Controls apply to each worker independently. If a restart is waiting for a turn to end, Stop takes priority. A pause or emergency stop also cancels that restart. A second restart or a premature resume returns a conflict. Read the current status before choosing the next action. The master waits for termination before its `stop_agent` call reports success.

## When stored context needs review

A conversation belongs to one agent, workspace and provider destination. Changing the provider, model, endpoint, routing headers or credential reference can put it on hold. A copied project, a legacy history or a queued message without a known destination also needs review. Rotating a credential under the same reference can preserve the binding. After a restart, the runtime may need confirmation even for an unrelated settings change if it cannot prove that a private route stayed the same.

1. In the selected project, use `opencomms runtime status --json`. An active runtime reports a held master's review under `data.master.context_review` and a worker's under its entry in `data.agents`. Inspect the reason, the previous and proposed destinations, material counts and any restriction on Fresh. A hidden route can differ even when the displayed hosts match. Verify the intended destination in provider settings before sharing anything.
2. If you are unsure, leave the agent on hold. A chat message, a restart or changing the settings back does not approve a transfer. Additional messages can join the queue and invalidate the review.
3. **Continue** authorizes the reviewed material for the proposed destination. **Fresh** sets the earlier transcript aside and starts empty. A waiting message, assigned task or memory note can prevent Fresh. If it is unavailable, read the reason and resolve the outstanding work before requesting another review.
4. After either decision the agent stays paused. Check its status again before resuming. A separate resume can release queued work. Expect new permission requests where the old context had reusable approvals.

### Operator interface in this build

The review decision is available through the active operator API. The CLI, TUI and GUI do not yet have a dedicated review action. Starting a runtime to inspect a hold can also start eligible work for other agents.

Use the authenticated console for the selected project. Read `runtime_state` (`GET /api/runtime`), then submit `runtime_agent` (`POST /api/runtime/agents`) only for the agent and destination you reviewed.

| Field | Required value |
| --- | --- |
| `action` | `review_context` |
| `agent_id` | The exact agent ID from the active runtime |
| `decision` | `continue` or `fresh` |
| `expected_review` | The current `context_review.review` for that agent |

The runtime refuses a missing, stale or already used review. A change to the task, conversation or settings can invalidate it, even if the counts stay the same. If the reply is lost, read the current state and history before taking any further action. Avoid retrying the original request automatically.

## Permissions

The permission manager uses the profile defaults below when no applicable rule or grant applies. An `ask` decision waits for the operator. Review the exact operation, project and agent before deciding.

| profile    | read  | write | execute | mcp  | communicate | orchestrate |
| ---------- | ----- | ----- | ------- | ---- | ----------- | ----------- |
| read_only  | allow | deny  | deny    | deny | allow       | allow       |
| standard   | allow | ask   | ask     | ask  | allow       | allow       |
| trusted    | allow | allow | ask     | ask  | allow       | allow       |
| supervised | ask   | ask   | ask     | ask  | allow       | ask         |

The check order is: operator deny rules, then grants, then operator rules, then the agent's profile. A call that lands on `ask` is sent to the operator.

Choose how much access to give the requesting agent.

| Decision | What the agent can do |
| --- | --- |
| `once` | Make this one call. Future calls follow the current policy. |
| `scope` | Use this tool for an exact scope or a reviewed pattern during this session. |
| `session` | Use the tool on **all workspace paths** for a file tool, **only the exact command** for a shell request or **all scopes** for other tools. |
| `persistent` | Use this tool in the approved scope and agent context across restarts until the rule is revoked. |
| `deny` | Refuse this call. Future calls follow the current policy. |

A `scope` or `persistent` decision must cover the request. Temporary access ends when the agent stops, the runtime closes, the grant expires or you revoke it. A grant can cover other paths marked Ask. For example, allowing a search in `docs` for the session can include a separately requested file in `docs` and future searches elsewhere in the workspace. Choose **This call only** or an exact scope to keep the approval narrow. Deny rules and workspace boundaries still apply.

A scope can match an exact value, a prefix ending in `*` or a wildcard where permitted. Command prefix checks reject certain shell operators. A matching command can still run other programs and access resources available to the account. Prefer an exact, one-time decision for an operation you have inspected.

Deny rules match text anywhere in the scope, even if the pattern ends in `*`. For example, `rm` also blocks `npm run format`. For file tools a deny of `.` applies to all paths. A new Ask rule leaves existing grants and earlier allows in force where they match. For a reviewed rule creation or revocation, pass `permissions.policy_revision` from the current runtime state as `expected_policy`. A changed rule or active grant requires a new comparison. Older clients can still omit this guard.

For file tools enter a workspace-relative name such as `docs/report.txt` or `docs/*`, even on Windows. Select `*` for the tool if a restriction should cover all built-in file tools. A rule for one named tool only applies to that tool. Avoid absolute paths, dot segments, backslashes and Windows short names. New rules with ambiguous paths are refused. Legacy restrictive paths use forward slashes where possible. A restriction with no safe interpretation covers all matching file calls until replaced. An ambiguous saved allow stays inactive for files.

The runtime checks the [native path](https://nodejs.org/docs/latest-v22.x/api/fs.html#fsrealpathsyncnativepath-options), including [Windows filename aliases](https://learn.microsoft.com/en-us/windows/win32/fileio/naming-a-file). File denies and requests for approval cover case and Unicode normalization variants. Saved allows remain case-sensitive. Workspace file tools refuse symbolic links, junctions, multiply linked files, Git internals and OpenComms state. File and Git tools also skip the active configuration directory, including a custom `OPENCOMMS_CONFIG_DIR` inside the workspace. This covers the network identities and service and provider settings stored there. Both `.opencomms` and the migration folder `.opencode-comms` are excluded at every depth inside a workspace. Keep the profile and any backups outside projects and source control. An approved shell command runs with the account’s access and can read files outside these tool checks. Keep the workspace under trusted local control. These checks do not isolate the process from another program changing the filesystem concurrently.

Directory listing and search skip denied entries and entries requiring separate approval. For example, when `docs/*` and `docs/draft.txt` both require approval, approving `docs` once skips the draft in either rule order. Explicit grants and earlier matching allows still apply. A matching file restriction can also block a broad Git summary. When possible, request `git_diff` for an existing, permitted file instead. A single-file diff uses [literal path selection](https://git-scm.com/docs/gitglossary) and excludes former descendants, renamed sources and OpenComms state. [External diff and text conversion](https://git-scm.com/docs/git-diff) are disabled. Use Git only in trusted repositories.

Open the checkout root for native Git tools and isolated workers. Use Git 2.36 or newer on an absolute `PATH` outside the checkout. The runtime checks linked worktree registration and refuses ambiguous metadata, config includes, alternate object stores and partial clones. It disables hooks and [clean, smudge and process filters](https://git-scm.com/docs/gitattributes). A repository that needs special filters, including Git LFS, can show raw files or pointer text. Verify it with your usual tools before approving changes.

Native and managed Git checks use the checkout’s line-ending settings. For each missing key, a separate query outside the project reads only [`core.autocrlf` and `core.eol`](https://git-scm.com/docs/git-config) from the standard system and user configuration. It accepts fixed values only. Includes, custom config locations, linked user files and user config files in the project are excluded. Git’s normal [text attributes](https://git-scm.com/docs/gitattributes) still apply. If your settings come from an included file, record the intended line endings in the repository to avoid misleading changes.

Before and after a native Git read the runtime checks the selected paths for links and special files. Broad reads have a 30-second deadline and a limit of 100,000 entries per pass. A large or linked tree can therefore require a narrower diff. The reader checks ignored directories in batches, including build folders under paths with spaces. It skips a directory only when Git confirms the directory is [ignored](https://git-scm.com/docs/git-check-ignore) and [has no tracked entries](https://git-scm.com/docs/git-ls-files). These checks assume a locally controlled checkout. A concurrent filesystem change cannot be made atomic with the Git subprocess.

OpenComms resolves the Git program before launching it and uses the system PowerShell for Windows commands and DPAPI. This avoids implicit [current-directory program lookup](https://learn.microsoft.com/en-us/windows/win32/api/processenv/nf-processenv-needcurrentdirectoryforexepathw). Keep the [process environment](https://nodejs.org/api/child_process.html#child-process) under your control. Shell approval still authorizes the command itself with the local user’s permissions. Code inside an approved command can start other programs.

For native writes the **File change** field distinguishes creating a file, replacing the entire file and editing matching text. The runtime compares file identity, size and [filesystem timestamps](https://nodejs.org/docs/latest-v22.x/api/fs.html#class-fsstats) before approving and again before writing. Creation uses exclusive access. A changed target can require a fresh request. These metadata checks catch ordinary concurrent edits. They cannot guarantee exclusive control against another process, especially on a network share or a filesystem with coarse timestamps.

**Commands run under the local account.** File policies cannot limit programs started through `run_command`. Remove that tool from agents that need restricted file access and use an isolated OS account or container when operating-system enforcement is required.

### Desktop checks and worker controls

**Desktop provider checks.** Emergency stop stays available during a slow connection test or model listing. The desktop follows the check automatically. Closing the bridge or selecting another project cancels outstanding checks. A change to the settings or runtime invalidates the result. The HTTP, TUI and CLI interfaces still wait for the answer directly.

On the desktop stdio bridge, a `runtime_provider` request for `test` or `models` can return `data.provider_check_pending` after 75 ms. This ID means the check is still running. It does not establish connectivity. Use the same bridge and workspace epoch to send `runtime_provider` with `{"action":"check_result","check_id":"<returned ID>"}`. A pending reply repeats the ID. The final result can be collected once. The bridge holds up to four checks per connection, stops waiting on the provider after 120 seconds and discards a completed answer after 30 seconds. Collecting a result never sends another request to the provider.

**Desktop worker controls.** If Stop or Restart takes more than 75 ms to settle, the desktop bridge can acknowledge the request with `data.control_pending` set to `stop` or `restart`. The worker may still be running. This frees the bridge for an emergency stop. Check Agents for the final status before retrying. A pause or emergency stop can supersede a restart. OpenComms saves the Stop request before returning a pending receipt. If the app closes or switches projects, the worker finishes stopping during shutdown. After a forced exit, a passive read shows **Stop pending** and the next activation completes the stop before dispatching work. A pending Restart is never replayed on startup. HTTP and direct callers wait for the final result.

**Recovery with little space left.** When an ordinary Pause or Stop could not be saved, a later emergency stop may still fit in reserved storage. On reopening, any affected worker that could otherwise run is held for explicit operator release. Resuming the master alone leaves that worker paused. A partial save records the hold. It does not confirm the original termination, queued message changes or other unsaved edits. Check the worker and queue before resuming.

**Pause and Stop.** Pause holds further work. A command already running may continue. Use Stop for a worker whose running command needs to end, then check the result and any warning about unconfirmed exit.

**Saving controls.** The runtime saves a change of agent status before confirming completion. A failed save for Pause or Stop keeps the restriction in this running instance. A response with `active_only: true` and `durable: false` means the change might be lost on exit. Resolve the storage issue and check the saved state before reopening. Resume and Restart must save the new status before the worker can wake. A resume removes only the selected agent from a runtime emergency stop. If the result is unconfirmed, inspect the project before issuing another command.

The Windows launcher enters a [job object](https://learn.microsoft.com/en-us/windows/win32/procthread/job-objects) before switching to the literal workspace path and running the approved PowerShell command. The isolated runspace uses a single STA thread for the approved command, matching Windows PowerShell's default for UI and COM work. Windows closes the job when that shell exits. The job’s [kill-on-close limit](https://learn.microsoft.com/en-us/windows/win32/api/winnt/ns-winnt-jobobject_basic_limit_information) applies to its members even when the command finishes successfully. For example, a development server started in the background by that command ends with the job. For a persistent server, start it separately under your own control. The launcher needs Windows PowerShell with `Add-Type` and permission to join a [nested job](https://learn.microsoft.com/en-us/windows/win32/procthread/nested-jobs). A failed setup refuses the command. The worker sees an error when the last PowerShell pipeline fails, including when a native test program returns a nonzero status immediately before `return`. A successful final pipeline can recover from an earlier error. PowerShell normally reports these failures as exit code 1. An explicit shell exit preserves its code.

On Linux and macOS the shell leads a [separate process group](https://nodejs.org/api/child_process.html#optionsdetached). Cancellation and timeout signal that group. A stop cannot undo earlier effects or guarantee termination of external services, work handed to another machine, or programs that left the group.

**When a command may still be running.** The runtime and project emergency stops return immediately. Their native results list any agents waiting for command exit in `command_exit_pending`. On all platforms, if the command supervisor cannot confirm exit within one second of cancellation or timeout, OpenComms posts **Command exit unconfirmed**. Check for unfinished work in the workspace before continuing. A program may still be writing files.

A worker Stop can terminate the agent while the program continues. A Restart in this situation leaves the agent paused. A final answer for either control carries `outcome_uncertain`, `command_exit_unconfirmed: true` and the saved `agent_status`. After a pending desktop reply, look in Agents and notifications. A surviving worker stays paused across a normal reopen. Only the operator can clear this hold with **Resume**. The GUI and TUI ask for confirmation. Restart becomes available after that check.

### Command grants and permission review

A command grant needs a command or command prefix. A bare `*` allow no longer authorises commands, including in older all-tool rules. A command session approval covers the exact command. Other session approvals cover the selected tool for any scope in the same agent context. The audit records that effective scope and any time limit.

The local operator API uses `runtime_permission`. Send `action: "decide"` with `request_id` from the pending list and a `decision`. Only `scope` and `persistent` accept a `scope` pattern. Omitting the pattern uses the exact requested value. An operation ending in `*` cannot implicitly choose a prefix grant. Use an explicit pattern after review or decide only the individual call. Only `session` and `scope` accept `duration_ms`, an integer from 1 through 604800000. Leave it out for the agent session. Invalid restrictions, hidden patterns and unknown options leave the request undecided.

When a pending file write or edit has `incomplete: true` and `review_required: true`, read the full operation first. Send `{"action":"review","request_id":"perm_…"}` to the same local operator command (`POST /api/runtime/permissions` in the console). Check that `data.project` and `data.request_id` match the current project and request. Display the entire `data.arguments` JSON string as untrusted content. Recheck the pending request before sending `action: "decide"` and include the returned `data.review_id` in `review_id` for this approval only. Denial never needs a review ID. A request marked incomplete without an available review can only be denied. A shortened agent explanation (`reason_shortened`) is an excerpt and never determines what runs.

The review ID binds the displayed text to the request. To verify it, encode `JSON.stringify([data.request_id, data.review_nonce, pending.agent_id, pending.tool, pending.scope, pending.file_change ?? null, data.arguments])` as UTF-8. Keep `arguments` as the exact string received. Compute [SHA-256](https://nodejs.org/api/webcrypto.html#subtledigestalgorithm-data) and prefix the first 20 lowercase hexadecimal digits with `review_`. Reject the review if this differs from `data.review_id` or if verification is unavailable. The console uses [Web Crypto in a secure context](https://developer.mozilla.org/en-US/docs/Web/API/SubtleCrypto/digest). The nonce is a random 32-character hex string returned only by the read. The ID is a consistency check. The caller still needs local operator access.

The runtime keeps complete review data only in memory while the request is pending, up to 96 KiB of UTF-8 JSON per request and 4 MiB across the runtime. A timeout, restart, decision or newly protected credential can invalidate the review. Ask for a smaller change if necessary. Long file arguments are omitted from permission history, tool events and the operator transcript. The private agent conversation can still contain tool inputs for provider continuity. Keep project runtime files private and do not send secrets as file content.

Private review also handles some short files that otherwise resemble credentials. It recognises JavaScript and TypeScript type declarations, empty `Symbol()` calls, indexed argument references, a getter such as `const token = readToken()`, matching field references such as `password: form.password` and TypeScript check directives. It can show an ordinary Markdown heading such as `## Basic usage`. A possible [Basic authentication value](https://www.rfc-editor.org/rfc/rfc7617.html#section-2) stays protected. The filter for peer messages, commands and history is unchanged.

The JSON can use `\u0020` for a space, `\u002f` for a slash, `\u003a` for a colon or `\u003d` for an equals sign. Exact review fields spell out invisible joining controls and variation selectors, including those in emoji. A heart with `\ufe0f` and a heart without it can refer to different files. A decomposed accent such as `e\u0301` can also distinguish a name from `é`. Project names, saved scopes and approval receipts use this spelling too. For example, `"cafe\u0301"` contains an accent, while `cafe[U+0301]` contains literal brackets. A value that starts with a double quote also appears as a JSON string. Parse a quoted field once to recover the original characters. A doubled backslash represents a literal backslash. The file bytes and the scope of the permission stay unchanged.

If a project name contains hidden formatting, inspect the quoted path and the selected rule or grant before withdrawing access. The GUI, terminal and CLI allow you to revoke grants and Allow rules or save restrictions that are already active when the path can be quoted safely. Approvals and removal of Deny or Ask rules remain unavailable. A redaction, an incomplete entry or a changed policy can still prevent a withdrawal. Refresh and verify the selected project before proceeding.

If a full line resembles a credential, reducing the size of the change may not help. Deny the request and make that edit locally in a trusted editor. Keep the current permission profile and the credential filter in place.

Use `action: "rule"` with explicit `agent`, `tool`, `scope` and `effect` (`ask`, `deny` or `allow`), plus an optional `note`. To match every agent, enter `*` explicitly. An operator rule applies across agent contexts in this project. Use `action: "revoke"` with the grant or rule `id` to withdraw it. Removing a deny or ask rule can give access under other rules or profile defaults. No permission operation activates an idle runtime.

Requests expire after 30 minutes by default. Session and scope grants end when the agent stops or the runtime exits, or earlier if the operator sets a duration of up to seven days. Persistent decisions are saved as rules. Check `.opencomms/runtime/permission-audit.jsonl` for permission history. The operator can revoke a grant or rule by ID.

#### When a permission write fails

Check the active runtime before repeating a decision. A lost reply or a withheld receipt gives `outcome_uncertain`. The operation may have succeeded. A failed notification after publication leaves the worker's decision intact. A `recording_issue` warning means the log or a notification may be incomplete.

The operator API distinguishes three definite failures in `data.permission_change`.

- `refused` leaves access unchanged. A decision that could not be saved grants nothing.
- `session_revoked` removes the temporary grant even if the record failed. The grant cannot return after restart.
- `active_only` keeps a new Ask or Deny rule, or the withdrawal of an Allow, in this running process. Access can return after restart. Check `permissions.unsaved_policy.active_only` for new restrictions and `stored_only` for previously stored allows. Check existing grants and precedence too.

Repair the project storage while the runtime stays open. The next successful permission write includes the restrictions. To save them immediately without repeating any approval, review the current rules and grants and send `{"action":"save_policy","expected_policy":"<current policy_revision>"}` to `POST /api/runtime/permissions`. This requires an exact revision, including what is still on disk. On success `data.policy_saved` identifies the reviewed revision and `data.policy_revision` gives the new one. If either the active policy or its saved state changes first, refresh and review again.

For new decisions and policy changes, the append-only log records `change_requested` before publication. Match its `change_id` with a subsequent `decided`, `rule_added`, `revoked`, `policy_saved` or `change_failed`. An intent alone cannot confirm an outcome. Inspect the current policy and history. Earlier entries without change IDs remain readable.

#### Recovering a saved policy

If the runtime cannot verify `.opencomms/runtime/permissions.json`, it leaves the file untouched and refuses to start work. Stop the runtime, keep a private copy of the file, and compare it with a known good backup. Restore the complete policy, including restrictive rules in their original order. Deleting the file can remove restrictions. Reload the project and check the rules before starting agents.

The schema 1 file must contain a rules array. Earlier files may omit history. Request history holds up to 500 records. A restart cancels pending requests and discards temporary grants. Allows without a recorded origin are inactive in the runtime. Duplicate keys or record IDs, unknown fields, invalid decisions, malformed UTF-8 and files larger than 16 MiB require inspection. New writes use the same validation and size limit. Keep project state under trusted local control and use the operator interface to change policy.

If a running session detects an external change or loses access to the file, `permissions.storage_unverified` is true. The loaded rules may be out of date. Tool checks deny access and permission saves stop until OpenComms can verify its original revision or you reload a verified policy. Both permission files must be regular files with a single link. Archive the audit log privately with the runtime stopped before it reaches 64 MiB.

An emergency stop cancels all waiting requests even if the audit or history file cannot be updated. A worker permission change cancels that worker’s waiting requests. A restart cancels any requests still marked pending on disk.

**Permission record incomplete** and `permissions.recording_issue` indicate that a record or notification may be missing. A saved decision remains effective if notifying a listener fails. Check project storage and read permission history, grants and rules before acting again. The operator API uses `data.permission_change: "refused"` for a definite refusal and `code: "outcome_uncertain"` for a change whose result it cannot confirm. Never resend a decision automatically.

A reusable approval applies to the agent and context that received it. A new context requires its own approval. Legacy allows with uncertain origin stay inactive. A request for a protected value only supports one-time approval or denial. A standing decision for a single request cannot use `--all-agents`. A policy intended for every agent requires an explicit operator rule and a separate review of its scope.

The master can see and explain a pending request, but it can never decide one. No agent tool can reach `decide()`, `revoke()` or the rule set: only the operator interface can.

## Messages and tasks

Agent messages can be `info`, `normal`, `important`, `urgent` or `blocking`. The last two request an interruption at a safe point. An active tool may still finish. The last three set `requires_ack` for messages from agents. A recipient can continue without acknowledging. Check `acked_at` separately from delivery and ask for execution evidence before relying on a result.

The runtime drops messages whose recorded hop count exceeds `max_message_hops` (default 12). A reply with a parent increments the count. A new message can reuse the previous count, so watch for repeated exchanges even when the limit is set.

**A completion report awaits independent review.** A dependent assignment stays on hold until every prerequisite has a passing verdict with notes tied to its delivered review request and the reviewer’s turn. A failed verdict, a superseded task or an old verdict without that evidence cannot release the assignment. If the assigned worker stopped, choose an available worker after the review. A failed review can be sent for rework with corrective instructions. The replacement has its own task ID and keeps a link to the original evidence.

The operator or master can request verification of a completed task from a worker other than the assignee and the worker who claimed completion. Verification has its own status of `not_requested`, `pending`, `passed` or `failed`. Inspect the reviewer’s evidence against the current assignment and completion criteria. The runtime records a verdict without proving the reviewer repeated the checks. Independent review never replaces a required human approval.

## Setting model prices

The local operator API accepts one `model_pricing` change in a `runtime_settings` request. Use the revision from your settings view. Each rate is an amount per million tokens in the currency you use for budgets. Check the rates with your provider before setting a cost limit. OpenComms does not look up prices.

```json
{
  "expected_revision": "<settings_revision>",
  "model_pricing": {
    "provider": "desk",
    "model": "example-model",
    "input_per_mtok": 1.5,
    "output_per_mtok": 3
  }
}
```

In **Runtime settings**, select **Prices** on the provider. Choose a suggested model or enter its exact ID. Enter both rates or select **Remove price for this model**. **Review price** shows the current and proposed rates for all projects. You can make this change before opening a project. Changing the model reloads its own rates. A conflict may let you compare against the latest saved settings. After an unconfirmed change, refresh and check the price before submitting again.

In `opencomms tui --providers`, select a connection and press **P**. Choose the exact model with the arrow keys or select **Other model ID**. Press Enter, enter both rates and press **Ctrl+S** to review. An existing price also offers **Change → Remove price**. Confirm with `save` or `delete` after reviewing the current and proposed price.

To use the CLI, read the current rates with `opencomms runtime price desk example-model`. To update them, append `--input 1.5 --output 3 --expected-revision <revision>`. To remove them, append `--remove --expected-revision <revision>`. Pass the revision from the latest read and quote model IDs that contain spaces.

The values above are illustrative. Both rates must be numbers from 0 through 100,000. To remove the entry, keep the provider and model IDs and replace both rate fields with `"remove": true`. A change leaves the provider address, authentication, other models and previously recorded costs alone.

## Budgets and usage

The runtime records tokens, cost, tool calls, tool failures, runtime, turns and the last context size per agent. A budget check warns at 80% of a limit and stops work when a recorded limit is reached. Each limit is an admission ceiling and not a hard cap. In this build it is checked before each model step, each summary and each tool call, after each step and after a wait for an approval or a model slot. Each attempt inside a model step is checked and counted on its own, including a retry after a rate limit and a summary that a step forces. A request that starts under a limit can end over it, and the overrun is recorded as it was measured. The tools that step asked for are then not run, the agent is blocked with the reason, and an operator decides what happens next. A step that ends with a final answer and has nothing left to do is kept, and the next request is refused. A single request or tool that is already running is not interrupted. Use an external spending limit when a hard cap is essential.

Elapsed time is added at every step, tool and wait as it passes, from a monotonic clock, so a change of the system clock cannot reduce it. A summary that compacts a long conversation is a model call. It waits for a model slot, is refused when a limit has already been passed, and the tokens, cost and call that the provider reports for it are counted. A stop, a pause or a changed history while it runs means its result is not used.

A price is a pair of input and output rates per million tokens. A rate that is missing, empty or given on one side only is unknown and is never treated as zero. An explicit 0 and 0 is a free model. A cost limit needs a complete price for the selected model and refuses before the provider is prepared without one. Without a cost limit an incomplete price only leaves cost unknown. A price that an older version saved as two numbers cannot show whether it was entered that way or filled in with zeros, so it is read as recorded. Save it again with both rates entered to confirm it.

A `null` cost means the price was unavailable or that the computed cost was not a finite number. When a provider omits token counts, the runtime estimates them from what was sent and received and flags the result as `estimated`. A model call or summary whose usage the provider did not report is counted as an estimate, and the agent's `estimated` flag and the `estimated` field of the usage event mark it. A count that the provider reported is used only when it is a non-negative whole number that fits a safe integer. A bad value is treated as unreported, and the other valid fields of the same report are kept. A zero that the provider reported stays a measured zero. A zero balance, an absent charge or a partial estimate cannot establish that a call was free.

Each attempt that was counted as a call ends in one of three ways, and the outcome is published beside the `estimated` flag as a separate fact. It is settled when the provider finished it with a final answer. It is unknown when a request may have left and no final answer arrived, which covers a stream that ends early, an error after the send and an answer cut off by a stop. An unknown attempt is never counted as free. When the provider reported a complete usage and an error followed, the reported totals are kept as they were, the outcome is unknown and `estimated` stays false. When usage is missing, only what was seen is kept. The input is used as seen, the output is used as at least what was seen or estimated, and `estimated` is true. Usage seen before an error is kept and is never added to a later count. An attempt is rejected only when the provider answered with an error kind that matches its HTTP status, nothing was delivered and no usage or other sign of processing was seen. The matches are `rate_limited` with 429, `authentication` with 401, `permission` with 403, `not_found` with 404, and `invalid_request` or `context_length` with 400, 413 or 422. A rejection is counted as no use only as a labelled assumption and is flagged `estimated`. An error kind without its status is not a rejection, and a request that already showed usage is not treated as one.

An attempt counts in `model_calls` from the moment its request may have left. A request that is denied, cancelled or fails to be prepared locally before that moment is not counted, is not charged and is not reported as a provider failure. Failing to find a charge does not prove that nothing was sent. Only a rejected `rate_limited` answer with HTTP 429 is tried again, and each retry is checked again first. Any other failure after a send is not repeated blind. A conversation is summarised after a context length refusal only when the status is 400, 413 or 422, and a bare label without a status is not enough.

A request that is waiting is checked again by value before it is sent. A changed complete price, limit, tool set, model option or provider destination ends it unsent. The agent is blocked with the reason and an operator decides afresh. An unrelated settings edit changes nothing. A one time local read that was already approved still finishes after a price change, but no further request opens at the new price. For an answer that arrives after a stop, a pause or such a change, the usage the provider reported is counted, the answer is not stored and no call from it runs. When a credential is replaced at the same reference while an answer is in flight, a complete text answer may finish and anything else is denied. A removed, empty or unreadable credential is a withdrawal.

The regular runtime checks apply to an agent's own steps, and they have two parts. The first is the preparation of a step, which resolves the credential and lists the provider's models before the request. The agent owns one cancellation for the whole preparation, so a stop, a pause, a changed limit or price, a replaced or withdrawn credential or a changed destination ends it. No inference is sent once the preparation is superseded, and no further listing page is asked for after a withdrawal is seen. A metadata request that was already sent cannot be recalled. A pause or a stop that is lifted again in the same moment still counts. An urgent or blocking message interrupts a preparation or a request, and it is taken in order before anything is sent again. An ordinary important message, such as a chat message, does not force an interruption. It is taken again at the next step intake when there is room, so it need not wait for the next turn. After an interrupt nothing is sent again unless a new input was accepted behind it, and with none the turn ends as interrupted and an operator decides. The second part is the request itself. For the two built-in provider drivers the check is repeated at the last moment before an inference request may leave. It covers the owner, a stop or abort, the price, the limits, the other values above and the exact credential reference. If any of them changed, the request is not sent, the denial is final for that request even if the reason goes away again, and the turn ends as an interruption that an operator decides. The interruption records the cause, such as a stop, a pause, a changed price or a limit, with the actual reason.

A credential counts as current only when the exact reference the request was prepared with still resolves to the same value in this process. Another reference that holds the same value proves nothing. A replaced or removed value, or an environment value that moved, is a change. A cached model list is reused only for the same destination and an unchanged credential reference. A same value read and an unrelated edit keep it warm, and a replaced, deleted or re-created credential does not. A listing that was cut off, superseded or answered after the authority was withdrawn is neither returned nor kept, and it is not counted as a health observation of the provider that is configured now. Model identifiers, owners and error text are projected while the credential is still protected, so a protected value is not shown or cached. A listing that fails for an ordinary reason is optional, and the request goes on with the default window and output cap, but only while the authority is still current. The Anthropic driver also looks up the model's output cap before an uncapped request. That lookup is checked before and after each page, does not follow a redirect, and is dropped when the authority was withdrawn, the caller stopped or its own idle limit passed. A caller that has already stopped reaches no provider request in these drivers. If the provider ignores a cancellation or an idle limit and answers late, the driver drops the late page, frames, tool calls and final answer.

A request that the provider refused because the context is too long is not followed by an automatic new request after a change. If the credential, price, limits, destination or any other value the request depended on changed, or a stop or pause happened, the turn ends there with the reason. No summary is made and no request is prepared again, whether or not a summary was possible. A new preparation is not an operator's decision. When nothing changed, the runtime summarises older history once when it can and sends one follow-up request. A summary is discarded when the credential is replaced or withdrawn while it runs.

The standalone provider check (`opencomms runtime providers test <id>`) lists the models of one configured provider. A running runtime records provider health. It skips superseded results and unknown providers. With no running runtime the check reads the stored settings and credentials directly. Both paths recheck the provider before the request and after the response. A standalone check cannot guarantee immediate detection of an external credential rotation.

Interactive callers of `runtime_provider` can send `expected_revision` from `runtime_state.settings_revision` with `test` or `models`. The GUI sends the revision shown on screen. A mismatch before dispatch prevents the request, even if the new provider has the same ID. A mismatch during the check suppresses the results. Refresh settings and verify the address before checking again.

If the settings file becomes unreadable during a session, `runtime_state` still reports live work and accepts an emergency stop through `runtime_control`. The response includes `settings_unavailable`, omits the editable settings and their revision, and reports `ready: false`. Preserve the file, repair it or restore a known good copy, then refresh. Check any changes another client made before saving recovered edits. The GUI retains ordinary edits while you remain on the settings page. Re-enter passwords after recovery.

Worker deployment requires readable settings, including deployment by the master. The GUI and terminal include the reviewed `expected_revision` with `runtime_agent` deployments. A mismatch leaves an idle runtime closed. Both consoles retain the entries they can safely show for a fresh review. The GUI compares the new settings and requires a new confirmation. The terminal returns to the form.

For `runtime_agent` with `action: "deploy"`, a confirmed success includes the worker in `data.agent`. A definite refusal before publication includes `data.deployment: "refused"`. A revision conflict also includes `settings_reason` and `settings_revision` in `data`. A missing or mismatched receipt, `outcome_uncertain`, or a generic transport error after sending may conceal a running worker. Inspect the agent list before deploying again.

A price that is absent or whose computed cost is not a finite number leaves the cost unknown and is never treated as free. A complete usage report followed by an error is kept as measured, with an unknown outcome, and it is flagged as estimated only when counts had to be estimated.

Every attempt to reach a model is recorded in an attempt ledger inside the project's runtime state, apart from the running totals. An attempt is written down before it can leave and its outcome is written down before anything it could cause happens. The outcome is settled when the provider completed it, and a final report from the provider may settle it. It is rejected when the provider refused it with no sign that anything was processed. That is assumed to have used nothing and is never confirmed as unused. It is not sent when the runtime proved that nothing left, as when a cancellation came before the request was dispatched. It is unknown when the request may have left and no complete answer was seen. A cancellation after the request was dispatched, a stream that ended early and an attempt that a restart found still open are unknown. A report that was complete and was followed by an error stays marked as measured. The snapshot shows the ledger under `budget.ledger` for a running project and for a read of the saved state, with the figures for each kind kept apart, the attempts that are still unresolved and whether a list was cut. A saved state that has no ledger, or whose ledger cannot be read, is shown as such and is never presented as complete. The amount reserved for an attempt is an estimate made before it is sent. It is not a limit on what the provider may charge.

While an attempt of an agent is unresolved, the token limit and the cost limit of that agent are held when they are configured, and nothing more is sent for it. The default token limit counts as configured. Other limits are not held by this. Declining the interrupted turn does not release the attempt, and neither does starting a new turn or resuming the agent. An urgent message that arrives in the meantime is received and kept in the queue with its priority and its required acknowledgement. It may stay queued with no delivery time and no acknowledgement time, and it is not sent to a model until the attempt is resolved. A summary that ends without a final answer ends the turn instead of sending the same work again. A stop or a pause keeps its own record and status whatever else is unresolved. Only an operator decision made through the authenticated local console resolves an unknown attempt and releases the hold. See [Resolving an unknown attempt](#resolving-an-unknown-attempt).

A request is not sent when its reservation cannot be written. Nothing is held for it and nothing was dispatched. When the outcome of a request cannot be written, the turn ends with a fixed message and the attempt stays held and unresolved. The first recorded attempt upgrades the state file to a newer format. An older version of OpenComms refuses to open it instead of saving over it. A state whose ledger or whose stored usage cannot be read safely is refused whole and is not changed. As the state file fills, ordinary changes stop earlier than the limit so that the end of work that already began, a stop and a recovery can still be recorded. When only that end of work fits, the newer changes stay in memory and are reported as not saved, and closing the runtime keeps the project until they can be saved or the error is resolved.

Some parts are not in place yet. The check of a credential sees only the state of this process. A change made outside it, a delayed read from a protected backend that races a later change, and an external refresh or rotation are not seen until the later work on external credential freshness. A request that ignores cancellation keeps its model slot and its agent's runner until it settles, even after a stop request, and it can keep generating and billing meanwhile. The decision that resolves an unknown attempt has no browser, desktop, TUI or CLI control yet, and no deadline covers a request that is running. Per project capacity and genuine saturation of the turn limits are separate work. The general runtime limits are admission checks. They do not cancel a request or tool that is already running, although a driver's idle limit or an operator's cancellation can interrupt it. A driver that does not report its phases is counted from the start of the attempt and is not checked at the last moment. Treat the limits as admission checks and not as a hard cap. Nothing here is a guarantee about billing, and providers other than the two built-in drivers are not covered.

### Resolving an unknown attempt

A configured token limit or cost limit of an agent is held while one of its attempts is reserved or unknown. Other reasons can still block an agent as well. An operator decides an unknown attempt through the authenticated local console of the selected project, and only while that project's runtime is already active. Neither action opens a runtime or wakes anything. The route is an authenticated HTTP route on the local console, so an authorized HTTP client in another process that holds the console access can make the same request. This guide does not claim that any other script or process is refused. The CLI, the TUI, the browser and the desktop have no built-in control for it today. The shared bridge that the TUI and the desktop use, and a call made directly on a standalone runtime host, carry no authority and are refused. Use the same console access as the context review above.

Submit `runtime_agent` (`POST /api/runtime/agents`) with the header `X-OpenComms-Project` set to the current selection from `GET /api/workspace`. The header is required for these two actions even in the first selection. A missing or stale header is refused with no data and no change. The console makes the authority for that one request after it has checked the client. It is not stored, cannot be reused and is checked again at the moment of writing, so a stop of the console, a switch of project, a closed or displaced runtime or another owner of the project ends it.

First review with `action` set to `review_attempt` and the exact `agent_id`. A terminated agent's retained attempts can be reviewed and decided and the agent is not reactivated. A plain review lists at most 20 attempts, which are the reserved and unknown ones first and then the newest resolved ones, together with the newest retained receipts. It is not a list of every outcome. Add `attempt_id` or `receipt_id` to find one retained attempt or one retained receipt exactly. After a record was folded away or a receipt was evicted, the original details may no longer be available, and the two are retained separately. The reply gives each attempt's state, revision, saved basis, counted amount, the estimate that was reserved, whether a price was known, a plain statement of what was observed, and for an unknown attempt a `target`. It also shows the agent's fence, which is the number of holds and whether a configured limit is actually held. A configured limit alone is not a fence. A measured basis means the provider reported complete usage and the outcome is still unknown, and a partial or estimated basis is not proof of the rest.

Then decide with `action` set to `reconcile` and these fields.

| Field | Required value |
| --- | --- |
| `agent_id` | The exact agent ID that was reviewed |
| `attempt_id` | The unknown attempt from that review |
| `target` | The `target` from that review, unchanged |
| `decision` | `keep_unknown`, `no_charge` or `charged` |
| `receipt_key` | A fresh ASCII key of 8 to 64 letters, digits, `_` or `-` that you choose |
| `stated` | For `charged` only, `input_tokens` and `output_tokens` as non-negative safe whole numbers and a `cost` field that is a non-negative number or an explicit `null` |
| `tokens_accepted` | A real true or false when supplied, and `true` for `no_charge` |

The target belongs to the exact runtime owner, console, selection, project, agent, attempt and ledger revision of that review. A restart, a project switch and back, another decision or any other change makes it stale, and a stale or foreign target is refused with nothing written. Review again to get a new one. The key is stored only as a digest.

**Keep unknown** records that you looked and changes nothing. The hold stays. Each further keep needs a new review and a new key, and keeps stop first when the state file is nearly full. **No charge** is your own statement and is not proof that nothing was sent. It says nothing about tokens, so you must accept the token exposure that nothing observed. It releases the hold and never erases what was already counted. **Charged** states the final total for the attempt. Only the part above what was already counted is added, once, to the agent and to the totals of the model that attempt used, and a lower statement is reported as a discrepancy and subtracts nothing. A cost you state for an attempt that had no complete price is not applied, and money that cannot be priced makes the known cost unknown instead of being left out. A statement marks the usage as estimated. It is never recorded as a measured bill.

Each decision writes one bounded receipt in the same atomic save as the ledger and the usage. It is the audit. It holds the decision, the agent, the attempt, the revisions, the statement, the part that was added, the token acceptance and the time, and the key and the scope only as digests. It holds no raw key, path or free text. The first decision upgrades the ledger to its newer format, and an older build then refuses the file. The newest 128 receipts are kept and older ones are counted as evicted. An evicted receipt authorizes nothing and cannot be used again. A decided attempt keeps the counted amount, basis and cause it had, and when older records are folded away per agent their counted evidence and the part that was added stay in totals, but the original details of that record are then no longer available. Up to 64 finished attempts per agent and 1024 in all are kept, and up to 32 unresolved per agent and 256 in all.

If the reply is lost, repeat nothing blind. Sending the exact same request again with the same key returns the same receipt marked as a replay, and nothing is added a second time. That works only while the receipt is still retained and the same live authority and the same target apply. After a restart or a project switch the old target no longer works, so review the attempt by its ID or its receipt ID, as long as they are still retained. A decided attempt shows its state, no target and its receipt. A failure before the replace changes nothing in memory or on disk and the same request can be repeated. A failure reported after the replace leaves the file and the running totals in agreement, and a repeat is a replay. A state file too full for a decision stays unchanged and says so. Keeps stop first and a final decision may use the reserved room. If even that does not fit, leave the state and the hold as they are, report the need for a supported recovery and do not edit or delete state files or retry blindly. A usage or model total that cannot be read safely refuses the decision. The ledger refuses a decision near the end of its safe counter range, and a lost or displaced ownership of the project refuses everything.

An accounting decision is not an interruption choice. Retry and decline of an interrupted turn go through `runtime_agent` with `action` set to `recover`, they do not release or charge an attempt, and a retry is refused with nothing queued while the attempt is unresolved. It is not a permission approval, not a task verification and not a message acknowledgement. It never starts, queues, delivers, acknowledges, pauses or resumes anything, and it works while the agents are stopped. The urgent input that waited stays queued exactly once and is delivered only when you wake the agent afterwards, for example by deciding the interruption and resuming it. Nothing here is a hard cap, a billing guarantee or a release qualification, and it has been verified on Windows only with scripted providers.

## Files and security

All runtime state lives in `.opencomms/runtime/`:

| path                             | contents                                        |
| -------------------------------- | ----------------------------------------------- |
| `runtime.lock`                   | Process id and nonce of the running runtime     |
| `state.json`                     | Agents, tasks, usage, messages and context bindings |
| `permissions.json`               | Rules and request history                       |
| `permission-audit.jsonl`         | Append-only audit log                           |
| `agents/<id>/conversation.jsonl` | That agent's conversation history               |
| `agents/<id>/conversation.<id>.jsonl` | Earlier history set aside by Fresh |
| `worktrees/<id>/`                | A worktree for an isolated agent                |

Runtime settings live in `runtime-settings.json` in the user's OpenComms configuration directory, not in the project. Credentials live in operating-system protected storage (or environment variables); on Windows they are written as DPAPI-protected `.dpapi` files under the configuration directory.

File tools resolve paths against the assigned workspace and check access to project metadata. The command runner filters OpenComms and credential-related environment variables. These checks do not provide operating-system isolation. Verification of Windows path handling and command scope is still open. Limit tool access and keep unrelated private data outside the agent's reach.

## Troubleshooting

**The console is open but nothing is running.** That is expected after a restart: the runtime waits until you start it (`opencomms runtime start`, or Start in the console). If stored messages are waiting, a chat or a deployment answers that the runtime must be started explicitly first, so that none of them is delivered by accident.

**The runtime is already running.** Use the console that owns the project. If you cannot tell which process owns it, preserve the project records and inspect the available status information before starting another instance. A stale entry alone cannot identify a running console.

**The master is not configured.** Set a provider and model in **Runtime settings** or with `opencomms runtime master --provider <id> --model <m>`. Workers that inherit a missing setting need an explicit choice or a usable default.

**An agent is blocked.** Check `status_detail` and `opencomms runtime transcript <agent-id>`. For a [context hold](#when-stored-context-needs-review), check the proposed destination. For a permission request, inspect the operation and its scope before deciding. Other causes include a budget limit or a provider error.

**Provider errors.** The runtime maps provider failures into named errors you can act on: `authentication` (bad or missing key), `permission` (key not allowed for that model), `not_found` (unknown model or endpoint), `rate_limited` (slow down and retry), `context_length` (conversation too long, compact it), `unavailable`, `network`, `timeout`, `cancelled` and `protocol` (malformed response). Check the provider with `opencomms runtime providers test <id>`.

## Known limitations

- The runtime has not yet been live-tested against hosted providers, so provider behaviour is verified against the source and local adapters, not a production endpoint.
- MCP server tools for agents are not yet wired; the `mcp` permission category is defined but no MCP tool is exposed to agents yet.
- The GUI and TUI chat screens are new. Only one process can run a project's runtime, so a second console or TUI for the same project shows that the runtime is busy instead of its own chat.
