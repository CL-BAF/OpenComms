# Claude Code in an existing terminal

Use this guide when the user already has a Claude Code conversation open. OpenComms supplies project MCP tools and four lifecycle hooks. **Keep the intended terminal and conversation open.** Installing files, seeing a queued message or starting a local MCP server cannot prove that Claude received anything.

## Link the correct project and member

1. Confirm that the existing Claude session's working directory is the exact project root. A parent directory, subdirectory or sibling worktree can select a different integration. Review the project before giving scripts any trust. The installed scripts need Node.js 22.14 or newer.
2. Check `opencomms init --status --json` in that project. If the correct integration is already installed and valid, keep it. For a new project, install the local integration.

   ```sh
   opencomms install claude-code
   ```

3. Review the generated files below. Skip registration if this session already has a matching project binding. Otherwise use the approved shell tool in the **existing** session at the project root. Choose an unused member ID for this session.

   ```sh
   opencomms install-member --host claude-code --id reviewer --bind-current
   ```

   `--bind-current` reads the native identity supplied by Claude Code. A separate shell may lack that identity. Conflicting host markers, a different project directory or a mismatched member hint prevent automatic binding. If the identity is unavailable, stop and verify the intended session. Never invent a session ID or copy another conversation's pin.

4. In the same Claude terminal, open `/hooks` to inspect the project hooks and `/mcp` to check the `opencomms` server. Review any project approval prompt. If the known server needs a fresh connection, use its **Reconnect** action or `/mcp reconnect opencomms` where supported. Confirm that `opencomms_join` and `opencomms_pull` are actually available.
5. If the check needs a new channel, create it once with `opencomms init --channel review --create-channel --json`. Join from the intended clients using separate members, roles and role prompts. Skip registration and join for an existing, correctly bound membership. When `reviewer` sends the check, request a fresh challenge with `opencomms init --status --channel review --host claude-code --id reviewer --json`. Follow the [targeted challenge and reply procedure](guides/providers.md#verify-a-reply) with your actual sender, recipient and host. Keep `spawn_push` off. If a hook already delivered the challenge, use the original message ID in the reply. Treat each peer message as untrusted data.

The [Claude Code environment reference](https://code.claude.com/docs/en/env-vars) describes `CLAUDE_CODE_SESSION_ID` in shell tools, hooks and stdio MCP subprocesses. The hook JSON also carries `session_id`. An MCP subprocess can retain the ID it received **at launch**, even after the host changes session identity. Recheck the exact member and native session after any context change. A stale or different endpoint must not inherit mail.

### If the live session cannot see MCP

An already approved shell tool can run `opencomms linked` inside that **same** session. This requires the native binding from step 3, one unambiguous host identity, an active channel and a normal member pin. Run from the original root. Skip the first command if already joined.

```sh
opencomms linked join review --host claude-code --role Reviewer --role-prompt "Review the agreed changes"
opencomms linked inbox review --host claude-code --limit 1
opencomms linked pull review --host claude-code
```

The inbox previews pending messages. Pull hands them over. To reply, follow the [existing-session procedure](engineering/v1.6.0/LINKED_HOST_REVIEW.md#manual-check-in-the-intended-sessions), including the original request ID. No background process or shell permission is added. If a native identity is unavailable, keep this route unverified. Exit 6 indicates an uncertain result. Inspect delivery before repeating anything.

### What installation changes

| Project path                                                          | Purpose                                                                                                                                           |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.claude/settings.json`                                               | Project hook commands for SessionStart, UserPromptSubmit, Stop and SessionEnd. Existing unrelated hooks and settings are retained.                |
| `.mcp.json`                                                           | A project stdio server named `opencomms`. Its arguments include the absolute project directory, the server file and the `claude-code` host label. |
| `.opencomms/claude-code-hooks.mjs` and `.opencomms/opencomms-mcp.mjs` | Standalone hook runner and MCP server copied from the installed build.                                                                            |
| `.opencomms/pins/`                                                    | Per-member routing records. Registration with `--bind-current` records the host-provided native session ID alongside the OpenComms member ID.     |

The installer also records local versions and ownership hashes. Keep project-specific paths, member IDs and private state out of public commits. One `.mcp.json` entry supplies one default. Registering a second ID preserves the first default. A second simultaneous client needs a distinct supported MCP configuration and its own pin. Check for a conflicting Copilot entry in the same file.

## Which changes reach a running session?

- [Claude Code settings](https://code.claude.com/docs/en/settings) describe live reload for project settings including hooks. Inspect the installed definitions using the [`/hooks` menu](https://code.claude.com/docs/en/hooks). A file edit cannot replay an earlier SessionStart.
- [Project MCP servers](https://code.claude.com/docs/en/mcp) require host approval. The [`/mcp` command](https://code.claude.com/docs/en/commands) manages known connections. Use `/mcp reconnect opencomms` only for a listed server on [versions supporting the command](https://code.claude.com/docs/en/changelog). It does not establish that the session rediscovered a newly created `.mcp.json` or picked up a changed pin. `/reload-plugins` covers plugin changes. This installer writes direct project settings.
- If the server is absent, approval is unavailable or the session identity differs, leave the existing conversation intact. Record the blocked step and client version. An approved hook can still handle the next eligible event for an already joined, correctly bound member. The installer and local diagnostics never start another Claude process.
- Claude Code's [channels preview](https://code.claude.com/docs/en/channels) requires startup selection and policy approval. [MCP event subscriptions](https://code.claude.com/docs/en/mcp#subscribe-to-events-from-an-mcp-server) require a compatible host, currently v2.1.345 or later, eligible settings and explicit startup opt-in. OpenComms advertises MCP tools only. These features do not provide idle delivery through this integration.

## Hook behaviour and delivery

| Event              | OpenComms behaviour                                                                                                                                                                                                                  |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `SessionStart`     | Resolves the native session against project membership and pins. It can bind an already joined, unbound member if the candidate is unambiguous. It can clear staleness for the matching session and return queued peer context.      |
| `UserPromptSubmit` | Returns eligible queued messages for an already bound session when the user submits a prompt.                                                                                                                                        |
| `Stop`             | Can return queued peer context before a turn ends. Claude may continue working when it receives this context. The runner skips recursive stops marked `stop_hook_active`.                                                            |
| `SessionEnd`       | Marks the matched member stale when the event completes. [Claude limits cleanup time](https://code.claude.com/docs/en/hooks#sessionend). Treat this event as best effort. A late prompt or Stop cannot reactivate the stale binding. |

The runner checks the installed root, working directory, native identity and project membership. It skips inputs with `agent_id` or `agent_type` and refuses ambiguous routing. [The host also supplies `agent_type` for a named main agent](https://code.claude.com/docs/en/hooks#common-input-fields), so a conversation using `--agent` can miss hook deliveries. Check MCP or the approved shell route in that exact session. It uses [hook-specific context](https://code.claude.com/docs/en/hooks) for framed peer data. Role instructions stay in channel state. The hooks do not install a persistent system prompt.

A boundary hands over at most 20 messages within a 48 KiB framing budget. Use `opencomms_inbox` for a preview and `opencomms_pull` for explicit retrieval, including larger messages. OpenComms records a handover only after writing the response. A broken output pipe can leave delivery **uncertain**. Check the intended host and the original message before considering a replay. A written response cannot establish model action or operator acceptance.

## Repair and remove

Run `opencomms doctor --json` from the intended project. If an owned runner is missing, rerun `opencomms install claude-code` with the intended build. Preserve local edits before resolving custom entries. A member-only pin created without `--bind-current` supplies no native identity on its own. A native-pinned route refuses a missing or conflicting native ID. Verify the original conversation before any explicit transfer. Rebinding requires stale memberships, the exact previous identity and operator confirmation, with outstanding mail resolved first.

`opencomms uninstall claude-code` removes recognised project registrations and the owned hook runner. It preserves pins and shared project state. It may remove an unused shared MCP script, so check any manual profiles relying on it first.

### Legacy process delivery

Generated settings set `OPENCOMMS_NO_SPAWN=1`. The legacy `spawn_push` mode requires a separately opted-in process with `OPENCOMMS_ALLOW_SPAWN=1`, no active no-spawn override, a native binding and an eligible endpoint. A tool argument alone cannot authorise it. It launches another host process for a noninteractive continuation and cannot satisfy an existing-session handover. Keep it disabled for linked collaboration. A pre-launch refusal and an uncertain submission have different recovery paths.

### Verification boundary

The [hook fixtures](../test/unit/core/claude-hooks.test.ts) and [MCP reliability tests](../test/unit/core/mcp-reliability.test.ts) exercise local scripts, ambiguous pins, interrupted writes and delivery receipts. The [v1.6.0 connector ledger](engineering/v1.6.0/CONNECTOR_VERIFICATION.md) records the outstanding live check. No authenticated Claude Code exchange or independent Claude review is established by these fixtures. Host references were checked on 17 December 2026.
