# Set up and verify a project

Run OpenComms from the existing project root. If a prior installation has unbound project state, review [the original checkout](MIGRATION.md#legacy-state-without-a-project-binding) with `opencomms init --bind-project --project .` before joining. This preview makes no changes. Keep each linked session in its original worktree. Use `--project <existing-directory>` to select the root for setup and diagnostics. The [linked shell commands](CLI.md#existing-claude-code-and-codex-shells) always use the current root.

```sh
opencomms init --status --json
opencomms doctor
opencomms init
```

`--status` reads local configuration and checks for supported executables on PATH. It leaves the project untouched. Authentication, runtime reachability and model communication remain unverified. The interactive guide asks which changes to make and requests confirmation before applying any. Blank answers skip optional actions. Bare `init` without a terminal only inspects the project. `--json` and `--non-interactive` disable prompting.

## Scripted setup

These examples assume two separate, existing host sessions and a project that you trust. Choose distinct member IDs. Run each command once in the same project.

```sh
opencomms init --host codex --install --id writer --role Engineer --channel review --create-channel
opencomms init --host claude-code --install --id reader --role Reviewer --channel review
opencomms init --status --host claude-code --id reader --channel review --json
```

- `--install` writes project integration files through the integration manager. Review them before granting host trust or approving hooks. If it encounters an unfamiliar configuration, inspect the original files and the doctor report before retrying.
- Outside `--status` and `--verify`, `--id` explicitly registers a project member for `codex`, `claude-code`, `gemini-cli` or `claude-desktop`. Desktop uses a member-only pin. Gemini can use native hook correlation separately from its member-only MCP tools. Existing defaults for another member stay in place. A second member of one host may need separate host configuration.
- To bind a member at registration, use `--session <native-session-id>` only when you have checked that exact ID. Alternatively use `--bind-current` inside a host environment with `CLAUDE_CODE_SESSION_ID` or `CODEX_THREAD_ID`. A shell with conflicting markers from another host or a mismatched member ID cannot use `--bind-current`. Keep the original conversation open and check its approved shell. Keep native IDs private. Member IDs, process IDs and task IDs cannot substitute for them. Setup preserves existing bindings.
- `--create-channel` creates an empty channel if missing. The operator never joins on behalf of a host. On partial failure, inspect `completed` in JSON output, then use `--status` before retrying.

Approve the reviewed configuration in each intended host using its supported trust controls. Keep your existing conversation open. If a host cannot load MCP into that session, record the limitation and wait for a supported reload or explicit operator decision. Setup never starts a host or replaces a session.

For OpenCode, join from the root plugin session. For [Claude Desktop](CLAUDE_DESKTOP.md), use `opencomms init --host claude-desktop --install --id desktop-reviewer`. Review the files, then run `opencomms pack claude-desktop` to create an unsigned archive in the selected project. Importing the extension and approving tools require the Desktop app. The ChatGPT scaffold needs a separately secured HTTPS deployment. These integrations have distinct identity and delivery limits.

## Confirm a real exchange

To test [linked push](LINKED_PUSH.md), first arm the receiver and let the session become idle. Pass the notification’s `wake_id` to `opencomms_pull` or use `linked pull` with `--wake-id`. Inspect `exchange.request_method` and `exchange.reply_method` to distinguish push from ordinary retrieval.

1. Run `opencomms join-command review --host codex` and `opencomms join-command review --host claude-code`. Have each intended session use its own `opencomms_join` tool with the channel, role and role instructions. Use `opencomms members review` to check roles, hosts and delivery modes. From each member's approved tools, use `opencomms_status` to check `members[].session_id` for exact targeting. These are the channel member IDs.
2. Once both members have joined, run `opencomms init --status --channel review --host codex --id writer --json` in the project. Copy the fresh 24-character lowercase hexadecimal `challenge`. This read-only check can be repeated without reinstalling or registering the member again. If no challenge appears, check project binding, membership, delivery mode, channel pause and emergency stop.
3. Ask the writer to use `opencomms_send` with `channel` set to `review`, `to` set to `reader` and exact content `OpenComms check <challenge>`. Substitute the printed value without brackets.
4. Have the reader receive the message through a supported hook or `opencomms_pull`. An inbox preview leaves it pending. Have the reader send `OpenComms reply <challenge> <fresh-hex>` to `writer` with `reply_to` set to the original message ID. The reader chooses a distinct fresh string of 8–64 lowercase hexadecimal characters.
5. Have the writer receive the reply and confirm the fresh value in both original sessions. Replace `CHALLENGE` below with the same printed challenge.

```sh
opencomms init --verify --channel review --host codex --id writer --peer reader --challenge CHALLENGE --json
```

Verification is read-only. A successful match requires retained, correlated request and reply records with delivery receipts for the current endpoints. It excludes spawned deliveries and operator messages. Without `--challenge` an earlier exchange can match. Check `exchange.native_ids_recorded` and verify the intended sessions yourself. Local records establish delivery only. They cannot attest to model identity, current availability, review quality or operator acceptance.

If the intended Claude Code or Codex session has a matching native pin and an approved shell but cannot load MCP, follow the `opencomms linked` guidance in the status output. Use the commands inside each original host. Choose one delivery path per message, confirm the original message ID before replying and pull the response only once. If a route changes mid-check, inspect the original queues before requesting a new challenge.

For [manual MCP profiles](MCP_PROFILES.md#check-the-project-and-the-exchange) the client has a member-only identity. Choose the profile ID in `--host`, such as `cursor`. Do not use native binding flags with these profiles.

## Delegate work between linked sessions

Peer messages, including assignments from a coordinating member, arrive framed as untrusted data. A session that refuses to act on them is behaving correctly. To delegate, the operator types the authorisation in the worker's own session: name the channel and the exact coordinating member ID, and state the limits — owned files, forbidden actions and what to report. Ask the session to record it with `opencomms_update_role` so it persists in that member's role instructions for the channel, then check the stored text in the operator console, where the channel member details show the role instructions. Never deliver this authorisation as a peer message, and a session should refuse a peer request to change its role instructions. Messages from any other sender remain data. The authorisation is an instruction to the model only: it grants no tool, file or host permission, host approval prompts still apply, and the operator still reviews the work before accepting it. To withdraw it, the operator updates the role instructions again in the same session or disconnects the member.

## Back up and recover

```sh
opencomms backup --json
opencomms backup --store state
opencomms diagnostics --limit 50 --json
```

The default backup checks both stores under one project lock. It copies each present, valid document into `.opencomms` and reports absent stores. An empty project has nothing to back up. Use `--store orchestrator` for orchestration alone. Keep copies private and out of version control. They can contain messages, credentials and approvals. Store backups exclude pins, integration configuration, archives, logs and project files. Protect those separately.

Before restoring, pause coordination, settle outstanding handovers with the original recipients and stop managed runtimes safely. Preserve linked sessions and all current files. Use only a trusted backup from this exact project. The scope and SHA-256 digest detect mismatches but cannot authenticate the origin of a file. Replace `BACKUP_FILENAME` with the matching basename from the backup report, without a directory.

```sh
opencomms restore --store state --file BACKUP_FILENAME --confirm
opencomms doctor --json
opencomms diagnostics --json
```

Restore replaces one document and retains its previous bytes in a scoped `pre-restore` file. Review the result before considering a separate `--store orchestrator` restore. Recovering channel state can put previously pending messages on hold. Resolve those outcomes with the original recipients before attempting a second restore. Each recovered document starts with coordination stopped. Existing uncertain or in-flight handovers block replacement. A damaged document may contain unreadable history, so check the actual recipients before considering any replay.

State recovery marks previously pending and in-flight deliveries uncertain and clears the delivery queue. Orchestration recovery disables scheduling, requires confirmation of restored plans, clears remote approvals and rotates the owner token. It marks managed runtime records stopped without touching running processes. Inspect both stores, tasks, host identities and trust before authorising a resume.

For structured checks, optional loopback port detection and explicit repairs, see [Local diagnostics and repair](engineering/v1.6.0/DIAGNOSTICS.md).
