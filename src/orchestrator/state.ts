/**
 * Project-local orchestrator.json is separate from channel state.
 * Writes atomically replace files under a shared cross-process lock; validation fails closed.
 * Agent ids are keys; host session ids are delivery attributes. The local node is implicit.
 * The owner token never appears in read APIs or agent-facing tools.
 */

import { displayEvent } from "../core/display.js"
import { validNativeSession, validMemberId } from "../core/identity.js"
import { join, resolve } from "node:path"
import { createPrivateFile, ensurePrivateDirectory } from "../core/atomic-file.js"
import {
  loadDocument,
  saveDocument,
  restoreDocument,
  projectBinding,
  backupDocument,
  currentRevisionWitness,
  revisionWitness,
} from "../core/document.js"
import { withProjectLock, LOCK_TIMEOUT_MS, LOCK_STALE_MS } from "../core/project-lock.js"
import { randomBytes, createHash } from "node:crypto"
import {
  TASK_SCHEMA_VERSION,
  validTask,
  validContext,
  validContextHistory,
  type TaskRecord,
  type ProjectContextRecord,
} from "./tasks.js"
import { EXTENDED_JOURNAL, taskLimit, contextLimit, availableSlots, type JournalCapacity } from "./journal-limits.js"
import { validWorkflowGraph } from "./workflows.js"
import {
  TEAM_TEMPLATE_SCHEMA_VERSION,
  MAX_TEAM_TEMPLATES,
  validTeamTemplate,
  type TeamTemplate,
} from "./team-templates.js"

export const ORCHESTRATOR_FILE = "orchestrator.json"
export const ORCHESTRATOR_SCHEMA_VERSION = 1
export const ORCH_LOCK_TIMEOUT_MS = LOCK_TIMEOUT_MS
export const ORCH_LOCK_STALE_MS = LOCK_STALE_MS

export const MAX_ORCHESTRATOR_EVENTS = 500

export const MAX_ORCHESTRATOR_AGENTS = 64

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function newAgentId(): string {
  return `agt_${randomBytes(12).toString("hex")}`
}
export function newNodeId(): string {
  return `node_${randomBytes(12).toString("hex")}`
}
/** Stable local-node id: derived from the worktree path (same dir = same id). */
export function localNodeIdFor(worktree: string): string {
  return `node_local_${createHash("sha256").update(worktree).digest("hex").slice(0, 16)}`
}

/** One-per-project random secret for owner-only approve/revoke calls. */
export function newConfirmToken(): string {
  return randomBytes(24).toString("base64url")
}

/**
 * Show the short-lived, one-time code to the owner; persist only its hash.
 * The alphabet omits ambiguous characters for out-of-band manual entry.
 */
export function newPairingCode(): { raw: string; hash: string } {
  const alphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"
  const bytes = randomBytes(8)
  let raw = ""
  for (const b of bytes) raw += alphabet[b % alphabet.length]
  return { raw, hash: createHash("sha256").update(raw).digest("hex") }
}

export const PAIRING_CODE_TTL_MS = 10 * 60_000

export type AgentRuntimeStatus = "starting" | "running" | "idle" | "stale" | "stopped" | "failed"

export type OrchestrationEventKind = "orchestration" | "channel_notice"

export interface OrchestrationEvent {
  seq: number
  at: number
  kind: OrchestrationEventKind
  type: string
  message: string
  agent_id: string | null
  node_id: string | null
  task_id: string | null
}

export interface NodeCapabilities {
  max_agents: number
  runtimes: string[]
  headless: boolean
}

export interface NodeRecord {
  id: string
  name: string
  kind: "local" | "remote"
  platform: string
  status: "online" | "offline" | "pending_approval"
  capabilities: NodeCapabilities
  approved_at: number | null
  approved_by: "owner" | null
  /** Operator-controlled restart; no automatic respawn. */
  restart_policy: "manual" | "auto"
  /** Pinned node public-key fingerprint. */
  fingerprint: string | null

  enrolled_at: number | null

  last_seen: number | null
  /** Persistent or ephemeral tier determines the credential window. */
  trust_tier: "persistent" | "ephemeral"
  /** Grants are checked for each action. */
  grants: string[]
  /** Renewal requires pairing-grade authentication. */
  credential_expires_at: number | null
}

export interface AgentRecord {
  id: string
  name: string
  host: string
  role: string
  role_prompt: string
  runtime: string
  node_id: string
  worktree: string
  status: AgentRuntimeStatus
  /** Bounded, redacted recovery detail from the latest managed observation. */
  status_detail?: string | null
  host_session_id: string | null
  spawn_cmd_redacted: string
  /** At most one immutable designated lead per project. */
  designated: "lead" | null
  channel_ids: string[]
  last_heartbeat: number | null
  created_at: number
  restart_count: number
  model: string | null
  /** Optional idempotency journal for explicitly managed creation. */
  operation_id?: string
  operation_fingerprint?: string
  required_capabilities?: string[]
  /** Routing identity for managed links. The provider's own ID is kept separately. */
  member_id?: string
  /** Owning coordinator for a pending create, stop or restart. Absence is never evidence of exit. */
  lifecycle_owner_pid?: number
  lifecycle_operation?: { id: string; kind: "stop" | "restart"; at: number }
}

export interface TrustState {
  /** Owner-only confirm token (approve/revoke). NEVER returned by read APIs. */
  owner_confirm_token: string
  approved_node_ids: string[]
  pending_pairing_requests: Array<{ node_id: string; requested_at: number }>
  /** Out-of-band, one-time codes; expiry prevents certificate issuance. */
  pairing_codes: Array<{
    code_hash: string
    node_name: string
    expires_at: number
    used_at: number | null
    trust_tier?: "ephemeral" | "persistent"
  }>
}

/** Optional for v1.5 projects. A missing policy grants no automation authority. */
export interface SchedulerSettings {
  enabled: boolean
  paused: boolean
  concurrency: number
  fallback: boolean
  retry_base_ms: number
  max_attempts: number
}

export function defaultSchedulerSettings(): SchedulerSettings {
  return { enabled: false, paused: false, concurrency: 1, fallback: false, retry_base_ms: 5000, max_attempts: 5 }
}

export function validSchedulerSettings(value: unknown): value is SchedulerSettings {
  const integer = (n: unknown, low: number, high: number) =>
    Number.isInteger(n) && Number(n) >= low && Number(n) <= high
  return (
    isRecord(value) &&
    Object.keys(value).every((key) => Object.hasOwn(defaultSchedulerSettings(), key)) &&
    typeof value.enabled === "boolean" &&
    typeof value.paused === "boolean" &&
    typeof value.fallback === "boolean" &&
    integer(value.concurrency, 1, MAX_ORCHESTRATOR_AGENTS) &&
    integer(value.retry_base_ms, 5000, 60000) &&
    integer(value.max_attempts, 1, 5)
  )
}

export interface OrchestratorState {
  project_binding?: string
  recovery_required?: boolean
  orchestrator_schema_version: number
  local_node_id: string
  nodes: NodeRecord[]
  agents: AgentRecord[]
  events: OrchestrationEvent[]
  events_cursor: number
  serve: { port: number | null; password_redacted: boolean }
  trust: TrustState
  /** Additive versioned extension of the existing orchestration store. */
  task_schema_version: number
  journal_capacity?: JournalCapacity
  tasks: TaskRecord[]
  scheduler?: SchedulerSettings
  project_context: ProjectContextRecord[]
  team_template_schema_version: number
  team_templates: TeamTemplate[]
  /** Durable operator emergency state, scoped to this project. */
  coordination?: { stopped: boolean; emergency_paused_channels: string[]; paused_ids?: string[] }
}

export function emptyOrchestratorState(worktree: string): OrchestratorState {
  const localNode: NodeRecord = {
    id: localNodeIdFor(worktree),
    name: "local",
    kind: "local",
    platform: process.platform,
    status: "online",
    capabilities: { max_agents: 8, runtimes: [], headless: false },
    approved_at: Date.now(),
    approved_by: "owner",
    restart_policy: "manual",
    fingerprint: null,
    enrolled_at: null,
    last_seen: null,
    trust_tier: "persistent",
    grants: ["spawn", "tasks"],
    credential_expires_at: null,
  }
  return {
    orchestrator_schema_version: ORCHESTRATOR_SCHEMA_VERSION,
    local_node_id: localNode.id,
    nodes: [localNode],
    agents: [],
    events: [],
    events_cursor: 0,
    serve: { port: null, password_redacted: true },
    task_schema_version: TASK_SCHEMA_VERSION,
    tasks: [],
    project_context: [],
    team_template_schema_version: TEAM_TEMPLATE_SCHEMA_VERSION,
    team_templates: [],
    trust: {
      owner_confirm_token: newConfirmToken(),
      approved_node_ids: [],
      pending_pairing_requests: [],
      pairing_codes: [],
    },
  }
}

const AGENT_ID_PATTERN = /^agt_[0-9a-f]{24}$/
const NODE_ID_PATTERN = /^node_[A-Za-z0-9_-]{1,64}$/
const ROLE_PATTERN = /^[A-Za-z][A-Za-z0-9 _-]{0,31}$/
const AGENT_STATUSES: readonly string[] = ["starting", "running", "idle", "stale", "stopped", "failed"]

function isValidNode(n: unknown): boolean {
  if (!isRecord(n)) return false
  const policy = n["restart_policy"]
  const tier = n["trust_tier"]
  return (
    typeof n["id"] === "string" &&
    NODE_ID_PATTERN.test(n["id"]) &&
    typeof n["name"] === "string" &&
    (n["kind"] === "local" || n["kind"] === "remote") &&
    typeof n["platform"] === "string" &&
    (n["status"] === "online" || n["status"] === "offline" || n["status"] === "pending_approval") &&
    isRecord(n["capabilities"]) &&
    (policy === undefined || policy === "manual" || policy === "auto") &&
    (typeof n["fingerprint"] === "string" || n["fingerprint"] === null) &&
    (typeof n["enrolled_at"] === "number" || n["enrolled_at"] === null) &&
    (typeof n["last_seen"] === "number" || n["last_seen"] === null) &&
    (tier === undefined || tier === "persistent" || tier === "ephemeral") &&
    (n["grants"] === undefined || (Array.isArray(n["grants"]) && n["grants"].every((g) => typeof g === "string"))) &&
    (typeof n["credential_expires_at"] === "number" || n["credential_expires_at"] === null)
  )
}

const nonNegativeInteger = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0
function isValidAgent(a: unknown): boolean {
  if (!isRecord(a)) return false
  const designated = a["designated"]
  return (
    typeof a["id"] === "string" &&
    AGENT_ID_PATTERN.test(a["id"]) &&
    typeof a["name"] === "string" &&
    typeof a.role_prompt === "string" &&
    nonNegativeInteger(a.created_at) &&
    (a.last_heartbeat === undefined || a.last_heartbeat === null || nonNegativeInteger(a.last_heartbeat)) &&
    (a.restart_count === undefined || nonNegativeInteger(a.restart_count)) &&
    (a.model === undefined ||
      a.model === null ||
      (typeof a.model === "string" && a.model.length <= 512 && !/[\x00-\x1f\x7f]/.test(a.model))) &&
    typeof a["host"] === "string" &&
    typeof a["role"] === "string" &&
    ROLE_PATTERN.test(a["role"]) &&
    typeof a["runtime"] === "string" &&
    typeof a["node_id"] === "string" &&
    NODE_ID_PATTERN.test(a["node_id"]) &&
    typeof a["worktree"] === "string" &&
    typeof a["status"] === "string" &&
    AGENT_STATUSES.includes(a["status"]) &&
    (a["status_detail"] === undefined ||
      a["status_detail"] === null ||
      (typeof a["status_detail"] === "string" && a["status_detail"].length <= 2_000)) &&
    (validNativeSession(a["host_session_id"]) || a["host_session_id"] === null) &&
    typeof a["spawn_cmd_redacted"] === "string" &&
    (designated === "lead" || designated === null) &&
    Array.isArray(a["channel_ids"]) &&
    a["channel_ids"].every((id: unknown) => typeof id === "string" && id.length <= 200) &&
    (a["member_id"] === undefined ||
      (validMemberId(a["member_id"]) && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(a["member_id"]))) &&
    (a["lifecycle_owner_pid"] === undefined ||
      ((a.status === "starting" || a.lifecycle_operation !== undefined) &&
        Number.isSafeInteger(a.lifecycle_owner_pid) &&
        Number(a.lifecycle_owner_pid) > 0 &&
        Number(a.lifecycle_owner_pid) <= 0x7fffffff)) &&
    (a["lifecycle_operation"] === undefined ||
      (isRecord(a["lifecycle_operation"]) &&
        typeof a["lifecycle_operation"].id === "string" &&
        /^[A-Za-z0-9_-]{1,128}$/.test(a["lifecycle_operation"].id) &&
        (a["lifecycle_operation"].kind === "stop" || a["lifecycle_operation"].kind === "restart") &&
        nonNegativeInteger(a["lifecycle_operation"].at))) &&
    (a["operation_id"] === undefined ||
      (typeof a["operation_id"] === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(a["operation_id"]))) &&
    (a["operation_fingerprint"] === undefined ||
      (typeof a["operation_fingerprint"] === "string" && /^[0-9a-f]{64}$/.test(a["operation_fingerprint"]))) &&
    (a["required_capabilities"] === undefined ||
      (Array.isArray(a["required_capabilities"]) &&
        a["required_capabilities"].length <= 16 &&
        a["required_capabilities"].every(
          (cap: unknown) => typeof cap === "string" && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(cap),
        )))
  )
}

function isValidEvent(e: unknown): boolean {
  if (!isRecord(e)) return false
  return (
    typeof e["seq"] === "number" &&
    typeof e["at"] === "number" &&
    (e["kind"] === "orchestration" || e["kind"] === "channel_notice") &&
    typeof e["type"] === "string" &&
    typeof e["message"] === "string" &&
    (typeof e["task_id"] === "string" || e["task_id"] === null)
  )
}

/**
 * Fail-closed validation (mirrors src/core/store.ts validateState): a forged
 * or stale orchestrator file is rejected outright, never partially trusted.
 */
export function validateOrchestratorState(
  parsed: unknown,
): { ok: true; state: OrchestratorState } | { ok: false; reason: string } {
  if (!isRecord(parsed)) return { ok: false, reason: "orchestrator root is not an object" }
  if (parsed["orchestrator_schema_version"] !== ORCHESTRATOR_SCHEMA_VERSION) {
    return {
      ok: false,
      reason: `orchestrator_schema_version mismatch: expected ${ORCHESTRATOR_SCHEMA_VERSION}, got ${String(parsed["orchestrator_schema_version"])}`,
    }
  }
  if (parsed.recovery_required !== undefined) return { ok: false, reason: "invalid recovery state" }
  const nodes = parsed["nodes"]
  const agents = parsed["agents"]
  const events = parsed["events"]
  const trust = parsed["trust"]
  if (!Array.isArray(nodes) || !nodes.every((n) => isValidNode(n))) {
    return { ok: false, reason: "nodes has invalid shape" }
  }
  if (!Array.isArray(agents) || agents.length > MAX_ORCHESTRATOR_AGENTS || !agents.every((a) => isValidAgent(a))) {
    return { ok: false, reason: "agents has invalid shape" }
  }
  if (
    new Set(nodes.map((n) => n.id)).size !== nodes.length ||
    nodes.filter((n) => n.kind === "local").length !== 1 ||
    !nodes.some((n) => n.kind === "local" && n.id === parsed.local_node_id)
  )
    return { ok: false, reason: "invalid or duplicate node identity" }
  if (new Set(agents.map((a) => a.id)).size !== agents.length) return { ok: false, reason: "duplicate agent identity" }
  // At most one agent may be designated lead.
  const designatedLeads = (agents as unknown[]).filter(
    (a) => isRecord(a) && (a as unknown as AgentRecord).designated === "lead",
  )
  if (designatedLeads.length > 1) return { ok: false, reason: "multiple designated lead agents" }
  if (!Array.isArray(events) || !events.every((e) => isValidEvent(e))) {
    return { ok: false, reason: "events has invalid shape" }
  }
  if (!isRecord(trust) || typeof trust["owner_confirm_token"] !== "string") {
    return { ok: false, reason: "trust has invalid shape" }
  }
  if (
    !trust.owner_confirm_token ||
    (trust.approved_node_ids !== undefined &&
      (!Array.isArray(trust.approved_node_ids) ||
        !trust.approved_node_ids.every((v) => typeof v === "string" && NODE_ID_PATTERN.test(v)))) ||
    (trust.pairing_codes !== undefined &&
      (!Array.isArray(trust.pairing_codes) ||
        trust.pairing_codes.some(
          (code) =>
            !isRecord(code) ||
            typeof code.code_hash !== "string" ||
            typeof code.node_name !== "string" ||
            !Number.isFinite(code.expires_at) ||
            (code.used_at !== null && !Number.isFinite(code.used_at)) ||
            (code.trust_tier !== undefined && code.trust_tier !== "ephemeral" && code.trust_tier !== "persistent"),
        ))) ||
    (trust.pending_pairing_requests !== undefined &&
      (!Array.isArray(trust.pending_pairing_requests) ||
        trust.pending_pairing_requests.some(
          (r) => !isRecord(r) || typeof r.node_id !== "string" || !Number.isFinite(r.requested_at),
        )))
  )
    return { ok: false, reason: "invalid trust or pairing records" }
  if (!isRecord(parsed["serve"])) return { ok: false, reason: "serve is not an object" }
  const taskVersion = parsed["task_schema_version"]
  const coordination = parsed["coordination"]
  if (
    coordination !== undefined &&
    (!isRecord(coordination) ||
      typeof coordination["stopped"] !== "boolean" ||
      !Array.isArray(coordination["emergency_paused_channels"]) ||
      (coordination.paused_ids !== undefined &&
        (!Array.isArray(coordination.paused_ids) ||
          !coordination.paused_ids.every(
            (id: unknown) => typeof id === "string" && /^chn_[A-Za-z0-9_-]{1,64}$/.test(id),
          ))) ||
      !coordination["emergency_paused_channels"].every(
        (name: unknown) => typeof name === "string" && /^[a-z0-9][a-z0-9-_]{0,63}$/.test(name),
      ))
  )
    return { ok: false, reason: "coordination has invalid shape" }
  if (
    parsed["team_template_schema_version"] !== undefined &&
    parsed["team_template_schema_version"] !== TEAM_TEMPLATE_SCHEMA_VERSION
  )
    return { ok: false, reason: "team_template_schema_version mismatch" }
  const templates = parsed["team_templates"]
  if (
    templates !== undefined &&
    (!Array.isArray(templates) ||
      templates.length > MAX_TEAM_TEMPLATES ||
      !templates.every(validTeamTemplate) ||
      new Set(templates.map((t) => (t as TeamTemplate).id)).size !== templates.length)
  )
    return { ok: false, reason: "team_templates has invalid shape" }
  if (taskVersion !== undefined && taskVersion !== TASK_SCHEMA_VERSION)
    return { ok: false, reason: "task_schema_version mismatch" }
  const capacity = parsed.journal_capacity
  if (capacity !== undefined && (capacity !== EXTENDED_JOURNAL || taskVersion !== TASK_SCHEMA_VERSION))
    return { ok: false, reason: "invalid journal capacity version" }
  if (parsed.scheduler !== undefined && !validSchedulerSettings(parsed.scheduler))
    return { ok: false, reason: "scheduler has invalid settings" }
  if (
    parsed["tasks"] !== undefined &&
    (!Array.isArray(parsed["tasks"]) ||
      parsed["tasks"].length > taskLimit(capacity) ||
      !parsed["tasks"].every(validTask) ||
      availableSlots(parsed["tasks"], capacity) < 0)
  )
    return { ok: false, reason: "tasks has invalid shape" }
  if (
    parsed["project_context"] !== undefined &&
    (!Array.isArray(parsed["project_context"]) ||
      parsed["project_context"].length > contextLimit(capacity) ||
      !parsed["project_context"].every(validContext))
  )
    return { ok: false, reason: "project_context has invalid shape" }
  if (
    Array.isArray(parsed["tasks"]) &&
    new Set(parsed["tasks"].map((t) => (t as TaskRecord).task_id)).size !== parsed["tasks"].length
  )
    return { ok: false, reason: "duplicate task ids" }
  if (
    Array.isArray(parsed.project_context) &&
    !validContextHistory(
      parsed.project_context as ProjectContextRecord[],
      Array.isArray(parsed.tasks) ? (parsed.tasks as TaskRecord[]) : [],
    )
  )
    return { ok: false, reason: "invalid project context references" }
  if (Array.isArray(parsed.tasks) && !validWorkflowGraph(parsed.tasks as TaskRecord[]))
    return { ok: false, reason: "invalid workflow sequence" }
  return { ok: true, state: parsed as unknown as OrchestratorState }
}

/** Backfill optional fields on freshly-read state (additive evolution). */
export function backfillOrchestratorState(state: OrchestratorState): void {
  state.task_schema_version ??= TASK_SCHEMA_VERSION
  state.tasks ??= []
  state.project_context ??= []
  state.team_template_schema_version ??= TEAM_TEMPLATE_SCHEMA_VERSION
  state.team_templates ??= []
  for (const agent of state.agents) {
    if (agent.designated === undefined) agent.designated = null
    if (!Array.isArray(agent.channel_ids)) agent.channel_ids = []
    if (typeof agent.last_heartbeat !== "number") agent.last_heartbeat = null
    if (typeof agent.restart_count !== "number" || !Number.isFinite(agent.restart_count)) agent.restart_count = 0
    if (typeof agent.model !== "string") agent.model = null
  }
  for (const node of state.nodes) {
    // Legacy nodes retain manual restart.
    if (node.restart_policy !== "manual" && node.restart_policy !== "auto") node.restart_policy = "manual"
    // Legacy identities default to ungranted; only the local node receives full grants.
    if (typeof node.fingerprint !== "string") node.fingerprint = null
    if (typeof node.enrolled_at !== "number") node.enrolled_at = null
    if (typeof node.last_seen !== "number") node.last_seen = null
    if (node.trust_tier !== "persistent" && node.trust_tier !== "ephemeral")
      node.trust_tier = node.kind === "local" ? "persistent" : "ephemeral"
    if (!Array.isArray(node.grants)) node.grants = node.kind === "local" ? ["spawn", "tasks"] : []
    if (typeof node.credential_expires_at !== "number") node.credential_expires_at = null
  }
  if (!Array.isArray(state.trust.pending_pairing_requests)) state.trust.pending_pairing_requests = []
  if (!Array.isArray(state.trust.approved_node_ids)) state.trust.approved_node_ids = []
  if (!Array.isArray((state.trust as unknown as Record<string, unknown>)["pairing_codes"])) {
    ;(state.trust as unknown as Record<string, unknown>)["pairing_codes"] = []
  }
  if (state.serve === undefined || state.serve === null) state.serve = { port: null, password_redacted: true }
}

export interface OrchestratorStoreDeps {
  /** Share StateStore locking; never nest store lock scopes. */
  withLock<T>(fn: () => T): Promise<T>
}

/** Both stores use one project lease, including standalone readers that initialise state. */
export class OrchestratorStore {
  readonly dir: string
  readonly file: string
  readonly projectDir: string
  private readonly binding: string
  constructor(
    projectDir: string,
    private readonly sharedLock: OrchestratorStoreDeps | null = null,
  ) {
    this.projectDir = resolve(projectDir)
    this.binding = projectBinding(this.projectDir)
    this.dir = join(this.projectDir, ".opencomms")
    this.file = join(this.dir, ORCHESTRATOR_FILE)
  }

  async withLock<T>(fn: () => T | Promise<T>): Promise<T> {
    if (this.sharedLock) return await this.sharedLock.withLock(fn)
    return withProjectLock(this.dir, fn)
  }

  private readonly validate = (value: unknown): ReturnType<typeof validateOrchestratorState> => {
    const result = validateOrchestratorState(value)
    if (
      result.ok &&
      (result.state.project_binding !== undefined
        ? result.state.project_binding !== this.binding
        : result.state.local_node_id !== localNodeIdFor(this.projectDir))
    )
      return { ok: false, reason: "orchestration belongs to another project" }
    return result
  }

  // Keep just the current and preceding masks for output already in flight
  // across a rotation. No journal, parsed record or permission is cached.
  #redaction?: { revision: string; values: string[] }

  private rememberMasks(state: OrchestratorState) {
    const revision = revisionWitness(state)
    if (!revision || state.recovery_required) return
    const token = state.trust.owner_confirm_token
    const previous = this.#redaction?.values.find((value) => value !== token)
    this.#redaction = { revision, values: previous ? [token, previous] : [token] }
  }

  /** For output redaction only. Authorisation always reads the project. */
  ownerTokensForRedaction(): string[] {
    if (!this.#redaction || currentRevisionWitness(this.file) !== this.#redaction.revision) this.inspect()
    return this.#redaction?.values.slice() ?? []
  }

  private read(mode: "load" | "inspect"): OrchestratorState | null {
    const result = loadDocument(
      this.file,
      this.validate,
      (reason, kind) => {
        const base = emptyOrchestratorState(this.projectDir)
        base.recovery_required = true
        base.coordination = { stopped: true, emergency_paused_channels: [] }
        pushEvent(base, {
          kind: "orchestration",
          type: "state_" + kind,
          message:
            "Orchestrator document " +
            kind +
            " (" +
            reason +
            "). Original preserved. Restore a verified backup to resume.",
          agent_id: null,
          node_id: null,
          task_id: null,
        })
        return base
      },
      (state) => state.task_schema_version === undefined,
      mode,
    )
    if (result) this.rememberMasks(result)
    return result
  }

  /** Validate existing state without issuing an owner token on disk or writing recovery files. */
  inspect(): OrchestratorState | null {
    const state = this.read("inspect")
    if (state) backfillOrchestratorState(state)
    return state
  }

  load(): OrchestratorState {
    let state = this.read("load")
    if (!state) {
      ensurePrivateDirectory(this.dir)
      const fresh = emptyOrchestratorState(this.projectDir)
      fresh.project_binding = this.binding
      // Never replace another process's newly issued owner token.
      createPrivateFile(this.file, JSON.stringify(fresh))
      state = this.read("load")
      if (!state) throw new Error("Could not initialise orchestration state. Check project permissions.")
    }
    backfillOrchestratorState(state)
    return state
  }

  save(state: OrchestratorState): void {
    if (state.project_binding === undefined && state.local_node_id !== localNodeIdFor(this.projectDir))
      throw new Error("Invalid cross-project orchestration state.")
    state.project_binding ??= this.binding
    saveDocument(this.file, state, this.validate, "orchestrator.pre-tasks-v1.json")
    this.rememberMasks(state)
  }

  backup(source?: OrchestratorState) {
    return backupDocument(this.file, this.validate, source)
  }

  async restore(backup: string, beforeRestore?: () => void): Promise<void> {
    return this.withLock(() =>
      restoreDocument(this.file, backup, this.validate, (state) => {
        beforeRestore?.()
        backfillOrchestratorState(state)
        state.project_binding = this.binding
        state.coordination = { stopped: true, emergency_paused_channels: [] }
        if (state.scheduler) state.scheduler = { ...state.scheduler, enabled: false, paused: true, fallback: false }
        // A restored plan may already have executed in a newer incarnation.
        for (const task of state.tasks) {
          if (!task.schedule) continue
          // An interrupted publication already has an operator-only hold.
          // Its digest covers the revision and schedule. Preserve the exact
          // checkpoint so recovery can still verify it against the live queue.
          if (
            task.dispatch_state === "dispatching" &&
            (task.dispatch_checkpoint || task.reassignments?.some((handoff) => handoff.checkpoint))
          )
            continue
          task.schedule.requires_confirmation = true
          task.revision++
        }
        // A backup may predate revocation. Do not resurrect credentials, grants or sessions.
        state.trust = {
          owner_confirm_token: newConfirmToken(),
          approved_node_ids: [],
          pending_pairing_requests: [],
          pairing_codes: [],
        }
        for (const node of state.nodes)
          if (node.kind === "remote") {
            node.status = "offline"
            node.approved_at = null
            node.approved_by = null
            node.credential_expires_at = null
            node.grants = []
          }
        for (const agent of state.agents)
          if (agent.status !== "stopped" || agent.lifecycle_operation) {
            agent.status = "stopped"
            delete agent.lifecycle_operation
            delete agent.lifecycle_owner_pid
            agent.status_detail = "Restored backup. Verify the host before explicitly resuming."
          }
        pushEvent(state, {
          kind: "orchestration",
          type: "recovered",
          message: "Backup restored. Review host identities, work and trust before resuming.",
          agent_id: null,
          node_id: null,
          task_id: null,
        })
      }),
    )
  }

  /** Hold the project lease until the mutation settles. Keep provider calls outside this section. */
  async update(mutate: (state: OrchestratorState) => unknown): Promise<OrchestratorState> {
    return this.withLock(async () => {
      const state = this.load()
      await mutate(state)
      this.save(state)
      return state
    })
  }
}

export function nextEventSeq(state: OrchestratorState): number {
  const last = state.events[state.events.length - 1]
  return (last?.seq ?? 0) + 1
}

export function pushEvent(state: OrchestratorState, event: Omit<OrchestrationEvent, "seq" | "at">): void {
  const secrets = [state.trust.owner_confirm_token]
  state.events.push({
    ...event,
    type: displayEvent(event.type, secrets, 112),
    message: displayEvent(event.message, secrets),
    seq: nextEventSeq(state),
    at: Date.now(),
  })
  if (state.events.length > MAX_ORCHESTRATOR_EVENTS) {
    state.events = state.events.slice(-MAX_ORCHESTRATOR_EVENTS)
  }
}

export function eventsSince(state: OrchestratorState, since: number): OrchestrationEvent[] {
  return state.events.filter((e) => e.seq > since)
}
