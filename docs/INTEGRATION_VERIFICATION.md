# Integration verification

Use [provider setup](guides/providers.md) from the intended project. `opencomms doctor --json` and `opencomms init --status --json` inspect local files and state. They do not start or authenticate a vendor. An observed executable or a valid server registration can coexist with a disconnected client.

## What counts as evidence

| Check                   | Evidence                                                                                                             | Limits                                                                          |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Configuration detected  | A specific project file or package exists                                                                            | It can be stale, malformed or edited.                                           |
| Configuration validated | The adapter checked the command, scope and owned artifacts it understands                                            | Host discovery and project trust still require the intended client.             |
| Runtime reachable       | A supported operation returned a scoped response from the intended running process                                   | A health route or local tool list alone says nothing about provider access.     |
| Account verified        | Current provider evidence ties a recognised account to a successful response on the same managed connection          | A server password controls local transport. It cannot establish provider login. |
| Model communication     | A successful turn returned fresh, correlated assistant content                                                       | Model name, cost and usage remain unknown unless independently reported.        |
| Capability verified     | The actual operation succeeded on that route, such as an accepted prompt, a confirmed reply or a scoped cancellation | A single operation cannot verify unrelated features.                            |

The [integration stages](engineering/v1.6.0/INTEGRATION_STAGES.md) describe which observations OpenComms can collect. Unobserved stages stay unknown. Preserve linked and managed results separately, even for the same vendor. A previous build, machine or account cannot certify a new connection. Earlier results in [the upgrade handoff](UPGRADE_HANDOFF.md) remain historical.

## Linked onboarding and current limits

1. Install only the selected integration. Review its generated command, project paths, host settings, trust prompts and tool permissions.
2. For a project MCP installation, choose a distinct OpenComms member for each client and review the default registration. A host may still need approval or reload. A native pin requires matching native evidence. Configuring another member cannot transfer the original session.
3. In each intended client, follow [Verify a reply](guides/providers.md#verify-a-reply). Check the returned content, correlation and delivered records. A preview leaves mail pending. A delivery receipt confirms handover to the output or host contract. The receiving participant must demonstrate what it received and return a fresh response.

| Route                                        | Local coverage and remaining gate                                                                                                                                                                                                                                                               |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Claude Code](CLAUDE_CODE.md)                | Project MCP, [lifecycle hooks](https://code.claude.com/docs/en/hooks), scoped command and output settlement have local checks. The original interactive conversation still needs a correlated acknowledgment.                                                                                   |
| [Codex](CODEX.md)                            | Linked MCP and approved shell operations are separate from the [managed App Server](engineering/v1.6.0/CODEX_APP_SERVER.md). Local protocol tests exercise managed lifecycle, events and decisions. They do not establish live access to an existing client.                                    |
| [OpenCode V1](OPENCODE.md)                   | Local tests cover plugin ownership, SDK requests and managed [server routes](https://github.com/anomalyco/opencode/blob/dev/services/site/src/docs/v1/content/server.mdx). The authenticated suites below are separate. [V2 uses incompatible APIs](https://opencode.ai/docs/migrate-v1/).      |
| [Gemini CLI](guides/providers.md#gemini-cli) | [Hooks](https://geminicli.com/docs/hooks/reference/) and [settings](https://geminicli.com/docs/reference/configuration/) have deterministic coverage. First native binding requires an eligible SessionStart. Verify the active client's tool discovery, hook execution and account separately. |
| [Claude Desktop](CLAUDE_DESKTOP.md)          | A packaged MCPB layout requires extension validation, installation and approval on the target platform. A package check cannot establish a chat identity.                                                                                                                                       |
| [ChatGPT](CHATGPT.md)                        | The generated scaffold checks deployment configuration. The authenticated HTTPS service, project authorization and an approved client connection must exist independently.                                                                                                                      |
| [Manual MCP profiles](MCP_PROFILES.md)       | Local subprocess tests check the exported server and framed pull for Goose, Cursor, Cline, Roo, Continue, VS Code/Copilot and legacy Windsurf/Cascade profiles. They cannot establish editor installation, current vendor support or an authenticated model response.                           |

See [the connector ledger](engineering/v1.6.0/CONNECTOR_VERIFICATION.md) for evidence by route and [existing-session checks](engineering/v1.6.0/LINKED_HOST_REVIEW.md) for a shell already authorised by the host. No new paid vendor run or Claude handshake is claimed here.

## Configured ACP managed mode

Set `OPENCOMMS_ACP_COMMAND` in the controller environment to the trusted executable and ACP arguments documented by the chosen host. OpenComms parses an argument vector without a shell. On Windows use a native executable or Node and a reviewed script entry point. The adapter refuses `.cmd` and `.bat` wrappers. Configure vendor authentication separately without putting credentials into command arguments.

Passive detection only locates the command. Explicit creation starts a managed process and negotiates [ACP initialization](https://agentclientprotocol.com/protocol/v1/initialization) and [session setup](https://agentclientprotocol.com/protocol/v1/session-setup). The first [prompt](https://agentclientprotocol.com/protocol/v1/prompt-turn) includes the role and framed assignment. OpenComms retains the host's configured model. It does not discover user-owned conversations, select another model, or offer filesystem and terminal services to the peer.

[Permission requests](https://agentclientprotocol.com/protocol/v1/tool-calls) require a current operator decision. Allowance is once only. Cancellation resolves outstanding requests as cancelled. Loading an earlier managed session requires advertised `loadSession` support and the original managed agent, session, role and worktree. If the host cannot load it, preserve the record and inspect the old session before deciding on replacement.

## Interrupted managed operations

Use this procedure for a managed OpenCode, Codex or ACP agent with an interrupted create, stop or restart. Linked sessions retain their original host lifecycle. From the intended checkout, use the [authenticated operator console](CLI.md#connect-to-the-operator-console). Replace `AGENT_ID` with the OpenComms managed record ID.

```sh
opencomms agent status AGENT_ID --project . --json
```

1. Check the project, agent and original provider session. Inspect the original host, outstanding assignments, queue and any uncertain delivery. A missing response cannot establish whether work started.
2. Inspect `data.lifecycle_recovery`. A null value means there is no recorded interruption to clear. If `eligible` is false, use the reported reason. The coordinator must have recorded the previous process and confirmed it exited. The runtime must have no remaining owner. OpenCode also requires the project-wide service claim to be free. A live owner, unavailable ownership evidence or a protected lead blocks recovery.
3. Only if you have reviewed the exact operation and intend to mark the record failed, replace `AGENT_REVISION` with `data.identity_revision` and `OPERATION_REVISION` with `data.lifecycle_recovery.revision`. The operation ID and these revisions have different purposes.

```sh
opencomms agent recover AGENT_ID --project . --expected-agent AGENT_REVISION --expected-operation OPERATION_REVISION --confirm
```

The [recovery check](../src/orchestrator/lifecycle-recovery.ts) revalidates the operation and records failure locally. Recorded identities, tasks and queued work remain in place. No host starts, stops or resumes. If the record changed or the result is uncertain, inspect status and project events again before deciding on any further action. [Restart and delivery decisions](orchestrator-api.md#interrupted-managed-operations) require separate review.

## Opt-in live verification

These commands are for a **separately authorised disposable project and account**. They can create sessions, spend provider quota and leave history. Never point them at a user's running conversation. Supply credentials privately in the test environment. Keep opt-in flags scoped to that run. Without the respective flag the suites skip. `npm run test:all` also includes both guarded suites. A skipped run is unverified.

### Linked OpenCode

Use `npm run test:live` only after selecting an authenticated, already running V1 server with the reviewed project plugin loaded. The suite does not start the server. Set all required variables in that shell.

| Name                       | Value                                                                                                   |
| -------------------------- | ------------------------------------------------------------------------------------------------------- |
| `OPENCOMMS_LIVE`           | `1` explicitly enables linked tests.                                                                    |
| `OPENCOMMS_LIVE_PROJECT`   | Absolute path to an existing disposable project with no existing OpenCode sessions.                     |
| `OPENCODE_SERVER_URL`      | Explicit loopback HTTP origin such as `http://127.0.0.1:4096`. No credentials, path, query or fragment. |
| `OPENCODE_SERVER_PASSWORD` | Local server password.                                                                                  |
| `OPENCODE_SERVER_USERNAME` | Optional. Defaults to `opencode`.                                                                       |
| `OPENCODE_LIVE_MODEL`      | A tool-capable, authorised `provider/model`.                                                            |

The checks exercise reachability, a Builder/Reviewer exchange, channel controls and an autonomous reply after an initial send. The suite confirms the exact tool call, delivery record, framed input and recipient turn. The two scenarios create fresh pairs and attempt to remove only the sessions whose new IDs and project scope they can confirm. If cleanup is unconfirmed, inspect the test server manually. The project journal can retain channel and message history.

### Managed OpenCode or ACP

Use `npm run test:vendor` with `OPENCOMMS_VENDOR_LIVE=1`, `OPENCOMMS_VENDOR_LIVE_HOST` set to exactly `opencode` or `acp`, and `OPENCOMMS_VENDOR_LIVE_PROJECT` set to the absolute path of a separate disposable directory. The managed flag does not enable linked tests.

- **OpenCode** requires the password and model above. The existing V1 loopback server defaults to `http://127.0.0.1:4096` when the URL is omitted. Select the exact server and username explicitly where needed. The test verifies an accepted prompt, a successful assistant completion matching the unique token on the new native session and a scoped resume. Stopping a managed session does not delete its history.
- **ACP** requires a preauthenticated vendor command in `OPENCOMMS_ACP_COMMAND` with session loading supported. The test checks a real text response on the newly created session, stops the managed connection and explicitly loads the same identity. The deterministic ACP test fixture is refused as vendor evidence.

If verification stops after a prompt, inspect that session and the delivery record before repeating a paid operation. Record the failing stage, product version and redacted error. Keep credentials, private identifiers and transcripts out of public reports.
