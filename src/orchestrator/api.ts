/**
 * Project-local API shared by HTTP and native transports.
 * Owner trust actions require the confirmation token; read APIs never return it.
 * Persisted fields redact secret values. Processes use argv and env-only secrets.
 */

import { randomBytes, createHash, createPublicKey } from "node:crypto"
import { removeMember, handoverRecipient } from "../core/engine.js"
import { displayEvent } from "../core/display.js"
import type { State } from "../core/types.js"
import { operatorSubmission } from "./task-submission.js"
import { withdrawnReason } from "../core/task-receipts.js"
import {
  newAgentId,
  newNodeId,
  OrchestratorStore,
  newPairingCode,
  PAIRING_CODE_TTL_MS,
  pushEvent,
  validateOrchestratorState,
  type AgentRecord,
  type NodeRecord,
  type OrchestratorState,
  type OrchestrationEvent,
} from "./state.js"
import { listEvents, type OrchestratorFeed } from "./events.js"
import {
  agentWorktreeDir,
  managedAgentIssue,
  managedRevision,
  sameManagedIdentity,
  RuntimeUnavailable,
  type AgentRuntime,
  type SpawnResult,
} from "./runtime.js"
import { createOpencodeRuntime, parseModel, resolveOpencodeBinary } from "./runtimes/opencode.js"
import { createCodexRuntime, type CodexRuntime } from "./runtimes/codex.js"
import { identifier as codexIdentifier } from "./runtimes/codex-transport.js"
import { taskCapacityIssue } from "./journal-limits.js"
import { assignmentIssue, createScheduler, type SchedulerController } from "./scheduling.js"
import { appendContext, browseContext, memberTaskAccess, type ContextScope } from "./context.js"
import { createAcpRuntime } from "./runtimes/acp.js"
import { createManagedWorktree } from "./worktrees.js"
import {
  boardConflictPreviews,
  taskActivity,
  taskBoardPage,
  taskHistoryWindow,
  type BoardConflicts,
} from "./task-board.js"
import { taskTranscript } from "./task-transcript.js"
import { lifecycleRecovery, recoverLifecycle } from "./lifecycle-recovery.js"
import { dispatchRecovery, reconcileDispatch } from "./dispatch-recovery.js"
import { handoffRecovery, reconcileTask } from "./task-recovery.js"
import { managedCapabilities, requiredCapabilityIssue } from "./managed-capabilities.js"
import { NodeCertificateAuthority, fingerprintForPublicKeyPem } from "./node-ca.js"
import {
  readTasks,
  publicTask,
  journalTasks,
  taskRecipient,
  hasDeliveryDecision,
  queueHasExactly,
  reviewerContributed,
  unattemptedSource,
  taskDispatchContent,
  dispatchSizeIssue,
  validTaskChannel,
  commitTaskDispatch,
  commitTaskHandoff,
  type TaskEngineSend,
  type TaskEngineSnapshot,
  transitionTaskRecord,
  taskTransitions,
  indexTaskConstraints,
  dependencyBlockers,
  ownershipConflicts,
  oversizedHistory,
  parseOwnership,
  stringList,
  MAX_TASK_REASSIGNMENTS,
  type TaskRecord,
  type TaskReassignment,
} from "./tasks.js"
import { MAX_TEAM_TEMPLATES, newTeamTemplateId, validTeamTemplate, type TeamTemplate } from "./team-templates.js"

export interface ApiResult {
  ok: boolean
  message: string
  code?: string
  data?: unknown
}

export { agentWorktreeDir }

export interface OrchestratorApiDeps {
  projectDir: string
  /** In-memory authority of the active project controller. Never supplied by an API caller. */
  schedulerController?: SchedulerController
  /** Present when a transport masks task strings before display. */
  displayTaskText?: (ownerToken: string) => (value: string) => string
  /** In-memory ONLY: never persisted, never returned, never logged. */
  servePassword: () => string
  serveModel: () => string | undefined
  withLock: <T>(fn: () => T) => Promise<T>
  loadOrchestrator: () => OrchestratorState
  saveOrchestrator: (state: OrchestratorState) => void
  /** Additive SSE broadcast hook (events feed + server). */
  feed: OrchestratorFeed
  /** The chosen shared-serve port (recorded on the node record). */
  servePort: () => number
  /** Real project id when the host provides one; null = degraded sentinel mode. */
  projectId: () => string | null
  runtimes?: Record<string, () => { runtime: string; host: string }>
  turnTimeoutMs?: number
  pollMs?: number
  /** Runtime factory override for tests and configured hosts. */
  createRuntime?: () => AgentRuntime
  /** Start only our own shared service, after reserving a validated local request. */
  ensureOpenCode?: () => Promise<{ ok: boolean; message: string }>
  /** Task dispatch uses the operator send path and existing engine invariants. */
  loadChannelEngineState: () => TaskEngineSnapshot
  channelRecoveryRequired?: () => boolean
  engineSend: TaskEngineSend
  saveChannelEngineState: (state: unknown) => void
  /** CA override; production derives it from projectDir. */
  ca?: () => NodeCertificateAuthority
}

const fail = (message: string): ApiResult => ({ ok: false, message })
const pass = <T>(message: string, data?: T): ApiResult => ({ ok: true, message, data })
const stopped = (): ApiResult => ({
  ...fail("Emergency stop is active. A local operator must resume coordination before dispatching work."),
  code: "temporarily_unavailable",
})
const unsupported = (message: string): ApiResult => ({ ...fail(message), code: "unsupported" })

function revokePending(engine: TaskEngineSnapshot, recipient: string, messageId: string | null): boolean {
  if (!messageId) return false
  const message = engine.messages[messageId]
  if (!message || message.recipient_session_id !== recipient || message.delivery_status !== "pending") return false
  message.delivery_status = "rejected"
  message.delivery_error = withdrawnReason
  if (engine.queues) engine.queues[recipient] = (engine.queues[recipient] ?? []).filter((id) => id !== messageId)
  return true
}

function uncertainDelivery(task: TaskRecord, engine: TaskEngineSnapshot): boolean {
  const unresolved = (status?: string) => status === "in_flight" || status === "uncertain"
  const current = task.message_id && engine.messages[task.message_id]
  if (
    current &&
    current.delivery_status === "pending" &&
    (current.message_id !== task.message_id ||
      current.recipient_session_id !== task.recipient_session_id ||
      (task.channel_id && current.channel_id !== task.channel_id) ||
      (task.recipient_endpoint && current.delivery_recipient !== task.recipient_endpoint) ||
      !queueHasExactly(engine, current.message_id, task.recipient_session_id) ||
      (engine.delivered_to && Object.hasOwn(engine.delivered_to, current.message_id)))
  )
    return true
  return (
    task.dispatch_state === "dispatching" ||
    unresolved(task.delivery_state) ||
    (task.message_id !== null && unresolved(engine.messages[task.message_id]?.delivery_status)) ||
    (task.reassignments ?? []).some(
      (r) => r.from_message_id && unresolved(engine.messages[r.from_message_id]?.delivery_status),
    )
  )
}

/** A restored or operator-retried envelope can look newly queued even if
 * the receiving host has already started work. Keep it on its own route. */
function pendingRecovery(task: TaskRecord, engine: TaskEngineSnapshot): boolean {
  const id = task.message_id
  return !!id && engine.messages[id]?.delivery_status === "pending" && hasDeliveryDecision(engine, id)
}

/**
 * Temporarily close exact managed routes before the host call. A crash leaves
 * the old identity and lifecycle operation available for explicit recovery.
 * Cancel the reservation on failure, or retire only those API memberships on
 * confirmed replacement. Never disconnect a linked session or prune history.
 */
function replacementRoutes(
  deps: OrchestratorApiDeps,
  state: OrchestratorState,
  agent: AgentRecord,
  action: "reserve" | "retire" | "restore",
  reservations: Map<string, number>,
): string | null {
  const id = agent.member_id ?? agent.host_session_id
  if (!id) return null
  const engine = deps.loadChannelEngineState()
  if (engine.recovery_required) return "Recover the channel state before changing managed membership."
  if (action !== "restore") {
    const views = journalTasks(state, engine)
    if (
      views.some((t) =>
        t.reassignments?.some(
          (r) =>
            r.dispatch_state === "dispatching" &&
            (r.from_recipient_session_id === id || r.to_recipient_session_id === id),
        ),
      ) ||
      engine.queues?.[id]?.length ||
      Object.values(engine.messages).some(
        (m) => m.recipient_session_id === id && ["pending", "in_flight", "uncertain"].includes(m.delivery_status),
      ) ||
      views.some(
        (t) =>
          t.recipient_session_id === id &&
          (uncertainDelivery(t, engine) ||
            t.reassignments?.some((r) => r.dispatch_state === "dispatching") ||
            (t.delivery_state === "queued" && t.execution_state !== "cancelled")),
      )
    )
      return "The previous session has unresolved delivery. Inspect or cancel its pending work before replacing it."
    if (action === "retire") state.tasks = views
  }
  let changed = false
  for (const channel of Object.values((engine as State).channels ?? {})) {
    const member = channel.members.find((m) => m.session_id === id)
    if (!member) continue
    const linked = agent.channel_ids.includes(channel.name)
    const matches =
      agent.host_session_id &&
      member.host_session_id === agent.host_session_id &&
      channel.worktree === agent.worktree &&
      member.host === agent.host &&
      member.delivery_mode === "pull" &&
      member.surface === "api"
    if (!matches || !linked) {
      if (action !== "restore" && (linked || matches))
        return "Conflicting managed membership. Verify the old channel and runtime identity before replacing it."
      continue
    }
    if (action === "reserve" && !member.stale) {
      member.stale = true
      member.stale_at = Date.now()
      reservations.set(channel.id, member.stale_at)
      changed = true
    } else if (action === "restore" && member.stale && member.stale_at === reservations.get(channel.id)) {
      member.stale = false
      member.stale_at = null
      changed = true
    } else if (action === "retire") {
      removeMember(engine as State, channel, id)
      changed = true
    }
  }
  if (changed) deps.saveChannelEngineState(engine)
  return null
}

// Preconditions guard the original write. A retry from an older transport
// can omit them and recover that write, but cannot contradict the target.
function targetChanged(body: Record<string, unknown>, original: TaskRecord["request_target"]) {
  return (
    (body.channel_id !== undefined && body.channel_id !== original?.channel_id) ||
    (body.expected_agent !== undefined && body.expected_agent !== original?.agent_revision)
  )
}
function staleAgent(body: Record<string, unknown>, agent: AgentRecord): boolean {
  return body.expected_agent !== undefined && body.expected_agent !== managedRevision(agent)
}
const changedAgent = () => fail("Managed session changed. Reload the agent and verify its identity.")
function approvalRevision(agent: AgentRecord, permission: { permission_id: string; request: unknown }) {
  return createHash("sha256")
    .update(JSON.stringify([managedRevision(agent), permission.permission_id, permission.request]))
    .digest("hex")
}

export function permissionCapability(
  agent: AgentRecord,
  localNodeId: string,
): { state: "supported" | "unsupported" | "temporarily_unavailable"; reason?: string } {
  if (agent.node_id !== localNodeId)
    return {
      state: "unsupported",
      reason:
        "Remote permission control is unsupported: this coordinator has no authenticated remote runtime dispatch. Review the request on its actual host.",
    }
  if (agent.runtime !== agent.host || !["opencode", "acp", "codex"].includes(agent.runtime))
    return {
      state: "unsupported",
      reason: `Runtime "${agent.runtime}" exposes no supported managed permission transport.`,
    }
  if (agent.lifecycle_operation || !["running", "idle"].includes(agent.status) || !agent.host_session_id)
    return {
      state: "temporarily_unavailable",
      reason: `Agent ${agent.name} is ${agent.status} or has no live session; reconnect or explicitly resume it before reviewing permissions.`,
    }
  return { state: "supported" }
}

/** Check values, never field names, before task/context data can be persisted. */
function containsCredential(value: unknown, secret: string): boolean {
  if (!secret) return false
  const pending: unknown[] = [value]
  const seen = new Set<object>()
  while (pending.length) {
    const item = pending.pop()
    if (typeof item === "string" && item.includes(secret)) return true
    if (item && typeof item === "object" && !seen.has(item)) {
      seen.add(item)
      for (const child of Object.values(item)) pending.push(child)
    }
  }
  return false
}

/**
 * Remote actions require owner approval, unexpired credentials, CA revocation checks
 * when supplied, and the action grant. The channel engine remains node-blind.
 */
export type RemoteAction = "spawn" | "tasks"

export function assertRemoteActionAllowed(
  state: OrchestratorState,
  input: { node_id: string; action: RemoteAction },
  deps: { ca?: NodeCertificateAuthority; projectDir?: string } = {},
): { ok: true } | { ok: false; reason: string } {
  const grantLabel = input.action === "spawn" ? "spawn" : "tasks"
  const node = state.nodes.find((n) => n.id === input.node_id)

  if (!node || node.kind !== "remote") return { ok: false, reason: "node not approved (unknown or not a remote node)" }
  if (node.approved_at === null || node.approved_by !== "owner") {
    return { ok: false, reason: "node not approved (owner approval missing or revoked)" }
  }
  if (!state.trust.approved_node_ids.includes(node.id)) {
    return { ok: false, reason: "node not approved (not in the approved list)" }
  }
  if (node.status === "offline") return { ok: false, reason: "node not approved (node offline/revoked)" }
  // Expiry and CA revocation compose; callers without a CA can only check expiry.
  if (typeof node.credential_expires_at !== "number") {
    return { ok: false, reason: "credential invalid (no issued certificate)" }
  }
  if (node.credential_expires_at <= Date.now()) {
    return { ok: false, reason: "credential invalid (certificate expired)" }
  }
  if (deps.ca && deps.ca.isRevoked(node.id)) {
    return { ok: false, reason: "credential invalid (certificate revoked)" }
  }

  if (!node.grants.includes(grantLabel)) {
    return { ok: false, reason: `grant missing ("${grantLabel}" not in node grants)` }
  }
  return { ok: true }
}

function redactValue(text: string, secrets: string[]): string {
  let out = text
  for (const secret of secrets) {
    if (secret) out = out.split(secret).join("[REDACTED]")
  }
  return out
}

/** Find the FIRST existing designated lead (one-per-project rule). */
function designatedLead(state: OrchestratorState): AgentRecord | null {
  return state.agents.find((a) => a.designated === "lead") ?? null
}

export interface CreateAgentInput {
  name?: unknown
  host?: unknown
  role?: unknown
  role_prompt?: unknown
  channel?: unknown
  node_id?: unknown
  model?: unknown
  provider_config?: unknown
  designated?: unknown
  isolated_worktree?: unknown
  required_capabilities?: unknown
}

export interface StopAgentInput {
  agent_id?: unknown
  force?: unknown
}

export interface ApproveInput {
  node_id?: unknown
  confirm_token?: unknown
}

export class OrchestratorApi {
  readonly scheduler: ReturnType<typeof createScheduler>
  constructor(private readonly deps: OrchestratorApiDeps) {
    this.scheduler = createScheduler(deps)
  }
  private codexRuntime: CodexRuntime | undefined
  private codex(): CodexRuntime {
    return (this.codexRuntime ??= createCodexRuntime({
      projectDir: this.deps.projectDir,
      loadOrchestrator: () => this.deps.loadOrchestrator(),
      canSubmit: () => !this.halted(this.deps.loadOrchestrator()),
      turnTimeoutMs: this.deps.turnTimeoutMs,
      onEvent: (event) =>
        this.deps.feed.emit({ type: "codex_" + event.kind, message: event.message, agent_id: event.agent_id }),
    }))
  }

  private halted(state: OrchestratorState) {
    const engine = this.deps.loadChannelEngineState?.()
    return !!(
      state.recovery_required ||
      state.coordination?.stopped ||
      engine?.coordination_stopped ||
      engine?.recovery_required
    )
  }

  /** Resident threads only. Never accept a provider thread ID from a caller. */
  async inspectManagedThreads(agentId?: string): Promise<ApiResult> {
    if (!this.codexRuntime)
      return {
        ...fail("No resident managed Codex process. Explicitly start or resume a managed agent."),
        code: "temporarily_unavailable",
      }
    try {
      const threads = agentId
        ? [await this.codexRuntime.readManagedThread(agentId)]
        : await this.codexRuntime.listManagedThreads()
      return pass("Managed Codex threads.", { threads })
    } catch (error) {
      return error instanceof RuntimeUnavailable
        ? { ...fail(error.message), code: error.code }
        : fail("Could not inspect the managed threads.")
    }
  }
  private acpRuntime: AgentRuntime | undefined

  private runtimeForHost(host: string, model?: string | null, worktree = this.deps.projectDir): AgentRuntime {
    if (host !== "opencode" && host !== "acp" && host !== "codex")
      throw new RuntimeUnavailable("Unsupported managed runtime.", "unsupported")
    if (this.deps.createRuntime) {
      const runtime = this.deps.createRuntime()
      if (runtime.runtime !== host || runtime.host !== host)
        throw new RuntimeUnavailable("The configured runtime does not match this host.", "unsupported")
      return runtime
    }
    if (host === "codex") return this.codex()
    if (host === "acp")
      return (this.acpRuntime ??= createAcpRuntime({
        projectDir: this.deps.projectDir,
        env: process.env,
        currentAgent: (id) => this.deps.loadOrchestrator().agents.find((a) => a.id === id),
        canSubmit: () => !this.halted(this.deps.loadOrchestrator()),
      }))
    return createOpencodeRuntime({
      projectDir: worktree,
      coordinatorDir: this.deps.projectDir,
      port: this.deps.servePort(),
      env: {
        ...process.env,
        OPENCOMMS_ORCH_SERVE_PASSWORD: this.deps.servePassword(),
        OPENCOMMS_ORCH_SERVE_MODEL: model ?? this.deps.serveModel() ?? "",
      },
    })
  }

  /** Shared owned runtime handles for delivery, stop, restart and approvals. */
  runtimeForAgent(agent: AgentRecord): AgentRuntime {
    const state = this.deps.loadOrchestrator()
    const current = state.agents.find((a) => a.id === agent.id)
    if (!current || !sameManagedIdentity(current, agent))
      throw new RuntimeUnavailable("Managed session changed. Reload the current agent record.")
    const issue = managedAgentIssue(state, agent, this.deps.projectDir)
    if (issue) throw new RuntimeUnavailable(issue, "unsupported")
    return this.runtimeForHost(agent.runtime, agent.model, agent.worktree)
  }
  async shutdownRuntimes(): Promise<void> {
    const settled = await Promise.allSettled([this.acpRuntime?.shutdownNode(), this.codexRuntime?.shutdownNode()])
    if (settled[0].status === "fulfilled") this.acpRuntime = undefined
    if (settled[1].status === "fulfilled") this.codexRuntime = undefined
    if (settled.some((r) => r.status === "rejected"))
      throw new RuntimeUnavailable("Shutdown could not be confirmed for every managed host. Verify the owned sessions.")
  }

  private ca(): NodeCertificateAuthority {
    return this.deps.ca ? this.deps.ca() : new NodeCertificateAuthority(this.deps.projectDir)
  }

  /** A coordinator restart invalidates unapproved claims. Never approve by label alone. */
  private nodeClaimedKeys = new Map<string, string>()

  /** GET /api/orchestrator/nodes */
  listNodes(): ApiResult {
    const state = this.deps.loadOrchestrator()
    return pass("ok", {
      nodes: state.nodes.map((n) => ({
        id: n.id,
        name: n.name,
        kind: n.kind,
        platform: n.platform,
        status: n.status,
        capabilities: n.capabilities,
        approved_at: n.approved_at,
      })),
    })
  }

  /** GET /api/orchestrator/nodes/{id}/runtimes — supported local managed catalogues only. */
  async listRuntimes(nodeId: string): Promise<ApiResult> {
    const state = this.deps.loadOrchestrator()
    const node = state.nodes.find((n) => n.id === nodeId)
    if (!node) return fail(`Unknown node "${nodeId}".`)
    if (node.kind !== "local") {
      return {
        ...fail("Remote runtime discovery is unavailable; no authenticated remote catalogue transport is configured."),
        code: "unsupported",
      }
    }
    if (this.halted(state)) return stopped()
    // A configured pin is operator intent, not evidence of model connectivity.
    const runtime = this.deps.createRuntime ? this.deps.createRuntime() : this.runtimeForHost("opencode")
    const detection = await runtime.detect()
    const providers: Array<{ provider: string; models: string[] }> = []
    const model = runtime.runtime === "opencode" ? this.deps.serveModel() : undefined
    const pinnedProvider = parseModel(model)
    if (pinnedProvider) {
      providers.push({
        provider: pinnedProvider.providerID,
        models: [`${pinnedProvider.providerID}/${pinnedProvider.modelID}`],
      })
    }
    for (const entry of detection.providers ?? []) {
      const known = providers.find((p) => p.provider === entry.provider)
      const models = entry.models.map((m) => (m.startsWith(`${entry.provider}/`) ? m : `${entry.provider}/${m}`))
      if (known) known.models = [...new Set([...known.models, ...models])]
      else providers.push({ provider: entry.provider, models })
    }
    const runtimes = [
      {
        runtime: runtime.runtime,
        available: detection.available,
        version: detection.version ?? null,
        providers: detection.available ? providers : [],
        requires_model: runtime.runtime === "opencode",
        capabilities: managedCapabilities(runtime.runtime),
        detail: detection.detail ?? null,
      },
    ]
    if (process.env.OPENCOMMS_ACP_COMMAND && !this.deps.createRuntime) {
      const acp = await this.runtimeForHost("acp").detect()
      runtimes.push({
        runtime: "acp",
        available: acp.available,
        version: acp.version ?? null,
        providers: [],
        requires_model: false,
        capabilities: managedCapabilities("acp"),
        detail: acp.detail ?? null,
      })
    }
    const entries = runtimes.map((r) => ({
      ...r,
      configuration_detected: r.available,
      configuration_validated: r.available,
      runtime_reachable: false,
      authentication_verified: false,
      model_communication_verified: false,
    }))
    if (!this.deps.createRuntime) {
      const codex = this.codex().detect()
      entries.push({
        ...codex,
        runtime: "codex",
        version: null,
        providers: [],
        requires_model: false,
        capabilities: managedCapabilities("codex"),
        detail: codex.detail,
      })
    }
    if (!entries.some((entry) => entry.available))
      return {
        ...fail("No configured managed executable was found. See runtime setup details."),
        data: entries,
        code: "not_configured",
      }
    return pass("Local runtime configuration. Availability alone does not verify a session.", entries)
  }

  private readonly inspectOwnership = (agent: AgentRecord) =>
    this.runtimeForHost(agent.runtime, agent.model, agent.worktree).ownership?.(agent)

  /** At most one passive channel inspection per projection, only when
   * a pending operation would otherwise offer intervention. */
  private recoveryProjection(state: OrchestratorState) {
    let unavailable: boolean | undefined
    return (agent: AgentRecord) => {
      const view = lifecycleRecovery(state, agent, this.deps.projectDir, this.inspectOwnership)
      if (!view?.eligible) return view
      unavailable ??= this.deps.channelRecoveryRequired?.() ?? !!this.deps.loadChannelEngineState().recovery_required
      return unavailable
        ? { ...view, eligible: false, reason: "Recover the channel journal before resolving a managed operation." }
        : view
    }
  }

  listAgents(): ApiResult {
    return this.projectAgents(this.deps.loadOrchestrator())
  }

  /** Use a validated read-only snapshot when no owner state should be created. */
  projectAgents(state: OrchestratorState): ApiResult {
    const recovery = this.recoveryProjection(state)
    const secrets = [this.deps.servePassword()]
    return pass("ok", {
      agents: state.agents.map((a) => ({
        id: a.id,
        name: a.name,
        host: a.host,
        role: a.role,
        runtime: a.runtime,
        mode: "managed",
        identity_revision: managedRevision(a),
        control_issue: managedAgentIssue(state, a, this.deps.projectDir),
        capabilities: managedCapabilities(a.runtime),
        health: a.runtime === "codex" && !this.deps.createRuntime ? this.codex().health(a.id) : null,
        status: a.status,
        status_detail: a.status_detail ? redactValue(a.status_detail, secrets) : null,
        permission_capability: permissionCapability(a, state.local_node_id),
        node_id: a.node_id,
        designated: a.designated ?? null,
        channel_ids: a.channel_ids,
        last_heartbeat: a.last_heartbeat,
        spawn_cmd_redacted: redactValue(a.spawn_cmd_redacted, secrets),
        worktree: a.worktree,
        model: a.model,
        required_capabilities: a.required_capabilities ?? [],
        host_session_id: a.host_session_id,
        member_id: a.member_id ?? null,
        lifecycle_operation: a.lifecycle_operation ?? null,
        lifecycle_recovery: recovery(a),
        created_at: a.created_at,
        restart_count: a.restart_count,
      })),
    })
  }

  /** POST /api/orchestrator/agents/create */
  async createAgent(body: Record<string, unknown>): Promise<ApiResult> {
    const state0 = this.deps.loadOrchestrator()
    if (this.halted(state0)) return stopped()
    const name = typeof body["name"] === "string" ? body["name"].trim() : ""
    if (body["isolated_worktree"] !== undefined && typeof body["isolated_worktree"] !== "boolean")
      return fail("isolated_worktree must be true or false.")
    const isolatedWorktree = body["isolated_worktree"] === true
    for (const key of ["operation_id", "request_id"])
      if (body[key] !== undefined && typeof body[key] !== "string") return fail(`${key} must be a string.`)
    const operationId =
      typeof body["operation_id"] === "string"
        ? body["operation_id"]
        : typeof body["request_id"] === "string"
          ? body["request_id"]
          : undefined
    if (operationId !== undefined && !/^[A-Za-z0-9_-]{1,128}$/.test(operationId))
      return fail("operation_id must be 1-128 letters, digits, underscores or hyphens.")
    const role = typeof body["role"] === "string" ? body["role"].trim() : ""
    const rolePrompt = typeof body["role_prompt"] === "string" ? body["role_prompt"].trim() : ""
    if (!name || name.length > 200 || /[\u0000-\u001f\u007f]/.test(name))
      return fail("Agent name must contain 1–200 printable characters.")
    if (!role) return fail("Role is required.")
    if (!/^[A-Za-z][A-Za-z0-9 _-]{0,31}$/.test(role)) {
      return fail('Role must be 1-32 characters: letters first, then letters, digits, spaces, "-" or "_".')
    }
    if (!rolePrompt || rolePrompt.length > 16_000) return fail("A role prompt of 1–16,000 characters is required.")
    if (body["host"] !== undefined && typeof body["host"] !== "string")
      return unsupported("Select a supported managed host.")
    if (body["node_id"] !== undefined && typeof body["node_id"] !== "string") return fail("node_id must be a string.")
    const runtimeId = typeof body["host"] === "string" ? body["host"].toLowerCase() : "opencode"
    if (runtimeId !== "opencode" && runtimeId !== "acp" && runtimeId !== "codex") {
      return unsupported(
        `Managed runtime "${runtimeId}" is unsupported in this build. Choose opencode, configured acp or a managed codex App Server.`,
      )
    }
    if (
      body["runtime"] !== undefined &&
      (typeof body["runtime"] !== "string" || body["runtime"].toLowerCase() !== runtimeId)
    )
      return fail("runtime must match the explicitly selected host in this build; creation was not attempted.")
    const capabilityIssue = requiredCapabilityIssue(runtimeId, body["required_capabilities"], isolatedWorktree)
    if (capabilityIssue) return fail(capabilityIssue)
    const requiredCapabilities = [...new Set((body["required_capabilities"] as string[] | undefined) ?? [])].sort()
    if (runtimeId === "acp" && !process.env.OPENCOMMS_ACP_COMMAND && !this.deps.createRuntime)
      return fail(
        "ACP is not configured; set OPENCOMMS_ACP_COMMAND to an explicit supported agent executable/argv template.",
      )
    if (runtimeId === "codex") {
      if (body.provider_config !== undefined)
        return unsupported("Codex uses operator configuration. Do not pass provider credentials or policy overrides.")
      if (isolatedWorktree && body.worktree !== undefined) return fail("Use the assigned managed worktree.")
      if (!this.deps.createRuntime) {
        const detection = this.codex().detect()
        if (!detection.available) return { ...fail(detection.detail), code: "not_configured" }
      }
    }
    const designated = body["designated"] === "lead" ? ("lead" as const) : null
    const node = state0.nodes.find(
      (n) => n.id === (typeof body["node_id"] === "string" ? body["node_id"] : state0.local_node_id),
    )
    if (!node) return fail(`Unknown node "${String(body["node_id"] ?? "")}".`)
    // Check remote authorization before dispatch.
    if (node.kind === "remote") {
      const grantCheck = assertRemoteActionAllowed(
        state0,
        { node_id: node.id, action: "spawn" },
        { ca: this.ca(), projectDir: this.deps.projectDir },
      )
      if (!grantCheck.ok) {
        await this.deps.withLock(() => {
          const state = this.deps.loadOrchestrator()
          pushEvent(state, {
            kind: "orchestration",
            type: "trust_denied",
            message: `Remote spawn denied for node ${node.id}: ${grantCheck.reason}`,
            agent_id: null,
            node_id: node.id,
            task_id: null,
          })
          this.deps.saveOrchestrator(state)
          return 0
        })
        return { ok: false, message: `Remote spawn denied (${grantCheck.reason}).` }
      }
      return unsupported(
        "Remote managed creation is unavailable: this build has no authenticated remote runtime dispatch. No local agent was created.",
      )
    }
    // One immutable lead per project. Model pins must be explicit or verified in configuration.
    const requestedModel = typeof body["model"] === "string" ? body["model"].trim() : undefined
    if (body["model"] != null && !requestedModel) return fail('Model must be "provider/model".')
    const configuredModel = this.deps.serveModel()
    if (runtimeId === "acp" && requestedModel)
      return fail(
        "ACP model selection is controlled by the configured host; switching it is unsupported by this adapter.",
      )
    if (runtimeId === "opencode" && requestedModel && !parseModel(requestedModel)) {
      return fail('Model must be "provider/model".')
    }
    if (runtimeId === "opencode" && !requestedModel && !configuredModel) {
      return fail(
        'A verified model pin is required (spike rule: server defaults fail or hang). Configure the orchestrator serve model or pass model="provider/model".',
      )
    }
    if (runtimeId === "codex" && requestedModel && !codexIdentifier(requestedModel))
      return fail("Use a native Codex model ID without a provider prefix.")
    const resolvedModel =
      runtimeId === "acp" ? null : (requestedModel ?? (runtimeId === "opencode" ? configuredModel : undefined) ?? null)
    if (runtimeId === "opencode" && resolvedModel) {
      const pin = parseModel(resolvedModel)
      if (!pin) return fail('Configured model must be "provider/model".')
    }

    // Reject inline provider config containing the password before persistence.
    const providerConfig =
      body["provider_config"] && typeof body["provider_config"] === "object"
        ? (body["provider_config"] as Record<string, unknown>)
        : undefined
    const secrets = [this.deps.servePassword()]
    if (
      containsCredential([name, role, rolePrompt, operationId, resolvedModel], secrets[0]!) ||
      containsCredential(body, state0.trust.owner_confirm_token)
    )
      return fail("Remove coordinator credentials from the agent configuration.")
    if (providerConfig) {
      const serialized = JSON.stringify(providerConfig)
      if (secrets.some((s) => s && serialized.includes(s))) {
        return fail("provider_config must not contain the orchestrator serve password.")
      }
    }

    const fingerprint = createHash("sha256")
      .update(
        JSON.stringify([
          name,
          role,
          rolePrompt,
          runtimeId,
          node.id,
          resolvedModel,
          designated,
          isolatedWorktree,
          requiredCapabilities,
        ]),
      )
      .digest("hex")
    const spawnedId = await this.deps.withLock(() => {
      const state = this.deps.loadOrchestrator()
      if (this.halted(state)) return { ok: false as const, message: stopped().message }
      if (node.id !== state.local_node_id || !state.nodes.some((n) => n.id === node.id && n.kind === "local"))
        return { ok: false as const, message: "Selected local node changed. Reload the coordinator." }
      if (operationId) {
        const prior = state.agents.find((agent) => agent.operation_id === operationId)
        if (prior) {
          if (prior.operation_fingerprint !== fingerprint)
            return { ok: false as const, message: "operation_id was already used with different creation inputs." }
          if (
            prior.host_session_id &&
            !prior.lifecycle_operation &&
            ["running", "idle", "stopped"].includes(prior.status)
          )
            return { ok: true as const, reused: true as const, id: prior.id, host_session_id: prior.host_session_id }
          return {
            ok: false as const,
            message: `Creation operation ${operationId} already exists (${prior.status}); inspect agent ${prior.id} before retrying. No duplicate host session was created.`,
          }
        }
      }
      if (state.agents.some((agent) => agent.name.toLowerCase() === name.toLowerCase()))
        return {
          ok: false as const,
          message: `Agent name "${name}" already exists; use its recorded identity or choose another name.`,
        }
      if (state.agents.length >= 64) return { ok: false as const, message: "Agent cap reached (64) for this project." }
      if (designated === "lead" && designatedLead(state)) {
        return { ok: false as const, message: "A designated Lead already exists; exactly one per project." }
      }
      const id = newAgentId()
      const worktree = isolatedWorktree ? agentWorktreeDir(this.deps.projectDir, id) : this.deps.projectDir
      const spawnRedacted =
        runtimeId === "codex"
          ? "Codex App Server (local stdio)"
          : runtimeId === "acp"
            ? "ACP (configured argv)"
            : `${resolveOpencodeBinary()} serve --port <orchestrator> --hostname 127.0.0.1 (password via env only)`
      const record: AgentRecord = {
        id,
        name,
        host: runtimeId,
        role,
        role_prompt: rolePrompt,
        runtime: runtimeId,
        node_id: node.id,
        worktree,
        status: "starting",
        lifecycle_owner_pid: process.pid,
        host_session_id: null,
        member_id: `managed_${id}`,
        spawn_cmd_redacted: redactValue(spawnRedacted, secrets),
        designated,
        channel_ids: [],
        last_heartbeat: null,
        created_at: Date.now(),
        restart_count: 0,
        model: resolvedModel,
        operation_id: operationId,
        operation_fingerprint: operationId ? fingerprint : undefined,
        required_capabilities: requiredCapabilities,
      }
      state.agents.push(record)
      this.deps.saveOrchestrator(state)
      return { ok: true as const, id, worktree }
    })
    if (!spawnedId.ok) return fail(spawnedId.message)
    if ("reused" in spawnedId)
      return pass("Existing creation operation returned; no duplicate host session was created.", {
        id: spawnedId.id,
        host_session_id: spawnedId.host_session_id,
        operation_id: operationId,
        reused: true,
      })
    // Persist starting before spawn so an interrupted launch remains visible.
    if (isolatedWorktree) {
      try {
        createManagedWorktree(this.deps.projectDir, spawnedId.worktree)
      } catch (error) {
        await this.deps.withLock(() => {
          const state = this.deps.loadOrchestrator()
          const rec = state.agents.find((agent) => agent.id === spawnedId.id)
          if (rec && rec.status === "starting" && rec.lifecycle_owner_pid === process.pid) {
            rec.status = "failed"
            delete rec.lifecycle_owner_pid
          }
          this.deps.saveOrchestrator(state)
          return 0
        })
        return fail(`Isolated managed creation failed: ${(error as Error).message}`)
      }
    }
    const agent = this.deps.loadOrchestrator().agents.find((a) => a.id === spawnedId.id)
    if (!agent) return fail("Agent record disappeared before creation. Inspect coordinator state.")
    return this.launchManaged(agent)
  }

  /**
   * Persist native identity before any initial prompt. A coordinator crash,
   * transport timeout or emergency stop must leave enough evidence for an
   * operator to inspect the exact session without automatically creating one.
   */
  private async launchManaged(
    agent: AgentRecord,
    restartId?: string,
    reservations = new Map<string, number>(),
  ): Promise<ApiResult> {
    const expected = structuredClone(agent)
    const current = (state: OrchestratorState) =>
      state.agents.find(
        (a) =>
          sameManagedIdentity(a, expected) &&
          (restartId ? a.lifecycle_operation?.id === restartId : a.status === "starting" && !a.lifecycle_operation),
      )
    const secrets = [this.deps.servePassword(), this.deps.loadOrchestrator().trust.owner_confirm_token]
    const preserve = (state: OrchestratorState, rec: AgentRecord, result: SpawnResult): string | null => {
      const hostId = result.host_session_id
      if (
        typeof hostId !== "string" ||
        !hostId.trim() ||
        hostId.length > 512 ||
        /[\u0000-\u001f\u007f]/.test(hostId) ||
        secrets.some((secret) => secret && hostId.includes(secret))
      )
        return "Host returned an invalid session ID."
      if (restartId && hostId === agent.host_session_id)
        return "Replacement returned the prior session ID. Inspect the recorded session."
      if (rec.host_session_id !== agent.host_session_id && rec.host_session_id !== hostId)
        return "Host identity changed while creating the managed session. Inspect both records."
      const next = { ...rec, host_session_id: hostId }
      if (restartId && rec.host_session_id !== hostId) {
        next.member_id = `managed_${rec.id}_${randomBytes(6).toString("hex")}`
        next.channel_ids = []
      }
      const issue = managedAgentIssue(state, next, this.deps.projectDir)
      if (issue) return issue
      if (restartId && rec.host_session_id !== hostId) {
        const conflict = replacementRoutes(this.deps, state, agent, "retire", reservations)
        if (conflict) return conflict
      }
      rec.member_id = next.member_id
      rec.host_session_id = hostId
      expected.member_id = next.member_id
      expected.host_session_id = hostId
      rec.channel_ids = next.channel_ids
      rec.spawn_cmd_redacted = redactValue(result.spawn_cmd_redacted, secrets).slice(0, 2000)
      return null
    }
    const onSessionCreated = async (result: SpawnResult): Promise<void> => {
      await this.deps.withLock(() => {
        const state = this.deps.loadOrchestrator()
        const rec = current(state)
        if (!rec) throw new Error("Lifecycle ownership changed before the initial prompt. Inspect host sessions.")
        const issue = preserve(state, rec, result)
        if (issue) throw new Error(issue)
        this.deps.saveOrchestrator(state)
        if (this.halted(state)) throw new Error(stopped().message)
      })
    }
    let spawned: Awaited<ReturnType<AgentRuntime["create"]>>
    try {
      const state = this.deps.loadOrchestrator()
      if (!current(state)) return fail("Agent changed while waiting for creation. Inspect coordinator state.")
      if (this.halted(state)) throw new Error(stopped().message)
      if (agent.runtime === "opencode" && this.deps.ensureOpenCode) {
        const started = await this.deps.ensureOpenCode()
        if (!started.ok) throw new RuntimeUnavailable(started.message)
        const latest = this.deps.loadOrchestrator()
        if (!current(latest) || this.halted(latest))
          throw new RuntimeUnavailable(
            "Agent or coordination state changed while starting OpenCode. No session requested.",
          )
      }
      const runtime = this.runtimeForAgent(agent)
      spawned = await runtime.create({
        agent_id: agent.id,
        name: agent.name,
        role: agent.role,
        role_prompt: agent.role_prompt,
        worktree: agent.worktree,
        model: agent.model ?? undefined,
        onSessionCreated,
      })
    } catch (error) {
      spawned = {
        ok: false,
        message: error instanceof Error ? error.message : "Managed creation failed. Inspect host sessions.",
      }
    }
    const outcome = await this.deps.withLock(() => {
      const state = this.deps.loadOrchestrator()
      const rec = current(state)
      if (!rec) return fail("Lifecycle ownership changed during creation. Inspect host sessions before retrying.")
      const issue = spawned.result ? preserve(state, rec, spawned.result) : null
      const failure =
        issue ||
        (this.halted(state)
          ? stopped().message
          : !spawned.ok
            ? spawned.message || "Managed creation failed. Inspect the host."
            : null)
      if (restartId && rec.host_session_id && rec.host_session_id !== agent.host_session_id) rec.restart_count += 1
      rec.status = failure ? "failed" : "running"
      if (!restartId) delete rec.lifecycle_owner_pid
      rec.status_detail = failure ? redactValue(failure, secrets).slice(0, 2000) : null
      this.deps.saveOrchestrator(state)
      if (failure) return { ...fail(rec.status_detail!), code: "temporarily_unavailable" }
      return pass(
        restartId
          ? `Agent ${agent.name} restarted with a new session. Link it to a channel before dispatching work.`
          : `Agent ${agent.name} spawned.`,
        {
          id: rec.id,
          host_session_id: rec.host_session_id,
          member_id: rec.member_id,
          worktree: rec.worktree,
          designated: rec.designated,
          spawn_cmd_redacted: rec.spawn_cmd_redacted,
          ...(restartId
            ? { mode: "recreated", old_host_session_id: agent.host_session_id, restart_count: rec.restart_count }
            : {}),
        },
      )
    })
    this.deps.feed.emit({
      type: !outcome.ok ? "agent_failed" : restartId ? "agent_restarted" : "agent_created",
      message: !outcome.ok
        ? `Managed creation failed for ${agent.name}: ${outcome.message}`
        : restartId
          ? `Agent ${agent.name} restarted with a new managed session. Re-link before dispatch.`
          : `Agent ${agent.name} spawned (${agent.role}) on local node.`,
      agent_id: agent.id,
    })
    return outcome
  }
  /** GET /api/orchestrator/agents/{id} */
  getAgent(agentId: string): ApiResult {
    const state = this.deps.loadOrchestrator()
    const agent = state.agents.find((a) => a.id === agentId)
    if (!agent) return fail(`Unknown agent "${agentId}".`)
    const secrets = [this.deps.servePassword()]
    const { lifecycle_owner_pid: _owner, ...publicAgent } = agent
    return pass("ok", {
      ...publicAgent,
      identity_revision: managedRevision(agent),
      lifecycle_recovery: this.recoveryProjection(state)(agent),
      spawn_cmd_redacted: redactValue(agent.spawn_cmd_redacted, secrets),
    })
  }

  /**
   * Serialize lifecycle changes across coordinators without holding the
   * project lock over host I/O. A crash leaves a visible operation marker
   * which blocks automatic replacement of an unverified session.
   */
  private async lifecycle(body: Record<string, unknown>, kind: "stop" | "restart"): Promise<ApiResult> {
    const agentId = typeof body["agent_id"] === "string" ? body["agent_id"].trim() : ""
    if (!agentId) return fail("agent_id is required.")
    const before = this.deps.loadOrchestrator().agents.find((a) => a.id === agentId)
    if (!before) return fail(`Unknown agent "${agentId}".`)
    const operation = { id: randomBytes(12).toString("hex"), kind, at: Date.now() }
    const reserved = await this.deps.withLock(() => {
      const state = this.deps.loadOrchestrator()
      const rec = state.agents.find((a) => a.id === agentId)
      if (!rec || !sameManagedIdentity(rec, before) || rec.status !== before.status)
        return fail("Agent changed while waiting for the lifecycle lock. Reload its identity.")
      if (staleAgent(body, rec)) return changedAgent()
      if (rec.designated === "lead")
        return fail(
          `The designated Lead cannot be ${kind === "stop" ? "stopped" : "restarted"}; the owner controls the built-in Lead.`,
        )
      const issue = managedAgentIssue(state, rec, this.deps.projectDir)
      if (issue) return unsupported(issue)
      if (kind === "restart" && this.halted(state)) return stopped()
      if (rec.lifecycle_operation || rec.status === "starting")
        return fail(
          "A managed lifecycle operation is unresolved. Inspect the host and recorded operation before retrying.",
        )
      if (kind === "stop" && rec.status === "stopped") return pass(`Agent ${rec.name} is already stopped.`)
      try {
        const owner = this.runtimeForHost(rec.runtime, rec.model, rec.worktree).ownership?.(rec)
        if (owner === "other" || owner === "unknown")
          return fail(
            "Another coordinator owns this session or ownership cannot be verified. Inspect the original coordinator.",
          )
      } catch {
        return fail("Cannot verify managed runtime ownership. Inspect the host configuration.")
      }
      rec.lifecycle_operation = operation
      rec.lifecycle_owner_pid = process.pid
      this.deps.saveOrchestrator(state)
      return { agent: structuredClone(rec) }
    })
    if (!("agent" in reserved)) return reserved
    const agent = reserved.agent
    const reservations = new Map<string, number>()
    const owned = (state: OrchestratorState) =>
      state.agents.find((a) => a.id === agent.id && a.lifecycle_operation?.id === operation.id)
    const safeError = (error: unknown) =>
      redactValue(error instanceof Error ? error.message : "Host response unavailable. Inspect the managed session.", [
        this.deps.servePassword(),
        this.deps.loadOrchestrator().trust.owner_confirm_token,
      ]).slice(0, 2000)
    try {
      if (kind === "restart" && this.halted(this.deps.loadOrchestrator())) return stopped()
      if (kind === "restart" && agent.runtime === "opencode" && this.deps.ensureOpenCode) {
        const started = await this.deps.ensureOpenCode()
        if (!started.ok) throw new RuntimeUnavailable(started.message)
        if (this.halted(this.deps.loadOrchestrator())) return stopped()
      }
      const runtime = this.runtimeForAgent(agent)
      const owner = runtime.ownership?.(agent)
      if (owner === "other" || owner === "unknown")
        return fail("Managed runtime ownership changed. Inspect the original coordinator.")
      const resumed = agent.host_session_id ? await runtime.resume(agent, { allowReconnect: kind === "restart" }) : null
      const fresh = this.deps.loadOrchestrator()
      const current = owned(fresh)
      if (!current || !sameManagedIdentity(current, agent) || managedAgentIssue(fresh, current, this.deps.projectDir))
        return fail("Managed session changed during the host operation. Inspect the host before retrying.")
      if (kind === "restart" && this.halted(fresh)) return stopped()
      let detail = "No host session was recorded."
      if (kind === "stop") {
        // Stop must remain available during an emergency, without starting a host.
        if (resumed && !resumed.ok)
          return fail(`Host did not confirm stopping ${agent.name}: ${safeError(new Error(resumed.message))}`)
        if (resumed?.ok) {
          if (body["force"] === true && agent.runtime === "opencode") await resumed.handle.abort()
          else await resumed.handle.stop()
          detail = "Host accepted interruption. Session identity preserved."
        }
      } else if (!resumed?.ok) {
        if (body["allow_replacement"] !== true)
          return fail(
            `Cannot resume the recorded session for ${agent.name}: ${resumed ? safeError(new Error(resumed.message)) : "no recorded session"}. Its identity was preserved. Explicitly pass allow_replacement=true to create a replacement managed session.`,
          )
        const conflict = await this.deps.withLock(() => {
          const state = this.deps.loadOrchestrator()
          const rec = owned(state)
          if (!rec || !sameManagedIdentity(rec, agent) || this.halted(state))
            return "Managed session changed or coordination is paused."
          if (runtime.ownership && runtime.ownership(rec) !== "vacant")
            return "A managed owner is still active or unverified. Stop the original process before replacement."
          return replacementRoutes(this.deps, state, rec, "reserve", reservations)
        })
        if (conflict) return fail(conflict)
        return await this.launchManaged(agent, operation.id, reservations)
      }
      const result = await this.deps.withLock(() => {
        const state = this.deps.loadOrchestrator()
        const rec = owned(state)
        if (!rec || !sameManagedIdentity(rec, agent))
          return fail("Lifecycle ownership changed before commit. Inspect the host before retrying.")
        if (kind === "restart" && this.halted(state)) return stopped()
        if (kind === "restart") rec.restart_count++
        rec.status = kind === "stop" ? "stopped" : "running"
        rec.status_detail = null
        this.deps.saveOrchestrator(state)
        return kind === "stop"
          ? pass(`Agent ${agent.name} stopped.`, { detail })
          : pass(`Agent ${agent.name} restarted (existing session adopted).`, {
              mode: "adopted",
              host_session_id: agent.host_session_id,
              restart_count: rec.restart_count,
            })
      })
      if (result.ok)
        this.deps.feed.emit({
          type: kind === "stop" ? "agent_stopped" : "agent_restarted",
          message: result.message,
          agent_id: agent.id,
        })
      return result
    } catch (error) {
      const message = `Host did not confirm ${kind} for ${agent.name}: ${safeError(error)}`
      this.deps.feed.emit({ type: "agent_failed", message, agent_id: agent.id })
      return { ...fail(message), code: error instanceof RuntimeUnavailable ? error.code : "temporarily_unavailable" }
    } finally {
      await this.deps.withLock(() => {
        const state = this.deps.loadOrchestrator()
        const rec = owned(state)
        if (rec) {
          if (reservations.size && sameManagedIdentity(rec, agent))
            replacementRoutes(this.deps, state, agent, "restore", reservations)
          delete rec.lifecycle_operation
          delete rec.lifecycle_owner_pid
          this.deps.saveOrchestrator(state)
        }
      })
    }
  }

  async stopAgent(body: Record<string, unknown>): Promise<ApiResult> {
    return this.lifecycle(body, "stop")
  }

  async restartAgent(body: Record<string, unknown>): Promise<ApiResult> {
    return this.lifecycle(body, "restart")
  }
  /** A local operator may close an abandoned booking, never a live process. */
  async recoverAgent(body: Record<string, unknown>): Promise<ApiResult> {
    return this.deps.withLock(() => {
      const state = this.deps.loadOrchestrator()
      if (state.recovery_required || this.deps.loadChannelEngineState().recovery_required)
        return fail("Recover the project state before changing a managed operation.")
      const result = recoverLifecycle(state, body, this.deps.projectDir, this.inspectOwnership)
      if (result.ok) this.deps.saveOrchestrator(state)
      return result
    })
  }
  /** GET /api/orchestrator/events?since= */
  listEvents(since: number): ApiResult {
    const state = this.deps.loadOrchestrator()
    return pass("ok", listEvents(state, since, [this.deps.servePassword()]))
  }

  /** GET /api/orchestrator/trust — token NEVER included (read APIs cannot leak it). */
  trustView(): ApiResult {
    const state = this.deps.loadOrchestrator()
    return pass("ok", {
      local_node_id: state.local_node_id,
      approved_nodes: state.nodes.filter((n) => n.kind === "remote" && n.approved_at !== null).map((n) => n.id),
      pending_requests: state.trust.pending_pairing_requests,
    })
  }

  /**
   * POST /api/orchestrator/nodes/approve + /nodes/revoke — owner-only,
   * unauthenticated-hostile: the request MUST carry the confirm token
   * surfaced to the human. 403 + audit event on absence/mismatch.
   */
  async approveOrRevoke(body: Record<string, unknown>, action: "approve" | "revoke"): Promise<ApiResult> {
    const token = typeof body["confirm_token"] === "string" ? body["confirm_token"] : ""
    const nodeId = typeof body["node_id"] === "string" ? body["node_id"].trim() : ""
    const state0 = this.deps.loadOrchestrator()
    if (!token || token !== state0.trust.owner_confirm_token) {
      await this.deps.withLock(() => {
        const state = this.deps.loadOrchestrator()
        pushEvent(state, {
          kind: "orchestration",
          type: "trust_denied",
          message: `${action} request denied (owner confirm token missing or wrong).`,
          agent_id: null,
          node_id: nodeId || null,
          task_id: null,
        })
        this.deps.saveOrchestrator(state)
        return 0
      })
      return { ok: false, message: "Owner approval required (confirm token missing or wrong)." }
    }
    const node = state0.nodes.find((n) => n.id === nodeId)
    if (!node) return fail(`Unknown node "${nodeId}".`)
    if (node.kind === "local") return fail("The local node is not part of the approval flow.")
    const updated = await this.deps.withLock(() => {
      const state = this.deps.loadOrchestrator()
      const target = state.nodes.find((n) => n.id === nodeId)
      if (!target) return fail(`Unknown node "${nodeId}".`)
      if (target.kind !== "remote" || token !== state.trust.owner_confirm_token)
        return fail("Owner approval required. Refresh the local trust state.")
      if (action === "approve") {
        const key = this.nodeClaimedKeys.get(target.id)
        const claim = state.trust.pending_pairing_requests.find((request) => request.node_id === nodeId)
        if (
          target.status !== "pending_approval" ||
          target.approved_at !== null ||
          !claim ||
          Date.now() - claim.requested_at > PAIRING_CODE_TTL_MS ||
          !key ||
          !target.fingerprint ||
          fingerprintForPublicKeyPem(key) !== target.fingerprint ||
          this.ca().isRevoked(nodeId)
        )
          return fail("No current pairing claim matches this node. Revoke the pending claim and issue a fresh code.")
        target.status = "online"
        target.approved_at = Date.now()
        target.approved_by = "owner"
        target.enrolled_at = Date.now()
        if (!state.trust.approved_node_ids.includes(nodeId)) state.trust.approved_node_ids.push(nodeId)
        state.trust.pending_pairing_requests = state.trust.pending_pairing_requests.filter((r) => r.node_id !== nodeId)
        // Approval binds certificate issuance and records its fingerprint and expiry.
        if (target.fingerprint) {
          let cert
          try {
            cert = this.ca().issue({
              node_id: target.id,
              node_name: target.name,
              nodePublicKeyPem: key,
              trust_tier: target.trust_tier,
            })
          } catch {
            return fail("Certificate issuance failed. Inspect the project CA and revocation ledger before approving.")
          }
          target.credential_expires_at = cert.expires_at
          pushEvent(state, {
            kind: "orchestration",
            type: "cert_issued",
            message: `Certificate issued for node ${nodeId} (fingerprint ${cert.fingerprint.slice(0, 16)}…, tier ${target.trust_tier}, expires ${new Date(cert.expires_at).toISOString()}).`,
            agent_id: null,
            node_id: nodeId,
            task_id: null,
          })
        }
      } else {
        // Preserve remote agent records and mark them failed at revocation.
        const agentsOnNode = state.agents.filter((a) => a.node_id === nodeId)
        for (const agent of agentsOnNode) {
          agent.status = "failed"
        }
        target.status = "offline"
        target.approved_at = null
        target.approved_by = null
        target.credential_expires_at = null
        state.trust.approved_node_ids = state.trust.approved_node_ids.filter((id) => id !== nodeId)
        state.trust.pending_pairing_requests = state.trust.pending_pairing_requests.filter((r) => r.node_id !== nodeId)
        // Revoke immediately so the certificate cannot reconnect before expiry.
        try {
          this.ca().revoke(nodeId)
        } catch {
          return fail(
            "Revocation could not be recorded. Inspect CA permissions and restore the original revocation ledger before retrying.",
          )
        }
        target.fingerprint = null
        target.grants = []
        // Retain agent states at revocation in the audit trail.
        pushEvent(state, {
          kind: "orchestration",
          type: "revoke_agents_marked",
          message: `Revoke of node ${nodeId}: certificate revoked and ${agentsOnNode.length} agent record(s) marked failed; no remote host interruption was dispatched. States: ${
            agentsOnNode.map((a) => `${a.id}:${a.status}`).join(", ") || "none"
          }.`,
          agent_id: null,
          node_id: nodeId,
          task_id: null,
        })
      }
      this.deps.saveOrchestrator(state)
      this.nodeClaimedKeys.delete(nodeId)
      return { ok: true as const }
    })
    if (!updated.ok) return fail(updated.message)
    this.deps.feed.emit({
      type: action === "approve" ? "node_approved" : "node_revoked",
      message: `Node ${nodeId} ${action}d by owner.`,
      node_id: nodeId,
    })
    return pass(`Node ${nodeId} ${action}d.`)
  }

  /**
   * Owner-token-gated view of the capped audit ring. Events are appended, never edited;
   * secret redaction happens before persistence.
   */
  auditLog(body: Record<string, unknown>): ApiResult {
    const token = typeof body["confirm_token"] === "string" ? body["confirm_token"] : ""
    const state = this.deps.loadOrchestrator()
    if (!token || token !== state.trust.owner_confirm_token) {
      return { ok: false, message: "Owner approval required (confirm token missing or wrong)." }
    }
    const since = Number(body["since"] ?? "0")
    const { events, ...page } = listEvents(state, since, [this.deps.servePassword()])
    return pass("ok", {
      audit: events,
      ...page,
      total: state.events.length,
      append_only: true,
    })
  }

  /**
   * Return a one-time pairing code to the owner; persist only its hash.
   * The node receives the raw code out of band.
   */
  async createPairingCode(body: Record<string, unknown>): Promise<ApiResult> {
    const token = typeof body["confirm_token"] === "string" ? body["confirm_token"] : ""
    const nodeName = typeof body["node_name"] === "string" ? body["node_name"].trim() : ""
    const tier = body["trust_tier"] === "ephemeral" ? "ephemeral" : "persistent"
    const state0 = this.deps.loadOrchestrator()
    if (!token || token !== state0.trust.owner_confirm_token) {
      await this.deps.withLock(() => {
        const state = this.deps.loadOrchestrator()
        pushEvent(state, {
          kind: "orchestration",
          type: "trust_denied",
          message: "Pairing-code creation denied (owner confirm token missing or wrong).",
          agent_id: null,
          node_id: null,
          task_id: null,
        })
        this.deps.saveOrchestrator(state)
        return 0
      })
      return { ok: false, message: "Owner approval required (confirm token missing or wrong)." }
    }
    if (!nodeName) return fail("node_name is required (operator-facing label for the pairing).")
    if (
      nodeName.length > 200 ||
      /[\u0000-\u001f\u007f]/.test(nodeName) ||
      containsCredential(nodeName, token) ||
      containsCredential(nodeName, this.deps.servePassword())
    )
      return fail("Choose a short printable node name without credentials.")
    if (body["trust_tier"] !== undefined && body["trust_tier"] !== "ephemeral" && body["trust_tier"] !== "persistent")
      return fail("trust_tier must be ephemeral or persistent.")
    const { raw, hash } = newPairingCode()
    const expiresAt = Date.now() + PAIRING_CODE_TTL_MS
    const issue = await this.deps.withLock(() => {
      const state = this.deps.loadOrchestrator()
      if (token !== state.trust.owner_confirm_token)
        return fail("Owner approval required. Refresh the local trust state.")
      if (
        state.nodes.some(
          (n) =>
            n.name.toLowerCase() === nodeName.toLowerCase() &&
            (n.kind === "local" || n.status === "pending_approval" || n.approved_at !== null || n.fingerprint),
        )
      )
        return fail("This node name is already registered. Revoke the existing pairing before issuing a new code.")
      // One current code per name. Reissuing also invalidates any prior tier selection.
      const kept = state.trust.pairing_codes.filter(
        (c) => c.used_at === null && c.expires_at > Date.now() && c.node_name.toLowerCase() !== nodeName.toLowerCase(),
      )
      kept.push({ code_hash: hash, node_name: nodeName, expires_at: expiresAt, used_at: null, trust_tier: tier })
      state.trust.pairing_codes = kept.slice(-8)
      pushEvent(state, {
        kind: "orchestration",
        type: "pairing_code_created",
        message: `Pairing code issued for node "${nodeName}" (tier ${tier}); expires in ${Math.round(PAIRING_CODE_TTL_MS / 60_000)} min. Raw code shown once.`,
        agent_id: null,
        node_id: null,
        task_id: null,
      })
      this.deps.saveOrchestrator(state)
      return null
    })
    if (issue) return issue
    return pass(`Pairing code issued for "${nodeName}". Enter it on the node within 10 minutes.`, {
      code: raw,
      node_name: nodeName,
      trust_tier: tier,
      expires_at: expiresAt,
    })
  }

  /**
   * A valid, unused pairing code creates a pending node.
   * Owner approval remains required before issuing credentials.
   */
  async claimPairingCode(body: Record<string, unknown>): Promise<ApiResult> {
    const code = typeof body["pairing_code"] === "string" ? body["pairing_code"].trim().toUpperCase() : ""
    const platform = typeof body["platform"] === "string" ? body["platform"].trim() : process.platform
    // Nodes send only their public key; the private key stays on the node.
    const nodePublicKeyPem = typeof body["node_public_key_pem"] === "string" ? body["node_public_key_pem"].trim() : ""
    if (!code) return fail("pairing_code is required.")
    if (code.length > 64 || !/^[a-zA-Z0-9_-]{1,64}$/.test(platform))
      return fail("Invalid pairing code or platform label.")
    if (!nodePublicKeyPem)
      return fail(
        "node_public_key_pem is required (the node's generated public key; the private key never leaves the node).",
      )
    const claimed = await this.deps.withLock(() => {
      const state = this.deps.loadOrchestrator()
      const hash = createHash("sha256").update(code).digest("hex")
      const match = state.trust.pairing_codes.find((c) => c.code_hash === hash)
      if (!match || match.used_at !== null || match.expires_at <= Date.now()) {
        pushEvent(state, {
          kind: "orchestration",
          type: "trust_denied",
          message: "Pairing claim denied (code unknown, already used, or expired).",
          agent_id: null,
          node_id: null,
          task_id: null,
        })
        this.deps.saveOrchestrator(state)
        return { ok: false as const, message: "Pairing code unknown, already used, or expired." }
      }
      if (match.trust_tier !== "ephemeral" && match.trust_tier !== "persistent")
        return { ok: false as const, message: "Legacy pairing code lacks a recorded trust tier. Request a fresh code." }
      if (
        nodePublicKeyPem.length > 4096 ||
        !/^-----BEGIN PUBLIC KEY-----\s+[A-Za-z0-9+/=\s]+-----END PUBLIC KEY-----$/.test(nodePublicKeyPem)
      )
        return { ok: false as const, message: "Supply only a PEM-encoded public key." }
      let fingerprint: string
      try {
        const key = createPublicKey(nodePublicKeyPem)
        if (key.asymmetricKeyType !== "ed25519")
          return { ok: false as const, message: "Pairing requires an Ed25519 public key." }
        fingerprint = fingerprintForPublicKeyPem(nodePublicKeyPem)
      } catch {
        return { ok: false as const, message: "node_public_key_pem is not a valid public key." }
      }
      const nodeName = match.node_name
      if (
        state.nodes.some(
          (n) =>
            n.fingerprint === fingerprint ||
            (n.name.toLowerCase() === nodeName.toLowerCase() &&
              (n.kind === "local" || n.status === "pending_approval" || n.approved_at !== null || n.fingerprint)),
        )
      )
        return { ok: false as const, message: "This name or key is already registered. Review the existing pairing." }
      match.used_at = Date.now()
      // Revocation remains bound to the old ID. A fresh claim never inherits grants.
      const node: NodeRecord = {
        id: newNodeId(),
        name: nodeName,
        kind: "remote" as const,
        platform,
        status: "pending_approval" as const,
        capabilities: { max_agents: 4, runtimes: [], headless: false },
        approved_at: null,
        approved_by: null,
        restart_policy: "manual" as const,
        fingerprint,
        enrolled_at: null,
        last_seen: null,
        trust_tier: match.trust_tier,
        grants: [] as string[],
        credential_expires_at: null,
      }
      state.nodes.push(node)
      state.trust.pending_pairing_requests.push({ node_id: node.id, requested_at: Date.now() })
      pushEvent(state, {
        kind: "orchestration",
        type: "node_added",
        message: `Node "${nodeName}" claimed a pairing code (fingerprint ${fingerprint.slice(0, 16)}…) and is pending owner approval (${node.id}).`,
        agent_id: null,
        node_id: node.id,
        task_id: null,
      })
      this.deps.saveOrchestrator(state)
      this.nodeClaimedKeys.set(node.id, nodePublicKeyPem)
      return { ok: true as const, node_id: node.id, name: nodeName }
    })
    if (!claimed.ok) return fail(claimed.message)
    return pass(`Pairing claim accepted: node ${claimed.name} (${claimed.node_id}) is pending owner approval.`, {
      node_id: claimed.node_id,
      status: "pending_approval",
    })
  }

  private permissionIssue(agent: AgentRecord): ApiResult | null {
    const fresh = this.deps.loadOrchestrator()
    const current = fresh.agents.find((a) => a.id === agent.id)
    if (this.halted(fresh)) return stopped()
    if (
      !current ||
      !sameManagedIdentity(current, agent) ||
      permissionCapability(current, fresh.local_node_id).state !== "supported" ||
      managedAgentIssue(fresh, current, this.deps.projectDir)
    )
      return fail("Agent changed during permission lookup. Refresh the host request before answering.")
    return null
  }

  private async permissionHandle(state: OrchestratorState, agent: AgentRecord) {
    if (this.halted(state)) return stopped()
    const issue = managedAgentIssue(state, agent, this.deps.projectDir)
    if (issue) return unsupported(issue)
    try {
      const resumed = await this.runtimeForAgent(agent).resume(agent, { allowReconnect: false })
      if (!resumed.ok)
        return fail(redactValue(resumed.message, [this.deps.servePassword(), state.trust.owner_confirm_token]))
      return { handle: resumed.handle }
    } catch (error) {
      return {
        ...fail("Host permission lookup failed. Check the managed session and retry."),
        code: error instanceof RuntimeUnavailable ? error.code : "temporarily_unavailable",
      }
    }
  }

  /**
   * Operator-only pending permissions, guarded by the loopback/native boundary.
   * Agent-facing MCP tools cannot call this surface.
   */
  async listPermissions(agentId: string): Promise<ApiResult> {
    const state = this.deps.loadOrchestrator()
    const agent = state.agents.find((a) => a.id === agentId)
    if (!agent) return fail(`Unknown agent "${agentId}".`)
    const capability = permissionCapability(agent, state.local_node_id)
    if (capability.state === "unsupported")
      return pass("Permission visibility unsupported.", { supported: false, pending: [], detail: capability.reason })
    if (capability.state !== "supported") return { ...fail(capability.reason!), code: capability.state }
    if (!agent.host_session_id) return fail(`Agent ${agent.name} has no live session.`)
    const resumed = await this.permissionHandle(state, agent)
    if (!("handle" in resumed)) return resumed
    if (!resumed.handle.permissionsDrain) return fail(`Runtime "${agent.runtime}" exposes no permission API.`)
    let pending
    try {
      const issue = this.permissionIssue(agent)
      if (issue) return issue
      pending = await resumed.handle.permissionsDrain()
      const changed = this.permissionIssue(agent)
      if (changed) return changed
    } catch (error) {
      return fail(
        `Cannot inspect permissions: ${redactValue((error as Error).message, [this.deps.servePassword(), state.trust.owner_confirm_token])}`,
      )
    }
    if (pending === null) {
      return pass("ok", {
        supported: false,
        pending: [],
        detail: `runtime "${agent.runtime}" exposes no permission API`,
      })
    }
    return pass("ok", {
      supported: true,
      identity_revision: managedRevision(agent),
      pending: pending.map((p) => ({ ...p, request_revision: approvalRevision(agent, p) })),
    })
  }

  /**
   * Operator-only answer to one pending host permission.
   * The host retains its permission policy.
   */
  async respondPermission(agentId: string, permissionId: string, body: Record<string, unknown>): Promise<ApiResult> {
    if (!permissionId?.trim() || permissionId.length > 512 || /[\u0000-\u001f\u007f]/.test(permissionId))
      return fail("Permission ID must contain 1–512 printable characters.")
    const response = body["response"]
    if (response !== "allow" && response !== "deny") {
      return fail('response must be "allow" or "deny".')
    }
    const state = this.deps.loadOrchestrator()
    const agent = state.agents.find((a) => a.id === agentId)
    if (!agent) return fail(`Unknown agent "${agentId}".`)
    const capability = permissionCapability(agent, state.local_node_id)
    if (capability.state !== "supported") return { ...fail(capability.reason!), code: capability.state }
    if (staleAgent(body, agent)) return changedAgent()
    if (!agent.host_session_id) return fail(`Agent ${agent.name} has no live session.`)
    const resumed = await this.permissionHandle(state, agent)
    if (!("handle" in resumed)) return resumed
    if (
      !resumed.handle.permissionsRespond ||
      (body.expected_permission !== undefined && !resumed.handle.permissionsDrain)
    )
      return fail(`Runtime "${agent.runtime}" exposes no permission API.`)
    const issue = this.permissionIssue(agent)
    if (issue) return issue
    if (body.expected_permission !== undefined) {
      const pending = await resumed.handle.permissionsDrain!().catch(() => null)
      const matched = pending?.filter((p) => p.permission_id === permissionId)
      if (matched?.length !== 1 || body.expected_permission !== approvalRevision(agent, matched[0]!))
        return fail("The permission request changed or expired. Review the current request before answering.")
      const changed = this.permissionIssue(agent)
      if (changed) return changed
    }
    const result = await resumed.handle
      .permissionsRespond(
        permissionId,
        response,
        (request) =>
          !this.permissionIssue(agent) &&
          (body.expected_permission === undefined ||
            body.expected_permission === approvalRevision(agent, { permission_id: permissionId, request })),
      )
      .catch(() => ({
        ok: false,
        message: "Permission answer outcome is uncertain. Inspect the pending host request before retrying.",
      }))
    if (result.ok) {
      this.deps.feed.emit({
        type: "agent_status",
        message: `Permission ${redactValue(permissionId, [this.deps.servePassword(), state.trust.owner_confirm_token])} ${response === "allow" ? "allowed" : "denied"} for ${agent.name} (operator).`,
        agent_id: agent.id,
      })
    }
    const message = redactValue(result.message, [this.deps.servePassword(), state.trust.owner_confirm_token])
    return result.ok ? pass(message) : fail(message)
  }

  /** Use the host project id when available, otherwise the GUI sentinel. */
  projectIdForChannel(): string {
    return this.deps.projectId() ?? "gui-local-project"
  }

  /**
   * POST /api/orchestrator/tasks/assign. Untrusted content uses the existing operator
   * review_request path, preserving framing, deduplication, rate and hop limits.
   */
  async assignTask(body: Record<string, unknown>): Promise<ApiResult> {
    const agentId = typeof body["agent_id"] === "string" ? body["agent_id"].trim() : ""
    if (!agentId) return fail("agent_id is required.")
    const task = body["task"] && typeof body["task"] === "object" ? (body["task"] as Record<string, unknown>) : null
    if (!task) return fail("task object is required ({ title, body, channel }).")
    const title = typeof task["title"] === "string" ? task["title"].trim() : ""
    const taskBody = typeof task["body"] === "string" ? task["body"].trim() : ""
    const channel = typeof task["channel"] === "string" ? task["channel"].trim().toLowerCase() : ""
    if (!title) return fail("task.title is required.")
    if (!taskBody) return fail("task.body is required.")
    if (!channel) return fail("task.channel is required (the agent's channel).")
    if (!validTaskChannel(channel))
      return fail("task.channel must be a valid OpenComms channel name (1–64 characters).")
    if (title.length > 200) return fail("task.title must be 200 characters or fewer.")
    if (taskBody.length > 90_000)
      return fail("task.body must be 90,000 characters or fewer (engine 100k cap minus framing).")
    for (const key of ["dependencies", "acceptance_criteria", "ownership"] as const) {
      if (task[key] !== undefined && !stringList(task[key]))
        return fail(`task.${key} must be a bounded list of non-empty strings.`)
    }
    if (task["scope"] !== undefined && (typeof task["scope"] !== "string" || task["scope"].length > 4_000))
      return fail("task.scope must be 4,000 characters or fewer.")
    const maxReviewRounds = task["max_review_rounds"] ?? 3
    if (!Number.isInteger(maxReviewRounds) || Number(maxReviewRounds) < 1 || Number(maxReviewRounds) > 20)
      return fail("task.max_review_rounds must be an integer from 1 to 20.")
    const requestId = body["request_id"] ?? null
    if (requestId !== null && (typeof requestId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(requestId)))
      return fail("request_id must contain 1–128 letters, digits, underscores or hyphens.")
    const requestedPaths = [...new Set((task["ownership"] as string[] | undefined) ?? [])]
    const ownership = parseOwnership(requestedPaths)
    if (typeof ownership === "string") return fail(ownership)
    const metadata = {
      agent_id: agentId,
      title,
      body: taskBody,
      channel,
      scope: (task["scope"] as string | undefined) ?? taskBody.slice(0, 4_000),
      dependencies: [...new Set((task["dependencies"] as string[] | undefined) ?? [])],
      acceptance_criteria: [...new Set((task["acceptance_criteria"] as string[] | undefined) ?? [])],
      ownership,
      max_review_rounds: Number(maxReviewRounds),
    }
    const fingerprint = (paths: string[]) =>
      createHash("sha256")
        .update(JSON.stringify({ ...metadata, ownership: paths }))
        .digest("hex")
    const requestFingerprint = fingerprint(ownership)
    // Recognize a previously committed request from before the shared path
    // parser. Never resend it or change the original receipt in place.
    const sameAssignment = (previous: TaskRecord) =>
      (previous.request_fingerprint === requestFingerprint ||
        previous.request_fingerprint === fingerprint(requestedPaths)) &&
      !targetChanged(body, previous.request_target)
    if (containsCredential(body, this.deps.servePassword()))
      return fail("Task content must not contain the coordinator credential; remove it before assigning work.")

    const state = this.deps.loadOrchestrator()
    if (state.recovery_required) return fail("Recover project state before assigning tasks.")
    if (requestId !== null) {
      if (state.tasks?.some((t) => t.reassignments?.some((r) => r.request_id === requestId)))
        return fail("request_id was already used for a task handoff; use a distinct assignment operation id.")
      const channelState = this.deps.loadChannelEngineState()
      const previous = readTasks(state, channelState).find((t) => t.request_id === requestId)
      if (previous) {
        if (!sameAssignment(previous)) return fail("request_id was already used for a different assignment.")
        if (previous.dispatch_state === "dispatching")
          return fail(
            `Task ${previous.task_id} has an uncertain dispatch outcome; inspect its messages before creating another assignment.`,
          )
        if (previous.dispatch_state === "failed")
          return fail(`Task ${previous.task_id} assignment failed: ${previous.blocker}`)
        return pass(`Task ${previous.task_id} already assigned; no duplicate message sent.`, {
          task_id: previous.task_id,
          task: previous,
          replayed: true,
        })
      }
    }
    const agent = state.agents.find((a) => a.id === agentId)
    if (!agent) return fail(`Unknown agent "${agentId}".`)
    // Check remote authorization before dispatch.
    const agentNode = state.nodes.find((n) => n.id === agent.node_id)
    if (agentNode && agentNode.kind === "remote") {
      const grantCheck = assertRemoteActionAllowed(
        state,
        { node_id: agentNode.id, action: "tasks" },
        { ca: this.ca(), projectDir: this.deps.projectDir },
      )
      if (!grantCheck.ok) {
        await this.deps.withLock(() => {
          const fresh = this.deps.loadOrchestrator()
          pushEvent(fresh, {
            kind: "orchestration",
            type: "trust_denied",
            message: `Remote task assignment denied for node ${agentNode.id}: ${grantCheck.reason}`,
            agent_id: agent.id,
            node_id: agentNode.id,
            task_id: null,
          })
          this.deps.saveOrchestrator(fresh)
          return 0
        })
        return { ok: false, message: `Remote task assignment denied (${grantCheck.reason}).` }
      }
      return unsupported(
        "Remote task dispatch is unavailable. The coordinator has no authenticated remote runtime transport.",
      )
    }
    if (agent.status !== "running" && agent.status !== "idle") {
      return fail(`Agent ${agent.name} is ${agent.status}; only running/idle agents can be assigned tasks.`)
    }
    if (agent.host_session_id === null) {
      return fail(`Agent ${agent.name} has no live session (not spawned or stopped).`)
    }

    // Journal the operation BEFORE the side effect. An interrupted dispatch
    // stays visibly uncertain; an idempotency key never blindly repeats it.
    const assigned = await this.deps.withLock(() => {
      const fresh = this.deps.loadOrchestrator()
      const channelState = this.deps.loadChannelEngineState()
      if (fresh.recovery_required || channelState.recovery_required)
        return fail("Recover project state before assigning tasks.")
      if (containsCredential(body, fresh.trust.owner_confirm_token))
        return fail("Remove the owner credential from this assignment.")
      fresh.tasks = journalTasks(fresh, channelState)
      if (requestId !== null && fresh.tasks.some((t) => t.reassignments?.some((r) => r.request_id === requestId)))
        return fail("request_id was already used for a task handoff; use a distinct assignment operation id.")
      const previous =
        requestId === null ? undefined : readTasks(fresh, channelState).find((t) => t.request_id === requestId)
      if (previous) {
        if (!sameAssignment(previous)) return fail("request_id was already used for a different assignment.")
        if (previous.dispatch_state === "dispatching")
          return fail(
            `Task ${previous.task_id} has an uncertain dispatch outcome; inspect its messages before creating another assignment.`,
          )
        if (previous.dispatch_state === "failed")
          return fail(`Task ${previous.task_id} assignment failed: ${previous.blocker}`)
        return pass(`Task ${previous.task_id} already assigned; no duplicate message sent.`, {
          task_id: previous.task_id,
          task: previous,
          replayed: true,
        })
      }
      if (this.halted(fresh)) return stopped()
      const capacityIssue = taskCapacityIssue(fresh.tasks, fresh.journal_capacity, 1)
      if (capacityIssue) return fail(capacityIssue)
      const currentAgent = fresh.agents.find((a) => a.id === agentId)
      if (
        !currentAgent ||
        currentAgent.lifecycle_operation ||
        !["running", "idle"].includes(currentAgent.status) ||
        currentAgent.host_session_id === null
      )
        return fail("Agent changed or disconnected; reload and reconnect before assigning work.")
      if (staleAgent(body, currentAgent) || !sameManagedIdentity(currentAgent, agent)) return changedAgent()
      if (body.channel_id !== undefined && body.channel_id !== channelState.channels?.[channel]?.id)
        return fail("Channel identity changed. Review the assignment before continuing.")
      const currentNode = fresh.nodes.find((n) => n.id === currentAgent.node_id)
      if (!currentNode) return fail("Agent node is unavailable; reconnect before assigning work.")
      if (currentNode.kind !== "local" || currentAgent.node_id !== fresh.local_node_id)
        return unsupported("Remote task dispatch is unavailable. Choose a local managed agent.")
      const issue = managedAgentIssue(fresh, currentAgent, this.deps.projectDir)
      if (issue) return unsupported(issue)
      const recipient = taskRecipient(channelState, currentAgent, channel)
      if (!recipient) return fail("Link the selected agent to this channel in its own worktree before assigning work.")
      const now = Date.now()
      const taskRecord: TaskRecord = {
        ...metadata,
        task_id: newTaskId(),
        owner: agentId,
        recipient_session_id: recipient,
        ownership_mode: "advisory",
        execution_state: "ready",
        delivery_state: "unknown",
        acknowledged_at: null,
        dispatch_state: "dispatching",
        blocker: null,
        message_id: null,
        related_message_ids: [],
        artifacts: [],
        evidence: [],
        review: null,
        review_rounds: 0,
        assigned_at: now,
        updated_at: now,
        revision: 1,
        request_id: requestId as string | null,
        request_fingerprint: requestFingerprint,
        request_target: {
          channel_id: channelState.channels![channel]!.id,
          agent_revision: managedRevision(currentAgent),
        },
        legacy: false,
      }
      const sizeIssue = dispatchSizeIssue(taskDispatchContent(taskRecord))
      if (sizeIssue) return fail(sizeIssue)
      const blockers = dependencyBlockers(taskRecord, fresh.tasks)
      if (blockers.length)
        return fail(`Dependencies must be verified complete before assignment: ${blockers.join(", ")}.`)
      const conflicts = ownershipConflicts(taskRecord.ownership, fresh.tasks)
      if (conflicts.length && task["allow_ownership_conflict"] !== true)
        return fail(
          `Advisory ownership overlaps active tasks ${conflicts.join(", ")}; review the overlap and explicitly set allow_ownership_conflict to continue.`,
        )
      fresh.tasks.push(taskRecord)
      const sent = commitTaskDispatch(this.deps, fresh, channelState, taskRecord, currentAgent)
      if (!sent.ok) return fail(`${sent.message} (task ${taskRecord.task_id})`)
      return pass(`Task ${taskRecord.task_id} assigned to ${currentAgent.name}.`, {
        task_id: taskRecord.task_id,
        agent_id: currentAgent.id,
        channel,
        task: publicTask(taskRecord),
        ownership_conflicts: conflicts,
      })
    })
    if (!assigned.ok || (assigned.data as { replayed?: boolean } | undefined)?.replayed) return assigned
    const taskId = (assigned.data as { task_id: string }).task_id
    this.deps.feed.emit({
      type: "task_assigned",
      message: `Task ${taskId} (${title}) assigned to ${agent.name} via channel ${channel}.`,
      agent_id: agent.id,
      task_id: taskId,
      kind: "channel_notice",
    })
    return assigned
  }

  /**
   * Delivery is derived from envelopes; execution comes ONLY from durable
   * backend transitions. Legacy replies never imply successful execution.
   */
  private taskSnapshot() {
    const state = this.deps.loadOrchestrator()
    const engineState = this.deps.loadChannelEngineState()
    const retiredWithdrawals = new Set(
      (state.tasks ?? [])
        .filter(
          (t) =>
            t.message_id &&
            !engineState.messages[t.message_id] &&
            t.assignment_digest &&
            engineState.task_delivery_receipts?.[t.assignment_digest] === "withdrawn",
        )
        .map((t) => t.task_id),
    )
    const views = readTasks(state, engineState)
    const constraints = indexTaskConstraints(views)
    const project = (t: TaskRecord, preview?: BoardConflicts) => ({
      ...t,
      assignment_withdrawn:
        retiredWithdrawals.has(t.task_id) ||
        (t.delivery_state === "failed" &&
          !!t.message_id &&
          engineState.messages[t.message_id]?.delivery_status === "rejected" &&
          engineState.messages[t.message_id]?.delivery_error === withdrawnReason),
      // Backward compatible delivery alias; clients must label it Delivery.
      status: t.delivery_state === "acknowledged" ? "acked" : t.delivery_state,
      dependency_blockers: dependencyBlockers(t, views, constraints),
      ...(preview ?? { ownership_conflicts: ownershipConflicts(t.ownership, views, t.task_id, constraints) }),
    })
    return { state, engineState, tasks: views, constraints, project }
  }
  listTasks(
    args: Record<string, unknown> = {},
    scope?: ContextScope,
    transport?: "mcp",
    fullListBytes?: number,
  ): ApiResult {
    const { tasks, engineState, state, constraints, project } = this.taskSnapshot()
    if (engineState.recovery_required || state.recovery_required)
      return fail("Recover the project state before reading tasks.")
    const access = scope && memberTaskAccess(scope, engineState, this.deps.projectDir)
    const visible = access ? tasks.filter(access.owns) : tasks
    if (args.view === "board" && (!scope || transport === "mcp")) {
      if (access && !access.hasAccess) return fail("Refresh the current pinned membership before reading tasks.")
      const conflicts = boardConflictPreviews(tasks, visible, constraints)
      const rows = visible.map((t) => project(t, conflicts.get(t.task_id)!))
      if (transport !== "mcp") return taskBoardPage(rows, args)
      const secrets = [state.trust.owner_confirm_token, this.deps.servePassword()]
      return taskBoardPage(rows, args, {
        binding: JSON.stringify([this.deps.projectDir, scope ? [scope.session_id, scope.host_session_id] : "admin"]),
        member: !!scope,
        clean: (value) => displayEvent(value, secrets),
      })
    }
    if (fullListBytes === undefined) return pass("ok", { tasks: visible.map((t) => project(t)) })

    // Count the complete visible JSON before transport redaction and framing.
    // Overlapping claims can add millions of IDs. Stop projecting on the
    // first row that cannot fit, without returning an incomplete list.
    const rows: ReturnType<typeof project>[] = []
    const result = pass("ok", { tasks: rows })
    const tooLarge = {
      ok: false,
      code: "response_unavailable",
      message:
        "The full task list exceeds the response limit. Use view=board and pass each next_offset as offset with its snapshot, or run opencomms task list --board.",
    }
    let remaining = fullListBytes - Buffer.byteLength(JSON.stringify(result))
    if (!Number.isSafeInteger(remaining) || remaining < 0) return tooLarge
    for (const task of visible) {
      const row = project(task)
      remaining -= Buffer.byteLength(JSON.stringify(row)) + (rows.length ? 1 : 0)
      if (remaining < 0) return tooLarge
      rows.push(row)
    }
    return result
  }

  /** A page cursor never confers authority. Repeat the pinned read before
   * deriving the requested response from the caller's visible transcript. */
  getTaskTranscript(args: Record<string, unknown>, scope: ContextScope | undefined, limit: number): ApiResult {
    if (typeof args.task_id !== "string" || !args.task_id.trim())
      return { ok: false, code: "invalid_input", message: "Choose a task ID." }
    return taskTranscript(this.getTask(args.task_id, false, scope), args, this.deps.projectDir, scope, limit)
  }

  getTask(taskId: string, detail = false, scope?: ContextScope, historyArgs?: Record<string, unknown>): ApiResult {
    const { tasks, engineState, state, project } = this.taskSnapshot()
    if (engineState.recovery_required || state.recovery_required)
      return fail("Recover the project state before inspecting a task.")
    const selected = tasks.find((t) => t.task_id === taskId)
    if (scope && (!selected || !memberTaskAccess(scope, engineState, this.deps.projectDir).owns(selected)))
      return fail("This task is not assigned to the pinned endpoint.")
    if (!selected) return fail(`Unknown task "${taskId}".`)
    const task = project(selected)
    const messages = engineState.messages
    const related = task.related_message_ids.map((id) => messages[id]).filter((m) => !!m)
    if (scope) {
      // Handoffs carry task evidence, never another channel's transcript.
      const visible = related.filter(
        (m) =>
          m.channel_id === task.channel_id &&
          ((m.recipient_session_id === scope.session_id && m.delivery_recipient === task.recipient_endpoint) ||
            (m.sender_session_id === scope.session_id && m.sender_endpoint === task.recipient_endpoint)),
      )
      return pass("ok", { task, messages: visible })
    }
    // Reads may already project a published envelope as sent. Expose the
    // raw pending receipt only on the local operator's inspection path.
    const recovery = handoffRecovery(
      this.deps.projectDir,
      state,
      engineState,
      state.tasks.find((t) => t.task_id === taskId),
    )
    const dispatch_recovery = dispatchRecovery(
      this.deps.projectDir,
      state,
      engineState,
      state.tasks.find((t) => t.task_id === taskId),
    )
    if (!detail) return pass("ok", { task, messages: related, recovery, dispatch_recovery })
    const window =
      historyArgs && taskHistoryWindow(task, historyArgs, this.deps.projectDir, state.trust.owner_confirm_token)
    if (window && !window.ok) return window
    const history = taskActivity(task, state.events)
    const dispatching =
      !!recovery ||
      !!dispatch_recovery ||
      task.dispatch_state === "dispatching" ||
      task.reassignments?.some((r) => r.dispatch_state === "dispatching")
    const uncertain = uncertainDelivery(task, engineState)
    const stopped = this.halted(state)
    const transitions = taskTransitions[task.execution_state].filter((next) => {
      if (dispatching || (task.dispatch_state === "planned" && next !== "cancelled")) return false
      if (uncertain && ["cancelled", "failed", "verified_complete"].includes(next)) return false
      if (task.dependency_blockers.length && ["assigned", "running", "verified_complete"].includes(next)) return false
      if (next === "review" && task.review_rounds >= task.max_review_rounds) return false
      return !stopped || !["assigned", "running"].includes(next)
    })
    const handoff =
      (task.reassignments?.length ?? 0) < MAX_TASK_REASSIGNMENTS &&
      task.review_rounds < task.max_review_rounds &&
      !dispatching &&
      !uncertain &&
      !pendingRecovery(task, engineState) &&
      !stopped &&
      ["assigned", "blocked", "review"].includes(task.execution_state) &&
      !task.dependency_blockers.length
    // Running remains an explicit choice for follow-up work. Once this
    // round is spent, neither another review nor a handoff can be scheduled.
    let reviewLimit: string | undefined
    if (
      task.review_rounds >= task.max_review_rounds &&
      (transitions.length || (uncertain && taskTransitions[task.execution_state].length))
    ) {
      const finalReview = task.execution_state === "review"
      const limit = finalReview
        ? "Final review round. Returning to work prevents another review or verified completion."
        : "No review rounds remain."
      const advice = uncertain
        ? "Resolve the original delivery before closing this task."
        : finalReview
          ? "If checks failed, record the failure and plan a follow-up."
          : "Record a failure or cancel and plan a follow-up."
      reviewLimit = `${limit} ${advice} Dependencies stay blocked.`
    }
    const recent = related.slice(-24).map((m) => ({
      message_id: m.message_id,
      message_type: m.message_type,
      delivery_status: m.delivery_status,
      timestamp: m.timestamp,
      correlation_id: m.correlation_id,
      operator_origin: m.operator_origin,
      sender_role: m.sender_role,
      recipient_role: m.recipient_role,
      content: m.content.slice(0, 4096).replace(/[\uD800-\uDBFF]$/, ""),
      truncated: m.content.length > 4096,
    }))
    return pass("ok", {
      task: window ? { ...task, history: window.history } : task,
      ...(window ? { history_page: window.page } : {}),
      recovery,
      dispatch_recovery,
      ...history,
      active_count: tasks.filter((t) => !["verified_complete", "failed", "cancelled"].includes(t.execution_state))
        .length,
      owner_name: state.agents.find((a) => a.id === task.agent_id)?.name,
      assignment_withdrawn: task.assignment_withdrawn,
      transitions,
      review_limit: reviewLimit,
      handoff,
      messages: recent,
      omitted_messages: related.length - recent.length,
    })
  }

  async recoverTask(taskId: string, body: Record<string, unknown>): Promise<ApiResult> {
    if (body.actor_id !== "operator" || body.confirm !== true)
      return {
        ok: false,
        code: "permission_denied",
        message: "Only the local operator may explicitly confirm task recovery.",
      }
    if (containsCredential(body, this.deps.servePassword()))
      return fail("Remove coordinator credentials before requesting task recovery.")
    let writing = false
    try {
      return await this.deps.withLock(() => {
        const state = this.deps.loadOrchestrator()
        if (containsCredential(body, state.trust.owner_confirm_token))
          return fail("Remove owner credentials before requesting task recovery.")
        const reconcile = Object.hasOwn(body, "dispatch_id") ? reconcileDispatch : reconcileTask
        return reconcile(this.deps.projectDir, state, this.deps.loadChannelEngineState(), taskId, body, (updated) => {
          writing = true
          this.deps.saveOrchestrator(updated)
        })
      })
    } catch {
      return writing
        ? {
            ok: false,
            code: "outcome_uncertain",
            message: Object.hasOwn(body, "dispatch_id")
              ? "Assignment recovery write is uncertain. Inspect the task and dispatch receipt before retrying the identical decision."
              : "Handoff recovery write is uncertain. Inspect the same task and handoff receipt before retrying the identical decision.",
          }
        : {
            ok: false,
            code: "temporarily_unavailable",
            message: "Cannot inspect the project journals. Check storage and reload the task.",
          }
    }
  }

  async transitionTask(taskId: string, body: Record<string, unknown>): Promise<ApiResult> {
    if (containsCredential(body, this.deps.servePassword()))
      return fail("Task reports must not contain the coordinator credential; remove it before recording evidence.")
    const result = await this.deps.withLock(() => {
      const state = this.deps.loadOrchestrator()
      const engine = this.deps.loadChannelEngineState()
      if (state.recovery_required || engine.recovery_required)
        return fail("Recover the project state before changing a task.")
      if (containsCredential(body, state.trust.owner_confirm_token))
        return fail("Remove the owner credential from this task report.")
      state.tasks = journalTasks(state, engine)
      const task = state.tasks.find((t) => t.task_id === taskId)
      if (!task) return fail(`Unknown task "${taskId}".`)
      if (task.dispatch_checkpoint)
        return fail("Inspect and resolve the pending initial assignment before updating execution.")
      if (task.reassignments?.some((r) => r.dispatch_state === "dispatching"))
        return fail("Task handoff outcome is uncertain; inspect its delivery before updating execution.")
      if (this.halted(state) && ["assigned", "running"].includes(String(body["state"]))) return stopped()
      const terminal = ["cancelled", "failed", "verified_complete"].includes(String(body["state"]))
      if (terminal && uncertainDelivery(task, engine))
        return fail("An assignment is in-flight or uncertain. Reconcile host delivery before closing this task.")
      if (body.actor_id !== "operator" && body.actor_id === task.owner) {
        const channel = engine.channels?.[task.channel]
        const matches = channel?.members.filter((m) => m.session_id === task.recipient_session_id)
        const member = matches?.[0]
        if (
          channel?.id !== task.channel_id ||
          channel?.lifecycle !== "active" ||
          matches?.length !== 1 ||
          !member ||
          member.stale ||
          !task.recipient_endpoint ||
          handoverRecipient(member) !== task.recipient_endpoint
        )
          return fail("Task membership changed. Ask the operator to inspect the original assignment.")
      }
      if (body.state === "verified_complete") {
        const submitted = body.review as { reviewer?: unknown } | undefined
        const reviewer = submitted?.reviewer ?? task.review?.reviewer
        if (typeof reviewer === "string" && reviewerContributed(task, reviewer, state.agents))
          return fail(
            "Completion requires an independent reviewer. Current and previous contributors cannot review their own work under a name or session alias.",
          )
      }
      const display = this.deps.displayTaskText
      const submitted = display ? operatorSubmission(task, body, display(state.trust.owner_confirm_token)) : body
      if (typeof submitted === "string") return fail(submitted)
      const previous = task.history
      const error = transitionTaskRecord(task, submitted, state.tasks)
      if (error) return fail(`${error} (task ${taskId})`)
      let notice = ""
      if (previous && task.history && task.history.length <= previous.length && oversizedHistory(previous)) {
        try {
          const backup = new OrchestratorStore(this.deps.projectDir).backup(state)
          notice = " A private backup preserves the oversized task history."
          pushEvent(state, {
            kind: "orchestration",
            type: "task_history_preserved",
            message: "Previous task history preserved before applying retention in " + backup.file,
            agent_id: null,
            node_id: null,
            task_id: taskId,
          })
        } catch {
          return fail(
            "Could not verify a backup of the original task history. Check storage and run opencomms backup --store orchestrator before retrying.",
          )
        }
      }
      // Commit queue revocation first. An interruption cannot leave a task
      // marked terminal while its pending envelope can still execute.
      if (terminal && revokePending(engine, task.recipient_session_id, task.message_id)) {
        this.deps.saveChannelEngineState(engine)
        if (task.acknowledged_at === null) task.delivery_state = "failed"
      }
      this.deps.saveOrchestrator(state)
      return pass(`Task ${taskId} is ${task.execution_state}.` + notice, { task: publicTask(task) })
    })
    if (result.ok) this.deps.feed.emit({ type: "task_execution_changed", message: result.message, task_id: taskId })
    return result
  }

  /** Explicit operator handoff. No automatic fallback, worker replacement, or replay of uncertain delivery. */
  async reassignTask(taskId: string, body: Record<string, unknown>): Promise<ApiResult> {
    if (body["actor_id"] !== "operator") return fail("Only the local operator can reassign a task.")
    const agentId = typeof body["agent_id"] === "string" ? body["agent_id"].trim() : ""
    const requestId = typeof body["request_id"] === "string" ? body["request_id"] : ""
    const reason = typeof body["reason"] === "string" ? body["reason"].trim() : ""
    if (!agentId || !/^[A-Za-z0-9_-]{1,128}$/.test(requestId) || !reason || reason.length > 4_000)
      return fail(
        "Reassignment requires agent_id, request_id (1–128 identifier characters), expected_revision, and an actionable reason (1–4,000 characters).",
      )
    if (
      body["channel"] !== undefined &&
      (typeof body["channel"] !== "string" || !validTaskChannel(body["channel"].trim()))
    )
      return fail("channel must name an existing linked channel.")
    if (containsCredential(body, this.deps.servePassword()))
      return fail("Task handoffs must not contain coordinator credentials.")
    const fingerprint = createHash("sha256")
      .update(
        JSON.stringify({
          task_id: taskId,
          agent_id: agentId,
          channel: body["channel"] ?? null,
          expected_revision: body["expected_revision"],
          reason,
          handoff_confirmed: body["handoff_confirmed"] === true,
          allow_ownership_conflict: body["allow_ownership_conflict"] === true,
        }),
      )
      .digest("hex")
    const result = await this.deps.withLock(() => {
      const state = this.deps.loadOrchestrator()
      const engine = this.deps.loadChannelEngineState()
      if (state.recovery_required || engine.recovery_required)
        return fail("Recover project state before handing off work.")
      if (containsCredential(body, state.trust.owner_confirm_token))
        return fail("Remove the owner credential from this task handoff.")
      state.tasks = journalTasks(state, engine)
      const task = state.tasks.find((t) => t.task_id === taskId)
      if (!task) return fail(`Unknown task "${taskId}".`)
      for (const existing of state.tasks) {
        const previous = existing.reassignments?.find((r) => r.request_id === requestId)
        if (previous) {
          if (
            existing.task_id !== taskId ||
            previous.request_fingerprint !== fingerprint ||
            targetChanged(body, previous.request_target)
          )
            return fail("request_id was already used for a different handoff.")
          if (previous.dispatch_state === "dispatching") {
            // A repeated operation ID can retrieve the proven queue receipt.
            // It cannot approve the pending journal change or release delivery.
            const recovery = handoffRecovery(this.deps.projectDir, state, engine, existing)
            if (recovery?.confirm_queued.allowed && recovery.handoff_request_id === previous.request_id)
              return pass("Replacement queued. Delivery is on hold for operator recovery. No duplicate work sent.", {
                task: existing,
                reassignment: previous,
                replayed: true,
                recovery,
              })
            return fail(`Task ${taskId} handoff outcome is uncertain; inspect host messages before replay.`)
          }
          if (previous.dispatch_state === "failed") return fail(`Task ${taskId} handoff failed: ${previous.blocker}`)
          return pass("Task handoff already recorded; no duplicate work sent.", {
            task: existing,
            reassignment: previous,
            replayed: true,
          })
        }
        if (existing.request_id === requestId)
          return fail("request_id was already used for a task assignment; use a distinct handoff operation id.")
      }
      if (this.halted(state)) return stopped()
      if (body["expected_revision"] !== task.revision)
        return fail(`Task changed; reload revision ${task.revision} before reassigning.`)
      if (task.reassignments?.some((r) => r.dispatch_state === "dispatching"))
        return fail("Prior handoff outcome is uncertain; inspect delivery before issuing another handoff.")
      if (!["assigned", "blocked", "review"].includes(task.execution_state))
        return fail(
          `Task ${taskId} is ${task.execution_state}; hand off only assigned, blocked, or review work after stopping active execution.`,
        )
      if ((task.reassignments?.length ?? 0) >= MAX_TASK_REASSIGNMENTS)
        return fail(
          `Task handoff limit reached (${MAX_TASK_REASSIGNMENTS}); preserve this history and scope follow-up work.`,
        )
      if (task.review_rounds >= task.max_review_rounds)
        return fail(
          "Review round budget exhausted. Decide the current review or fail or cancel this task and scope follow-up work.",
        )
      if (task.owner === agentId) return fail("Task is already owned by this agent.")
      if (uncertainDelivery(task, engine))
        return fail("Host acceptance is uncertain for in-flight work; reconcile that delivery before reassigning.")
      if (pendingRecovery(task, engine))
        return fail(
          "A recovered delivery is queued for its original owner. Reconcile that delivery before reassigning.",
        )
      const channel = typeof body["channel"] === "string" ? body["channel"].trim().toLowerCase() : task.channel
      const current = task.message_id && engine.messages[task.message_id]
      if (
        (task.execution_state !== "assigned" ||
          !["queued", "failed", "stale"].includes(task.delivery_state) ||
          (!!current && hasDeliveryDecision(engine, current.message_id)) ||
          (task.delivery_state === "queued" &&
            !unattemptedSource(
              task,
              engine,
              state.agents.find((a) => a.id === task.owner),
              channel,
            ))) &&
        body["handoff_confirmed"] !== true
      )
        return fail(
          "Confirm the previous owner has stopped this work with handoff_confirmed before transferring a received assignment.",
        )
      const agent = state.agents.find((a) => a.id === agentId)
      if (!agent || agent.lifecycle_operation || !["running", "idle"].includes(agent.status) || !agent.host_session_id)
        return fail("Choose a running or idle agent with a live linked host session.")
      if (staleAgent(body, agent)) return changedAgent()
      const node = state.nodes.find((n) => n.id === agent.node_id)
      if (!node) return fail("Destination agent node is unavailable.")
      if (node.kind !== "local" || node.id !== state.local_node_id)
        return unsupported("Remote task handoff is unavailable. Choose a local managed agent.")
      const issue = managedAgentIssue(state, agent, this.deps.projectDir)
      if (issue) return unsupported(issue)
      if ((agent.member_id ?? agent.host_session_id).length > 200)
        return fail("Destination member ID exceeds the handoff limit.")
      const incompatible = assignmentIssue(
        task,
        agent,
        this.deps.projectDir,
        new Map(state.tasks.map((t) => [t.task_id, t])),
      )
      if (incompatible) return fail(incompatible)
      const blockers = dependencyBlockers(task, state.tasks)
      if (blockers.length) return fail(`Dependencies must be verified complete before handoff: ${blockers.join(", ")}.`)
      const conflicts = ownershipConflicts(task.ownership, state.tasks, taskId)
      if (conflicts.length && body["allow_ownership_conflict"] !== true)
        return fail(
          `Advisory ownership overlaps ${conflicts.join(", ")}; review it and explicitly set allow_ownership_conflict to continue.`,
        )
      if (!validTaskChannel(channel)) return fail("Choose an explicit existing channel for the handoff.")
      const expected = body.channel_id === undefined && channel === task.channel ? task.channel_id : body.channel_id
      if (
        (expected !== undefined && engine.channels?.[channel]?.id !== expected) ||
        (expected === undefined && channel === task.channel && !task.channel_id)
      )
        return fail(
          "Channel identity changed. Review the handoff and provide the current channel_id before continuing.",
        )
      const now = Date.now()
      const handoff: TaskReassignment = {
        request_id: requestId,
        request_fingerprint: fingerprint,
        ...(engine.channels?.[channel]
          ? { request_target: { channel_id: engine.channels[channel].id, agent_revision: managedRevision(agent) } }
          : {}),
        from_owner: task.owner,
        from_recipient_session_id: task.recipient_session_id,
        from_channel: task.channel,
        from_message_id: task.message_id,
        from_execution_state: task.execution_state,
        from_review: structuredClone(task.review),
        from_blocker: task.blocker,
        to_owner: agentId,
        to_recipient_session_id: agent.member_id ?? agent.host_session_id,
        to_channel: channel,
        reason,
        handoff_confirmed: body["handoff_confirmed"] === true,
        at: now,
        dispatch_state: "dispatching",
        message_id: null,
        blocker: null,
      }
      const content = taskDispatchContent(
        task,
        `Operator handoff from ${task.owner ?? "unknown"} to ${agent.id}: ${reason}\nOperation: ${requestId}\nRead prior evidence, ownership, and context using task_get(${taskId}) and project_context.`,
      )
      const sizeIssue = dispatchSizeIssue(content)
      if (sizeIssue) return fail(sizeIssue)
      const sent = commitTaskHandoff(this.deps, state, engine, task, agent, handoff, content)
      if (!sent.ok) return fail(`${sent.message} (handoff ${requestId})`)
      return pass(`Task ${taskId} handed to ${agent.name}; existing ownership and evidence retained.`, {
        task,
        reassignment: handoff,
        ownership_conflicts: conflicts,
      })
    })
    if (result.ok && !(result.data as { replayed?: boolean } | undefined)?.replayed)
      this.deps.feed.emit({ type: "task_reassigned", message: result.message, task_id: taskId, agent_id: agentId })
    return result
  }

  listContext(query = "", filters: Record<string, unknown> = {}, scope?: ContextScope): ApiResult {
    return browseContext(this.deps, query === "" ? filters : { ...filters, query }, false, scope)
  }
  /** Saved intent does not claim host availability or authorize launching agents. */
  listTeamTemplates(): ApiResult {
    return pass("ok", { templates: this.deps.loadOrchestrator().team_templates ?? [] })
  }

  async saveTeamTemplate(body: Record<string, unknown>): Promise<ApiResult> {
    if (containsCredential(body, this.deps.servePassword()))
      return fail("Team templates must not contain coordinator credentials.")
    const id = body["id"] ?? newTeamTemplateId()
    const now = Date.now()
    const candidate: unknown = {
      id,
      revision: 1,
      name: body["name"],
      description: body["description"] ?? "",
      entries: body["entries"],
      budgets: body["budgets"],
      created_at: now,
      updated_at: now,
    }
    if (!validTeamTemplate(candidate))
      return fail(
        "Template requires a name, 1–8 unique roles/entry ids, bounded prompts, host/runtime, model pin or null, capability requirements, and valid budgets.",
      )
    const result = await this.deps.withLock(() => {
      const state = this.deps.loadOrchestrator()
      if (containsCredential(body, state.trust.owner_confirm_token))
        return fail("Remove the owner credential from the team template.")
      state.team_templates ??= []
      const previous = state.team_templates.find((t) => t.id === id)
      if (body["id"] !== undefined && !previous)
        return fail(`Unknown team template "${String(id)}"; save without id to create a template.`)
      if (previous && body["expected_revision"] !== previous.revision)
        return fail(`Template changed; reload revision ${previous.revision} before saving.`)
      if (!previous && state.team_templates.length >= MAX_TEAM_TEMPLATES)
        return fail(`Team template limit reached (${MAX_TEAM_TEMPLATES}).`)
      const template: TeamTemplate = {
        ...candidate,
        revision: previous ? previous.revision + 1 : 1,
        created_at: previous?.created_at ?? now,
      }
      state.team_templates = previous
        ? state.team_templates.map((t) => (t.id === id ? template : t))
        : [...state.team_templates, template]
      this.deps.saveOrchestrator(state)
      return pass("Team template saved. Select link or launch explicitly for each entry when applying it.", {
        template,
      })
    })
    if (result.ok)
      this.deps.feed.emit({ type: "team_template_changed", message: "Team template saved; no sessions launched." })
    return result
  }

  async deleteTeamTemplate(templateId: string, body: Record<string, unknown>): Promise<ApiResult> {
    const result = await this.deps.withLock(() => {
      const state = this.deps.loadOrchestrator()
      const template = state.team_templates?.find((t) => t.id === templateId)
      if (!template) return fail(`Unknown team template "${templateId}".`)
      if (body["expected_revision"] !== template.revision)
        return fail(`Template changed; reload revision ${template.revision} before deleting.`)
      state.team_templates = state.team_templates.filter((t) => t.id !== templateId)
      this.deps.saveOrchestrator(state)
      return pass("Saved team template deleted. Existing sessions and tasks remain available.")
    })
    if (result.ok) this.deps.feed.emit({ type: "team_template_changed", message: "Saved team template deleted." })
    return result
  }

  async addContext(body: Record<string, unknown>): Promise<ApiResult> {
    const result = await this.deps.withLock(() => {
      const state = this.deps.loadOrchestrator()
      if (
        containsCredential(body, this.deps.servePassword()) ||
        containsCredential(body, state.trust.owner_confirm_token)
      )
        return fail("Remove coordinator credentials from project context.")
      const saved = appendContext(state, body)
      if (saved.ok && !(saved.data as { replayed: boolean }).replayed) this.deps.saveOrchestrator(state)
      return saved
    })
    if (result.ok && !(result.data as { replayed: boolean }).replayed)
      this.deps.feed.emit({ type: "project_context_changed", message: "Project context recorded." })
    return result
  }

  contextHandoff(filters: Record<string, unknown> = {}, scope?: ContextScope): ApiResult {
    return browseContext(this.deps, filters, true, scope)
  }
}

export function newTaskId(): string {
  return `tsk_${randomBytes(12).toString("hex")}`
}

export function agentSpawnCmdRedacted(state: OrchestratorState): string {
  void state
  return resolveOpencodeBinary()
}

export function localNode(state: OrchestratorState): NodeRecord | null {
  return state.nodes.find((n) => n.id === state.local_node_id) ?? null
}

export function validateForTests(parsed: unknown): { ok: boolean; reason?: string } {
  const result = validateOrchestratorState(parsed)
  return result.ok ? { ok: true } : { ok: false, reason: result.reason }
}

export type { AgentRecord, NodeRecord, OrchestratorState, OrchestrationEvent }
