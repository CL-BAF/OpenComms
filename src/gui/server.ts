/** Loopback API with Host and same-origin write guards. Provider secrets stay in memory. */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { workspaceChanges } from "../orchestrator/changes.js"
import { watchFile, unwatchFile, existsSync, type Stats, type StatWatcher } from "node:fs"
import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { join, resolve } from "node:path"
import {
  normalizeChannelName,
  effectiveEndpointCapabilities,
  sendMessageAsOperator,
  joinChannel,
} from "../core/engine.js"
import { ArchiveStore, buildArchiveContext } from "../core/archive.js"
import { StateStore, emptyState } from "../core/store.js"
import type { State, MessageEnvelope, DeliveryStatus } from "../core/types.js"
import { GUI_HTML } from "./ui.js"
import { joinCommandFor } from "../cli/join-command.js"
import {
  initialWorkspaceProject,
  normalizeProjectPath,
  isExistingDirectory,
  isInsideInstallDirectory,
  rememberWorkspaceProject,
  workspaceConfigDir,
  workspaceSummary,
} from "./workspace.js"
import { integrationsOverview, integrationsListSync, integrationAction, projectBootstrap } from "./integrations.js"
import { VERSION } from "../version.js"
import { OrchestratorStore } from "../orchestrator/state.js"
import { createOrchestratorFeed } from "../orchestrator/events.js"
import { OrchestratorApi, permissionCapability } from "../orchestrator/api.js"
import { ensureServe } from "../orchestrator/runtimes/opencode.js"
import {
  ACTION_ROUTES,
  resolveAction,
  knownFailureState,
  redactDiagnostic,
  type ActionCapability,
} from "./contracts.js"
import { createManagedDelivery } from "../orchestrator/managed-delivery.js"
import { hasSchedulingWork, isSchedulingHold } from "../orchestrator/scheduling.js"
import type { ApiResult } from "../orchestrator/api.js"
import { dispatchBridgeCommand, type BridgeCoreDeps } from "../orchestrator/bridge.js"
import { channelOperations, rosterRevision, selectOperatorSession, setCoordination } from "../orchestrator/channels.js"
import { diagnosticExport, logDiagnostic } from "../core/diagnostics.js"
import { consoleProof, newConsoleKey, validateClient, requestObject } from "./access.js"
import { managedAgentIssue, managedRevision } from "../orchestrator/runtime.js"

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"])

function browseForDirectory(): Promise<string | null> {
  if (process.platform !== "win32") return Promise.resolve(null)
  const root = process.env.SystemRoot
  if (!root || !/^[A-Za-z]:[\\/]/.test(root)) return Promise.resolve(null)
  const system = join(root, "System32")
  const script =
    "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Application]::EnableVisualStyles(); $d=New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description='Choose an OpenComms project folder'; if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Write($d.SelectedPath) }"
  return new Promise((resolveBrowse) => {
    execFile(
      join(system, "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-STA", "-Command", script],
      { cwd: system, windowsHide: true, timeout: 120_000 },
      (error, stdout) => resolveBrowse(error ? null : stdout.trim() || null),
    )
  })
}

/** Member runtime state as far as OpenComms can honestly observe it. */
export function memberState(member: { stale: boolean }, queueLength: number): "Queued" | "Unknown" | "Offline" {
  if (member.stale) return "Offline"
  return queueLength > 0 ? "Queued" : "Unknown"
}

/** Roster views only need routing metadata. Never duplicate conversation bodies
 * or host arguments into the overview. */
function latestHandover(message?: MessageEnvelope) {
  if (!message) return null
  return {
    message_id: message.message_id,
    sender_role: message.sender_role,
    recipient_role: message.recipient_role,
    provenance: message.operator_origin ? "operator" : message.message_type === "system" ? "notice" : "untrusted_peer",
    delivery_status: message.delivery_status,
    correlation_id: message.correlation_id,
  }
}

function operatorStatus(command: string, result: ApiResult): number {
  if (result.ok) return 200
  if ((command === "tasks_list" || command === "task_get") && result.code === "response_unavailable") return 413
  // Board clients map the existing 400 response to CLI exit 2. Keep that
  // contract separate from stale individual detail and approval decisions.
  if (result.code === "snapshot_changed" && ["task_get", "scheduler_configure", "agent_recover"].includes(command))
    return 409
  if (result.code === "invalid_input") return 400
  if (result.message.startsWith("Owner approval")) return 403
  return command === "task_get" ? 404 : 400
}

export interface GuiDeps {
  /** The native shell and terminal use direct named calls without a loopback listener. */
  listen?: boolean
  projectDir?: string
  /** Sidecar bootstrap storage; never exposed as the selected project. */
  bridgeStorageDir?: string
  port: number
  hostname: string
}

export interface GuiServerHandle {
  server: Server
  /** Private loopback bearer capability. Never include in a URL query or logs. */
  token: string
  /** One-use launch ticket. The browser exchanges this fragment for a key. */
  issueTicket(): string
  port: number
  close(): Promise<void>
  /** Current project dependencies shared by HTTP and the stdio bridge. */
  bridgeDeps: () => BridgeCoreDeps | null
}

export function startGuiServer(deps: GuiDeps): Promise<GuiServerHandle> {
  if (!LOOPBACK_HOSTS.has(deps.hostname)) {
    return Promise.reject(
      new Error(`OpenComms GUI binds loopback only (requested "${deps.hostname}"). No network exposure, ever.`),
    )
  }
  let projectDir = initialWorkspaceProject(deps.projectDir)
  const storageProjectDir = projectDir ?? (deps.bridgeStorageDir ? resolve(deps.bridgeStorageDir) : null)
  let store = storageProjectDir ? new StateStore(storageProjectDir) : null
  let archives = storageProjectDir ? new ArchiveStore(storageProjectDir) : null
  let orchestratorStore: OrchestratorStore | null = null
  if (storageProjectDir && store) {
    orchestratorStore = new OrchestratorStore(storageProjectDir, store)
  }
  // Credentials must not be persisted, returned or logged.
  const servePassword = (): string => {
    const env = process.env["OPENCOMMS_ORCH_SERVE_PASSWORD"]
    return env?.trim() ? env : ""
  }
  const serveModel = (): string | undefined => {
    const env = process.env["OPENCOMMS_ORCH_SERVE_MODEL"]
    return env?.trim() ? env.trim() : undefined
  }
  let servePort = 0
  // One lazily started serve child per project; authentication stays in memory.
  let serveChild: import("node:child_process").ChildProcess | null = null
  let serveAuthHeader: string | null = null
  const instanceId = randomUUID()
  let activeMutations = 0
  let deliveryController: ReturnType<typeof createManagedDelivery> | null = null
  const isStopped = () =>
    Boolean(orchestratorStore?.inspect()?.coordination?.stopped || store?.load().coordination_stopped)
  let epoch = randomUUID()
  let switched = false
  const token = deps.listen === false ? "" : newConsoleKey()
  let launchTicket: { value: string; until: number } | undefined
  let serveStartup: Promise<{ ok: boolean; message: string }> | null = null
  let closing = false
  const resolvedServePassword = (): string =>
    serveAuthHeader?.startsWith("Basic ")
      ? Buffer.from(serveAuthHeader.slice(6), "base64").toString("utf8").split(":").slice(1).join(":")
      : servePassword()
  const displaySecrets = (...ownerTokens: string[]) => [
    token,
    servePassword(),
    serveAuthHeader ?? "",
    ...ownerTokens,
    resolvedServePassword(),
  ]
  const ensureServeRunning = async (): Promise<{ ok: boolean; message: string }> => {
    if (!projectDir) return { ok: false, message: "Select a project before spawning agents." }
    if (serveStartup) return serveStartup
    const startupProject = projectDir
    const startupStore = orchestratorStore
    serveStartup = (async () => {
      const result = await ensureServe({
        projectDir: startupProject,
        preferredPort: servePort || 4923,
        existing: serveChild,
        existingPort: servePort || undefined,
      })
      if (!result.ok) return { ok: false, message: result.detail }
      if (closing || projectDir !== startupProject || isStopped()) {
        result.child?.kill("SIGTERM")
        return { ok: false, message: "The coordinator closed during startup." }
      }
      serveChild = result.child
      servePort = result.port
      if (result.authHeader) serveAuthHeader = result.authHeader
      if (startupStore) {
        const activeStore = startupStore
        await activeStore
          .withLock(() => {
            const oState = activeStore.load()
            const local = oState.nodes.find((n) => n.id === oState.local_node_id)
            if (local) {
              oState.serve = { port: result.port, password_redacted: true }
              if (!("serve_started_at" in (local as unknown as Record<string, unknown>))) {
                ;(local as unknown as Record<string, unknown>)["serve_started_at"] = Date.now()
              }
            }
            activeStore.save(oState)
            return 0
          })
          .catch(() => {})
      }
      return { ok: true, message: result.detail }
    })()
    try {
      return await serveStartup
    } finally {
      serveStartup = null
    }
  }
  const load = (): State => store?.load() ?? emptyState()

  // Capture immutable project dependencies. Never let an old completion use
  // the new workspace's stores, feed or runtime after a project switch.
  function projectApi(local: StateStore, orch: OrchestratorStore): OrchestratorApi {
    const feed = createOrchestratorFeed(
      (fn) =>
        orch.withLock(() => {
          const state = orch.load()
          const seq = fn(state)
          orch.save(state)
          if (store === local) onStatChange()
          return seq
        }),
      () => {
        logDiagnostic(local.projectDir, { component: "storage", level: "error", code: "storage_failed" })
      },
    )
    return new OrchestratorApi({
      projectDir: local.projectDir,
      schedulerController: {
        active: () => !closing && store === local && orchestratorStore === orch,
        availability: (agent, engine) => {
          if (agent.runtime === "opencode" && !ownedServe()) return "unavailable"
          return deliveryController?.availability(agent, engine as State) ?? "unknown"
        },
      },
      displayTaskText: (ownerToken) => {
        // Use precisely the same masks when restoring protected fields as
        // when showing them, including a previous value after rotation.
        const secrets = displaySecrets(ownerToken, ...orch.ownerTokensForRedaction())
        return (value) => redactDiagnostic(value, secrets)
      },
      servePassword: resolvedServePassword,
      serveModel,
      servePort: () => servePort,
      ensureOpenCode: async () =>
        store !== local || closing || isStopped()
          ? { ok: false, message: "Confirm the active project and resume coordination before starting OpenCode." }
          : ensureServeRunning(),
      withLock: (fn) => local.withLock(fn),
      loadOrchestrator: () => orch.load(),
      saveOrchestrator: (s) => orch.save(s),
      feed,
      projectId: () => null,
      loadChannelEngineState: () => local.load(),
      channelRecoveryRequired: () => local.requiresRecovery(),
      engineSend: (s, input) =>
        sendMessageAsOperator(s as State, {
          channel: input.channel,
          content: input.content,
          type: input.message_type,
          to: input.to,
        }),
      saveChannelEngineState: (s) => local.save(s as State),
    })
  }
  let orchestratorApi = orchestratorStore && store ? projectApi(store, orchestratorStore) : null

  const recordError = (_reason: string): void => {
    if (projectDir) logDiagnostic(projectDir, { component: "gui", level: "error", code: "request_failed" })
  }

  const sseClients = new Set<ServerResponse>()

  const broadcast = (event: string, data: unknown): void => {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
    for (const res of sseClients) {
      try {
        if (!res.write(payload)) res.destroy()
      } catch {
        sseClients.delete(res)
      }
    }
  }
  let statWatcher: StatWatcher | null = null
  let statWatcherFile: string | null = null
  let refreshTimer: NodeJS.Timeout | null = null
  const onStatChange = (): void => {
    if (refreshTimer) return
    refreshTimer = setTimeout(() => {
      refreshTimer = null
      broadcast("refresh", { at: Date.now() })
    }, 200)
    refreshTimer.unref?.()
  }
  const changed = (curr: Stats, prev: Stats) => {
    if (curr.mtimeMs !== prev.mtimeMs || curr.size !== prev.size || curr.ino !== prev.ino) onStatChange()
  }
  let orchestrationFile: string | undefined
  const ensureStatWatcher = (): void => {
    if (statWatcher || !store) return
    statWatcherFile = store.file
    statWatcher = watchFile(store.file, { interval: 750, persistent: false }, changed)
    if (orchestratorStore) {
      orchestrationFile = orchestratorStore.file
      watchFile(orchestrationFile, { interval: 750, persistent: false }, changed)
    }
  }
  ensureStatWatcher()
  // Other processes can change archives without touching state.json.
  let statWatcherArchives: StatWatcher | null = null
  let statWatcherArchivesDir: string | null = null
  const ensureArchivesWatcher = (): void => {
    if (statWatcherArchives || !archives) return
    statWatcherArchivesDir = archives.dir
    statWatcherArchives = watchFile(archives.dir, { interval: 750, persistent: false }, changed)
  }
  ensureArchivesWatcher()

  const stopWatchers = (): void => {
    if (statWatcherFile) {
      try {
        unwatchFile(statWatcherFile, changed)
        if (orchestrationFile) unwatchFile(orchestrationFile, changed)
        orchestrationFile = undefined
      } catch {
        /* already gone */
      }
    }
    if (statWatcherArchivesDir) {
      try {
        unwatchFile(statWatcherArchivesDir, changed)
      } catch {
        /* already gone */
      }
    }
    statWatcher = null
    statWatcherFile = null
    statWatcherArchives = null
    statWatcherArchivesDir = null
  }

  const selectProject = (candidate: string): string => {
    if (!isExistingDirectory(candidate)) throw new Error("Project directory does not exist or is not a directory.")
    const normalized = normalizeProjectPath(candidate)
    if (!normalized) throw new Error("Choose a valid project directory.")
    if (activeMutations > 1 || scheduling || deliveryController?.busy || serveStartup)
      throw new Error("A project operation is still pending. Wait for its outcome before switching projects.")
    if (serveChild && !serveChild.killed && serveChild.exitCode === null && normalized !== projectDir)
      throw new Error(
        "Managed agents are attached to this project's coordinator. Stop the coordinator before switching projects, then select the other project. Linked sessions are unaffected.",
      )
    if (
      normalized !== projectDir &&
      orchestratorStore
        ?.inspect()
        ?.agents.some(
          (a) =>
            ["acp", "codex"].includes(a.runtime) &&
            (a.lifecycle_operation || ["running", "idle", "starting"].includes(a.status)),
        )
    )
      throw new Error(
        "Stop managed ACP and Codex agents before switching projects. Inspect interrupted operations in Agents before retrying.",
      )
    if (isInsideInstallDirectory(normalized))
      throw new Error("Choose a coding project outside the OpenComms installation folder.")
    if (normalized === projectDir) return normalized
    const nextStore = new StateStore(normalized)
    const nextOrchestration = new OrchestratorStore(normalized, nextStore)
    // Verify the next project's paths before releasing the active project.
    nextStore.load()
    nextOrchestration.inspect()
    rememberWorkspaceProject(normalized)
    deliveryController?.close()
    deliveryController = null
    const previous = orchestratorApi
    stopWatchers()
    projectDir = normalized
    epoch = randomUUID()
    switched = true
    store = nextStore
    archives = new ArchiveStore(normalized)
    orchestratorStore = nextOrchestration
    servePort = 0
    serveChild = null
    serveAuthHeader = null
    orchestratorApi = projectApi(nextStore, nextOrchestration)
    void previous?.shutdownRuntimes().catch(() => recordError("Runtime shutdown failed."))
    ensureStatWatcher()
    ensureArchivesWatcher()
    onStatChange()
    return normalized
  }

  const json = (res: ServerResponse, code: number, payload: unknown): void => {
    const secrets = displaySecrets(...(orchestratorStore?.ownerTokensForRedaction() ?? []))
    let envelope = payload as Record<string, unknown>
    if (envelope && envelope["ok"] === false) {
      const message = String(envelope["message"] ?? "Request failed")
      const state =
        knownFailureState(envelope["code"]) ??
        (code === 403
          ? "permission_denied"
          : code === 401
            ? "authentication_required"
            : code === 404 && (message.startsWith("No GUI route") || message.startsWith("No orchestrator route"))
              ? "unsupported"
              : code === 409 && !projectDir
                ? "not_configured"
                : code === 503
                  ? "temporarily_unavailable"
                  : "execution_failed")
      envelope = {
        ...envelope,
        message,
        error: {
          state,
          recovery:
            code >= 500
              ? "Inspect Diagnostics using the request ID before retrying mutations."
              : "Correct the request or check the host configuration.",
        },
      }
    }
    envelope = { ...envelope, request_id: res.getHeader("X-OpenComms-Request-Id") ?? randomUUID() }
    res.setHeader("X-OpenComms-Project", epoch)
    res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" })
    res.end(
      JSON.stringify(envelope, (_key, value: unknown) =>
        typeof value === "string" ? redactDiagnostic(value, secrets) : value,
      ),
    )
  }

  /** Host validation blocks DNS rebinding; browser writes require same-origin signals to prevent CSRF. */
  const MUTATING = new Set(["POST", "PUT", "DELETE", "PATCH"])
  const sessionsPayload = () => {
    const state = load()
    if (state.recovery_required)
      return { ok: false, message: "Restore a verified project backup before inspecting channels or delivery counts." }
    const currentArchives = archives
    const projectDelivery: Partial<Record<DeliveryStatus, number>> = {}
    const recent = new Map<string, MessageEnvelope>(),
      delivery = new Map<string, Partial<Record<DeliveryStatus, number>>>(),
      queued = new Map<string, Map<string, number>>()
    for (const m of Object.values(state.messages)) {
      if ((recent.get(m.channel_id)?.timestamp ?? -1) <= m.timestamp) recent.set(m.channel_id, m)
      projectDelivery[m.delivery_status] = (projectDelivery[m.delivery_status] ?? 0) + 1
      const counts = delivery.get(m.channel_id) ?? {}
      counts[m.delivery_status] = (counts[m.delivery_status] ?? 0) + 1
      delivery.set(m.channel_id, counts)
    }
    for (const [id, q] of Object.entries(state.queues)) {
      const counts = new Map<string, number>()
      for (const key of q) {
        const channel = state.messages[key]?.channel_id
        if (channel) counts.set(channel, (counts.get(channel) ?? 0) + 1)
      }
      queued.set(id, counts)
    }
    const live = Object.values(state.channels)
      .filter((c) => c.lifecycle === "active")
      .map((c) => ({
        id: c.id,
        channel_id: c.id,
        roster_revision: rosterRevision(c),
        name: c.name,
        worktree: c.worktree,
        rate_limit: c.rate_limit,
        max_hops: c.max_hops,
        budgets: c.budgets,
        delivered_total: c.delivered_total,
        lifecycle: c.lifecycle,
        parent_channel_id: c.parent_channel_id,
        description: c.description ?? "No description yet",
        max_members: c.max_members,
        paused: c.paused,
        agents: c.members.map((m) => ({
          session_id: m.session_id,
          role: m.role,
          joined_at: m.joined_at,
          stale_at: m.stale_at,
          host: m.host,
          delivery_mode: m.delivery_mode,
          surface: m.surface,
          stale: m.stale,
          host_session_id: m.host_session_id,
          operating_mode: m.surface === "api" ? "managed" : "linked",
          endpoint_capabilities: effectiveEndpointCapabilities(m),
          queued_messages: queued.get(m.session_id)?.get(c.id) ?? 0,
          state: memberState(m, queued.get(m.session_id)?.get(c.id) ?? 0),
        })),
        last_activity: recent.get(c.id)?.timestamp ?? null,
        delivery: delivery.get(c.id) ?? {},
        latest: latestHandover(recent.get(c.id)),
      }))
    return {
      ok: true,
      message: "ok",
      data: {
        project: projectDir,
        live,
        project_delivery: projectDelivery,
        archived: currentArchives?.list() ?? [],
      },
    }
  }

  const findLive = (name: string) => {
    const key = normalizeChannelName(name)
    const state = load()
    return Object.hasOwn(state.channels, key) ? state.channels[key] : null
  }

  const capabilityPayload = (): ApiResult => {
    const actions: Record<string, ActionCapability> = {}
    const coordinationStopped = isStopped()
    for (const route of ACTION_ROUTES) {
      actions[route.command] =
        projectDir || ["workspace_state", "workspace_select", "diagnostics", "capabilities"].includes(route.command)
          ? { state: "supported" }
          : { state: "not_configured", reason: "No project selected.", recovery: "Choose an existing coding project." }
    }
    if (coordinationStopped) {
      for (const command of [
        "agent_create",
        "agent_restart",
        "agent_link",
        "message_send",
        "task_assign",
        "task_reassign",
        "task_schedule",
      ])
        actions[command] = {
          state: "temporarily_unavailable",
          reason: "Coordination delivery is stopped.",
          recovery: "Resume coordination explicitly.",
        }
    }
    if (projectDir)
      for (const command of ["node_approve", "node_revoke", "audit_log"])
        actions[command] = {
          state: "authentication_required",
          reason: "An owner confirmation token is required for this action.",
          recovery:
            "The local owner can read trust.owner_confirm_token in the selected project's .opencomms/orchestrator.json and enter it in this form.",
        }
    const orchestration = orchestratorStore?.inspect()
    const agents = orchestration?.agents ?? []
    const agentCapabilities = Object.fromEntries(
      agents.map((agent) => [
        agent.id,
        {
          operating_mode: "managed",
          identity: agent.host_session_id ? "reported" : "unknown",
          model: agent.model ?? "unknown",
          usage: "unknown",
          permissions: permissionCapability(agent, orchestration!.local_node_id).state,
          permissions_detail: permissionCapability(agent, orchestration!.local_node_id).reason ?? null,
          status: agent.status,
          detail: agent.status_detail ?? null,
          worktree: agent.worktree,
          isolation: agent.worktree === projectDir ? "shared_source_tree" : "recorded_separate_worktree",
        },
      ]),
    )
    if (
      projectDir &&
      !coordinationStopped &&
      !agents.some(
        (agent) =>
          agent.node_id === orchestration?.local_node_id &&
          ["idle", "running"].includes(agent.status) &&
          agent.channel_ids.length,
      )
    )
      actions["task_assign"] = {
        state: "not_configured",
        reason: "No running or idle worker is linked to a session.",
        recovery: "Create or resume a managed worker and link its existing host identity to a matching session.",
      }
    return {
      ok: true,
      message: "ok",
      data: {
        version: VERSION,
        contract_version: 1,
        instance_id: instanceId,
        project_epoch: epoch,
        actions,
        agents: agentCapabilities,
        managed_runtimes: [
          "opencode",
          ...(process.env["OPENCOMMS_ACP_COMMAND"] ? ["acp"] : []),
          ...(process.env.OPENCOMMS_CODEX_APP_SERVER_BIN ? ["codex"] : []),
        ],
        visibility: "Host model usage and cost remain unknown unless reported by the host.",
        coordination_stopped: coordinationStopped,
        folder_browse: process.platform === "win32" ? "supported" : "unsupported",
        updates: { state: "unsupported", recovery: "Run opencomms update from the CLI after reviewing its target." },
        isolated_worktrees: {
          state: projectDir && existsSync(join(projectDir, ".git")) ? "supported" : "not_configured",
          recovery:
            "Opt in during managed creation in a Git repository root. The new worktree requires a matching channel; ownership in shared workspaces remains advisory.",
        },
        remote_runtime_control: {
          state: "unsupported",
          recovery:
            "Use the authenticated node daemon and CLI; this coordinator does not dispatch remote managed sessions.",
        },
      },
    }
  }

  const sessionDetailPayload = (name: string, channelId?: string): ApiResult => {
    const state = load()
    const { live, saved: archive } = selectOperatorSession(state, archives, name, channelId)
    if (live && live.lifecycle !== "active")
      return {
        ok: false,
        message:
          "This retained channel is inactive. Review the saved archive by ID or inspect the local session record.",
      }
    if (live && channelId && live.id !== channelId)
      return { ok: false, message: "Channel identity changed. Review the current roster before continuing." }
    // Identity-scoped calls use the compact roster. The full record (including
    // role instructions) remains available via the unscoped local read.
    const present = <T extends { role_prompt: string }>(member: T) => {
      if (!channelId) return member
      const { role_prompt = "", ...fields } = member
      return {
        ...fields,
        role_prompt_preview: role_prompt
          .slice(0, 4096)
          .replace(/[\uD800-\uDBFF]$/, "")
          .replace(/[\uD800-\uDFFF]/gu, "\uFFFD"),
        role_prompt_truncated: role_prompt.length > 4096,
      }
    }
    const parent = live?.parent_channel_id ? archives?.get(live.parent_channel_id) : null
    if (live)
      return {
        ok: true,
        message: "ok",
        data: {
          ...(channelId
            ? {
                id: live.id,
                channel_id: live.id,
                name: live.name,
                lifecycle: live.lifecycle,
                worktree: live.worktree,
                description: live.description,
                parent_channel_id: live.parent_channel_id,
                created_at: live.created_at,
                max_members: live.max_members,
                paused: live.paused,
                paused_at: live.paused_at,
                max_hops: live.max_hops,
                rate_limit: live.rate_limit,
                budgets: live.budgets,
                delivered_total: live.delivered_total,
              }
            : live),
          roster_revision: rosterRevision(live),
          compact_context: parent ? buildArchiveContext(parent, live.name) : undefined,
          agents: live.members.map((member) => ({
            ...present(member),
            operating_mode: member.surface === "api" ? "managed" : "linked",
            endpoint_capabilities: effectiveEndpointCapabilities(member),
            queued_messages: (state.queues[member.session_id] ?? []).filter(
              (id) => state.messages[id]?.channel_id === live.id,
            ).length,
            state: memberState(
              member,
              (state.queues[member.session_id] ?? []).filter((id) => state.messages[id]?.channel_id === live.id).length,
            ),
          })),
        },
      }
    if (archive && (!channelId || archive.channel_id === channelId)) {
      // Scoped callers page history separately, keeping the roster within the native frame limit.
      const { messages, members, ...summary } = archive
      return {
        ok: true,
        message: "ok",
        data: {
          ...summary,
          ...(!channelId ? { messages, members } : {}),
          lifecycle: "saved",
          compact_context: buildArchiveContext(archive, archive.name),
          agents: archive.members.map((member) => ({
            ...present(member),
            endpoint_capabilities: effectiveEndpointCapabilities(member),
            state: "Offline",
          })),
        },
      }
    }
    return { ok: false, message: `No live or archived session matches "${name}".` }
  }

  const joinPayload = (name: string, host: string): ApiResult => {
    if (!findLive(name)) return { ok: false, message: "Choose an active session before retrieving its join command." }
    const result = joinCommandFor(name, host)
    return "error" in result ? { ok: false, message: result.error } : { ok: true, message: "ok", data: result }
  }

  const linkManagedAgent = async (body: Record<string, unknown>): Promise<ApiResult> => {
    if (!projectDir || !store || !orchestratorStore) return { ok: false, message: "Select a project first." }
    const activeStore = store,
      activeOrchestrator = orchestratorStore
    return activeStore.withLock(() => {
      const state = activeStore.load(),
        managed = activeOrchestrator.load()
      const agent = managed.agents.find((a) => a.id === body["agent_id"])
      if (!agent?.host_session_id) return { ok: false, message: "Choose a managed agent with a verified host session." }
      if (body.expected_agent !== undefined && body.expected_agent !== managedRevision(agent))
        return { ok: false, message: "Managed session changed. Review the agent before linking." }
      const issue = managedAgentIssue(managed, agent, activeStore.projectDir)
      if (issue) return { ok: false, message: issue, code: "unsupported" }
      if (agent.node_id !== managed.local_node_id)
        return { ok: false, message: "Remote managed linking is unsupported on this coordinator." }
      const channelName = String(body["channel"] ?? "")
      const normalized = normalizeChannelName(channelName)
      const channel = Object.hasOwn(state.channels, normalized) ? state.channels[normalized] : undefined
      if (!channel) return { ok: false, message: "Create the OpenComms session before linking this managed agent." }
      if (body.channel_id !== undefined && body.channel_id !== channel.id)
        return { ok: false, message: "Channel identity changed. Refresh before linking." }
      if (body.expected_roster !== undefined && body.expected_roster !== rosterRevision(channel))
        return { ok: false, message: "The roster changed. Review the channel members before linking." }
      if (agent.worktree !== channel.worktree)
        return {
          ok: false,
          message:
            "The agent and session must use the same worktree. Create a session scoped to this managed worktree before linking.",
        }
      if (
        state.coordination_stopped ||
        managed.coordination?.stopped ||
        agent.lifecycle_operation ||
        !["idle", "running"].includes(agent.status)
      )
        return {
          ok: false,
          message: "Resume coordination and verify that the managed agent is running before linking.",
        }
      // Preserve exact links made before member IDs were separated from native IDs.
      const legacy =
        !agent.member_id &&
        Object.values(state.channels).some(
          (ch) =>
            agent.channel_ids.includes(ch.name) &&
            ch.worktree === agent.worktree &&
            ch.members.some(
              (m) =>
                m.session_id === agent.host_session_id &&
                m.host_session_id === agent.host_session_id &&
                m.host === agent.host &&
                m.surface === "api" &&
                m.delivery_mode === "pull",
            ),
        )
      const endpoint = agent.member_id ?? (legacy ? agent.host_session_id : `managed_${agent.id}`)
      const existing = channel.members.find((m) => m.session_id === endpoint)
      if (
        existing &&
        (existing.stale ||
          existing.host !== agent.host ||
          existing.surface !== "api" ||
          existing.delivery_mode !== "pull" ||
          existing.host_session_id !== agent.host_session_id)
      )
        return { ok: false, message: "Member identity conflict. Verify the existing link before proceeding." }
      if (!existing) {
        const result = joinChannel(state, {
          channel: channelName,
          role: agent.role,
          role_prompt: agent.role_prompt,
          session_id: endpoint,
          project_id: channel.project_id,
          worktree: agent.worktree,
          host: agent.host,
          surface: "api",
          delivery_mode: "pull",
          host_session_id: agent.host_session_id,
          stale_policy: { mode: "none", window_ms: null },
        })
        if (!result.ok) return result
        const member = channel.members.find((m) => m.session_id === endpoint)!
        member.endpoint_capabilities = {
          push: true,
          pull: false,
          resume: agent.runtime !== "acp",
          queue_while_busy: false,
          interrupt: true,
        }
      }
      if (!legacy) agent.member_id = endpoint
      if (!agent.channel_ids.includes(channel.name)) agent.channel_ids.push(channel.name)
      activeStore.save(state)
      activeOrchestrator.save(managed)
      broadcast("refresh", { reason: "managed_agent_linked" })
      return {
        ok: true,
        message: `Managed agent ${agent.name} linked to ${channel.name}. Its host identity is unchanged.`,
      }
    })
  }

  const createManagedAgent = async (body: Record<string, unknown>): Promise<ApiResult> => {
    if (!projectDir || !orchestratorApi || isStopped())
      return { ok: false, message: "Select a project and resume coordination before creating managed agents." }
    return orchestratorApi.createAgent(body)
  }
  const emergencyStop = async (body: Record<string, unknown>): Promise<ApiResult> => {
    if (!store || !orchestratorStore || !orchestratorApi)
      return { ok: false, message: "Select a project before changing coordination." }
    if (
      (body.resume !== undefined && typeof body.resume !== "boolean") ||
      (body.interrupt_managed !== undefined && typeof body.interrupt_managed !== "boolean") ||
      (body.resume && body.interrupt_managed)
    )
      return { ok: false, message: "Choose resume or stop with optional managed interruption." }
    const api = orchestratorApi
    const managed = orchestratorStore
    const resume = body.resume === true
    // Invalidate pre-stop observations, but retain journal-only retries and
    // late receipts. A pause must never forget an in-flight handover.
    if (!resume) deliveryController?.setPaused(true)
    const result = await setCoordination(store, managed, resume)
    if (resume && result.ok) deliveryController?.setPaused(false)
    broadcast("refresh", { reason: resume ? "coordination_resumed" : "coordination_stopped" })
    if (!result.ok || resume) return result
    const outcomes: Array<{ agent_id: string; ok: boolean; message: string }> = []
    if (body.interrupt_managed === true) {
      const state = managed.load()
      for (const a of state.agents) {
        if (a.node_id !== state.local_node_id || !a.host_session_id || a.status === "stopped") continue
        const outcome = await api
          .stopAgent({ agent_id: a.id, force: true })
          .catch(() => ({ ok: false, message: "Interruption failed. Inspect the managed host." }))
        outcomes.push({ agent_id: a.id, ok: outcome.ok, message: outcome.message })
      }
    }
    return {
      ok: outcomes.every((o) => o.ok),
      message:
        "Delivery stopped. Linked sessions stay open." +
        (outcomes.some((o) => !o.ok) ? " Review managed interruption failures." : ""),
      data: { outcomes },
    }
  }

  let scheduling: Promise<void> | null = null
  const ownedServe = () => servePort > 0 && !!serveChild && !serveChild.killed && serveChild.exitCode === null
  const pollManaged = async () => {
    if (!projectDir || !store || !orchestratorStore || !orchestratorApi || closing) return
    const active = orchestratorStore
    const api = orchestratorApi
    const snapshot = active.inspect()
    if (!snapshot || snapshot.coordination?.stopped || snapshot.recovery_required) return deliveryController?.flush()
    const poll = snapshot.agents.some(
      (a) =>
        a.host_session_id &&
        !a.lifecycle_operation &&
        ["idle", "stale", "running"].includes(a.status) &&
        (a.runtime !== "opencode" || ownedServe()),
    )
    if (!poll) return deliveryController?.flush()
    const engine = store.load()
    if (engine.coordination_stopped || engine.recovery_required) return deliveryController?.flush()
    // Coalesce idle replies in this turn, without waiting for a slow sibling
    // or assigning from saved heartbeats before the first observation.
    const scheduleIdle = () => {
      if (scheduling || closing || active !== orchestratorStore) return
      scheduling = new Promise<void>((resolve) => setImmediate(resolve))
        .then(async () => {
          if (closing || active !== orchestratorStore) return
          const result = await api.scheduler.schedule()
          if (!result.ok && !isSchedulingHold(result)) recordError("Automatic scheduling failed.")
        })
        .catch(() => recordError("Scheduler tick failed."))
        .finally(() => {
          scheduling = null
        })
    }
    deliveryController ??= createManagedDelivery({
      store,
      orchestrator: active,
      canObserve: (agent) => agent.runtime !== "opencode" || ownedServe(),
      observationSource: (agent) => (agent.runtime === "opencode" ? serveChild : undefined),
      runtime: (agent) => api.runtimeForAgent(agent),
      changed: () => {
        if (!closing && active === orchestratorStore) broadcast("refresh", { reason: "managed_delivery" })
      },
      redact: (detail) =>
        redactDiagnostic(detail, [servePassword(), resolvedServePassword(), serveAuthHeader ?? "", token]),
    })
    if (!activeMutations) deliveryController.setPaused(false)
    await deliveryController.tick(
      hasSchedulingWork(snapshot, engine, Date.now(), store.projectDir) ? scheduleIdle : undefined,
    )
  }
  const managedTimer = setInterval(() => void pollManaged().catch(() => recordError("Managed poll failed.")), 1500)
  managedTimer.unref()

  const diagnostics = (): ApiResult => {
    const state = load()
    return {
      ok: true,
      message: "Local diagnostics.",
      data: {
        version: VERSION,
        project: projectDir,
        state_file: store?.file ?? null,
        state_exists: !!store && existsSync(store.file),
        state_schema: state.schema_version,
        archive_directory: archives?.dir ?? null,
        archive_exists: !!archives && existsSync(archives.dir),
        backend:
          state.recovery_required || orchestratorStore?.inspect()?.recovery_required
            ? "recovery_required"
            : projectDir
              ? "healthy"
              : "no_project",
        port: deps.listen === false ? null : instance.port,
        app_config: workspaceConfigDir(),
        errors: projectDir ? diagnosticExport(projectDir, { limit: 20 }).errors : [],
      },
    }
  }
  const workspaceSelect = async (body: Record<string, unknown>): Promise<ApiResult> => {
    try {
      if (typeof body.path !== "string" || !body.path.trim())
        return { ok: false, message: "Choose an existing project directory." }
      const selected = selectProject(body.path)
      return { ok: true, message: "Project selected.", data: { ...workspaceSummary(selected), project_epoch: epoch } }
    } catch (error) {
      return { ok: false, message: (error as Error).message }
    }
  }
  const sharedBridgeDeps = (): BridgeCoreDeps | null => {
    if (!orchestratorApi || !orchestratorStore || !archives || !store) return null
    const api = orchestratorApi
    const boundStore = store
    const boundOrchestration = orchestratorStore
    const agentObservations = () => {
      const snapshot = boundOrchestration.inspect()
      return snapshot && !snapshot.recovery_required
        ? (api.projectAgents(snapshot).data as { agents?: unknown } | undefined)?.agents
        : undefined
    }
    const channels = channelOperations(boundStore, archives, boundOrchestration)
    return {
      api,
      channels,
      projectEpoch: epoch,
      workspaceChanges: () => {
        const snapshot = boundOrchestration.inspect()
        return workspaceChanges(boundStore.projectDir, snapshot?.recovery_required ? null : (snapshot?.tasks ?? []))
      },
      projectDir: projectDir ?? undefined,
      projectSelected: !!projectDir,
      getCoreDeps: sharedBridgeDeps,
      withMutation: async (fn) => {
        if (store !== boundStore || closing) throw new Error("Workspace changed. Reload before retrying.")
        activeMutations++
        try {
          return await fn()
        } finally {
          activeMutations--
        }
      },
      normalizeResult: (result) => {
        const secrets = displaySecrets(...boundOrchestration.ownerTokensForRedaction())
        const envelope = result as ApiResult & { error?: { state: string }; code?: string }
        const normalized =
          result.ok || envelope.error
            ? result
            : {
                ...result,
                error: {
                  state:
                    knownFailureState(envelope.code) ??
                    (!projectDir
                      ? "not_configured"
                      : result.message.startsWith("Owner approval")
                        ? "permission_denied"
                        : "execution_failed"),
                  recovery:
                    "Inspect host configuration and Diagnostics; use the operation ID before retrying a mutation.",
                },
              }
        return JSON.parse(
          JSON.stringify(normalized, (_key, value: unknown) =>
            typeof value === "string" ? redactDiagnostic(value, secrets) : value,
          ),
        ) as ApiResult
      },
      guiReads: {
        workspaceState: () => ({
          ok: true,
          message: "Workspace selection.",
          data: { ...workspaceSummary(projectDir), project_epoch: epoch },
        }),
        integrationsList: () => ({ ok: true, message: "Integration state.", data: integrationsListSync(projectDir) }),
        diagnostics,
        sessions: sessionsPayload,
        sessionMembers: sessionDetailPayload,
        sessionDetail: sessionDetailPayload,
        sessionJoinCommand: (name, host) => joinPayload(name, host),
        capabilities: capabilityPayload,
        integrationsOverview: async () =>
          projectDir
            ? { ok: true, message: "ok", data: await integrationsOverview(projectDir, agentObservations()) }
            : { ok: false, message: "Select a project first." },
        integrationBootstrap: async () =>
          projectDir
            ? { ok: true, message: "ok", data: await projectBootstrap(projectDir, agentObservations()) }
            : { ok: false, message: "Select a project first." },
      },
      guiWrites: {
        ...channels,
        workspaceSelect,
        sessionCreate: async (body) => {
          const result = await channels.sessionCreate(body)
          if (result.ok) broadcast("refresh", { reason: "session_created" })
          return result
        },
        agentCreate: createManagedAgent,
        agentLink: linkManagedAgent,
        emergencyStop,
        integrationAction: async (body) => {
          if (!projectDir) return { ok: false, message: "Select a project first." }
          const report = await integrationAction(
            projectDir,
            String(body["id"] ?? ""),
            String(body["action"] ?? ""),
            body["expected"],
          )
          return {
            ...report,
            message:
              [...report.actions, ...report.warnings].join("; ") ||
              (report.ok ? "Integration action completed." : "Integration action failed."),
          }
        },
      },
    }
  }

  const server: Server = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, (req, res) => {
    const header = req.headers["x-opencomms-operation-id"]
    const requestId =
      typeof header === "string" && !header.includes(token) && /^[A-Za-z0-9_-]{1,128}$/.test(header)
        ? header
        : randomUUID()
    res.setHeader("X-OpenComms-Request-Id", requestId)
    res.setHeader("X-Content-Type-Options", "nosniff")
    res.setHeader("Referrer-Policy", "no-referrer")
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin")
    res.setHeader("X-Frame-Options", "DENY")
    res.setHeader("Cache-Control", "no-store")
    const exchange = req.method === "POST" && req.url === "/api/unlock"
    const secret = exchange ? (launchTicket && Date.now() < launchTicket.until ? launchTicket.value : "") : token
    const rejected = validateClient(req, instance.port, secret)
    if (rejected || closing) {
      // Never consult the project or echo request input on a denied connection.
      res.writeHead(rejected?.status ?? 503, { "Content-Type": "application/json" })
      res.end(
        JSON.stringify({
          ok: false,
          request_id: requestId,
          message: rejected?.message ?? "Coordinator is shutting down.",
        }),
      )
      return
    }
    if (exchange) {
      launchTicket = undefined
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ key: token }))
      return
    }
    const mutation = MUTATING.has(req.method ?? "GET")
    const requestedEpoch = req.headers["x-opencomms-project"]
    if (((mutation && switched) || requestedEpoch !== undefined) && requestedEpoch !== epoch) {
      json(res, 409, {
        ok: false,
        code: "temporarily_unavailable",
        message: "Project changed. Reload the workspace and inspect the intended target.",
      })
      return
    }
    if (mutation) activeMutations++
    void handle(req, res, requestId)
      .catch((error) => {
        const status = Number(error.status) === 413 ? 413 : Number(error.status) === 400 ? 400 : 500
        const message = status === 500 ? "Operation failed. Inspect local project diagnostics." : error.message
        recordError(message)
        if (!res.headersSent && !res.destroyed) {
          res.writeHead(status, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ ok: false, request_id: requestId, message }))
        }
      })
      .finally(() => {
        if (mutation) activeMutations--
      })
  })
  server.maxConnections = 64
  const handle = async (req: IncomingMessage, res: ServerResponse, requestId: string): Promise<void> => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1")
    const path = url.pathname.replace(/\/+$/, "") || "/"
    const method = req.method ?? "GET"
    if (method === "GET" && path === "/") {
      const challenge = req.headers["x-opencomms-challenge"]
      if (typeof challenge === "string" && /^[a-f0-9]{64}$/.test(challenge)) {
        res.writeHead(204, { "X-OpenComms-Proof": consoleProof(token, challenge) })
        res.end()
        return
      }
      const nonce = randomUUID()
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy":
          "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'none'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'nonce-" +
          nonce +
          "'; connect-src 'self'",
      })
      res.end(GUI_HTML.replaceAll("<script>", '<script nonce="' + nonce + '">'))
      return
    }
    if (method === "GET" && path === "/api/events") {
      if (sseClients.size >= 16) {
        json(res, 429, { ok: false, message: "Too many event streams." })
        return
      }
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" })
      res.write("event: hello\ndata: {}\n\n")
      sseClients.add(res)
      const ping = setInterval(() => {
        if (!res.write(": ping\n\n")) res.destroy()
      }, 15000)
      ping.unref?.()
      res.on("close", () => {
        clearInterval(ping)
        sseClients.delete(res)
      })
      return
    }
    if (method === "POST" && path === "/api/workspace/browse") {
      const dir = await browseForDirectory()
      const result = dir
        ? await workspaceSelect({ path: dir })
        : { ok: false, message: "No directory selected. Native browsing is available on Windows." }
      json(res, result.ok ? 200 : 400, result)
      return
    }
    if (method === "GET" && path === "/api/workspace") {
      json(res, 200, { ok: true, data: { ...workspaceSummary(projectDir), project_epoch: epoch } })
      return
    }
    if (method === "POST" && path === "/api/workspace") {
      const result = await workspaceSelect(await requestObject(req, token))
      json(res, result.ok ? 200 : 400, result)
      return
    }
    if (method === "GET" && path === "/api/capabilities") {
      json(res, 200, capabilityPayload())
      return
    }
    if (method === "GET" && path === "/api/diagnostics") {
      json(res, 200, diagnostics())
      return
    }
    if (method === "GET" && path === "/api/sessions") {
      json(res, 200, sessionsPayload())
      return
    }
    const core = sharedBridgeDeps()
    if (!projectDir || !core) {
      json(res, 409, { ok: false, code: "not_configured", message: "Select a project first." })
      return
    }
    // Preserve the HTTP-only local endpoints. Never expose arbitrary route
    // forwarding to the native webview.
    const agent = path.match(/^\/api\/orchestrator\/agents\/([A-Za-z0-9_-]+)$/)
    if (method === "GET" && agent) {
      const found = core.api.getAgent(agent[1]!)
      json(res, found.ok ? 200 : 404, found)
      return
    }
    if (
      method === "POST" &&
      ["/api/orchestrator/nodes/pairing-code", "/api/orchestrator/nodes/claim-pairing"].includes(path)
    ) {
      const body = await requestObject(req, token)
      const result = path.endsWith("pairing-code")
        ? await core.api.createPairingCode(body)
        : await core.api.claimPairingCode(body)
      json(res, result.ok ? 200 : 400, result)
      return
    }
    const body = MUTATING.has(method) ? await requestObject(req, token) : {}
    let route
    try {
      route = resolveAction(path + url.search, method, body)
    } catch {
      json(res, 400, { ok: false, message: "Invalid route encoding." })
      return
    }
    if (!route) {
      json(res, 404, { ok: false, message: "No GUI route for this operation.", code: "unsupported" })
      return
    }
    const snapshotEpoch = epoch
    const result = await dispatchBridgeCommand(
      { ...core, withMutation: undefined, getCoreDeps: undefined },
      { id: requestId, cmd: route.command, args: route.args },
      "gui",
    )
    if (result.ok && MUTATING.has(method)) broadcast("refresh", { reason: route.command })
    if (epoch !== snapshotEpoch) {
      json(res, 409, {
        ok: false,
        code: "temporarily_unavailable",
        message: "Workspace changed during the operation. Refresh the current workspace.",
      })
      return
    }
    json(res, operatorStatus(route.command, result), result)
  }

  let closePromise: Promise<void> | undefined
  const instance: GuiServerHandle = {
    server,
    token,
    issueTicket() {
      if (!token || closing) throw new Error("No browser console is running.")
      launchTicket = { value: newConsoleKey(), until: Date.now() + 60_000 }
      return launchTicket.value
    },
    port: 0,
    bridgeDeps: sharedBridgeDeps,
    close() {
      return (closePromise ??= (async () => {
        closing = true
        if (refreshTimer) clearTimeout(refreshTimer)
        clearInterval(managedTimer)
        deliveryController?.close()
        stopWatchers()
        for (const res of sseClients) res.end()
        sseClients.clear()
        try {
          if (serveChild && !serveChild.killed && serveChild.exitCode === null) serveChild.kill("SIGTERM")
        } catch {
          /* already closed */
        }
        serveChild = null
        await Promise.all([
          scheduling,
          deliveryController?.shutdown().catch(() => recordError("Managed receipt storage failed during shutdown.")),
          orchestratorApi?.shutdownRuntimes().catch(() => recordError("A managed runtime did not shut down cleanly.")),
          server.listening
            ? new Promise<void>((done) => {
                const deadline = setTimeout(() => server.closeAllConnections(), 2500)
                deadline.unref()
                server.close(() => {
                  clearTimeout(deadline)
                  done()
                })
                server.closeIdleConnections()
              })
            : Promise.resolve(),
        ])
      })())
    },
  }
  if (deps.listen === false) return Promise.resolve(instance)
  return new Promise((ready, reject) => {
    const failed = (err: Error) => {
      void instance.close().then(
        () => reject(err),
        () => reject(err),
      )
    }
    server.once("error", failed)
    server.listen(deps.port, deps.hostname, () => {
      server.off("error", failed)
      instance.port = (server.address() as { port: number }).port
      ready(instance)
    })
  })
}
