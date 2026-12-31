/**
 * Passive verification of one transport at a time. No discovery commands,
 * provider calls, store initialization or writes. Current health may only
 * arrive from this project's in-process OrchestratorApi, never user input.
 */
import { existsSync } from "node:fs"
import { delimiter, resolve } from "node:path"
import { diagnosticVersion, inspectProjectDocuments } from "../core/diagnostics.js"
import { STATE_DIR } from "../core/types.js"
import { isWindowsShimPath, resolveBinaryOverride } from "../hosts/spawn-delivery.js"
import { managedCapabilities } from "../orchestrator/managed-capabilities.js"
import { managedAgentIssue } from "../orchestrator/runtime.js"
import { CODEX_APP_SERVER_BIN, nativeExecutable } from "../orchestrator/runtimes/codex-transport.js"
import { runtimeExecutable } from "../orchestrator/runtimes/executable.js"
import { parseModel, resolveOpencodeBinary } from "../orchestrator/runtimes/opencode.js"
import { VERSION } from "../version.js"
import { inspectProfilePreparation, type McpProfileHost, type ProfilePreparation } from "./mcp-profiles.js"
import { projectFile } from "./owned-files.js"
import { adapterPackageIssue } from "./package-health.js"
import { createDefaultManager } from "./registry.js"
import { executableOnPath } from "./shared-artifacts.js"
import {
  isMcpRegistrationIssue,
  MCP_REGISTRATION_ADVICE,
  PLACEHOLDER_ISSUE,
  type IntegrationDetection,
} from "./types.js"
import { compareVersions, INTEGRATION_FILE_NAME, readIntegrationMarkers } from "./versioning.js"

/** null means unknown or not tested. Never infer authentication from a config file. */
export interface VerificationStages {
  configuration_detected: boolean | null
  configuration_validated: boolean | null
  runtime_reachable: boolean | null
  authentication_verified: boolean | null
  model_communication_verified: boolean | null
  /** At least one named operation has current evidence. See verified_capabilities. */
  capabilities_verified: boolean | null
}

export interface ConnectorVerification {
  id: string
  host: string
  name: string
  mode: "linked" | "managed" | "profile" | "extension" | "scaffold"
  transport: string
  application: "detected" | "not_detected" | "unknown"
  /** Local preparation for manual export, separate from all six client stages. */
  project_preparation?: ProfilePreparation
  /** Operator guidance only. Project files cannot establish a live host identity. */
  binding_guidance?: string
  stages: VerificationStages
  supported_capabilities: string[]
  verified_capabilities: string[]
  requirements: string[]
  trust: string
  guidance: string[]
  detail: string
  /** Time of local observation. Never a provider latency or a model response timestamp. */
  observed_at: number | null
  documentation: string
}

type Guide = Pick<
  ConnectorVerification,
  "name" | "mode" | "transport" | "requirements" | "trust" | "guidance" | "documentation"
>

function verification(id: string, host: string, guide: Guide, supported: string[]): ConnectorVerification {
  return {
    id,
    host,
    ...guide,
    requirements: [...guide.requirements],
    guidance: [...guide.guidance],
    application: "unknown",
    stages: {
      configuration_detected: null,
      configuration_validated: null,
      runtime_reachable: null,
      authentication_verified: null,
      model_communication_verified: null,
      capabilities_verified: null,
    },
    supported_capabilities: supported,
    verified_capabilities: [],
    observed_at: null,
    detail: "",
  }
}

const local: Record<string, Guide & { command?: string; files: string[]; supported: string[] }> = {
  opencode: {
    name: "OpenCode V1",
    mode: "linked",
    transport: "Project plugin",
    command: "opencode",
    files: [".opencode/plugins/plugin.js", "opencode.json", "opencode.jsonc"],
    supported: ["send", "inbox_preview", "push", "identity"],
    requirements: ["OpenCode >=1.18.0 and <2 with project plugins enabled"],
    trust: "Inspect the plugin before allowing it to run with the project's permissions.",
    guidance: [
      "Use the exact worktree in the existing host. Confirm the plugin loaded before joining.",
      "The inbox previews pending messages. The receiving plugin handles delivery when its session is idle.",
      "Check the recipient's reply separately from asynchronous prompt acceptance. OpenCode V2 is unsupported.",
    ],
    documentation: "https://opencode.ai/v1/docs/plugins/",
  },
  "claude-code": {
    name: "Claude Code",
    mode: "linked",
    transport: "Project MCP, lifecycle hooks and opt-in channel or Monitor wakeups",
    command: "claude",
    files: [".mcp.json", ".claude/settings.json", ".opencomms/claude-code-hooks.mjs"],
    supported: ["send", "pull", "push", "hook_context", "hook_identity"],
    requirements: ["Claude Code with project MCP and hooks enabled", "Node.js for the installed runners"],
    trust: "Review project trust, the MCP command and each hook in the intended Claude session.",
    guidance: [
      "Check /mcp and /hooks. For push, use a native-bound channel receiver or linked watch in Claude Monitor. Verify a wake and a reply.",
      "SessionStart is not replayed on installation. Preserve the existing conversation and confirm its native identity.",
    ],
    documentation: "https://code.claude.com/docs/en/mcp",
  },
  codex: {
    name: "Codex",
    mode: "linked",
    transport: "Project MCP over stdio and opt-in Codex queue wakeups",
    command: "codex",
    files: [".codex/config.toml"],
    supported: ["send", "pull", "push"],
    requirements: ["Codex with project MCP enabled", "Node.js for the installed server"],
    trust: "Review .codex/config.toml and trust the selected project before enabling the server.",
    guidance: [
      "For push, use linked watch with an approved native OPENCOMMS_CODEX_QUEUE_BIN and the original thread. Verify a wake and a reply.",
      "An existing interactive thread retains its own lifecycle. Managed App Server checks apply only to managed threads.",
    ],
    documentation: "https://developers.openai.com/codex/mcp",
  },
  "gemini-cli": {
    name: "Gemini CLI",
    mode: "linked",
    transport: "Project MCP over stdio and lifecycle hooks",
    command: "gemini",
    files: [".gemini/settings.json", ".opencomms/gemini-cli-hooks.mjs"],
    supported: ["send", "pull", "hook_context", "hook_identity"],
    requirements: ["A compatible Gemini CLI installation with MCP and hooks", "Node.js for the installed runners"],
    trust: "Review .gemini/settings.json and the host's workspace trust and MCP allowlist.",
    guidance: [
      "SessionStart can bind an already joined, unambiguous Gemini member. BeforeAgent delivers only to a previously bound member.",
      "Keep the current session. Check its MCP tools and use opencomms_pull to verify a targeted inbox reply.",
      "This profile targets Gemini CLI. Google's migration to Antigravity does not establish compatibility.",
    ],
    documentation: "https://geminicli.com/docs/tools/mcp-server/",
  },
  "claude-desktop": {
    name: "Claude Desktop bundle",
    mode: "extension",
    transport: "Local MCPB extension",
    files: ["opencomms-claude-desktop/manifest.json", "opencomms-claude-desktop/server/main.mjs"],
    supported: ["package_extension", "send", "pull"],
    requirements: ["Claude Desktop with extensions enabled", "Node.js 22.14 or later for the local server"],
    trust: "Inspect the manifest and server, then approve the extension in the desktop app.",
    guidance: [
      "Review the files and run opencomms pack claude-desktop. Import the unsigned archive only if allowed and select your project and member.",
      "Verify a tool call in the intended chat. Desktop conversation discovery and lifecycle control are unavailable.",
    ],
    documentation: "https://github.com/modelcontextprotocol/mcpb",
  },
  chatgpt: {
    name: "ChatGPT deployment scaffold",
    mode: "scaffold",
    transport: "Offline deployment checks",
    files: ["opencomms-chatgpt/mcp-streamable-server.mjs", "opencomms-chatgpt/README.md"],
    supported: ["deployment_preflight"],
    requirements: [
      "An independently deployed HTTPS MCP service",
      "A project-scoped identity and authentication service",
    ],
    trust: "Obtain workspace approval. Map each authenticated principal to a permitted project, member and tool set.",
    guidance: [
      "Review the generated checklist and configure OAuth for protected tools. Keep the local coordinator private.",
      "Verify a scoped tool call from ChatGPT after deployment. The scaffold creates no listener or chat control.",
    ],
    documentation: "https://developers.openai.com/apps-sdk/deploy/connect-chatgpt/",
  },
}

const managed: Record<"codex" | "opencode" | "acp", Guide> = {
  codex: {
    name: "Codex App Server",
    mode: "managed",
    transport: "Private App Server over stdio",
    requirements: ["Native Codex executable at OPENCOMMS_CODEX_APP_SERVER_BIN", "An authorised managed thread"],
    trust: "Use an absolute native executable path. Only explicitly created managed threads can be resumed.",
    guidance: [
      "Review the selected executable and host login. Start or resume only with operator consent.",
      "Check a correlated turn response. Review one-time permission requests in the owning controller.",
    ],
    documentation: "https://developers.openai.com/codex/app-server",
  },
  opencode: {
    name: "OpenCode V1 server",
    mode: "managed",
    transport: "Authenticated loopback HTTP",
    requirements: [
      "OpenCode server executable >=1.18.0 and <2",
      "A valid provider/model pin at creation or OPENCOMMS_ORCH_SERVE_MODEL",
    ],
    trust: "Use the operator-approved local executable and provider credentials. Keep the server on loopback.",
    guidance: [
      "Confirm V1 health on the selected loopback server. A healthy response does not verify provider login.",
      "Select a model for the managed agent. Verify server and worktree identity before resuming.",
      "An accepted asynchronous prompt needs a separate model response. Check the original session before retries.",
    ],
    documentation: "https://github.com/anomalyco/opencode/blob/dev/services/site/src/docs/v1/content/server.mdx",
  },
  acp: {
    name: "Configured ACP runtime",
    mode: "managed",
    transport: "Agent Client Protocol over stdio",
    requirements: [
      "Explicit OPENCOMMS_ACP_COMMAND executable and arguments",
      "A compatible, pre-authenticated ACP agent",
    ],
    trust:
      "Review the command and its arguments before launch. No client filesystem or terminal permissions are granted.",
    guidance: [
      "Only the executable can be checked offline. Inspect the agent's negotiated capabilities and authentication.",
      "Session load requires loadSession support. Confirm one-time permissions and a model reply in the owning controller.",
    ],
    documentation: "https://agentclientprotocol.com/protocol/v1/initialization",
  },
}

const profiles: Record<McpProfileHost, [string, string, string]> = {
  goose: [
    "Goose",
    "Merge the YAML fragment into the local extensions configuration.",
    "https://github.com/aaif-goose/goose/blob/main/documentation/docs/guides/config-files.md",
  ],
  cursor: [
    "Cursor",
    "Review the .cursor/mcp.json format in your installed client. Hosted agents can have separate settings.",
    "https://cursor.com/docs/mcp",
  ],
  cline: [
    "Cline",
    "Use the client's MCP settings editor. Keep automatic tool approval off.",
    "https://docs.cline.bot/mcp/mcp-overview",
  ],
  roo: [
    "Roo Code (archived)",
    "The upstream project is archived. Check your installed version before merging .roo/mcp.json.",
    "https://roocodeinc.github.io/Roo-Code/features/mcp/using-mcp-in-roo/",
  ],
  continue: [
    "Continue",
    "Review .continue/mcpServers/opencomms.json and use agent mode.",
    "https://docs.continue.dev/customize/deep-dives/mcp",
  ],
  "vscode-copilot": [
    "VS Code / Copilot",
    "Use a workspace .mcp.json where supported. Older servers-based files need a different structure.",
    "https://code.visualstudio.com/docs/agent-customization/mcp-servers",
  ],
  "windsurf-cascade": [
    "Windsurf / legacy Cascade",
    "Confirm the installed legacy client accepts this fragment. Current Devin Local configuration is separate.",
    "https://docs.devin.ai/desktop/devin-local/customizations",
  ],
}

function manualProfile(host: McpProfileHost, preparation: ProfilePreparation) {
  const [name, destination, documentation] = profiles[host]
  const row = verification(
    host,
    host,
    {
      name,
      mode: "profile",
      transport: "Manual MCP stdio profile",
      documentation,
      requirements: [
        "An installed client that accepts this profile",
        "The OpenComms MCP bundle and a distinct member pin",
      ],
      trust: "Review the generated command and project path before merging. Approve tool access in the host.",
      guidance: [
        "Prepare a project member and server with opencomms install-member --host " +
          host +
          " --id <member> --with-mcp. Then generate a fragment with opencomms mcp-profile " +
          host +
          " --id <member>.",
        destination,
        "Check an explicit inbox pull and unique reply in the intended client.",
      ],
    },
    ["export_mcp_profile"],
  )
  row.project_preparation = preparation
  const details: Record<ProfilePreparation["status"], string> = {
    absent: "Prepare a project member and local server before export.",
    incomplete:
      preparation.member === "absent"
        ? "Register a project member for this client."
        : "Stage the local server with --with-mcp or review an explicit --server.",
    ready:
      "At least one member is registered for this client. The " +
      (preparation.server === "staged" ? "profile" : "shared") +
      " server matches this build.",
    repair_required:
      "Local server " + preparation.server + ". Repeat install-member with the same --id and --with-mcp.",
    review_required:
      "Preserve project files and review the member pins, local server and ownership record before export.",
  }
  row.detail = details[preparation.status] + " Editor settings and live access remain unknown."
  if (preparation.status === "ready")
    row.guidance[0] = "Export with opencomms mcp-profile " + host + " --id <member> using the registered member."
  if (preparation.status === "review_required")
    row.guidance[0] = "Review project files with opencomms doctor before making changes."
  return row
}

function localPath(value: string | undefined): boolean {
  return !!value && !/^(?:["']?)(?:\\\\|\/\/)/.test(value)
}

function staticEnvironment(): NodeJS.ProcessEnv {
  const path = (process.env.PATH ?? process.env.Path ?? "").split(delimiter).filter(localPath).join(delimiter)
  return {
    PATH: path,
    APPDATA: localPath(process.env.APPDATA) ? process.env.APPDATA : undefined,
    OPENCOMMS_OPENCODE_BIN: process.env.OPENCOMMS_OPENCODE_BIN,
    OPENCOMMS_ACP_COMMAND: process.env.OPENCOMMS_ACP_COMMAND,
    OPENCOMMS_ORCH_SERVE_MODEL: process.env.OPENCOMMS_ORCH_SERVE_MODEL,
    [CODEX_APP_SERVER_BIN]: process.env[CODEX_APP_SERVER_BIN],
  }
}

export function integrationMetadataIssue(project: string): string | null {
  try {
    const file = projectFile(project, STATE_DIR + "/" + INTEGRATION_FILE_NAME)
    if (!existsSync(file)) return null
    const markers = readIntegrationMarkers(project)
    if (!markers)
      return "The integration marker is malformed or incompatible. Preserve it and check the matching OpenComms version before repair."
    if (Object.values(markers.integrations).some((item) => !diagnosticVersion(item.version)))
      return "The integration marker contains an invalid version. Inspect the original file before repair."
    return null
  } catch {
    return "The integration marker path is unsafe or inaccessible. Check for links and verify the selected project."
  }
}

function foundExpectedFile(project: string, files: string[]): boolean | null {
  try {
    return files.some((file) => existsSync(projectFile(project, file)))
  } catch {
    return null
  }
}

function localVerification(
  project: string,
  id: string,
  result: IntegrationDetection,
  env: NodeJS.ProcessEnv,
  projectReady: boolean,
): ConnectorVerification {
  const source = local[id]
  if (!source) throw new Error("Missing connector verification guide.")
  const { command, files, supported, ...guide } = source
  const row = verification(id, id, guide, [...supported])
  if (command) row.application = executableOnPath(command, env.PATH) ? "detected" : "not_detected"
  const { status } = result
  const presence = !result.recordOnly && (status === "broken" ? foundExpectedFile(project, files) : status !== "absent")
  const version = diagnosticVersion(result.installedVersion)
  const mismatch = !!result.installedVersion && (!version || compareVersions(version, VERSION) > 0)
  const placeholder = result.issues.includes(PLACEHOLDER_ISSUE)
  const awaitingMember = placeholder && status === "broken" && result.issues.length === 1
  const nativeId = id === "codex" ? "CODEX_THREAD_ID" : id === "claude-code" ? "CLAUDE_CODE_SESSION_ID" : null
  const current = version && compareVersions(version, VERSION) === 0
  if (
    nativeId &&
    row.mode === "linked" &&
    projectReady &&
    current &&
    presence &&
    (awaitingMember || (status === "installed" && !result.issues.length))
  )
    row.binding_guidance =
      "Registration alone can leave a member unbound. File checks cannot confirm session identity. " +
      (awaitingMember
        ? "To bind this member, add --bind-current to the install-member command. "
        : "If unbound, repeat the original install-member command with the same member ID and add --bind-current. ") +
      "Run the binding command only in the intended session’s approved shell at the project root. " +
      "If the host does not supply " +
      nativeId +
      ", stop and check the original session. Never guess an ID. Use opencomms doctor and verify a targeted reply in both sessions."
  const inconsistent = !!nativeId && status === "installed" && result.issues.length > 0
  row.stages.configuration_detected = presence
  row.stages.configuration_validated =
    status === "absent" || status === "outdated" || mismatch ? null : status === "installed" && !inconsistent
  if (result.issues.some(isMcpRegistrationIssue)) {
    // Do not suggest enabling push or trusting a server for a different project.
    row.requirements = ["Make a private backup of any custom settings."]
    row.trust = "Keep this MCP server disabled until you verify its settings."
    row.guidance = [
      MCP_REGISTRATION_ADVICE,
      ...(mismatch ? ["Use the matching OpenComms build. Do not downgrade this project."] : []),
      "To keep the connection, restore the original path if needed and run opencomms doctor there.",
      "For a separate project, start with a clean copy without the old OpenComms settings or member records.",
    ]
    row.detail = MCP_REGISTRATION_ADVICE + " Only project files were checked. The connection is unverified."
    return row
  }
  const scope =
    row.mode === "extension"
      ? "MCPB files only. Desktop installation is unknown."
      : row.mode === "scaffold"
        ? "Local scaffold files only. Deployment and authentication are unknown."
        : "Project files only. Verify host trust and exchange a targeted reply in the existing session."
  const repair = "Preserve custom files and run opencomms doctor before repairing this integration."
  const next = mismatch
    ? "Inspect the recorded version and use a matching build. Do not downgrade this project."
    : inconsistent || (placeholder && (!awaitingMember || (nativeId && !row.binding_guidance)))
      ? repair
      : status === "absent"
        ? "Run opencomms install " + id + " in the selected project."
        : placeholder
          ? "Register a distinct project member with opencomms install-member --host " + id + " --id <member>."
          : status === "broken"
            ? repair
            : status === "outdated"
              ? "Update the project integration and repeat the file checks."
              : "Local file checks passed."
  row.guidance = [next, ...row.guidance]
  row.detail = next + " " + scope
  return row
}

function managedVerification(host: keyof typeof managed, env: NodeJS.ProcessEnv): ConnectorVerification {
  const path = host === "acp" ? "acp" : host + "-managed"
  const supported = Object.entries(managedCapabilities(host))
    .filter(([, v]) => v === "supported")
    .map(([name]) => name)
  const row = verification(path, host, managed[host], supported)
  const { stages } = row
  let installed = false
  if (host === "codex") {
    const setting = env[CODEX_APP_SERVER_BIN]?.trim()
    stages.configuration_detected = !!setting
    installed = localPath(setting) && !!nativeExecutable(env)
    stages.configuration_validated = setting ? installed : null
    row.detail = !setting
      ? "No managed App Server executable is configured."
      : installed
        ? "A native executable was found. Its protocol and account are untested."
        : "Use a readable native executable at an absolute path. Shell wrappers are unsupported."
  } else if (host === "acp") {
    const command = env.OPENCOMMS_ACP_COMMAND?.trim()
    stages.configuration_detected = !!command
    if (command && localPath(command)) {
      try {
        const parsed = resolveBinaryOverride(command, "")
        installed =
          localPath(parsed.command) && !isWindowsShimPath(parsed.command) && !!runtimeExecutable(parsed.command, env)
      } catch {
        /* An invalid command must never be echoed back to the operator. */
      }
    }
    stages.configuration_validated = command ? installed : null
    row.detail = !command
      ? "No ACP command is configured."
      : installed
        ? "Executable found. Argument support and the ACP handshake are unverified."
        : "Review the ACP command. Use an accessible executable or Node with a script argument."
  } else {
    const binary = resolveOpencodeBinary(env)
    installed = localPath(binary) && !!runtimeExecutable(binary, env)
    const model = env.OPENCOMMS_ORCH_SERVE_MODEL?.trim()
    const configured = !!env.OPENCOMMS_OPENCODE_BIN?.trim() || !!model
    stages.configuration_detected = configured
    stages.configuration_validated = !configured ? null : !installed ? false : model ? !!parseModel(model) : null
    row.detail = !installed
      ? "No accessible local OpenCode server executable was found."
      : !model
        ? "Executable found. Choose a provider/model pin when creating a managed agent."
        : !parseModel(model)
          ? "Review the default provider/model pin."
          : "Executable and default pin syntax checked. The server was not contacted."
  }
  if (installed || stages.configuration_detected) row.application = installed ? "detected" : "not_detected"
  else if (host === "opencode") row.application = "not_detected"
  return row
}

type Row = Record<string, unknown>
const record = (value: unknown): value is Row => !!value && typeof value === "object" && !Array.isArray(value)

/** Only consume health supplied by the active controller for its own managed thread. */
export function managedCodexEvidence(input: Row) {
  const health = input.health
  if (
    input.host !== "codex" ||
    input.runtime !== "codex" ||
    input.mode !== "managed" ||
    (input.status !== "running" && input.status !== "idle") ||
    input.lifecycle_operation != null ||
    typeof input.member_id !== "string" ||
    !input.member_id ||
    typeof input.host_session_id !== "string" ||
    !input.host_session_id ||
    !record(health) ||
    health.runtime_reachable !== true ||
    typeof health.authentication_verified !== "boolean" ||
    typeof health.model_communication_verified !== "boolean" ||
    typeof health.account_reported !== "boolean"
  )
    return null
  const model = health.model_communication_verified === true
  const authenticated = model && health.account_reported === true && health.authentication_verified === true
  return { model, authenticated }
}

/**
 * Reject stale, duplicate, foreign or transitioning routes. Only Codex provides
 * an in-process, thread-scoped health view. Persisted heartbeats are historical
 * observations and never establish reachability or provider authentication.
 */
function observeManaged(project: string, rows: ConnectorVerification[], managedAgents: unknown) {
  if (!Array.isArray(managedAgents) || !managedAgents.length || managedAgents.length > 64) return
  const docs = inspectProjectDocuments(project)
  const state = docs?.orchestration.value
  if (
    !state ||
    state.coordination?.stopped ||
    docs?.state.value?.coordination_stopped ||
    (docs?.state.status !== "ok" && docs?.state.status !== "absent")
  )
    return
  const snapshots = managedAgents.filter(record)
  const observed = Date.now()
  for (const agent of state.agents) {
    const matches = snapshots.filter((item) => item.id === agent.id)
    const input = matches[0]
    if (
      matches.length !== 1 ||
      !input ||
      input.mode !== "managed" ||
      input.runtime !== agent.runtime ||
      input.host !== agent.host ||
      input.node_id !== agent.node_id ||
      input.worktree !== agent.worktree ||
      input.status !== agent.status ||
      !["running", "idle"].includes(agent.status) ||
      input.lifecycle_operation != null ||
      agent.lifecycle_operation ||
      !agent.member_id ||
      input.member_id !== agent.member_id ||
      !agent.host_session_id ||
      input.host_session_id !== agent.host_session_id ||
      input.restart_count !== agent.restart_count ||
      managedAgentIssue(state, agent, project)
    )
      continue
    const row = rows.find((item) => item.mode === "managed" && item.host === agent.host)
    if (!row) continue
    if (agent.host !== "codex") {
      const time = agent.last_heartbeat
      if (
        time !== null &&
        input.last_heartbeat === time &&
        time <= observed &&
        observed - time < 30_000 &&
        time > (row.observed_at ?? 0)
      ) {
        row.observed_at = time
        row.detail =
          "Recent managed heartbeat recorded. Current reachability, authentication and model response are unverified."
      }
      continue
    }
    const evidence = managedCodexEvidence(input)
    if (!evidence) continue
    const { model, authenticated } = evidence
    // Keep one coherent observation. Never combine evidence from different agents.
    if (row.stages.authentication_verified || (row.stages.model_communication_verified && !authenticated)) continue
    row.stages.runtime_reachable = true
    row.stages.authentication_verified = authenticated ? true : null
    row.stages.model_communication_verified = model ? true : null
    row.stages.capabilities_verified = model ? true : null
    row.verified_capabilities = model ? ["push"] : []
    row.observed_at = observed
    row.detail = model
      ? "A resident managed thread completed a correlated model turn. Only prompt delivery is verified."
      : "A resident managed thread is reachable. No completed model response is verified."
  }
}

/** The UI and CLI share one registration scan. Never return raw state or health payloads. */
export async function inspectConnectorHosts(
  projectDir: string,
  managedAgents?: unknown,
  manager = createDefaultManager(),
) {
  const project = resolve(projectDir)
  const detections = await manager.detectAll({ projectDir: project, currentVersion: VERSION })
  const env = staticEnvironment()
  const marker = integrationMetadataIssue(project)
  const hosts = manager.list().map((adapter) => {
    const detection = detections[adapter.id]!
    const verification = localVerification(project, adapter.id, detection, env, adapter.scope === "project" && !marker)
    // Check the package only when a comparison with an existing installation
    // failed. Fresh projects and registrations waiting only for a member stay lazy.
    const packageIssue =
      !marker &&
      detection.status === "broken" &&
      verification.stages.configuration_detected === true &&
      verification.stages.configuration_validated === false &&
      !(detection.issues.length === 1 && detection.issues[0] === PLACEHOLDER_ISSUE)
        ? adapterPackageIssue(adapter.id)
        : null
    if (packageIssue) {
      verification.guidance = [packageIssue, "Run opencomms doctor again before changing the project."]
      verification.detail = packageIssue
    }
    if (marker) {
      verification.stages.configuration_validated = null
      verification.guidance = [marker, ...verification.guidance.slice(1)]
      verification.detail = marker
    }
    return {
      id: adapter.id,
      name: adapter.name,
      scope: adapter.scope,
      uninstall: !!adapter.uninstall,
      detection,
      packageIssue,
      verification,
    }
  })
  const runtime = (["codex", "opencode", "acp"] as const).map((host) => managedVerification(host, env))
  observeManaged(project, runtime, managedAgents)
  return { hosts, marker, runtime }
}

/** Presentation only. Doctor already read these project files in its local
 * checks. Never use a displayed observation to authorize a subsequent action. */
export function connectorRows(
  { hosts, runtime }: Awaited<ReturnType<typeof inspectConnectorHosts>>,
  { profiles }: ReturnType<typeof inspectProfilePreparation>,
) {
  return [
    ...hosts.map((h) => h.verification),
    ...runtime,
    ...Array.from(profiles, ([host, prep]) => manualProfile(host, prep)),
  ]
}

export async function inspectIntegrations(
  projectDir: string,
  managedAgents?: unknown,
  manager = createDefaultManager(),
) {
  const project = resolve(projectDir)
  const hosts = await inspectConnectorHosts(project, managedAgents, manager)
  return {
    hosts: hosts.hosts,
    marker: hosts.marker,
    connectors: connectorRows(hosts, inspectProfilePreparation(project)),
  }
}

export async function projectVerification(
  projectDir: string,
  managedAgents?: unknown,
): Promise<ConnectorVerification[]> {
  return (await inspectIntegrations(projectDir, managedAgents)).connectors
}
