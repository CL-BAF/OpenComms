# Connect an existing provider

Use the original project worktree in each client. Run OpenComms from that root or add `--project` with its absolute path. Keep each existing host session open, keep its current login and model, and use a different **OpenComms member ID** for each participant. A member ID identifies a route inside the project. It cannot stand in for a conversation ID.

```sh
opencomms init --status --json
opencomms doctor --json
```

These checks inspect local configuration. In the connector report, `null` means unknown. A valid file, an executable on PATH or a visible tool list cannot confirm the user's login, a model response or another session's receipt. Review all project scripts and host trust prompts before enabling anything.

## Quick start with a manual MCP client

For example, to export a profile for an existing Cursor session, run these two commands from the project.

```sh
opencomms install-member --host cursor --id reviewer --with-mcp
opencomms mcp-profile cursor --id reviewer
```

The first command registers `reviewer` and stages a dedicated project server from this OpenComms build. It works with npm and the standalone CLI. The second prints a fragment. Inspect and merge the `opencomms` entry into the project's `.cursor/mcp.json` if the installed client accepts that format. Preserve other entries, existing approvals and project settings. Confirm tool availability inside the intended session.

The same pair of commands accepts `goose`, `cline`, `roo`, `continue`, `vscode-copilot` and `windsurf-cascade`. Choose a distinct ID for each. See the [profile destinations, compatibility notes and cleanup instructions](../MCP_PROFILES.md). Profile exports never discover other conversations or start a host. The client needs Node.js 22.14 or newer to run the server.

## Gemini CLI

Use a compatible existing Gemini CLI client. [Google describes migration to Antigravity](https://geminicli.com/). This adapter targets the Gemini CLI settings and hook protocol. Compatibility with a successor requires separate testing.

```sh
opencomms install gemini-cli
opencomms install-member --host gemini-cli --id gemini-review
opencomms doctor --json
```

1. Review `.gemini/settings.json`, `.opencomms/opencomms-mcp.mjs` and `.opencomms/gemini-cli-hooks.mjs`. The MCP server uses the absolute project root. Gemini can expand environment variables in configuration, so choose literal paths and role labels.
2. In the existing client, check [folder trust](https://geminicli.com/docs/cli/trusted-folders/), [`/mcp`](https://geminicli.com/docs/tools/mcp-server/) and [`/hooks panel`](https://geminicli.com/docs/hooks/). Confirm that `opencomms` is available and that the approved `opencomms-linked-session` command appears under SessionStart, BeforeAgent and SessionEnd. Some settings take effect only after a host restart. Keep the existing conversation intact and leave those checks pending if it cannot reload them safely.
3. Join from that client. SessionStart and BeforeAgent can supply pending messages at hook boundaries. SessionEnd reports a lifecycle event. The hook can report a native session ID, while the MCP connection uses the configured OpenComms member ID. Omit `--session` and `--bind-current` for Gemini. Check the intended session manually before relying on a hook. When MCP is active, use `opencomms_pull` between hook deliveries.

If setup refuses a policy change, review [Gemini's settings](https://geminicli.com/docs/reference/configuration/). A nonempty `mcp.allowed` list must include `opencomms`. An `mcp.excluded` entry for it, `hooksConfig.enabled` set to false, or `opencomms-linked-session` in `hooksConfig.disabled` prevents full integration. A custom lifecycle matcher can restrict which events run. OpenComms leaves these choices with the operator. It never edits user-wide or organisation policy to enable an integration.

If a generated file is missing, inspect `opencomms doctor` and rerun `opencomms install gemini-cli` with the intended build. Keep the same member ID. Preserve custom settings and scripts before resolving any conflict. `opencomms uninstall gemini-cli` removes recognised Gemini entries and its owned hook runner while retaining the shared server, pins and coordination history.

## Claude Desktop

```sh
opencomms install claude-desktop
opencomms install-member --host claude-desktop --id desktop-reviewer
```

Review the layout, validate and pack it with the MCPB CLI, then follow [Desktop's extension approval process](https://support.claude.com/en/articles/10949351-getting-started-with-local-mcp-servers-on-claude-desktop). Select this project and member in the extension. The [Desktop guide](../CLAUDE_DESKTOP.md) covers packaging and repair. The extension can send and pull through tools. It has no native chat identity, push or conversation control.

## Other provider paths

| Intended participant | Setup and boundary |
| --- | --- |
| Existing Claude Code session | Run `opencomms install claude-code` and `opencomms install-member --host claude-code --id lead`. Use `--bind-current` on registration only from the intended host when it exposes its native identity. Check [project MCP approval](https://code.claude.com/docs/en/mcp) and [hooks](https://code.claude.com/docs/en/hooks) in that exact session. Setup cannot replay SessionStart or guarantee delivery to an idle session. |
| Existing Codex session | Run `opencomms install codex` and `opencomms install-member --host codex --id coder`. Review [project MCP settings](https://developers.openai.com/codex/mcp) in `.codex/config.toml`. Trust the selected project only after review. Confirm the active session lists the tools and issue a pull there. |
| Existing OpenCode V1 session | Run `opencomms install opencode` and inspect the [project plugin](https://opencode.ai/v1/docs/plugins/). Use `opencomms join-command review --host opencode` to see the in-host command. Confirm that the plugin loaded in that session. [V2](https://opencode.ai/docs/migrate-v1/) needs separate verification. |
| ChatGPT | `opencomms install chatgpt` creates an offline deployment checklist. It provides no public endpoint or access to existing chats. An operator must separately deploy and authorise a project-scoped HTTPS MCP service. See [OpenAI's connection guide](https://developers.openai.com/apps-sdk/deploy/connect-chatgpt/) and [authentication requirements](https://developers.openai.com/apps-sdk/build/auth/). Never expose the local console for this purpose. |
| Explicitly managed runtime | The [Codex App Server](https://developers.openai.com/codex/app-server), OpenCode V1 server and [configured ACP runtime](https://agentclientprotocol.com/protocol/v1/initialization) have their own lifecycle. Use an operator-approved executable and check each negotiated capability and permission separately. They do not attach to an arbitrary interactive conversation. |

A project MCP registration has one default member. If setup preserves another member's existing default, configure the additional client in a separate supported scope. Where the host cannot safely load a new server into the exact session, leave that session untouched. A separate process would not verify that route.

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
