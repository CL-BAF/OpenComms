/**
 * Codex App Server v2, managed-only. Linked interactive Codex sessions never
 * enter this runtime. Read operations never launch or resume a process.
 */
import { isAbsolute, resolve } from "node:path"
import { VERSION } from "../../version.js"
import {
  managedAgentIssue,
  RuntimeUnavailable,
  type AgentHandle,
  type AgentRuntime,
  type SpawnRequest,
  type SpawnResult,
  type PermissionResponse,
  type RuntimeDetectResult,
} from "../runtime.js"
import type { AgentRecord, AgentRuntimeStatus, OrchestratorState } from "../state.js"
import {
  CodexRpc,
  CodexRpcError,
  CODEX_APP_SERVER_BIN,
  identifier,
  nativeExecutable,
  row,
  type Row,
  type RpcId,
  type CodexSpawn,
} from "./codex-transport.js"
import { CodexReceipt } from "./codex-receipts.js"
import { CodexApprovals } from "./codex-approvals.js"

export { CODEX_APP_SERVER_BIN }
export interface CodexUsage {
  total_tokens: number | null
  input_tokens: number | null
  cached_input_tokens: number | null
  cache_write_input_tokens: number | null
  output_tokens: number | null
  reasoning_output_tokens: number | null
}
const summaries = {
  connected: "Codex App Server initialized over local stdio.",
  thread_started: "Managed Codex thread created.",
  thread_resumed: "Recorded managed Codex thread resumed.",
  turn_started: "Codex accepted a managed turn.",
  turn_completed: "Codex completed a managed turn. Task acceptance is separate.",
  turn_failed: "Codex reported a failed turn. Inspect the managed thread before continuing.",
  turn_interrupted: "Codex confirmed interruption of the managed turn.",
  permission_requested: "A managed Codex operation is waiting for operator review.",
  permission_resolved: "The local Codex approval request closed.",
  usage: "Codex reported token usage for this managed thread.",
  disconnected: "The managed Codex transport disconnected. Inspect the recorded thread before resuming.",
  error: "Codex reported a runtime error. Inspect the managed thread.",
} as const
export interface CodexRuntimeEvent {
  agent_id: string
  kind: keyof typeof summaries
  message: string
  thread_id?: string
  turn_id?: string
  usage?: CodexUsage
}
export interface CodexRuntimeOptions {
  projectDir: string
  loadOrchestrator: () => OrchestratorState
  /** Check channel-engine recovery and the durable emergency stop before host effects. */
  canSubmit?: () => boolean
  env?: NodeJS.ProcessEnv
  onEvent?: (event: CodexRuntimeEvent) => void
  requestTimeoutMs?: number
  turnTimeoutMs?: number
  /** Dependency injection for protocol fixtures. Never accepted from a request or project state. */
  spawn?: CodexSpawn
}
export interface CodexHealth {
  configuration_detected: boolean
  configuration_validated: boolean
  runtime_reachable: boolean
  account_reported: boolean
  authentication_verified: boolean
  model_communication_verified: boolean
  model: string | null
  usage: CodexUsage | null
  active_turn_id: string | null
  pending_approvals: number | null
  detail: string
}
export interface CodexThreadSummary {
  agent_id: string
  thread_id: string
  status: "idle" | "active" | "notLoaded" | "systemError"
  model: string | null
}
export interface CodexRuntime extends AgentRuntime {
  runtime: "codex"
  host: "codex"
  detect(): RuntimeDetectResult & CodexHealth
  health(agentId?: string): CodexHealth
  listManagedThreads(): Promise<CodexThreadSummary[]>
  readManagedThread(agentId: string): Promise<CodexThreadSummary>
}
const unsupported = (message: string) => new RuntimeUnavailable(message, "unsupported")
const failure = (error: unknown) => ({
  ok: false as const,
  code: error instanceof RuntimeUnavailable ? error.code : "temporarily_unavailable",
  message:
    error instanceof RuntimeUnavailable
      ? error.message
      : "Codex App Server is unavailable. Check the configured executable and private managed receipts.",
})
const duration = (value: number | undefined, fallback: number) =>
  Number.isFinite(value) ? Math.max(10, Math.min(fallback * 4, Math.trunc(value!))) : fallback

function scopedAgent(opts: CodexRuntimeOptions, id: string) {
  const state = opts.loadOrchestrator()
  const matches = state.agents.filter((a) => a.id === id)
  const agent = matches[0]
  if (
    state.recovery_required ||
    matches.length !== 1 ||
    !agent ||
    !/^agt_[a-f0-9]{24}$/.test(id) ||
    agent.runtime !== "codex" ||
    agent.host !== "codex" ||
    !agent.member_id ||
    !(
      agent.member_id === "managed_" + id ||
      (agent.member_id.startsWith("managed_" + id + "_") &&
        /^[a-f0-9]{12}$/.test(agent.member_id.slice(("managed_" + id + "_").length)))
    ) ||
    typeof agent.role !== "string" ||
    !/^[A-Za-z][A-Za-z0-9 _-]{0,31}$/.test(agent.role) ||
    !isAbsolute(agent.worktree) ||
    managedAgentIssue(state, agent, opts.projectDir) ||
    typeof agent.role_prompt !== "string" ||
    !agent.role_prompt.trim() ||
    agent.role_prompt.length > 16000 ||
    (agent.model !== null && !identifier(agent.model))
  )
    throw unsupported("Select a local managed Codex agent in the exact recorded workspace.")
  return { state, agent }
}

const sameWorkspace = (value: unknown, worktree: string) =>
  typeof value === "string" && isAbsolute(value) && resolve(value) === resolve(worktree)
const sameScope = (a: AgentRecord, b: AgentRecord) =>
  a.id === b.id &&
  a.host === b.host &&
  a.runtime === b.runtime &&
  a.node_id === b.node_id &&
  a.role === b.role &&
  a.role_prompt === b.role_prompt &&
  a.model === b.model &&
  sameWorkspace(a.worktree, b.worktree)
function verifyThread(thread: unknown, agent: AgentRecord, receipt: CodexReceipt, fresh = false): CodexThreadSummary {
  if (
    !row(thread) ||
    !identifier(thread.id) ||
    !identifier(thread.sessionId) ||
    !sameWorkspace(thread.cwd, agent.worktree) ||
    thread.source !== "appServer" ||
    thread.ephemeral !== false ||
    thread.forkedFromId != null ||
    thread.parentThreadId != null ||
    (thread.originator != null && thread.originator !== "opencomms") ||
    !row(thread.status) ||
    typeof thread.status.type !== "string" ||
    !["idle", "active", "notLoaded", "systemError"].includes(thread.status.type) ||
    (fresh && thread.id === agent.host_session_id) ||
    (!fresh && (thread.id !== agent.host_session_id || !receipt.matches(thread.id, thread.sessionId, true)))
  )
    throw unsupported("Codex returned an unowned thread or workspace. No turn was submitted.")
  return {
    agent_id: agent.id,
    thread_id: thread.id,
    status: thread.status.type as CodexThreadSummary["status"],
    model: identifier(thread.model) ? thread.model : null,
  }
}

function usageFrom(value: unknown): CodexUsage | null {
  if (!row(value) || !row(value.total)) return null
  const count = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null)
  const total = value.total
  const usage = {
    total_tokens: count(total.totalTokens),
    input_tokens: count(total.inputTokens),
    cached_input_tokens: count(total.cachedInputTokens),
    cache_write_input_tokens: count(total.cacheWriteInputTokens),
    output_tokens: count(total.outputTokens),
    reasoning_output_tokens: count(total.reasoningOutputTokens),
  }
  return Object.values(usage).some((v) => v !== null) ? usage : null
}

const hasAnswer = (item: unknown) =>
  row(item) && item.type === "agentMessage" && typeof item.text === "string" && !!item.text.trim()

const authFailure = (turn: Row) =>
  turn.status === "failed" && row(turn.error) && turn.error.codexErrorInfo === "unauthorized"

/** A fixed-size summary keeps early notifications out of the approval and verification paths. */
interface EarlyEvidence {
  activity?: true
  authFailure?: true
  turn?: string
  terminal?: string
  answer?: true
  error?: true
  usage?: CodexUsage
  model?: string
  invalid?: true
}

class ManagedThread implements AgentHandle {
  readonly rpc: CodexRpc
  /** Preserve a validated host identity if a later policy or journal step fails. */
  created?: SpawnResult
  private readonly approvals: CodexApprovals
  private ready = false
  private readonly openingActivity = new Set<string>()
  private trackingAccount = false
  private starting = false
  private early?: EarlyEvidence
  private closed = false
  private state: AgentRuntimeStatus = "starting"
  private detail?: string
  private threadId?: string
  private sessionId?: string
  private turnId?: string
  private lastTurn?: string
  private answer = false
  private modelVerified = false
  private policy: "never" | "on-request" = "on-request"
  private account = false
  private model: string | null = null
  private usage: CodexUsage | null = null
  private deadline?: ReturnType<typeof setTimeout>
  private interrupted?: { resolve: (ok: boolean) => void }
  private cancelling = false

  constructor(
    private readonly opts: CodexRuntimeOptions,
    readonly agent: AgentRecord,
    readonly receipt: CodexReceipt,
    file: string,
    env: NodeJS.ProcessEnv,
    closed: () => void,
  ) {
    this.rpc = new CodexRpc(
      file,
      agent.worktree,
      env,
      {
        receive: (method, params, id) => this.receive(method, params, id),
        disconnected: (reason) => {
          this.ready = false
          this.approvals.clear()
          clearTimeout(this.deadline)
          this.interrupted?.resolve(false)
          if (!this.closed) {
            this.state = "stale"
            this.detail = reason
            this.emit("disconnected")
          }
        },
        closed,
      },
      duration(opts.requestTimeoutMs, 15000),
      opts.spawn,
    )
    this.approvals = new CodexApprovals(
      this.rpc,
      agent.worktree,
      (turn) =>
        this.policy === "on-request" &&
        !this.cancelling &&
        this.state === "running" &&
        turn === this.turnId &&
        this.authorized(),
      (kind) => this.emit(kind),
    )
  }

  private emit(kind: CodexRuntimeEvent["kind"], turnId = this.turnId): void {
    try {
      this.opts.onEvent?.({
        agent_id: this.agent.id,
        kind,
        message: summaries[kind],
        ...(this.threadId ? { thread_id: this.threadId } : {}),
        ...(turnId ? { turn_id: turnId } : {}),
        ...(kind === "usage" && this.usage ? { usage: { ...this.usage } } : {}),
      })
    } catch {
      /* Event observers are not a source of runtime authority. */
    }
  }

  matches(record: AgentRecord): boolean {
    return (
      this.ready &&
      this.rpc.alive &&
      this.threadId === record.host_session_id &&
      sameScope(this.agent, record) &&
      this.agent.member_id === record.member_id &&
      this.receipt.matches(this.threadId, this.sessionId, true)
    )
  }

  private authorized(): boolean {
    try {
      const { state, agent } = scopedAgent(this.opts, this.agent.id)
      return (
        !state.coordination?.stopped &&
        this.opts.canSubmit?.() !== false &&
        !agent.lifecycle_operation &&
        ["idle", "running"].includes(agent.status) &&
        this.matches(agent)
      )
    } catch {
      return false
    }
  }

  private checkOpening(id?: string): void {
    if (this.state !== "starting" || this.closed || !this.rpc.alive)
      throw new RuntimeUnavailable(this.detail ?? "Codex became unavailable during setup. Inspect the managed thread.")
    if (this.openingActivity.size > 16 || (id && this.openingActivity.has(id)))
      throw new RuntimeUnavailable(
        "Codex reported conflicting thread activity during setup. Inspect the managed thread before resuming.",
      )
  }

  async open(request: SpawnRequest | undefined, stillReserved: () => void): Promise<SpawnResult> {
    const initialized = await this.rpc.request("initialize", {
      clientInfo: { name: "opencomms", title: "OpenComms", version: VERSION },
    })
    if (typeof initialized.userAgent !== "string" || !initialized.userAgent.trim())
      throw unsupported("Unsupported Codex initialize result.")
    this.rpc.initialized()
    this.emit("connected")
    stillReserved()
    this.trackingAccount = true
    const account = await this.rpc.request("account/read", { refreshToken: false })
    this.checkOpening()
    this.account =
      row(account.account) &&
      typeof account.account.type === "string" &&
      ["apiKey", "chatgpt", "amazonBedrock", "gcp"].includes(account.account.type)
    if (account.requiresOpenaiAuth !== false && !this.account)
      throw new RuntimeUnavailable(
        "Codex reports no signed-in account. Configure authentication in Codex before retrying.",
      )
    if (!request) {
      const result = await this.rpc.request("thread/read", {
        threadId: this.agent.host_session_id,
        includeTurns: false,
      })
      const prior = verifyThread(result.thread, this.agent, this.receipt)
      this.checkOpening(prior.thread_id)
      if (prior.status === "active" || prior.status === "systemError")
        throw new RuntimeUnavailable("Codex thread is busy or unavailable. Inspect it before resuming.")
    }
    stillReserved()
    const policy = {
      cwd: this.agent.worktree,
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
      sandbox: "read-only",
      ...(this.agent.model ? { model: this.agent.model } : {}),
    }
    const response = request
      ? await this.rpc.request("thread/start", { ...policy, ephemeral: false, serviceName: "opencomms" })
      : await this.rpc.request("thread/resume", { ...policy, threadId: this.agent.host_session_id, excludeTurns: true })
    const thread = verifyThread(response.thread, this.agent, this.receipt, !!request)
    const result = {
      host_session_id: thread.thread_id,
      spawn_cmd_redacted: "<configured Codex executable> app-server --listen stdio://",
    }
    if (request) this.created = result
    if (
      !sameWorkspace(response.cwd, this.agent.worktree) ||
      !row(response.sandbox) ||
      response.sandbox.type !== "readOnly" ||
      response.sandbox.networkAccess !== false ||
      response.approvalsReviewer !== "user" ||
      (response.approvalPolicy !== "on-request" && response.approvalPolicy !== "never") ||
      thread.status !== "idle" ||
      (this.agent.model && response.model !== this.agent.model)
    )
      throw unsupported(
        "Codex did not confirm the requested workspace, idle state, model and restricted policy. No turn was submitted.",
      )
    this.policy = response.approvalPolicy === "never" ? "never" : "on-request"
    this.model = identifier(response.model) ? response.model : thread.model
    this.threadId = thread.thread_id
    this.sessionId = (response.thread as Row).sessionId as string
    if (request) {
      try {
        await request.onSessionCreated!({ ...result })
      } finally {
        // The journal may have saved the native ID just as an emergency stop
        // arrived. Retain a receipt only for an exact, durable reservation.
        const { agent } = scopedAgent(this.opts, this.agent.id)
        const replacement = this.agent.lifecycle_operation?.kind === "restart"
        if (
          !sameScope(this.agent, agent) ||
          agent.host_session_id !== thread.thread_id ||
          agent.lifecycle_operation?.id !== this.agent.lifecycle_operation?.id ||
          agent.restart_count !== this.agent.restart_count ||
          (replacement ? agent.member_id === this.agent.member_id : agent.member_id !== this.agent.member_id)
        )
          throw new RuntimeUnavailable(
            "Codex created a thread whose managed identity was not journaled. Inspect the host before retrying.",
          )
        this.agent.member_id = agent.member_id
        this.receipt.bindFresh(thread.thread_id, this.sessionId)
      }
    }
    const current = scopedAgent(this.opts, this.agent.id)
    // Preserve the exact receipt above even when the host changed during the journal callback.
    this.checkOpening(thread.thread_id)
    if (
      current.state.coordination?.stopped ||
      this.opts.canSubmit?.() === false ||
      current.agent.host_session_id !== thread.thread_id ||
      !this.rpc.alive ||
      !sameScope(this.agent, current.agent) ||
      current.agent.member_id !== this.agent.member_id ||
      current.agent.lifecycle_operation?.id !== this.agent.lifecycle_operation?.id ||
      !this.receipt.matches(thread.thread_id, this.sessionId, true)
    )
      throw new RuntimeUnavailable(
        "The recorded Codex session changed or coordination stopped during launch. Inspect the managed thread.",
      )
    this.openingActivity.clear()
    this.ready = true
    this.state = "idle"
    this.emit(request ? "thread_started" : "thread_resumed")
    return result
  }

  health(): Partial<CodexHealth> {
    // An owned process may still be needed for cleanup after a thread goes
    // stale. Do not count that handle as a currently reachable managed thread.
    const reachable = this.ready && this.rpc.alive && this.state !== "stale" && this.state !== "stopped"
    return {
      runtime_reachable: reachable,
      account_reported: reachable && this.account,
      authentication_verified: reachable && this.account && this.modelVerified,
      model_communication_verified: reachable && this.modelVerified,
      model: this.model,
      usage: this.usage ? { ...this.usage } : null,
      active_turn_id: this.turnId ?? null,
      pending_approvals: this.ready && this.rpc.alive ? this.approvals.count() : null,
      detail:
        this.detail ??
        (this.modelVerified ? "Managed model response verified." : "No completed managed model response verified yet."),
    }
  }
  async status() {
    return { status: this.state, detail: this.detail }
  }

  private stale(detail: string): void {
    this.state = "stale"
    this.detail = detail
    if (this.early) this.early.invalid = true
    this.approvals.clear("decline")
    clearTimeout(this.deadline)
    this.emit("error")
  }

  private begin(id: string): void {
    if (this.turnId === id) return
    if (!this.starting || this.turnId || this.state === "stale" || id === this.lastTurn)
      throw new RuntimeUnavailable("Unexpected Codex turn identity.")
    this.turnId = id
    this.state = "running"
    this.emit("turn_started")
    this.deadline = setTimeout(
      () => {
        if (this.turnId === id)
          this.stale("Managed turn exceeded its deadline. Inspect or interrupt the recorded turn.")
      },
      duration(this.opts.turnTimeoutMs, 900000),
    )
    this.deadline.unref()
  }

  private complete(turn: Row, earlyAuthFailure = false): void {
    if (!this.turnId || turn.id !== this.turnId) return
    const id = this.turnId
    clearTimeout(this.deadline)
    this.approvals.clear()
    this.lastTurn = id
    this.turnId = undefined
    this.cancelling = false
    this.interrupted?.resolve(turn.status === "interrupted")
    if (this.state === "stale") return
    if (turn.status === "completed") {
      this.answer ||= Array.isArray(turn.items) && turn.items.some(hasAnswer)
      this.modelVerified ||= this.answer
      this.state = "idle"
      this.detail = undefined
      this.emit("turn_completed", id)
    } else if (turn.status === "interrupted") {
      this.state = "idle"
      this.detail = "Managed turn interrupted. Inspect partial work before reassigning."
      this.emit("turn_interrupted", id)
    } else if (turn.status === "failed") {
      this.state = "failed"
      if (earlyAuthFailure || authFailure(turn)) {
        this.account = false
        this.modelVerified = false
        this.detail = "Codex rejected authentication. Verify sign-in before explicitly restarting the managed agent."
      } else this.detail = summaries.turn_failed
      this.emit("turn_failed", id)
    } else this.stale("Unknown Codex turn outcome. Inspect the managed thread.")
  }

  private beforeAcknowledgement(summary: EarlyEvidence, method: string | undefined, params: Row) {
    const turnEvent = method === "turn/started" || method === "turn/completed"
    const turn = turnEvent && row(params.turn) ? params.turn : undefined
    const id = turnEvent ? turn?.id : params.turnId
    if (!identifier(id)) {
      if (turnEvent) summary.invalid = true
      return
    }
    if (id === this.lastTurn) return
    if ((summary.turn && summary.turn !== id) || (turn && params.turnId !== undefined && params.turnId !== id)) {
      summary.invalid = true
      return
    }
    summary.turn = id
    if (method === "turn/completed" && turn) {
      if (
        typeof turn.status !== "string" ||
        !["completed", "failed", "interrupted"].includes(turn.status) ||
        (summary.terminal && summary.terminal !== turn.status)
      )
        summary.invalid = true
      else summary.terminal = turn.status
      if (authFailure(turn)) summary.authFailure = true
      if (Array.isArray(turn.items) && turn.items.some(hasAnswer)) summary.answer = true
    } else if (method === "item/completed" && hasAnswer(params.item)) summary.answer = true
    else if (method === "thread/tokenUsage/updated") summary.usage = usageFrom(params.tokenUsage) ?? summary.usage
    else if (method === "model/rerouted" && identifier(params.toModel)) summary.model = params.toModel
    else if (method === "error") summary.error = true
  }

  private receive(method: string, params: Row, id?: RpcId): void {
    // Account notifications apply to the App Server connection and have no thread ID.
    if (id === undefined && method === "account/updated" && this.trackingAccount && !this.closed) {
      // This reason explicitly indicates initial routing discovery for the same owner.
      if (params.reason === "workspaceRoutingReady" && identifier(params.authMode)) return
      this.account = false
      this.modelVerified = false
      return this.stale(
        "Codex account changed. Verify sign-in and inspect ongoing work before explicitly restarting the managed agent.",
      )
    }
    if (
      this.state === "starting" &&
      identifier(params.threadId) &&
      this.openingActivity.size <= 16 &&
      (id !== undefined ||
        method === "thread/closed" ||
        method === "thread/archived" ||
        method === "turn/started" ||
        method === "turn/completed" ||
        (method === "thread/status/changed" && row(params.status) && params.status.type !== "idle"))
    ) {
      // The thread ID may still be in transit. Retain only a bounded set of IDs.
      this.openingActivity.add(params.threadId)
    }
    const scope = !!this.threadId && params.threadId === this.threadId
    if (id !== undefined) {
      if (scope && this.early) {
        this.early.activity = true
        // A server request can identify activity. Only a notification may
        // contribute a completion, a model response or usage evidence.
        this.beforeAcknowledgement(this.early, undefined, params)
      }
      return this.approvals.receive(method, params, id, scope && !this.early)
    }
    if (!scope || !this.ready) return
    if (method === "thread/closed" || method === "thread/archived")
      return this.stale("Codex closed this managed thread. Verify availability before resuming.")
    if (method === "thread/status/changed" && row(params.status)) {
      if (["systemError", "notLoaded"].includes(String(params.status.type)))
        this.stale("Codex reports this managed thread unavailable. Inspect it before resuming.")
      if (params.status.type === "active") {
        if (this.early) this.early.activity = true
        else if (!this.turnId)
          this.stale("Codex reports activity outside this managed turn. Verify ownership before proceeding.")
      }
      return
    }
    if (this.early) return this.beforeAcknowledgement(this.early, method, params)
    if (method === "turn/started" || method === "turn/completed") {
      if (!row(params.turn) || !identifier(params.turn.id)) return this.stale("Codex event omitted its turn identity.")
      if (params.turn.id === this.lastTurn) return
      if (params.turn.id !== this.turnId) {
        if (method === "turn/started")
          this.stale("Unexpected Codex activity in this thread. Verify ownership before proceeding.")
        return
      }
      if (method === "turn/completed") this.complete(params.turn)
      return
    }
    if (method === "serverRequest/resolved") return this.approvals.observe(method, params)
    if (!this.turnId || params.turnId !== this.turnId) return
    if (method === "thread/tokenUsage/updated") {
      const usage = usageFrom(params.tokenUsage)
      if (usage) {
        this.usage = usage
        this.emit("usage")
      }
    } else if (method === "model/rerouted" && identifier(params.toModel)) this.model = params.toModel
    else if (method === "item/started" || method === "item/completed" || method === "item/fileChange/patchUpdated") {
      this.approvals.observe(method, params)
      if (method === "item/completed" && hasAnswer(params.item)) this.answer = true
    } else if (method === "error") this.emit("error")
  }

  async deliver(framed: string): Promise<"delivered" | "failed" | "uncertain"> {
    if (
      !this.authorized() ||
      this.state !== "idle" ||
      this.turnId ||
      this.starting ||
      this.interrupted ||
      !framed.trim()
    )
      return "failed"
    const text = `OpenComms role ${this.agent.role}: ${this.agent.role_prompt}\n\n${framed}`
    if (Buffer.byteLength(JSON.stringify(text)) > 900_000) return "failed"
    const previous = this.lastTurn
    this.starting = true
    const early: EarlyEvidence = {}
    this.early = early
    this.answer = false
    this.detail = undefined
    this.state = "running"
    try {
      const result = await this.rpc.request("turn/start", {
        threadId: this.threadId,
        cwd: this.agent.worktree,
        input: [{ type: "text", text }],
        approvalPolicy: this.policy,
        approvalsReviewer: "user",
        sandboxPolicy: {
          type: "readOnly",
          networkAccess: false,
          access: { type: "restricted", includePlatformDefaults: true, readableRoots: [this.agent.worktree] },
        },
        ...(this.agent.model ? { model: this.agent.model } : {}),
      })
      if (
        !row(result.turn) ||
        !identifier(result.turn.id) ||
        typeof result.turn.status !== "string" ||
        !["inProgress", "completed", "failed", "interrupted"].includes(result.turn.status)
      )
        throw new Error()
      if (
        result.turn.id === previous ||
        early.invalid ||
        (early.turn && early.turn !== result.turn.id) ||
        (early.terminal && result.turn.status !== "inProgress" && early.terminal !== result.turn.status) ||
        !this.matches(scopedAgent(this.opts, this.agent.id).agent)
      )
        throw new Error()
      this.early = undefined
      this.begin(result.turn.id)
      this.answer ||= !!early.answer
      if (early.model) this.model = early.model
      if (early.usage) {
        this.usage = early.usage
        this.emit("usage")
      }
      if (early.error) this.emit("error")
      if (early.terminal || result.turn.status !== "inProgress")
        this.complete({ ...result.turn, status: early.terminal ?? result.turn.status }, early.authFailure)
      return "delivered"
    } catch (error) {
      if (
        error instanceof CodexRpcError &&
        error.beforeExecution &&
        this.state === "running" &&
        !early.activity &&
        !early.turn &&
        !early.invalid &&
        !this.turnId &&
        this.lastTurn === previous &&
        this.rpc.alive
      ) {
        this.state = "idle"
        this.detail = error.message
        this.emit("error")
        return "failed"
      }
      this.stale(this.detail ?? "Codex turn acceptance is uncertain. Inspect the managed thread before retrying.")
      return "uncertain"
    } finally {
      this.early = undefined
      this.starting = false
    }
  }

  async permissionsDrain() {
    return this.authorized() ? this.approvals.list() : []
  }
  async permissionsRespond(id: string, response: PermissionResponse, authorize?: (request: unknown) => boolean) {
    if (authorize?.(this.approvals.list().find((p) => p.permission_id === id)?.request) === false)
      return { ok: false, message: "Permission authority changed. Refresh before answering." }
    return this.approvals.answer(id, response)
  }

  async abort(): Promise<void> {
    if (!this.turnId) {
      if (this.starting || this.state === "stale")
        throw new RuntimeUnavailable("No confirmed active Codex turn ID. Inspect the managed host.")
      return
    }
    if (this.interrupted) throw new RuntimeUnavailable("This Codex interruption is already pending.")
    let timer: ReturnType<typeof setTimeout> | undefined
    const ended = new Promise<boolean>((resolve) => {
      this.interrupted = { resolve }
    })
    // Keep permissions suspended until an actual terminal event, including
    // when the interrupt times out or the host only acknowledges the request.
    this.cancelling = true
    try {
      const interrupted = this.rpc.request("turn/interrupt", { threadId: this.threadId, turnId: this.turnId })
      this.approvals.clear("decline")
      await interrupted
      const confirmed = await Promise.race([
        ended,
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), duration(this.opts.requestTimeoutMs, 15000))
        }),
      ])
      if (!confirmed) throw new RuntimeUnavailable("Codex did not confirm turn interruption. Inspect its final status.")
    } finally {
      if (timer) clearTimeout(timer)
      this.interrupted = undefined
    }
  }
  async stop() {
    try {
      await this.abort()
    } finally {
      await this.close()
    }
  }
  async close() {
    this.closed = true
    this.ready = false
    this.approvals.clear()
    clearTimeout(this.deadline)
    await this.rpc.close()
    this.state = "stopped"
  }
}

/** One cached runtime per coordinator/project. Each authorized thread has a private stdio process. */
export function createCodexRuntime(options: CodexRuntimeOptions): CodexRuntime {
  const env = options.env ?? process.env
  const opts = { ...options, projectDir: resolve(options.projectDir) }
  const connections = new Map<string, ManagedThread>()
  const launching = new Set<string>()
  let stopped = false

  const health = (agentId?: string): CodexHealth => {
    const configured = !!env[CODEX_APP_SERVER_BIN]?.trim()
    const validated = configured && !!nativeExecutable(env)
    const matching = (id: string) => {
      const connection = connections.get(id)
      try {
        return connection?.matches(scopedAgent(opts, id).agent) ? connection : undefined
      } catch {
        return undefined
      }
    }
    const selected = agentId ? matching(agentId) : undefined
    const resident = !agentId && [...connections.keys()].some((id) => matching(id)?.health().runtime_reachable)
    return {
      configuration_detected: configured,
      configuration_validated: validated,
      runtime_reachable: resident,
      authentication_verified: false,
      account_reported: false,
      model_communication_verified: false,
      model: null,
      usage: null,
      active_turn_id: null,
      pending_approvals: null,
      detail: resident
        ? "A managed Codex thread is resident. Inspect the individual agent for authentication and model evidence."
        : validated
          ? "Native executable validated. Launch or resume a managed agent to test connectivity."
          : "Set OPENCOMMS_CODEX_APP_SERVER_BIN to the absolute native Codex executable. Shell wrappers are unsupported.",
      ...selected?.health(),
    }
  }

  const launch = async (agent: AgentRecord, request?: SpawnRequest) => {
    if (stopped || launching.has(agent.id) || connections.has(agent.id))
      throw new RuntimeUnavailable("This managed Codex process is already active, starting, or shutting down.")
    const file = nativeExecutable(env)
    if (!file) throw unsupported(health().detail)
    const check = () => {
      const current = scopedAgent(opts, agent.id)
      if (
        stopped ||
        current.state.coordination?.stopped ||
        opts.canSubmit?.() === false ||
        current.agent.host_session_id !== agent.host_session_id ||
        current.agent.lifecycle_operation?.id !== agent.lifecycle_operation?.id ||
        current.agent.restart_count !== agent.restart_count ||
        current.agent.member_id !== agent.member_id ||
        current.agent.role !== agent.role ||
        current.agent.role_prompt !== agent.role_prompt ||
        current.agent.model !== agent.model ||
        !sameWorkspace(current.agent.worktree, agent.worktree)
      )
        throw new RuntimeUnavailable("Codex agent changed or coordination stopped. Refresh the recorded identity.")
    }
    check()
    const receipt = new CodexReceipt(opts.projectDir, agent, env)
    launching.add(agent.id)
    let thread: ManagedThread | undefined
    let claimed = false
    const release = () => {
      if (!claimed) return
      claimed = false
      if (connections.get(agent.id) === thread) connections.delete(agent.id)
      try {
        receipt.release()
      } catch {
        try {
          opts.onEvent?.({
            agent_id: agent.id,
            kind: "error",
            message: "Codex ownership release failed. Inspect the private receipt.",
          })
        } catch {
          /* observer only */
        }
      }
    }
    try {
      receipt.claim(!request)
      claimed = true
      thread = new ManagedThread(opts, agent, receipt, file, env, release)
      connections.set(agent.id, thread)
      receipt.trackChild(thread.rpc.pid)
      const result = await thread.open(request, check)
      return { ok: true as const, result, handle: thread }
    } catch (error) {
      if (thread) await thread.close()
      else release()
      if (request && thread?.created) return { ...failure(error), result: thread.created, uncertain: true }
      throw error
    } finally {
      launching.delete(agent.id)
    }
  }

  const resident = (id: string) => {
    const { agent } = scopedAgent(opts, id)
    const connection = connections.get(id)
    if (!connection || !connection.matches(agent))
      throw new RuntimeUnavailable("Explicitly resume the managed Codex process before inspecting this thread.")
    return { agent, connection }
  }

  return {
    host: "codex",
    runtime: "codex",
    health,
    ownership(record) {
      try {
        const { agent } = scopedAgent(opts, record.id)
        const connection = connections.get(record.id)
        if (connection) return connection.matches(agent) && connection.matches(record) ? "local" : "unknown"
        return new CodexReceipt(opts.projectDir, agent, env).ownership()
      } catch {
        return "unknown"
      }
    },
    detect() {
      const evidence = health()
      return { available: evidence.configuration_validated, providers: [], ...evidence }
    },
    async create(request) {
      try {
        const { agent } = scopedAgent(opts, request.agent_id)
        const fresh = agent.status === "starting" && !agent.host_session_id && !agent.lifecycle_operation
        if (
          (!fresh && agent.lifecycle_operation?.kind !== "restart") ||
          !request.onSessionCreated ||
          request.provider_config !== undefined ||
          request.role !== agent.role ||
          request.role_prompt !== agent.role_prompt ||
          request.name !== agent.name ||
          (request.model ?? null) !== agent.model ||
          !sameWorkspace(request.worktree, agent.worktree)
        )
          throw unsupported("Managed Codex creation requires an exact reserved agent and durable identity callback.")
        return await launch(structuredClone(agent), request)
      } catch (error) {
        return failure(error)
      }
    },
    async resume(rec, options) {
      try {
        const { state, agent } = scopedAgent(opts, rec.id)
        if (
          !identifier(rec.host_session_id) ||
          agent.host_session_id !== rec.host_session_id ||
          rec.host !== agent.host ||
          rec.runtime !== agent.runtime ||
          rec.node_id !== agent.node_id ||
          rec.member_id !== agent.member_id ||
          rec.role !== agent.role ||
          rec.role_prompt !== agent.role_prompt ||
          rec.model !== agent.model ||
          rec.restart_count !== agent.restart_count ||
          !sameWorkspace(rec.worktree, agent.worktree)
        )
          throw unsupported("The supplied Codex identity does not match the persisted managed record.")
        if (launching.has(agent.id)) throw new RuntimeUnavailable("Managed Codex startup is still in progress.")
        const handle = connections.get(agent.id)
        if (handle) {
          if (!handle.matches(agent)) throw unsupported("The owned Codex process does not match the managed thread.")
          if (
            options?.allowReconnect === true &&
            (state.coordination?.stopped ||
              opts.canSubmit?.() === false ||
              ["stale", "failed"].includes((await handle.status()).status))
          )
            throw new RuntimeUnavailable(
              "Inspect and stop the previous managed turn before resuming this Codex thread.",
            )
          return { ok: true, handle }
        }
        if (options?.allowReconnect !== true)
          throw new RuntimeUnavailable("Codex managed process is disconnected. Explicitly resume the recorded thread.")
        return await launch(structuredClone(agent))
      } catch (error) {
        return failure(error)
      }
    },
    async listManagedThreads() {
      // Only ask for the exact managed thread behind each resident connection.
      // Do not default to interactive CLI and editor history.
      if (!connections.size)
        throw new RuntimeUnavailable("No resident managed Codex process. Thread discovery never launches a host.")
      const summaries = await Promise.all(
        [...connections.keys()].map(async (id) => {
          const { agent, connection } = resident(id)
          const response = await connection.rpc.request("thread/list", {
            includedThreadIds: [agent.host_session_id],
            sourceKinds: ["appServer"],
            originators: ["opencomms"],
            cwd: agent.worktree,
            archived: false,
            useStateDbOnly: true,
            limit: 1,
          })
          if (!Array.isArray(response.data)) throw unsupported("Codex did not return the expected thread list.")
          const item = response.data.find((entry) => row(entry) && entry.id === agent.host_session_id)
          return item ? verifyThread(item, resident(id).agent, connection.receipt) : null
        }),
      )
      return summaries.filter((item): item is CodexThreadSummary => !!item)
    },
    async readManagedThread(id) {
      const { agent, connection } = resident(id)
      const result = await connection.rpc.request("thread/read", {
        threadId: agent.host_session_id,
        includeTurns: false,
      })
      return verifyThread(result.thread, resident(id).agent, connection.receipt)
    },
    async shutdownNode() {
      stopped = true
      const results = await Promise.allSettled([...connections.values()].map((thread) => thread.close()))
      if (results.some((result) => result.status === "rejected"))
        throw new RuntimeUnavailable("Codex process termination could not be confirmed.")
    },
  }
}
