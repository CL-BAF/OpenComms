# Integration verification stages

OpenComms checks each transport separately. A local MCP registration can be valid while the intended client still needs project trust, tool approval, or a reload. A managed Codex response belongs to the recorded managed thread. It cannot establish delivery to a user-owned conversation.

## Reading a result

[The shared inspection code](../../../src/integrations/verification.ts) exposes `projectVerification(projectDir, managedAgents?)`. [The GUI backend](../../../src/gui/integrations.ts) returns the same `connectors` array from `integrations_overview` and `integration_bootstrap`. The six installable entries also retain their legacy `hosts` fields in the overview and gain `verification`. Managed transports and manual profiles have their own rows. They cannot be installed using a project adapter's controls.

A stage is `true` for a positive observation, `false` for a specific negative check and `null` for unknown or untested. Keep unknown values visible. The `detail`, `requirements`, `trust` and `guidance` fields explain what was inspected and what to check next.

| Stage | Interpretation |
|---|---|
| `configuration_detected` | An adapter found project registration or relevant files, or an explicit managed setting exists. An unrelated executable or an installation marker alone is insufficient. Manual profiles are never inferred from private editor files. |
| `configuration_validated` | Local registration and artifact checks passed for the selected build. Desktop covers the generated MCPB layout. ChatGPT covers only its offline scaffold. Managed checks cover the executable and applicable default pin syntax. Argument semantics, provider compatibility, secrets and host trust are outside this check. Outdated or incompatible files remain unverified. |
| `runtime_reachable` | A current scoped in-process runtime reports a reachable transport. A stored heartbeat, agent status and PATH entry cannot establish this. |
| `authentication_verified` | A managed Codex thread reports account evidence and a successful correlated model response. An account report alone leaves the stage unknown. |
| `model_communication_verified` | A managed thread observed an answer on a completed turn bound to that thread and request. A queue entry or transport acknowledgement is insufficient. |
| `capabilities_verified` | At least one operation has current evidence. Read `verified_capabilities` for the exact operations. A correlated managed Codex answer demonstrates prompt delivery (`push`). Other capabilities still require their own checks. |

`supported_capabilities` describes implementation paths in this build. It does not guarantee that the selected client, executable, account or policy accepts a particular operation. `application` reports static executable detection where supported. `not_detected` means the search found no eligible executable, including when it is outside the configured paths.

Only the current controller may supply the optional managed agent observations, using its own `OrchestratorApi.listAgents().data.agents` projection. Bridge request arguments cannot supply evidence. The inspector checks the active project, local node, runtime, route, worktree, restart count and lifecycle. Duplicate, changed, stopped or inconsistent records are ignored. Each transport uses one coherent observation. Account and answer evidence are never combined across workers. `observed_at` is a local snapshot time in milliseconds since the Unix epoch, or a recorded heartbeat time for ACP and OpenCode when less than 30 seconds old. It is never a measured provider latency. Historical heartbeats leave live stages unknown.

## Choosing and checking a path

On a new project, run `opencomms init --status` or open Integrations. Select the provider you actually use. Review the proposed files and the host's trust policy. For a linked MCP installation with a placeholder, run `opencomms install-member --host <host> --id <member>` from the intended project. Use a different member for every session. Check the host's identity and tool list before exchanging a unique targeted challenge and response. Never replace an existing conversation to complete this check.

A sync list shows version markers as unverified metadata. Use the full overview before acting. Bootstrap recommends an existing usable provider when one is present. Its `current` status refers to local files. For a corrupt document, unexpected version or unsafe path, preserve the original, inspect `opencomms doctor` and use the matching build before repair. The passive checks do not start a host, open a listener, create an owner record or migrate project data.

### Provider contracts checked on 2026-12-17

| Path | Supported boundary and source |
|---|---|
| OpenCode linked and managed | The [V1 plugin interface](https://opencode.ai/v1/docs/plugins/) and [V1 server contract](https://github.com/anomalyco/opencode/blob/dev/services/site/src/docs/v1/content/server.mdx) are separate paths. The managed server uses authenticated loopback HTTP and a provider/model pin. A 204 for `prompt_async` records transport acceptance only. [V2 has a distinct migration path](https://opencode.ai/docs/migrate-v1/). |
| Claude Code linked | Review [project MCP approval](https://code.claude.com/docs/en/mcp) and [hook events](https://code.claude.com/docs/en/hooks). The adapter supports approved MCP pull and lifecycle boundaries. Installing files does not replay SessionStart or establish idle delivery. |
| Codex linked and managed | [Project MCP configuration](https://developers.openai.com/codex/mcp) supplies pull tools after the client accepts them. The separate [App Server protocol](https://developers.openai.com/codex/app-server) powers explicitly managed threads over stdio. Select an approved native binary with `OPENCOMMS_CODEX_APP_SERVER_BIN`. |
| Gemini CLI linked | The adapter targets Gemini CLI [MCP settings](https://geminicli.com/docs/tools/mcp-server/) and [SessionStart, BeforeAgent and SessionEnd hooks](https://geminicli.com/docs/hooks/). [Google describes migration to Antigravity](https://geminicli.com/). Compatibility with that successor is unverified. |
| Claude Desktop | [MCPB](https://github.com/modelcontextprotocol/mcpb) describes the bundle archive and manifest. Pack and install the generated directory, choose a project and member and test tool access. Conversation control is unavailable. |
| ChatGPT scaffold | [OpenAI documents HTTPS or a Secure MCP Tunnel](https://developers.openai.com/apps-sdk/deploy/connect-chatgpt/) and [OAuth for authenticated tools](https://developers.openai.com/apps-sdk/build/auth/). This scaffold checks the HTTPS deployment path only. It supplies no deployed endpoint, tunnel client, OAuth service or arbitrary conversation access. Keep the local coordinator private and scope tool access per principal and project. |
| Configured ACP | Review the executable and arguments in `OPENCOMMS_ACP_COMMAND`. The [initial handshake](https://agentclientprotocol.com/protocol/v1/initialization) negotiates capabilities. [Session load](https://agentclientprotocol.com/protocol/v1/session-setup) is conditional. [Tool permission requests](https://agentclientprotocol.com/protocol/v1/tool-calls) require an operator decision. |

### Manual profiles

Use `opencomms mcp-profile <host> --id <member>` to generate a fragment. Review the command, merge it into the intended client's configuration, then approve access and check a real tool call. No inspection of an editor's private settings, native conversation discovery, launch or authentication occurs. These links identify the format reviewed. A redirect alone provides no evidence that an installed client accepts the exported fragment.

| Host | Format and limitation |
|---|---|
| `goose` | [Goose configuration](https://github.com/aaif-goose/goose/blob/main/documentation/docs/guides/config-files.md) describes local stdio extensions in YAML. |
| `cursor` | The [Cursor MCP reference](https://cursor.com/docs/mcp) currently redirects to [Grok Build documentation](https://docs.grok.com/build/agents-window/mcp) retaining the project `.cursor/mcp.json` path. Hosted agents may use other settings. |
| `cline` | Use [Cline's MCP editor](https://docs.cline.bot/mcp/mcp-overview). Automatic approval remains empty. |
| `roo` | The [Roo Code project format](https://roocodeinc.github.io/Roo-Code/features/mcp/using-mcp-in-roo/) uses `.roo/mcp.json`. The [upstream repository](https://github.com/RooCodeInc/Roo-Code) was archived on 2026-05-15. Verify your installed build. |
| `continue` | [Continue's MCP guide](https://docs.continue.dev/customize/deep-dives/mcp) describes project JSON files and agent mode. |
| `vscode-copilot` | [VS Code's guided setup](https://code.visualstudio.com/docs/agent-customization/mcp-servers) offers a workspace-root `.mcp.json` in supported flows. Check the destination schema before merging into another format. |
| `windsurf-cascade` | The [former Cascade link](https://docs.devin.ai/desktop/cascade/mcp) redirects to [Devin Local settings](https://docs.devin.ai/desktop/devin-local/customizations). This export remains for legacy Cascade. Confirm the expected format in the installed client. |

## Evidence

[The 19 new fixture checks](../../../test/unit/core/integration-stages.test.ts) passed on Windows x64 with Node 22.14.0. They cover registration transitions, static executable detection, scope and evidence isolation, read-only inspections, malformed and linked paths, secret suppression, provider-neutral project advice and named bridge parity. A first bridge run exposed an unintended owner document on an empty project. The corrected bridge passed both empty-project and malformed-orchestration checks.

An isolated `tsconfig.test.json` build and scoped formatting checks passed. Running the new suite with `gui-integrations` and `bridge-parity` produced **36 passes, zero failures and one skip**. The packaged Windows sidecar was unavailable. No vendor process, authenticated conversation, successor-product test or packaged installer was exercised.
