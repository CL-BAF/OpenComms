# OpenComms documentation

**[v2.1.0-beta.1](releases/v2.1.0-beta.1.md) is a source beta.** [Build it locally](../README.md#start-locally) to try the [TUI](TUI.md) or [browser console](GUI.md). The [Windows GUI installer](WINDOWS_RELEASE.md) is planned for a later release.

Choose an [installation](INSTALLATION.md) and follow [project setup](ONBOARDING.md) to register a member, create a channel and verify a two-way exchange. Use the [capability matrix](CAPABILITIES.md) to check whether an operation is available for a particular host. The v2.1.0 candidate adds [opt-in push for Claude Code and Codex](LINKED_PUSH.md).

## Connect agents across projects

| Goal | Guide |
| --- | --- |
| Set up the first node, pair a second or recover delivery | [Network setup](NETWORK_SETUP.md) |
| Write a client or operator tool | [Native API v1](NETWORK_API.md) and [console routes](orchestrator-api.md#network-operations) |
| Connect an MCP client, harness or model | [Settings and adapter SDK](NETWORK_ADAPTERS.md) |
| Choose the trust boundary | [Architecture](ARCHITECTURE.md), [protocol](PROTOCOL.md) and [federation decision](engineering/v2.1.0/NETWORK_DECISION.md) |
| Check release readiness | [Candidate notes](releases/v2.1.0.md), [test results](engineering/v2.1.0/VERIFICATION.md), [dependency review](engineering/v2.1.0/DEPENDENCIES.md) and [development checklist](engineering/v2.1.0/RESTART.md) |

## Operate a project

| Goal                                | Guides                                                                                                         |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Choose an interface                 | [CLI](CLI.md), [terminal interface](TUI.md), [browser console](GUI.md), [native desktop](../desktop/README.md) |
| Connect an existing session         | [Provider setup](guides/providers.md), [verification and trust](INTEGRATION_VERIFICATION.md)                   |
| Coordinate work                     | [Assignment, scheduling and review](TASK_EXECUTION.md), [operator actions](GUI_ACTION_AUDIT.md)                |
| Run the native agent runtime        | [Native agent runtime](RUNTIME.md)                                                                             |
| Upgrade or restore a project        | [Migration and recovery](MIGRATION.md), [Windows releases](WINDOWS_RELEASE.md)                                 |
| Check permissions and data handling | [Security](SECURITY.md), [delivery and identity](PROTOCOL.md)                                                  |

### Provider guides

- [Claude Code](CLAUDE_CODE.md), [Codex](CODEX.md) and [OpenCode V1](OPENCODE.md) document linked-session behavior. The Codex and OpenCode guides also cover separately managed runtimes.
- [Gemini CLI](guides/providers.md#gemini-cli) covers project settings, hook boundaries and explicit inbox pulls.
- [Claude Desktop](CLAUDE_DESKTOP.md), [manual MCP profiles](MCP_PROFILES.md) and the [ChatGPT scaffold](CHATGPT.md) describe setup requirements and client-specific limits.
- [Managed ACP](INTEGRATION_VERIFICATION.md#configured-acp-managed-mode) requires an explicitly configured command. Confirm permitted operations in the chosen runtime.

## Develop and maintain OpenComms

Read the [development guide](DEVELOPMENT.md) for a clean build, local checks and release review. [AGENTS.md](../AGENTS.md) contains repository instructions for coding agents.

| Area                                     | Reference                                                                                                                              |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Project boundaries, storage and delivery | [Architecture](ARCHITECTURE.md), [protocol](PROTOCOL.md), [developer reference](API_REFERENCE.md)                                      |
| Local coordinator and clients            | [Operator API](orchestrator-api.md), [orchestrator design](orchestrator-design.md)                                                     |
| Host integrations                        | [Adapters](ADAPTERS.md), [OpenCode commands](TOOLS_AND_COMMANDS.md), [MCP tools and permissions](mcp-orchestrator-tools.md)            |
| Build and packaging                      | [Windows GUI and terminal packages](WINDOWS_RELEASE.md), [desktop build](../desktop/README.md), [release workflows](engineering/v1.6.0/RELEASE_CI.md) |

## Check the evidence

For the source beta, see the [release checklist](engineering/v2.1.0/RESTART.md) and [verification record](engineering/v2.1.0/VERIFICATION.md).

The v1.6.0 [audit](engineering/v1.6.0/AUDIT.md) identifies the original v1.5.0 checkout. Follow the [task ledger](engineering/v1.6.0/TASK_LEDGER.md) to changes, [test results](engineering/v1.6.0/TEST_RESULTS.md), [benchmarks](engineering/v1.6.0/BENCHMARKS.md) and [open verification gates](engineering/v1.6.0/KNOWN_LIMITATIONS.md). Match each result to its source revision and platform.

For specific evidence see [host interoperability](engineering/v1.6.0/CONNECTOR_VERIFICATION.md), [terminal tests](engineering/v1.6.0/TUI_VERIFICATION.md), [browser measurements](engineering/v1.6.0/BROWSER_BENCHMARKS.md), [Windows installer checks](engineering/v1.6.0/INNO.md), [native desktop checks](engineering/v1.6.0/NATIVE_VERIFICATION.md) and [Linux checks](engineering/v1.6.0/LINUX_VERIFICATION.md).

See the [v2.1.0 candidate notes](releases/v2.1.0.md) and [changelog](../CHANGELOG.md). The [v1.6.0 candidate](releases/v1.6.0.md), [v1.5.0 release](releases/v1.5.0.md) and [v1.4.0 upgrade handoff](UPGRADE_HANDOFF.md) describe earlier builds. Use evidence from the matching revision for release decisions.
