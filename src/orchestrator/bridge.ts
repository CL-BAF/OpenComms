/**
 * Allowlisted stdio bridge to the same core operations as HTTP.
 * Announce first; execute nothing before handshake acknowledgement.
 * Requests run sequentially with bounded frames. Args and tokens are never logged.
 */

import { boundedJsonFrames, parseFrameObject, type JsonFrame } from "../core/json-frames.js"
import type { channelOperations } from "./channels.js"
import { diagnosticExport, logDiagnostic } from "../core/diagnostics.js"
import { taskDetailPage, taskReceipt } from "./task-board.js"
import { taskTranscriptFits } from "./task-transcript.js"
import { VERSION } from "../version.js"
import { isUserCommand } from "../gui/contracts.js"
import { inSerialTransport } from "../runtime/operations.js"
import { SerialProviderChecks } from "../runtime/serial-provider.js"
import type { OrchestratorApi, ApiResult } from "./api.js"

/** The identity string the Rust host expects in the handshake. */
export const BRIDGE_IDENTITY = "opencomms-coordinator"
/** Wire protocol version (bump only on a breaking shape change). */
export const BRIDGE_PROTOCOL = 1

/** Deny-by-default command list; the Rust allowlist must match exactly. */
export const BRIDGE_COMMANDS = [
  "nodes_list",
  "agents_list",
  "tasks_list",
  "events_list",
  "trust_view",
  "sessions_list",
  "session_members",
  "session_detail",
  "session_join_command",
  "capabilities",
  "workspace_state",
  "integrations_list",
  "integrations_overview",
  "diagnostics",
  "runtimes_list",
  "audit_log",
  "task_get",
  "context_list",
  "context_handoff",
  "permissions_list",
  "integration_bootstrap",
  "team_template_list",
  "messages_list",
  "scheduler_status",
  "workflows_list",
  "workspace_changes",
  "diagnostic_export",
  "network_status",
  "network_profile",
  "network_history",
  "network_tasks",
  "runtime_state",
  "runtime_events",
  "runtime_transcript",

  "session_create",
  "session_save",
  "session_resume",
  "session_delete",
  "session_pause",
  "session_unpause",
  "member_remove",
  "agent_create",
  "agent_link",
  "emergency_stop",
  "agent_stop",
  "agent_restart",
  "agent_recover",
  "task_assign",
  "task_transition",
  "task_reassign",
  "task_recover",
  "team_template_save",
  "team_template_delete",
  "context_add",
  "node_approve",
  "node_revoke",
  "workspace_select",
  "integration_action",
  "permission_respond",
  "message_send",
  "delivery_resolve",
  "scheduler_configure",
  "task_plan",
  "task_schedule",
  "workflow_create",
  "member_role",
  "session_limits",
  "runtime_chat",
  "runtime_agent",
  "runtime_task",
  "runtime_permission",
  "runtime_settings",
  "runtime_credential",
  "runtime_provider",
  "runtime_control",
  "network_action",
] as const

export type BridgeCommand = (typeof BRIDGE_COMMANDS)[number]

/** The handshake announcement — the sidecar's FIRST stdout line. */
export function handshakeAnnouncement(): string {
  return JSON.stringify({
    hello: BRIDGE_IDENTITY,
    protocol: BRIDGE_PROTOCOL,
    version: VERSION,
    api: [...BRIDGE_COMMANDS],
  })
}

export interface BridgeDeps {
  /** Selected by the trusted backend, never by request arguments. */
  projectDir?: string
  channels?: ReturnType<typeof channelOperations>
  projectEpoch?: string
  workspaceChanges?: () => Promise<ApiResult>
  /** Empty project selection has no authority over bootstrap storage. */
  projectSelected?: boolean
  /** The SAME OrchestratorApi the HTTP routes call (no logic duplication). */
  api: OrchestratorApi
  /** Refresh project-bound API and closures before each serialized command. */
  getCoreDeps?: () => BridgeCoreDeps | null
  /** Shared transport envelope/redaction supplied by the active project. */
  normalizeResult?: (result: ApiResult) => ApiResult
  /** Native agent runtime operations for the selected project, when this coordinator hosts one. */
  runtime?: (cmd: string, args: Record<string, unknown>) => Promise<ApiResult>
  /** A local user profile, independent of the selected workspace. */
  network?: (cmd: string, args: Record<string, unknown>) => Promise<ApiResult>
  /** Share mutation lifetime tracking with HTTP before project selection. */
  withMutation?: <T>(fn: () => Promise<T>) => Promise<T>
  /** Inject active GUI closures so both transports share project-bound state. */
  guiReads: {
    sessions: () => ApiResult
    sessionMembers: (name: string) => ApiResult
    sessionDetail?: (name: string, channelId?: string) => ApiResult
    sessionJoinCommand?: (name: string, host: string, role: string) => ApiResult
    capabilities?: () => ApiResult
    workspaceState: () => ApiResult
    integrationsList: () => ApiResult
    integrationsOverview?: () => Promise<ApiResult>
    integrationBootstrap?: () => ApiResult | Promise<ApiResult>
    diagnosticExport?: (limit?: number) => ApiResult
    diagnostics: () => ApiResult
  }
  /** The GUI-server session mutations (same lock + engine fns as routes). */
  guiWrites: {
    sessionCreate: (body: Record<string, unknown>) => Promise<ApiResult>
    sessionSave: (body: Record<string, unknown>) => Promise<ApiResult>
    sessionResume: (body: Record<string, unknown>) => Promise<ApiResult>
    sessionDelete: (body: Record<string, unknown>) => Promise<ApiResult>
    setSessionPaused: (body: Record<string, unknown>, paused: boolean) => Promise<ApiResult>
    memberRemove: (body: Record<string, unknown>) => Promise<ApiResult>
    workspaceSelect: (body: Record<string, unknown>) => Promise<ApiResult>
    integrationAction?: (body: Record<string, unknown>) => Promise<ApiResult>
    agentCreate?: (body: Record<string, unknown>) => Promise<ApiResult>
    taskAssign?: (body: Record<string, unknown>) => Promise<ApiResult>
    taskReassign?: (taskId: string, body: Record<string, unknown>) => Promise<ApiResult>
    agentLink?: (body: Record<string, unknown>) => Promise<ApiResult>
    emergencyStop?: (body: Record<string, unknown>) => Promise<ApiResult>
  }
  /** Await the production pipe write. Test sinks may return synchronously. */
  write: (line: string) => unknown
  /** Handshake timeout (gate A): ms the sidecar waits before its first line. */
  handshakeTimeoutMs?: number
  /** Injected error sink (production: process.stderr; tests: collector). */
  error: (message: string) => void
}

export type BridgeCoreDeps = Omit<BridgeDeps, "write" | "error" | "handshakeTimeoutMs">

/** One enumerated command contract: no wildcard or URL/proxy dispatch. */
const COMMAND_SET: ReadonlySet<string> = new Set(BRIDGE_COMMANDS)
const MUTATING_COMMANDS: ReadonlySet<string> = new Set(BRIDGE_COMMANDS.slice(BRIDGE_COMMANDS.indexOf("session_create")))

export interface BridgeRequest {
  id: string
  cmd: string
  args: Record<string, unknown>
}

/** Invalid input is never included in a response or diagnostic. */
export function parseBridgeRequest(line: string): BridgeRequest | { error: string } {
  if (line.length > BRIDGE_MAX_LINE_CHARS) return { error: "request line too large" }
  let rec: Record<string, unknown> | null
  try {
    rec = parseFrameObject(line)
  } catch {
    return { error: "invalid JSON request" }
  }
  if (!rec) return { error: "request must be a JSON object" }
  const id = typeof rec["id"] === "string" ? rec["id"] : null
  const cmd = typeof rec["cmd"] === "string" ? rec["cmd"] : null
  if (!id || !cmd) return { error: 'request requires string "id" and "cmd"' }
  if (id.length > 128 || cmd.length > 64) return { error: "request identifier or command is too long" }
  if (
    rec["args"] !== undefined &&
    (typeof rec["args"] !== "object" || rec["args"] === null || Array.isArray(rec["args"]))
  )
    return { error: "request args must be a JSON object" }
  const args = (rec["args"] ?? {}) as Record<string, unknown>
  return { id, cmd, args }
}

/** Route one allowlisted request; the delegated core enforces authorization. */
export async function dispatchBridgeCommand(
  deps: BridgeCoreDeps,
  req: BridgeRequest,
  component: "desktop" | "tui" | "gui" = "desktop",
): Promise<ApiResult> {
  if (!COMMAND_SET.has(req.cmd)) {
    return {
      ok: false,
      message: "unknown command; native operations must use the explicit operation allowlist",
      data: { code: "unsupported" },
    }
  }
  if (deps.getCoreDeps) {
    const current = deps.getCoreDeps()
    if (!current)
      return { ok: false, message: "Select a project before this operation.", data: { code: "not_configured" } }
    deps = { ...deps, ...current }
  }
  const { __workspace_epoch: projectEpoch, ...input } = req.args
  // Stale views need to distinguish a coordinator restart from a transient
  // error, even if the replacement has no active project. Never return a
  // new epoch to a stale caller or let a retry rebind an old operation.
  if (projectEpoch !== undefined && projectEpoch !== deps.projectEpoch)
    return {
      ok: false,
      code: "temporarily_unavailable",
      data: { reason: "workspace_changed" },
      message: "Workspace changed. Reload and inspect the target before retrying.",
    }
  const network = req.cmd.startsWith("network_")
  if (
    deps.projectSelected === false &&
    !network &&
    !isUserCommand(req.cmd) &&
    !["workspace_state", "workspace_select", "capabilities", "diagnostics", "sessions_list"].includes(req.cmd)
  )
    return { ok: false, code: "not_configured", message: "Select a project before this operation." }
  req = { ...req, args: input }
  if (["task_plan", "workflow_create", "scheduler_configure", "task_schedule"].includes(req.cmd)) {
    delete req.args.operation_id
    if (["scheduler_configure", "task_schedule"].includes(req.cmd)) delete req.args.request_id
  }
  // Stable caller identifiers are retained for durable task idempotency;
  // otherwise the originating transport request supplies the correlation.
  if (["task_plan", "workflow_create"].includes(req.cmd)) req = { ...req, args: { request_id: req.id, ...req.args } }
  else if (!network && !["scheduler_configure", "task_schedule"].includes(req.cmd))
    req = { ...req, args: { request_id: req.id, operation_id: req.args["request_id"] ?? req.id, ...req.args } }
  const dispatch = async () => {
    const result = await dispatchResolvedCommand(deps, req, component)
    const normalized = deps.normalizeResult?.(result) ?? result
    if (req.cmd === "task_get" && req.args.view === "detail") return taskDetailPage(normalized, req.args)
    if (
      [
        "task_assign",
        "task_transition",
        "task_reassign",
        "task_recover",
        "task_plan",
        "task_schedule",
        "workflow_create",
      ].includes(req.cmd)
    )
      return taskReceipt(normalized)
    return normalized
  }
  if (!MUTATING_COMMANDS.has(req.cmd)) return dispatch()
  const started = performance.now()
  let ok = false
  try {
    const result = await (deps.withMutation ? deps.withMutation(dispatch) : dispatch())
    ok = result.ok
    return result
  } finally {
    if (deps.projectDir && !network)
      logDiagnostic(deps.projectDir, {
        component,
        code: ok ? "request_completed" : "request_failed",
        level: ok ? "info" : "warn",
        correlation_id: req.id,
        task_id: typeof req.args.task_id === "string" ? req.args.task_id : undefined,
        agent_id: typeof req.args.agent_id === "string" ? req.args.agent_id : undefined,
        message_id: typeof req.args.message_id === "string" ? req.args.message_id : undefined,
        duration_ms: Math.round(performance.now() - started),
      })
  }
}

async function dispatchResolvedCommand(
  deps: BridgeCoreDeps,
  req: BridgeRequest,
  component: "desktop" | "tui" | "gui",
): Promise<ApiResult> {
  const api = deps.api
  const fullTaskBytes = component === "gui" ? 32 * 1024 * 1024 : BRIDGE_MAX_LINE_BYTES
  switch (req.cmd) {
    case "network_status":
    case "network_profile":
    case "network_history":
    case "network_tasks":
    case "network_action":
      return deps.network?.(req.cmd, req.args) ?? unavailable(req.cmd)
    case "messages_list":
      return deps.channels?.messagesList(req.args) ?? unavailable(req.cmd)
    case "message_send":
      return deps.channels?.messageSend(req.args) ?? unavailable(req.cmd)
    case "delivery_resolve":
      return deps.channels?.deliveryResolve(req.args) ?? unavailable(req.cmd)
    case "member_role":
      return deps.channels?.memberRole(req.args) ?? unavailable(req.cmd)
    case "session_limits":
      return deps.channels?.sessionLimits(req.args) ?? unavailable(req.cmd)
    case "scheduler_status":
      return api.scheduler.status()
    case "workflows_list":
      return api.scheduler.workflows()
    case "scheduler_configure":
      return api.scheduler.configure(req.args)
    case "task_plan":
      return api.scheduler.plan(req.args)
    case "task_schedule":
      return api.scheduler.schedule(req.args)
    case "workflow_create":
      return api.scheduler.createWorkflow(req.args)
    case "workspace_changes":
      return deps.workspaceChanges?.() ?? unavailable(req.cmd)
    case "diagnostic_export": {
      const limit = typeof req.args.limit === "number" ? req.args.limit : undefined
      return (
        deps.guiReads.diagnosticExport?.(limit) ??
        (deps.projectDir
          ? {
              ok: true,
              message: "Credential-free diagnostic snapshot.",
              data: diagnosticExport(deps.projectDir, { limit }),
            }
          : unavailable(req.cmd))
      )
    }
    case "nodes_list":
      return api.listNodes()
    case "agents_list":
      return api.listAgents()
    case "tasks_list":
      return req.args.view === "board"
        ? api.listTasks(req.args)
        : api.listTasks({}, undefined, undefined, fullTaskBytes)
    case "events_list": {
      const since = Number(req.args["since"] ?? "0")
      return api.listEvents(Number.isFinite(since) ? since : 0)
    }
    case "trust_view":
      return api.trustView()
    case "sessions_list":
      return deps.guiReads.sessions()
    case "capabilities":
      return deps.guiReads.capabilities?.() ?? unavailable("capabilities")
    case "session_detail": {
      const name = stringArg(req.args, "name")
      if (!name) return invalid("session_detail requires args.name")
      return (
        deps.guiReads.sessionDetail?.(name, stringArg(req.args, "channel_id") || undefined) ??
        unavailable("session_detail")
      )
    }
    case "session_join_command": {
      const name = stringArg(req.args, "name")
      const host = stringArg(req.args, "host") || "opencode"
      const role = stringArg(req.args, "role") || "<role>"
      if (!name) return invalid("session_join_command requires args.name")
      return deps.guiReads.sessionJoinCommand?.(name, host, role) ?? unavailable("session_join_command")
    }
    case "audit_log":
      // Owner-only (confirm-token gate enforced inside auditLog); relays the
      // token verbatim — the bridge never logs bodies.
      return api.auditLog(req.args)
    case "session_members": {
      const name = typeof req.args["name"] === "string" ? req.args["name"] : ""
      if (!name) return { ok: false, message: "session_members requires args.name" }
      return (
        deps.guiReads.sessionDetail?.(name, stringArg(req.args, "channel_id") || undefined) ??
        deps.guiReads.sessionMembers(name)
      )
    }
    case "workspace_state":
      return deps.guiReads.workspaceState()
    case "integrations_list":
      return deps.guiReads.integrationsList()
    case "integrations_overview":
      return deps.guiReads.integrationsOverview?.() ?? unavailable("integrations_overview")
    case "integration_bootstrap":
      return deps.guiReads.integrationBootstrap?.() ?? unavailable("integration_bootstrap")
    case "diagnostics":
      return deps.guiReads.diagnostics()
    case "runtimes_list": {
      const nodeId = typeof req.args["node_id"] === "string" ? req.args["node_id"] : ""
      if (!nodeId) return { ok: false, message: "runtimes_list requires args.node_id" }
      if (req.args.managed_threads === true || req.args.managed_threads === "true")
        return api.inspectManagedThreads(stringArg(req.args, "agent_id") || undefined)
      return api.listRuntimes(nodeId)
    }

    case "session_create":
      return deps.guiWrites.sessionCreate(req.args)
    case "session_save":
      return deps.guiWrites.sessionSave(req.args)
    case "session_resume":
      return deps.guiWrites.sessionResume(req.args)
    case "session_delete":
      return deps.guiWrites.sessionDelete(req.args)
    case "session_pause":
    case "session_unpause": {
      const paused = req.cmd === "session_pause"
      return deps.guiWrites.setSessionPaused(req.args, paused)
    }
    case "member_remove":
      return deps.guiWrites.memberRemove(req.args)
    case "agent_create":
      return deps.guiWrites.agentCreate?.(req.args) ?? api.createAgent(req.args)
    case "agent_link":
      return deps.guiWrites.agentLink?.(req.args) ?? unavailable("agent_link")
    case "emergency_stop":
      return deps.guiWrites.emergencyStop?.(req.args) ?? unavailable("emergency_stop")
    case "agent_stop":
      return api.stopAgent(req.args)
    case "agent_restart":
      return api.restartAgent(req.args)
    case "agent_recover":
      return api.recoverAgent(req.args)
    case "task_assign":
      return deps.guiWrites.taskAssign?.(req.args) ?? api.assignTask(req.args)
    case "task_get": {
      const taskId = stringArg(req.args, "task_id")
      if (!taskId) return invalid("task_get requires args.task_id")
      // A history page is a set of complete transitions. The redacted
      // response may still need several byte fragments on the wire.
      const window = Object.hasOwn(req.args, "history_offset") || Object.hasOwn(req.args, "history_snapshot")
      if (req.args.view === "detail") return api.getTask(taskId, true, undefined, window ? req.args : undefined)
      if (window) return { ok: false, code: "invalid_input", message: "Task history pages require view=detail." }
      const result = api.getTask(taskId)
      if (taskTranscriptFits(result, fullTaskBytes)) return result
      return {
        ok: false,
        code: "response_unavailable",
        message:
          "The full task transcript exceeds the response limit. Open this task in the GUI or TUI, or use view=detail for the task record and recent message excerpts. Pass each next_offset as offset with its snapshot.",
      }
    }
    case "task_transition": {
      const taskId = stringArg(req.args, "task_id")
      if (req.args.actor_id !== undefined && req.args.actor_id !== "operator")
        return {
          ok: false,
          code: "permission_denied",
          message: "An operator command cannot report execution on behalf of an agent.",
        }
      return taskId ? api.transitionTask(taskId, req.args) : invalid("task_transition requires args.task_id")
    }
    case "task_recover": {
      // The server requires explicit operator confirmation even under an emergency stop.
      // The operator's decision never resumes coordination or publishes an envelope.
      const taskId = stringArg(req.args, "task_id")
      return taskId ? api.recoverTask(taskId, req.args) : invalid("task_recover requires args.task_id")
    }
    case "task_reassign": {
      const taskId = stringArg(req.args, "task_id")
      return taskId
        ? (deps.guiWrites.taskReassign?.(taskId, { ...req.args, actor_id: "operator" }) ??
            api.reassignTask(taskId, { ...req.args, actor_id: "operator" }))
        : invalid("task_reassign requires args.task_id")
    }
    case "team_template_list":
      return api.listTeamTemplates()
    case "team_template_save":
      return api.saveTeamTemplate(req.args)
    case "team_template_delete": {
      const templateId = stringArg(req.args, "template_id")
      return templateId
        ? api.deleteTeamTemplate(templateId, req.args)
        : invalid("team_template_delete requires args.template_id")
    }
    case "context_list":
      return api.listContext(stringArg(req.args, "query") || stringArg(req.args, "q"), req.args)
    case "context_add":
      return api.addContext(req.args)
    case "context_handoff":
      return api.contextHandoff(req.args)
    case "permissions_list": {
      const agentId = stringArg(req.args, "agent_id")
      return agentId ? api.listPermissions(agentId) : invalid("permissions_list requires args.agent_id")
    }
    case "permission_respond": {
      const agentId = stringArg(req.args, "agent_id")
      const permissionId = stringArg(req.args, "permission_id")
      return agentId && permissionId
        ? api.respondPermission(agentId, permissionId, req.args)
        : invalid("permission_respond requires args.agent_id and args.permission_id")
    }
    case "node_approve":
      return api.approveOrRevoke(req.args, "approve")
    case "node_revoke":
      return api.approveOrRevoke(req.args, "revoke")
    case "workspace_select":
      return deps.guiWrites.workspaceSelect(req.args)
    case "integration_action":
      return deps.guiWrites.integrationAction?.(req.args) ?? unavailable("integration_action")
    case "runtime_state":
    case "runtime_events":
    case "runtime_transcript":
    case "runtime_chat":
    case "runtime_agent":
    case "runtime_task":
    case "runtime_permission":
    case "runtime_settings":
    case "runtime_credential":
    case "runtime_provider":
    case "runtime_control":
      return deps.runtime ? deps.runtime(req.cmd, req.args) : unavailable(req.cmd)
    default:
      return { ok: false, message: `unknown command "${req.cmd}"` }
  }
}

function stringArg(args: Record<string, unknown>, key: string): string {
  return typeof args[key] === "string" ? args[key] : ""
}

function unavailable(operation: string): ApiResult {
  return {
    ok: false,
    message: `This coordinator does not support ${operation}. Update or repair OpenComms.`,
    data: { code: "unsupported", operation },
  }
}

function invalid(message: string): ApiResult {
  return { ok: false, message, data: { code: "invalid_request" } }
}

function encodeResponse(req: BridgeRequest, result: ApiResult): string {
  const metadata = result as ApiResult & { code?: string; error?: { state: string; recovery?: string } }
  const data = result.data && typeof result.data === "object" ? (result.data as Record<string, unknown>) : null
  const code = metadata.code ?? data?.["code"] ?? "failed"
  const state = [
    "unsupported",
    "not_configured",
    "authentication_required",
    "permission_denied",
    "temporarily_unavailable",
  ].includes(String(code))
    ? code
    : "execution_failed"
  return JSON.stringify({
    ...result,
    id: req.id,
    request_id: req.id,
    operation: req.cmd,
    ...(!result.ok
      ? {
          code,
          error: metadata.error ?? {
            state,
            recovery: "Inspect Diagnostics using the request ID; check the operation outcome before retrying.",
          },
        }
      : {}),
    data: result.data ?? null,
  })
}

/** Match desktop/src-tauri/src/bridge_io.rs. The byte limit includes LF,
 * while the request character limit counts UTF-16 units before LF. */
export const BRIDGE_MAX_LINE_CHARS = 1_000_000
export const BRIDGE_MAX_LINE_BYTES = 4_000_000

function boundedResponse(req: BridgeRequest, result: ApiResult): string {
  let reason = "Response exceeds the native bridge size limit."
  try {
    const line = encodeResponse(req, result)
    if (Buffer.byteLength(line) < BRIDGE_MAX_LINE_BYTES) return line
  } catch {
    reason = "Response could not be encoded."
  }
  // A compact, correlated reply keeps the Rust reader synchronized. An
  // operation may have committed before we learned the result did not fit.
  const mutation = MUTATING_COMMANDS.has(req.cmd)
  const recovery = mutation
    ? "Outcome uncertain. Check persisted state using this request ID before retrying."
    : "Request a smaller result or use a paginated view where available."
  return JSON.stringify({
    id: req.id,
    request_id: req.id,
    operation: req.cmd,
    ok: false,
    code: mutation ? "outcome_uncertain" : "response_unavailable",
    ...(mutation ? { outcome: "unknown" } : {}),
    message: reason + " " + recovery,
    error: { state: "execution_failed", recovery },
    data: null,
  })
}

export function boundedBridgeLines(input: NodeJS.ReadableStream): AsyncGenerator<JsonFrame> {
  return boundedJsonFrames(input, { maxBytes: BRIDGE_MAX_LINE_BYTES - 1, maxUnits: BRIDGE_MAX_LINE_CHARS })
}

/**
 * Serialized transport only. The stdio loop answers one request at a time, so a runtime_events long poll would hold
 * every later request (an operator stop, an approval) in the pipe for the whole wait. Here the read is therefore
 * immediate: whatever is available now, in order, from the requested cursor; the caller paces its own polls.
 * HTTP and the TUI do not use this loop and keep their full long poll. No other command or argument changes.
 */
export function immediateSerialEvents(req: BridgeRequest): BridgeRequest {
  if (req.cmd !== "runtime_events") return req
  const wait = req.args["wait_ms"]
  // Only a wait the runtime would accept (the same test its own argument reader applies) becomes immediate. A
  // malformed one is passed through unchanged, so it is still refused with the same diagnostic.
  if (wait === undefined || wait === null || wait === "") return req
  const n = typeof wait === "number" ? wait : Number(wait)
  if (!Number.isFinite(n)) return req
  return { ...req, args: { ...req.args, wait_ms: 0 } }
}

export async function runBridge(deps: BridgeDeps, input: NodeJS.ReadableStream): Promise<void> {
  // HANDSHAKE FIRST: speak before listening (anti-spoofing; the Rust host
  // validates this line before writing any command).
  const checks = new SerialProviderChecks()
  const announcement = deps.write(handshakeAnnouncement())
  let handshakeDone = false
  const handshakeTimer = setTimeout(() => {
    // Stop if the host does not acknowledge the handshake within the timeout.
    deps.error(`bridge: no handshake validation within ${deps.handshakeTimeoutMs ?? 10_000}ms; exiting`)
    process.exit(2)
  }, deps.handshakeTimeoutMs ?? 10_000)
  handshakeTimer.unref?.()

  try {
    await announcement
    // Sequential dispatch and the bounded frame reader apply backpressure
    // without retaining arbitrary incomplete lines in readline's buffer.
    for await (const frame of boundedBridgeLines(input)) {
      if ("error" in frame) {
        if (!handshakeDone) continue
        const message =
          frame.error === "oversized"
            ? "request line too large for the native bridge"
            : frame.error === "utf8"
              ? "invalid UTF-8 request"
              : "incomplete request line; operation was not executed"
        deps.error("bridge: " + frame.error + " request rejected")
        await deps.write(JSON.stringify({ id: null, ok: false, code: "invalid_request", message }))
        continue
      }
      const line = frame.line
      if (!handshakeDone) {
        // The sidecar ignores stdin until the host has acknowledged the
        // handshake (the Rust side sends `{"hello_ok":true}` as the ack).
        // Anything else pre-ack is dropped WITHOUT execution.
        let ack: Record<string, unknown> | null
        try {
          ack = parseFrameObject(line)
        } catch {
          continue
        }
        if (ack?.hello_ok === true) {
          handshakeDone = true
          clearTimeout(handshakeTimer)
        }
        continue
      }
      const req = parseBridgeRequest(line)
      if ("error" in req) {
        await deps.write(JSON.stringify({ id: null, ok: false, code: "invalid_request", message: req.error }))
        continue
      }
      let result: ApiResult
      try {
        // One request at a time: a runtime settings change that finds the lock busy answers at once (see inSerialTransport).
        result = await inSerialTransport(() => dispatchBridgeCommand(deps, immediateSerialEvents(req)), checks)
        if (req.cmd === "workspace_select" && result.ok) checks.clear()
      } catch {
        deps.error("bridge dispatch failed for " + (COMMAND_SET.has(req.cmd) ? req.cmd : "unknown operation"))
        result = { ok: false, message: "Operation failed. Use the request identifier in diagnostics." }
      }
      // A broken pipe can have accepted a prefix. Stop here rather than
      // writing a second reply or dispatching a later mutation.
      await deps.write(boundedResponse(req, result))
    }
  } finally {
    checks.clear()
    clearTimeout(handshakeTimer)
  }
}

export function handshakeAnnouncementLine(): string {
  return handshakeAnnouncement()
}
