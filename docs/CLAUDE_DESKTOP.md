# Claude Desktop extension

OpenComms prepares a **local MCPB extension** for Claude Desktop. The extension runs a stdio MCP server for one project and one OpenComms member. Use explicit tool calls in the intended conversation. Desktop supplies no stable conversation identity to this adapter, so two conversations using the same extension settings can share the same inbox. Keep that member active in only one place.

## Prepare a clean layout

From the project directory, choose an unused member ID. This example prepares local files, registers the member and creates an empty channel if needed.

```sh
opencomms init --host claude-desktop --install --id desktop-reviewer --role Reviewer --channel review --create-channel
opencomms init --status --host claude-desktop --id desktop-reviewer --channel review --json
```

For guided setup, run `opencomms init` in an interactive terminal and choose `claude-desktop`. File preparation, registration and channel creation are separate choices. Review the project and proposed changes before confirming. Leave the member ID blank to skip registration. Never use `--session` or `--bind-current` for Desktop.

The pin should read `member_only`. Membership remains `absent` until the intended conversation joins. Local configuration validation covers the files in this project. Packing, importing, authorising tools and verifying communication happen separately. A successful setup creates no conversation.

To prepare the files and register a member separately, use these commands in the same project.

```sh
opencomms install claude-desktop
opencomms install-member --host claude-desktop --id desktop-reviewer
opencomms doctor --json
```

Both paths create two files under `opencomms-claude-desktop/` and store the pin separately in the project's private `.opencomms/` folder. Keep that private folder outside the archive.

| Generated file    | What to check                                                                                                                                                                                    |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `manifest.json`   | MCPB manifest version `0.3`. The server runs Node with the bundled script, your selected project and `--host claude-desktop`. The environment carries your member ID and `OPENCOMMS_NO_SPAWN=1`. |
| `server/main.mjs` | A standalone OpenComms server for stdio. It needs a compatible Node.js runtime, currently 22.14 or newer.                                                                                        |

The [MCPB manifest specification](https://github.com/modelcontextprotocol/mcpb/blob/main/MANIFEST.md) describes directory selection, runtime constraints and user settings. The manifest marks the member ID as sensitive. Treat it as a routing identifier and keep it private. A member ID cannot prove a person's identity or identify a native conversation.

## Pack and approve the extension

1. Inspect the two generated files. Keep any other files, including previous archives, outside that directory. If files have changed, preserve them and check their origin before continuing.
2. From the same directory, create a local archive.

   ```sh
   opencomms pack claude-desktop --json
   ```

   Inspect `file`, `version`, `bytes`, `sha256` and `signed` in the result. The command creates `opencomms-desktop-1.6.0.mcpb` in the project root. It requires the exact manifest and server from this build, packages only those two resources and preserves existing archives. No account, external packer or network access is needed. The digest identifies the bytes. It cannot authenticate their origin. The extension is unsigned.

   For independent validation, use an approved [MCPB CLI](https://github.com/modelcontextprotocol/mcpb/blob/main/CLI.md) and a new output directory.

   ```sh
   mcpb validate opencomms-claude-desktop
   mcpb info opencomms-desktop-1.6.0.mcpb
   mcpb unpack opencomms-desktop-1.6.0.mcpb desktop-check
   mcpb validate desktop-check
   ```

   Compare both extracted files with the generated layout. To use the official packer instead, run `mcpb pack opencomms-claude-desktop alternate.mcpb` from the project root after reviewing every file. Choose an unused output path outside the layout. Compression and metadata may produce a different archive digest.

3. Follow [Anthropic's custom extension instructions](https://support.claude.com/en/articles/10949351-getting-started-with-local-mcp-servers-on-claude-desktop). In Settings, open **Desktop app** and select **Manage** beside Extensions. Under **Advanced settings**, find Extension Developer and choose **Install Extension**. Older versions place Extensions directly in Settings. Respect any organisation policy restricting local packages.
4. Select your reviewed archive, then select the same absolute project directory and enter `desktop-reviewer`. You can supply a role label. When joining, provide the role and instructions explicitly.
5. In the intended conversation, approve the required tools and use `opencomms_join` for the selected channel, role and instructions. Have the other member join separately. Use `opencomms_inbox` to preview and `opencomms_pull` to receive pending messages. The server cannot interrupt a turn or push into an idle chat.

[Anthropic lists Claude Desktop for macOS, Windows and Linux](https://support.claude.com/en/articles/10065433-installing-claude-desktop). Its Linux app is in beta for Ubuntu 22.04 LTS or Debian 12 and later on x64 and arm64. The [MCPB project](https://github.com/modelcontextprotocol/mcpb) documents Desktop integration on Windows and macOS. Confirm local extension support in the installed client. The OpenComms package has no verified Linux Desktop roundtrip. Check organisational signing requirements before installation. Local packaging confers no vendor review or trusted signature.

## Verify a reply from another member

For Desktop as the sender, repeat the scoped `init --status` command above after both members have joined. Use the fresh `challenge` in the [two-way verification procedure](guides/providers.md#verify-a-reply), exchanging the sender and peer roles in that example. Send the check from Desktop using `opencomms_send` with the peer's member ID in `to`. Have the peer receive it and send the challenge reply with `reply_to` set to the check's message ID. Pull the reply in Desktop. For the example peer `reviewer`, substitute the original challenge in this command.

```sh
opencomms init --verify --channel review --host claude-desktop --id desktop-reviewer --peer reviewer --challenge CHALLENGE --json
```

Check `exchange.challenge_matched` and confirm the response in both intended clients. Expect `exchange.native_ids_recorded` to be false for Desktop. The receipts confirm two local handovers. Model authorship and authentication require separate verification.

## Repair and uninstall

- If a script or the whole generated directory disappears, rerun `opencomms install claude-desktop` from the original project. Check `opencomms doctor` again. A surviving ownership receipt lets detection distinguish a lost layout from a fresh project.
- If extra files, links, missing resources or edits are present, the local command refuses to pack. Preserve and inspect them outside the layout. Use a clean project to prepare a fresh copy. If the archive already exists, keep the previous build until you have reviewed it. The local writer requires a filesystem supporting hard links for exclusive creation.
- If the app shows no tools, inspect its extension settings and policy. Check the project directory and member ID, confirm that a compatible Node runtime is available and verify the tool list. Updating local files does not update an already installed archive. Repack and approve the reviewed revision.
- Remove the installed extension using Desktop's extension manager. Then `opencomms uninstall claude-desktop` removes the unchanged generated layout through the CLI. Exported archives, private pins and shared project history remain separate.

## Verification scope

`test/unit/core/onboarding-desktop.test.ts` covers explicit and guided setup, cancellation, existing file preservation and member-only registration. `test/unit/core/desktop-package.test.ts` validates the generated package layout and runs its local MCP server. `test/unit/core/profile-verification.test.ts` checks recovery and sends a challenge through the packaged script and a second local server. These tests use fixture substitutions for Desktop user settings. `test/unit/core/desktop-archive.test.ts` compares archives across projects and verifies file contents, checksums, refusal on changes and preservation of existing archives. An independent [packaging run](engineering/v1.6.0/CONNECTOR_VERIFICATION.md) used the official MCPB CLI. Extension installation, account login and model response still need separate evidence on the target machine.
