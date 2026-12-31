# Manual MCP profiles

For a persistent agent across repositories use the [network MCP profiles](NETWORK_ADAPTERS.md#connect-an-existing-application). Their agent connection file and channel grants are independent of the working directory. Export the connection in [Network](NETWORK_SETUP.md#connect-an-application) and verify the agent address on startup.

This page covers project-scoped configuration for an existing MCP client. Select the exact worktree first. The fragment passes an **absolute** project path, so a global editor entry continues to point at that project when you open a different folder. Use a separate OpenComms member ID per active client. Never reuse a pin between conversations.

## Export from npm or the standalone CLI

Run these commands from the intended project. Replace `cursor` with any profile below and choose your own member ID.

```sh
opencomms install-member --host cursor --id reviewer --with-mcp
opencomms mcp-profile cursor --id reviewer
```

The first command registers a member and copies the standalone server to `.opencomms/profiles/opencomms-mcp.mjs`. Every manual profile in this project can share the same script while keeping separate pins. The installer records the script hash in `.opencomms/owned-files/manual-mcp.json`. It uses the project lock and rolls back completed file changes on a write error. Omitting `--with-mcp` just registers the pin.

The second command reads project files and prints JSON, or YAML for Goose. Review the executable, arguments, host and member before merging the `opencomms` entry into the intended config. Preserve other servers. Never redirect the entire output onto an existing file. The generated fragment contains local paths and a member identifier. Keep it out of public commits.

The host needs Node.js 22.14 or newer even when you use the Windows executable to export the profile. If `node` is unavailable in the client, add `--node` with the absolute path to one Node executable. Keep options and shell commands out of that value.

### Server selection

1. By default, export checks the dedicated profile server against the installed OpenComms build. A damaged, outdated or missing recorded copy stops export so you can recover it explicitly.
2. If no dedicated copy or receipt exists, export can reuse a matching `.opencomms/opencomms-mcp.mjs` from another linked integration. An uninstall of that other integration can remove the shared file. Prefer `--with-mcp` when the profile must survive independently.
3. `--server` selects a specific reviewed Node script, such as `node_modules/opencomms/dist/mcp/main.js`. The two managed paths still undergo build checks. For a custom path, OpenComms checks for a nonempty regular file without loading it. You are responsible for the script's provenance and contents. The Windows executable itself cannot serve as the Node script.

## Check the project and the exchange

```sh
opencomms init --status --host cursor --id reviewer --channel review --json
opencomms join-command review --host cursor
```

In the matching `connectors` row, `project_preparation` reports the local server and the presence of at least one compatible member for that client type. The separate `pin` and `membership` fields describe the specific ID you supplied. A local `ready` result can coexist with an absent pin for another ID. A custom `--server` and a client providing a member only through its own environment are outside this file inspection.

| Local result | What to do |
| --- | --- |
| `absent` or `incomplete` | Check which pin or server is missing. Use the first setup command above if you intend to prepare both. |
| `ready` | Verify the exact ID, export the fragment and check the client settings yourself. |
| `repair_required` | Check the version and original member before restoring the installed copy. |
| `review_required` | Preserve local changes. Check the server, receipt and pin records with `opencomms doctor`. |

The six editor-side stages stay unknown after local preparation. Once both members have joined an active channel, repeat the scoped status command to obtain a new challenge. Use the [challenge and reply procedure](ONBOARDING.md#confirm-a-real-exchange) with the actual profile name, sender and peer. For example, if `reviewer` sent the challenge to `writer`, use the same 24-character value for `CHALLENGE` here.

```sh
opencomms init --verify --host cursor --id reviewer --peer writer --channel review --challenge CHALLENGE --json
```

A retained delivery can still be verified after the local server file disappears. Check current readiness separately. A member-only handover cannot identify the editor conversation or the model.

## Where to merge each profile

The destinations below reflect vendor documentation reviewed on 17 December 2026. Verify that your installed client still uses that format. An editor can apply additional trust or tool policies.

| Host flag | Destination and checks |
| --- | --- |
| `goose` | Merge the YAML entry under `extensions` in `~/.config/goose/config.yaml` on macOS or Linux, or `%APPDATA%\Block\goose\config\config.yaml` on Windows. Keep provider credentials separate. [Goose configuration](https://github.com/aaif-goose/goose/blob/main/documentation/docs/guides/config-files.md) |
| `cursor` | Check project `.cursor/mcp.json` and merge into `mcpServers`. The [Cursor link](https://cursor.com/docs/mcp) redirects to [Grok Build documentation](https://docs.grok.com/build/agents-window/mcp), which still describes this path. Hosted agents use separate settings. |
| `cline` | In the IDE open MCP Servers → Configure → Configure MCP Servers. The CLI uses `~/.cline/data/settings/cline_mcp_settings.json` unless `CLINE_MCP_SETTINGS_PATH` overrides it. The exported `autoApprove` list is empty. [Cline MCP settings](https://docs.cline.bot/mcp/mcp-overview) |
| `roo` | Merge into project `.roo/mcp.json`. The fragment leaves `alwaysAllow` empty. Check the [Roo configuration guide](https://roocodeinc.github.io/Roo-Code/features/mcp/using-mcp-in-roo/) against your installed build. [Upstream was archived](https://github.com/RooCodeInc/Roo-Code) on 15 May 2026. |
| `continue` | Use a JSON file such as `.continue/mcpServers/opencomms.json` in the workspace and check agent mode. [Continue MCP guide](https://docs.continue.dev/customize/deep-dives/mcp) |
| `vscode-copilot` | Use portable workspace `.mcp.json` when offered by [MCP setup](https://code.visualstudio.com/docs/agent-customization/mcp-servers). The editor-managed `.vscode/mcp.json` uses a different `servers` schema. Check the [format comparison](https://code.visualstudio.com/docs/agents/reference/mcp-configuration). |
| `windsurf-cascade` | Legacy Cascade only. Check the installed client's own MCP settings editor and merge only if it accepts `mcpServers`. The [former Cascade link](https://docs.devin.ai/desktop/cascade/mcp) redirects to [Devin Local settings](https://docs.devin.ai/desktop/devin-local/customizations). Compatibility with a successor client remains unverified. |

If Claude Code already uses `.mcp.json`, keep its `opencomms` entry and pin intact. Choose a different supported configuration scope for Copilot. Never share one OpenComms server entry between two hosts.

## Verify, repair and remove

- **Verify the route.** Approve the reviewed MCP server in the intended client. Confirm that `opencomms_join` and `opencomms_pull` are available, then run the [two-way check](guides/providers.md#verify-a-reply). An exported file cannot establish client trust, authentication, native conversation identity or model execution.
- **Repair a missing or older managed copy.** Confirm which OpenComms version you intend to use. Rerun the same `install-member` command with `--with-mcp` and the same host and ID. Export again, review any changed path and reconnect the server inside the existing client.
- **Resolve a conflict.** If the script is unrecognised or edited, preserve it for comparison and check its owner before moving it aside. Restore a damaged receipt from a trusted backup. For a pin mismatch check `opencomms doctor`, the project, host and exact case of the ID. Never replace another member's pin or relax host policy to resolve an error.
- **Remove a profile.** Disable and remove only that entry in the client. Check pending messages and channel membership. After every profile using the dedicated copy has been retired, you may remove the unchanged dedicated script and its matching `manual-mcp.json` receipt. Leave the shared server, pins, archives and project state in place. OpenComms never edits the manual host files on your behalf.

`test/unit/core/mcp-profiles.test.ts` exercises the exported arguments and environment of all seven profiles against a real local OpenComms subprocess. `profile-verification.test.ts` covers staging, rollback and an exchange between two local servers. Vendor acceptance, model identity, cost and live availability remain unknown. These profiles provide explicit MCP tool calls without managed runtime creation, native resume, idle push or administrative tool grants.
