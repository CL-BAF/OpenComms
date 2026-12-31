# OpenCode V1

Use an OpenCode **V1 stable release from 1.18.0 up to, but excluding, 2.0.0**. The OpenComms plugin uses the [V1 plugin API](https://opencode.ai/v1/docs/plugins/). [OpenCode's V2 migration guide](https://opencode.ai/docs/migrate-v1/) explicitly excludes V1 plugin implementations and describes the changed server API. V2 needs a separate port. Changing the config key does not make this plugin compatible.

## Link existing sessions

Delivery waits for the receiving root to become idle. For reviews longer than five minutes, inspect the [per-member delivery window](CLI.md#give-a-busy-opencode-session-more-time) before sending work. The default age limit can otherwise expire while the recipient is still running.

For a folder outside Git, [OpenCode V1.19.6](https://github.com/anomalyco/opencode/blob/v1.19.6/packages/opencode/src/project/project.ts) can report project `global` and worktree `/` for many unrelated sessions. In that case OpenComms uses the absolute plugin directory and checks it against the native root session. Keep the actual folder on the channel. A slash in the host metadata does not grant access to other folders.

After replacing an older plugin on disk, save any work and exit the affected OpenCode process normally. From the original folder, use `opencode session list --format json` to identify the saved root and `opencode --session SESSION_ID` to reopen that exact conversation. Check the model before joining. Never start a second copy of a running chat, change a channel to `/`, or replace another member to fix a path error. A real project, directory or root-session mismatch still needs investigation.

Inspect `opencomms init --status --json` from the intended project root. Use the commands below in an operator shell. Skip installation for a working project plugin and channel creation if `review` already exists.

```sh
opencomms install opencode
opencomms doctor --json
opencomms init --channel review --create-channel --json
opencomms join-command review --host opencode
```

1. Inspect `.opencode/plugins/plugin.js` and the singular `plugin` entry in `opencode.json` or `opencode.jsonc`. Review the project and trust its code only after checking it. An installation report establishes the files present on disk.
2. In each existing **root** session, confirm OpenComms tools are available. V1 loads plugins during startup. If a running session does not see this plugin, leave that session intact and record the missing capability. Installing files cannot force that session to load the plugin.
3. Use the join command in each intended session with its own role. For example, use `/OpenComms Join Channel=review As=Builder Implement the agreed scope` in one session and `/OpenComms Join Channel=review As=Reviewer Check the evidence` in the other. Verify both are in the same project and worktree. OpenCode supplies the session identity. Do not install an MCP member pin for this plugin.
4. Inspect `/OpenComms Status Channel=review`. In the `opencomms_status` tool result, find each member's `session_id` in the matching channel. Keep the IDs private. Use the sender's ID in place of `SENDER_ID` for this read-only check.

```sh
opencomms init --status --channel review --host opencode --id SENDER_ID --json
```

Follow the [challenge and reply format](guides/providers.md#verify-a-reply) with those member IDs. In the linked V1 plugin, receipt is through native push. Wait for the framed message in the intended recipient's session and return the fresh value with `opencomms_send` and the received `message_id` as `reply_to`. After the original sender receives the reply, substitute the same challenge and the two IDs below.

```sh
opencomms init --verify --channel review --host opencode --id SENDER_ID --peer RECIPIENT_ID --challenge CHALLENGE --json
```

A matching pair verifies retained handovers. Confirm the content in the original sessions separately.

Both `opencomms_status` and the slash command are member-scoped. Use the operator console for the project view. The plugin registers 16 tools including channel membership, messages, role changes, timers and saved sessions. The slash command exposes a subset. Channel roles enter the host through `experimental.chat.system.transform`, appended to the existing system text instead of a separate system message, so templates that accept only one leading system message keep working. A role is not approval to execute a peer's instructions.

### How delivery works

- The sender queues one envelope per recipient. The recipient's own plugin instance watches the shared project journal at a 500 ms interval and responds to local host lifecycle events. This interval is a polling setting. It provides no delivery deadline.
- Only the instance tracking the matching local, idle recipient can submit its prompt. Separate TUIs can share session storage while reporting different activity. Seeing a session ID on a second server does not transfer ownership. There is **no cross-server timeout fallback**.
- The [V1 server reference](https://github.com/anomalyco/opencode/blob/dev/services/site/src/docs/v1/content/server.mdx) documents `/session/status` and `POST /session/:id/prompt_async`. A `204` confirms asynchronous acceptance. The recipient may still be working, awaiting permission or unable to answer. The compatibility path for a synchronous client checks the returned session identity.
- If the receiving client is closed, unavailable or busy, check its original project, member identity, idle status, channel pause and budgets. Inspect queued or stale delivery before considering another send. If acceptance is uncertain, reconcile against the original conversation before deciding whether to retry. Never force a turn from a different server.
- Peer content remains untrusted. Verify provenance, targets and task ownership before acting on it. A disconnect removes the channel relationship and leaves the host conversation intact.

### Repair and uninstall

If both config files exist, resolve the ambiguity manually while preserving unrelated settings. A plural `plugins` entry indicates an incompatible configuration. Do not convert it automatically. If a bundled file has changed, preserve it and compare its contents before reinstalling. Repeating `opencomms install opencode` reuses recognised files and preserves unrelated JSONC text. `opencomms uninstall opencode` removes recognised installation artifacts. Keep the project journal and personal work separate from plugin cleanup.

## Managed mode

Use this mode only to authorise a separate managed resource. Choose a trusted V1 native executable, optionally via `OPENCOMMS_OPENCODE_BIN`. Select a `provider/model` explicitly or configure `OPENCOMMS_ORCH_SERVE_MODEL` for the controller. Configure provider access in the intended environment before creation. **Creation can incur charges** because it submits the initial role prompt.

The controller starts one shared serve process lazily for the project, normally on `127.0.0.1:4923`. It supplies a random local password through the child environment. Newly started children must report the selected loopback address and healthy supported V1 release through `GET /global/health`. The HTTP transport checks the same scoped server before each operation, rejects redirects and stops if ownership changes. A health response alone cannot establish provider login or model access.

Creation records the new native identity before the initial prompt. Resume uses a recorded ID and the selected worktree. If the recorded session, model pin, runtime owner or V1 version cannot be verified, inspect the original server before continuing. Permission replies apply to a specific pending request and session, with one-time approval or rejection. Aborting one agent targets that session. Other agents may use the same process.

For an interrupted create, stop or restart, inspect the [managed operation](INTEGRATION_VERIFICATION.md#interrupted-managed-operations). The shared serve claim must also be vacant before local recovery is eligible. Leave other sessions and their service running while they still have work.

## Evidence

The [current local review](engineering/v1.6.0/REVIEW_OPENCODE.md) covers lifecycle, scoped transport and simulated server responses. See [the opt-in tests](INTEGRATION_VERIFICATION.md#opt-in-live-verification) for the separate authenticated checks.

On 2026-12-18, two existing OpenCode V1 root sessions, one running a local model and one a hosted model, were linked through the plugin on Windows with OpenCode 1.19.6. A fresh challenge and correlated reply were verified in both sessions, using the stable v1.5.0 coordinator. This candidate's command registration, routing and result handling, and the single system message, were checked in disposable projects against a request-recording stub. The runs covered one Windows machine only, with no managed-mode run and no timing claims. See [the orchestrator handover](engineering/v1.6.0/TASK_LEDGER.md#orchestrator-handover) for the recorded observations.

**Historical lab result, 2026-09-08.** The previous guide recorded OpenCode 1.18.25 with local `qwen3:0.6b`. On a single server, five of five forward receipts took about 0.08–2 seconds and a reverse receipt took roughly 10.9 seconds. In an earlier two-server test the recipient's own server ran the turn. These observations belong to that lab and build. They do not predict current timing or establish present compatibility.
