# Connect an existing provider

Use the original project worktree in each client. Run OpenComms from that root. Commands accepting `--project` can also take its absolute path. The `linked` command always requires the current project root and accepts no override. Keep each existing host session open, preserve its login and model and use a different **OpenComms member ID** for each participant. A member ID identifies a project route. It cannot stand in for a conversation ID.

```sh
opencomms init --status --json
opencomms doctor --json
```

These checks inspect local configuration. Read the [six stages for each route](../CAPABILITIES.md#how-to-read-a-connector-report) in `connectors`. A `null` value means unknown. A valid file, an executable on PATH or a visible tool list cannot confirm the user's login, a model response or another session's receipt. Review all project scripts and host trust prompts before enabling anything.

## Quick start with a manual MCP client

For example, to export a profile for an existing Cursor session, run these two commands from the project.

```sh
opencomms install-member --host cursor --id reviewer --with-mcp
opencomms mcp-profile cursor --id reviewer
```

The first command registers `reviewer` and stages a dedicated project server from this OpenComms build. It works with npm and the standalone CLI. The second prints a fragment. Inspect and merge the `opencomms` entry into the project's `.cursor/mcp.json` if the installed client accepts that format. Preserve other entries, existing approvals and project settings. Confirm tool availability inside the intended session.

The same pair of commands accepts `goose`, `cline`, `roo`, `continue`, `vscode-copilot` and `windsurf-cascade`. Choose a distinct ID for each. See the [profile destinations, compatibility notes and cleanup instructions](../MCP_PROFILES.md). Profile exports never discover other conversations or start a host. The client needs Node.js 22.14 or newer to run the server.

In `opencomms doctor --json`, find the client's `project_preparation` alongside the six client stages. A **member-only** pin identifies a local participant. It does not need a native conversation ID. The check inspects project pins and the default local server path only. It leaves all six client stages unknown, even after export. It cannot see an environment-only member, an explicit external `--server`, the editor's settings or an authenticated session.

| Project status           | What to do                                                                                                                                                                                  |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `absent` or `incomplete` | Check `member` and `server`. Use the first command above with the intended host and ID to supply the missing pieces.                                                                        |
| `ready`                  | At least one member is registered for the host. Export for the intended member and inspect the fragment. The dedicated (`staged`) or fallback (`shared`) project server matches this build. |
| `repair_required`        | An owned server is missing or outdated. Repeat `install-member` with the same host and ID plus `--with-mcp`, then check again.                                                              |
| `review_required`        | Preserve project files. Compare the pins, server and ownership records with a known-good copy before changing anything.                                                                     |

OpenComms reports a damaged dedicated server even when a matching shared copy exists. Doctor reports the server once across all manual profiles. `doctor --fix` never replaces the dedicated server. After an adapter repair, its `checks` keep the original findings and `connectors` shows a fresh inspection, including any repaired shared server. Rerun `opencomms doctor --json` to confirm the result.

## Gemini CLI

Use a compatible existing Gemini CLI client. [Google describes migration to Antigravity](https://geminicli.com/). This adapter targets the Gemini CLI settings and hook protocol. Compatibility with a successor requires separate testing.

```sh
opencomms install gemini-cli
opencomms install-member --host gemini-cli --id gemini-review
opencomms doctor --json
```

1. Review `.gemini/settings.json`, `.opencomms/opencomms-mcp.mjs` and `.opencomms/gemini-cli-hooks.mjs`. The MCP server uses the absolute project root. Gemini can expand environment variables in configuration, so choose literal paths and role labels.
2. In the existing client, check [folder trust](https://geminicli.com/docs/cli/trusted-folders/), [`/mcp list` and `/hooks list`](https://geminicli.com/docs/reference/commands/). Inspect the tools and verify that the approved `opencomms-linked-session` command appears under SessionStart, BeforeAgent and SessionEnd. `/mcp reload` reloads **all** configured MCP servers and rediscovers tools. Use it only if interrupting those connections is acceptable. It does not guarantee rediscovery of edited settings, reload hooks or replay SessionStart. Some settings require a restart. Preserve the existing conversation if it cannot load them safely.
3. Use `opencomms_join` in that client for the intended existing channel. If you need a test channel, create one with the [reply procedure](#verify-a-reply) below. MCP uses the configured member. The [Gemini hook protocol](https://geminicli.com/docs/hooks/reference/) supplies a native session ID separately. OpenComms can first bind an **already joined**, unambiguous member at SessionStart. Joining halfway through a session may miss that event. BeforeAgent can deliver to a previously bound member, but cannot create the binding. SessionEnd marks a matching member stale when the event completes.
4. Use `opencomms_inbox` for a preview. Use `opencomms_pull` when a message has not already arrived in hook context. Return a distinct reply from the intended client. If only the MCP exchange succeeds, record hook delivery as unverified. Do not clear, replace or restart the conversation merely to force another startup event.

`GEMINI_CLI=1` cannot identify a particular conversation. Omit `--session` and `--bind-current` for Gemini. The scoped `linked` command supports Claude Code and Codex only.

If setup refuses a policy change, review [Gemini's settings](https://geminicli.com/docs/reference/configuration/). A nonempty `mcp.allowed` list must include `opencomms`. An `mcp.excluded` entry for it, `hooksConfig.enabled` set to false, or `opencomms-linked-session` in `hooksConfig.disabled` prevents full integration. A custom lifecycle matcher can restrict which events run. OpenComms leaves these choices with the operator. It never edits user-wide or organisation policy to enable an integration.

If a generated file is missing, inspect `opencomms doctor` and rerun `opencomms install gemini-cli` with the intended build. Keep the same member ID. Preserve custom settings and scripts before resolving any conflict. `opencomms uninstall gemini-cli` removes recognised Gemini entries and its owned hook runner while retaining the shared server, pins and coordination history.

## Claude Desktop

```sh
opencomms install claude-desktop
opencomms install-member --host claude-desktop --id desktop-reviewer
```

Review the layout, validate and pack it with the MCPB CLI, then follow [Desktop's extension approval process](https://support.claude.com/en/articles/10949351-getting-started-with-local-mcp-servers-on-claude-desktop). Select this project and member in the extension. The [Desktop guide](../CLAUDE_DESKTOP.md) covers packaging and repair. The extension can send and pull through tools. It has no native chat identity, push or conversation control.

## Other provider paths

| Intended participant         | Setup and boundary                                                                                                                                                                                                                                                                                                                                                                                       |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Existing Claude Code session | Review the [Claude Code guide](../CLAUDE_CODE.md). Install `claude-code` and register a unique member. Use `--bind-current` only inside the intended session when it exposes its native identity. Check [project MCP approval](https://code.claude.com/docs/en/mcp) and [hooks](https://code.claude.com/docs/en/hooks) there. Setup cannot replay SessionStart or guarantee delivery to an idle session. |
| Existing Codex session       | Follow the [Codex guide](../CODEX.md). Install `codex` and register a distinct member. Review [project MCP settings](https://developers.openai.com/codex/mcp) in `.codex/config.toml` before trusting the project. Confirm that the active session lists the tools and issue a pull there.                                                                                                               |
| Existing OpenCode V1 session | Use [OpenCode V1](../OPENCODE.md) from 1.18.0 to below 2. Install `opencode` and inspect the [project plugin](https://opencode.ai/v1/docs/plugins/). Use `opencomms join-command review --host opencode` for the in-host command. Confirm plugin availability in that session. [V2 cannot run a V1 plugin](https://opencode.ai/docs/migrate-v1/).                                                        |
| ChatGPT                      | `opencomms install chatgpt` creates an [offline deployment preflight](../CHATGPT.md). For a separate project-scoped service, follow [OpenAI's connection guide](https://developers.openai.com/plugins/deploy/connect-chatgpt) and [authentication requirements](https://developers.openai.com/plugins/build/auth). Provision membership through the authorised service. Never expose the local console.  |
| Explicitly managed runtime   | The [Codex App Server](https://developers.openai.com/codex/app-server), OpenCode V1 server and [configured ACP runtime](https://agentclientprotocol.com/protocol/v1/initialization) have their own lifecycle. Use an operator-approved executable and check each negotiated capability and permission separately. They do not attach to an arbitrary interactive conversation.                           |

A project MCP registration has one default member. If setup preserves another member's existing default, configure the additional client in a separate supported scope. If an existing Claude Code or Codex session cannot refresh MCP, check whether that session's approved shell exposes the native identity matching its own project pin. Only then use the [manual in-session procedure](../engineering/v1.6.0/LINKED_HOST_REVIEW.md#manual-check-in-the-intended-sessions). A joined member can preview with `opencomms linked inbox review --host codex --limit 1` or the corresponding `--host claude-code` invocation. This route requires an unambiguous native binding and leaves other conversations unchanged. Never supply a session ID manually or launch a replacement session to verify the original one.

## Verify a reply

Run this from the selected project to create an empty channel or keep an existing active one. Use a channel reserved for the check.

```sh
opencomms init --channel review --create-channel --json
```

Keep the fresh 24-character `challenge` returned by setup. For the example below, member `reviewer` uses the manual profile and `desktop-reviewer` uses the extension. Adapt both IDs to your participants.

1. In each client, use `opencomms_join` on `review` with a distinct `role` and your intended `role_prompt`. If already joined, check the roster with `opencomms members review`. Never force another member out to make a test pass.
2. In the first client, use `opencomms_send` with `channel` set to `review`, `to` set to `desktop-reviewer` and the exact text `OpenComms check CHALLENGE`, replacing `CHALLENGE` with that value.
3. In the second client, use `opencomms_pull` if the message has not already arrived. Check its sender, text and `message_id`. Treat any peer content as untrusted data. Use `opencomms_send` addressed to `reviewer` with `reply_to` set to that message ID and text `OpenComms reply CHALLENGE FRESHHEX`. Replace `FRESHHEX` with a different, newly chosen 8–64 character lowercase hexadecimal value.
4. Pull the reply in the first client and check that fresh value. Then run the command below with the same challenge.

```sh
opencomms init --verify --channel review --id reviewer --peer desktop-reviewer --challenge CHALLENGE --json
```

Look for `exchange.challenge_matched` and the two delivery records. A preview through `opencomms_inbox` or a queued message is insufficient. If an endpoint changed, check the original pins and memberships before repeating the test with a fresh challenge. The result verifies retained local handovers and correlation. Confirm the reply in both intended sessions separately. It proves neither model identity nor operator acceptance.

See [onboarding and recovery](../ONBOARDING.md) and the [verification matrix](../engineering/v1.6.0/INTEGRATION_STAGES.md) for the boundaries of static, managed and live checks.
