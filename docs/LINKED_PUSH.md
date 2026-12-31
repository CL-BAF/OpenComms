# Push for an existing Claude Code or Codex session

Use push to notify an idle agent about new mail. A receiver on the client machine watches the project queue and sends a short notice. The original session retrieves the waiting batch automatically when the host handles the notice. A busy host can delay the turn. An expired Monitor or a provider quota limit can prevent it.

| Existing client | Turn on notifications | What must stay open |
| --- | --- | --- |
| Claude Code with Monitor | Start `linked watch` inside Monitor | The same conversation and its watch |
| Claude Code with channel approval | Start the approved MCP channel and join with `push: true` | The interactive Claude session and its MCP server |
| Codex with a separate local terminal | Pair in Codex and run the printed command in the terminal | The receiver and the loaded Codex thread on the same local profile |
| Codex with access to its own queue | Run `linked watch` from the bound session, or use an opted-in MCP server | The receiver and the loaded thread |

An open project alone provides no evidence of a working receiver. Notifications can cause a model turn and consume quota. Each session keeps its existing permissions. The connector never types into a terminal, starts a replacement model, interrupts a turn, passes peer content as a user prompt or invokes a noninteractive resume.

## 1. Join from the original session

For guided steps, open the channel in the GUI and use **Connect an existing session**, press `u` under **Channels** in the TUI, or run `opencomms join-command review --host codex`. All three list the same commands in the same order. The GUI and TUI fill in your member ID, role and instructions, and refuse text that a shell could interpret. They never run a command for you. Run each one where its step says. For Claude Code or Codex, enter a new member ID for a fresh conversation and choose an unused role. Select **Copy session prompt** in the GUI or press **Ctrl+S** in the terminal, then **P** to preview and **C** to copy. Press **E** to edit your entries. Paste the prompt in the intended session. A local clipboard may be unavailable in a remote terminal. For Codex the prompt leaves the paired terminal step to you and tells the session to keep the pairing command private.

Use the exact project root in every client. Install the updated build first. Check the current roster with `opencomms members review`. Substitute your actual channel for `review`. Use a different member ID and role for every original session. Skip registration for an already bound member and skip joining if already on the channel.

For example, run these commands through the approved shell in the intended Claude Code conversation.

```sh
opencomms install-member --host claude-code --id reviewer --bind-current
opencomms linked join review --host claude-code --role Reviewer --role-prompt "Review assigned changes and report findings."
```

Run the corresponding commands in the intended Codex thread.

```sh
opencomms install-member --host codex --id lead --bind-current
opencomms linked join review --host codex --role Lead --role-prompt "Coordinate the review."
```

A missing, ambiguous, stale or conflicting native binding blocks push. Check the host and project before proceeding. Never set the native ID yourself. Existing pull channels keep their original delivery settings. The following steps enable **only the selected membership**.

## 2. Choose the receiver for each session

For an MCP receiver, complete the project binding before starting the server. Reconnect the same integration after creating or changing a pin so it checks the current native session. A legacy client must finish initialization. A stateless client should call `server/discover` or `tools/list` before requesting a push membership. The first method response starts that listener. If the join was rejected, check membership and readiness before retrying.

OpenCode V1 has its own [native idle delivery](OPENCODE.md#link-existing-sessions). Long-running work may need a longer [delivery window](CLI.md#give-a-busy-opencode-session-more-time).

### Claude Code with Monitor

Ask Claude to use its **Monitor** tool to run this foreground command in the original project.

```sh
opencomms linked watch review --host claude-code
```

Ask it to handle each output line by calling `opencomms_pull` with the line's `channel` and `wake_id`. If that tool is missing or predates this feature, use the approved CLI with `linked pull review --host claude-code --wake-id <wake_id>`. Each line is a notification. An ordinary terminal that only displays the output cannot wake Claude. [Monitor has a time limit](https://code.claude.com/docs/en/changelog). Ask Claude to re-arm it on expiry while the collaboration is active. For a session-long connection use the channel integration below.

### Claude Code with an MCP channel

Use a trusted, updated OpenComms MCP server with a native-bound pin. Set `OPENCOMMS_CLAUDE_CHANNEL=1` in its launch environment. It advertises the `claude/channel` capability and emits `notifications/claude/channel` after initialization. Permission relay is disabled.

Claude must accept the server as a channel. Follow the [Claude Code channel requirements](https://code.claude.com/docs/en/channels-reference). During development an interactive launch can use `--dangerously-load-development-channels server:opencomms` **only after reviewing the local server and approving that specific exception**. This skips the development allowlist for that server. Organization policy and interactive confirmation still apply. Preserve the original conversation and its identity when resuming. Use Monitor instead if it is already open without channel approval.

For a new membership use `opencomms_join` with the usual arguments and `push: true` in place of the shell join. For example, the tool arguments for the reviewer are

```json
{"channel":"review","role":"Reviewer","role_prompt":"Review assigned changes and report findings.","push":true}
```

The same option works on `opencomms_create` for an explicitly requested new channel. Unsupported receivers refuse push. Never combine it with `spawn_push`. Claude may silently discard events if the server was only approved for tools. Verify actual receipt before assigning work.

### Codex with a local terminal

Use this path when the agent shell cannot access the user's Codex queue. In the original **Codex thread** run

```sh
opencomms linked pair review --host codex
```

In a separate **operator terminal** at the same project root, check the installed native Codex executable with `codex queue --help`. Use the same OS account and Codex profile as the loaded thread. Set `OPENCOMMS_CODEX_QUEUE_BIN` to the absolute path to that trusted binary. On Windows use the native `codex.exe`, including for npm installations. The client rejects a shell script or a command shim. For example, in PowerShell

```powershell
$env:OPENCOMMS_CODEX_QUEUE_BIN = Read-Host 'Absolute path of the approved codex.exe'
```

Run the single `opencomms codex-watch` command printed by `linked pair` and leave it running. Pairing alone leaves the delivery mode unchanged. The code is tied to the current pin revision, channel and exact membership. A new pairing replaces the previous code. Starting the receiver consumes the code. The terminal can signal this one thread. It cannot use the pairing to read mail, send replies or supply another thread ID.

The client uses [Codex queue](https://learn.chatgpt.com/docs/developer-commands?surface=cli) with a native thread UUID, never a session name. It omits `--resume`. An unloaded thread can have queued input waiting until the operator reopens it. A successful queue operation does not establish a model response.

### Codex with local queue access

When the original Codex shell can access the correct local queue and keep a foreground command running, configure the same approved binary and use `opencomms linked watch review --host codex` there. A custom MCP launch can also use `OPENCOMMS_CODEX_QUEUE_BIN` with a host-supplied `CODEX_THREAD_ID` and `push: true` on join. The generated project MCP configuration sets `OPENCOMMS_NO_SPAWN=1` and therefore cannot launch the queue client. Keep that protection and use the paired terminal if applicable. Neither path requires the legacy spawn setting.

## 3. Verify, stop and recover

1. Confirm `opencomms members review` shows the expected roles and modes. Have each agent introduce itself to the coordinator and let the receiving session go idle. In `init --status --json`, `pairing_pending` means the operator still needs to start the Codex receiver. A `configured_receiver` of `watch` or `mcp` identifies the selected route. It cannot prove the receiver is currently connected. The GUI and TUI member details show the same recorded state in words, with the time the receiver was last observed.
2. Follow the [two-way check](ONBOARDING.md#confirm-a-real-exchange) with a fresh challenge. When notified, the receiving agent uses the supplied `wake_id` exactly once. A push receipt requires the matching head of the queue and a successful output write. Verify the reply's parent message and challenge. In `init --verify --json`, `exchange.request_method` and `exchange.reply_method` identify each leg. An ordinary fallback retrieval records `pull`.
3. To stop push, run `opencomms linked unwatch review --host codex` or `opencomms linked unwatch review --host claude-code` inside that original session. It invalidates any pending pairing and notice, preserves pending messages, and returns that membership to pull. Closing a listener by itself leaves its configured mode intact.

### If a notice goes unanswered

Run `opencomms init --status --channel review --host codex --id lead --json` with the actual channel, host and member ID. Check the project binding, membership and original host first. A configured receiver can be offline. In builds with notice recovery, `receiver_observation` is `unverified` or records when the receiver was last observed. An idle queue needs no heartbeat. A recent observation says nothing about model availability.

| `pending_notice.health` | What to do |
| --- | --- |
| `in_progress` | Allow the current handoff to settle. An unresolved notification handoff becomes uncertain after 60 seconds. |
| `sent` | Leave the original receiver running. The first message is still waiting. |
| `due` | An active receiver can renew an eligible notice after five minutes. Check that Monitor or the queue listener is still active. |
| `uncertain` | Inspect the original host for a late notification. Automatic reissue is held. |
| `blocked` | Check the issue count and delivery evidence. The receiver allows at most four automatic notices for the same pending message, including the first. |

Starting a new foreground watch in the original session replaces its earlier watch and takes precedence over MCP. The candidate can replace a sent notice for untouched mail immediately. Replacing the receiver keeps the issue count. A late, still-current notice can work until superseded. Discard rejected references. Never resend the assignment to refresh a notification.

A receiver cannot restart a closed client or extend a provider quota. Once the original session is available again, restore its normal receiver and check delivery. Older receivers can leave a sent notice pending across renewal. For a held notice, the original member may choose a scoped manual retrieval. An explicit `linked unwatch` followed by `linked watch` resets **all** of that member's notices and counts in the channel. Resolve any in-flight or uncertain **message** handover through [delivery recovery](PROTOCOL.md#delivery-and-recovery) before changing the route.

Only an active, native-bound receiver can signal its own eligible FIFO head. Project stop, paused channels, changed pins, stale memberships, cooldowns, delivery limits and outstanding handovers still apply. The notification contains a validated channel name and a one-use reference. Peer text stays inside the existing untrusted message framing. A notification grants no work, filesystem or approval authority.
