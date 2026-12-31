/**
 * Named runtime operations for every interface (browser, desktop, TUI, CLI).
 * Each validates its input; operator-only actions such as permission
 * decisions and credentials exist here and nowhere in the agent tool set.
 */
import { AsyncLocalStorage } from "node:async_hooks"
import type { ApiResult } from "../orchestrator/api.js"
import { CredentialError, CredentialStore } from "./credentials.js"
import type { RuntimeHost } from "./host.js"
import type { TaskPriority } from "./model.js"
import { PermissionRefusal, PermissionSaveError, type DecisionKind } from "./permissions.js"
import { passiveTranscript, passiveView } from "./passive.js"
import { addressAdvice, modelAdvice } from "./provider-advice.js"
import { coldModels, coldTest, ProviderCheckError } from "./provider-check.js"
import { containsRedaction, Redactor, RedactionConflict } from "./redaction.js"
import { isReworkRevision } from "./rework-view.js"
import { SerialProviderChecks } from "./serial-provider.js"
import {
  MASTER_ID,
  publicAgent,
  requireChatContent,
  requireTaskChange,
  RuntimeError,
  UnconfirmedDeploymentError,
  UnconfirmedConfigurationError,
  UnconfirmedControlError,
  UnconfirmedCommandExitError,
  UnconfirmedWriteError,
  type NativeRuntime,
  type OperatorPrincipal,
  type WorkTargets,
} from "./runtime.js"
import {
  applyModelPrice,
  validModelPrice,
  commitSettings,
  mergeLimits,
  mergeProvider,
  providerReplacementNote,
  readSettings,
  resolveMasks,
  SettingsError,
  settingsFile,
  settingsView,
  workerLimits,
  WORKER_FIELDS,
  validWorkerChange,
  validMcpServer,
  validSettings,
  validTemplate,
  type RuntimeSettings,
} from "./settings.js"
import { BUILTIN_TEMPLATES } from "./templates.js"
import { parseMasterSelection, parseTemplateSelection, ToolSelectionError, WORKER_TEXT_LIMITS } from "./tool-policy.js"

export const RUNTIME_READ_COMMANDS = ["runtime_state", "runtime_events", "runtime_transcript"] as const
export const RUNTIME_WRITE_COMMANDS = [
  "runtime_chat",
  "runtime_agent",
  "runtime_task",
  "runtime_permission",
  "runtime_settings",
  "runtime_credential",
  "runtime_provider",
  "runtime_control",
] as const

type Args = Record<string, unknown>

class InputError extends Error {}

const ok = (message: string, data?: unknown): ApiResult => ({
  ok: true,
  message,
  ...(data === undefined ? {} : { data }),
})

function failure(error: unknown): ApiResult {
  // An operation that may have happened must not be retried or described as refused.
  // Map only explicit uncertain outcomes. Ordinary contention and definite refusals keep their own codes.
  if (
    error instanceof UnconfirmedWriteError ||
    error instanceof UnconfirmedControlError ||
    error instanceof UnconfirmedCommandExitError ||
    error instanceof UnconfirmedDeploymentError ||
    error instanceof UnconfirmedConfigurationError
  )
    return {
      ok: false,
      code: "outcome_uncertain",
      message: error.message,
      ...(error.detail ? { data: error.detail } : {}),
    }
  if (error instanceof RuntimeError) {
    const code =
      error.code === "not_configured"
        ? "not_configured"
        : error.code === "busy"
          ? "temporarily_unavailable"
          : error.code === "forbidden"
            ? "permission_denied"
            : "execution_failed"
    return { ok: false, code, message: error.message, ...(error.detail ? { data: error.detail } : {}) }
  }
  if (error instanceof ProviderCheckError)
    return {
      ok: false,
      code: error.code === "not_configured" ? "not_configured" : "temporarily_unavailable",
      message: error.message,
    }
  if (error instanceof SettingsError)
    // Additive detail: the code stays as it was; `data` says why, and for a conflict which revision is current.
    return {
      ok: false,
      code: "execution_failed",
      message: error.message,
      data: { settings_reason: error.reason, ...(error.revision ? { settings_revision: error.revision } : {}) },
    }
  if (error instanceof CredentialError || error instanceof InputError)
    return { ok: false, code: "execution_failed", message: error.message }
  return {
    ok: false,
    code: "execution_failed",
    message: error instanceof Error ? error.message.slice(0, 500) : "The runtime operation failed.",
  }
}

/** A client can detect a changed revision on a read before a settings write is attempted.
 * Use the same structured refusal as the settings store, without attempting the write. */
export function settingsConflict(revision: string): ApiResult {
  return failure(
    new SettingsError(
      "The settings changed. Review the current settings before trying again. Nothing was changed.",
      "conflict",
      revision,
    ),
  )
}

function text(args: Args, key: string, max: number, required = true): string {
  const value = args[key]
  if (value === undefined || value === null || value === "") {
    if (required) throw new InputError(`${key} is required.`)
    return ""
  }
  if (typeof value !== "string") throw new InputError(`${key} must be text.`)
  if (value.length > max) throw new InputError(`${key} is too long.`)
  return value
}

function num(args: Args, key: string, fallback: number, min: number, max: number): number {
  const value = args[key]
  if (value === undefined || value === null || value === "") return fallback
  const n = typeof value === "number" ? value : Number(value)
  if (!Number.isFinite(n)) throw new InputError(`${key} must be a number.`)
  return Math.min(Math.max(Math.floor(n), min), max)
}

function toolList(args: Args): string[] {
  const value = args.tools
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string"))
    throw new InputError("tools must be a list of tool names.")
  return value
}

function list(args: Args, key: string): string[] {
  const value = args[key]
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string"))
    throw new InputError(`${key} must be a list of text.`)
  return value
}

function oneOf<T extends string>(args: Args, key: string, options: readonly T[]): T {
  const value = args[key]
  if (typeof value !== "string" || !options.includes(value as T))
    throw new InputError(`${key} must be one of: ${options.join(", ")}.`)
  return value as T
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v)

/** The settings in force and their revision, read passively: nothing is created or written. */
function currentView(host: RuntimeHost): { settings: RuntimeSettings; revision: string } {
  return host.open ? host.open.providerSettings() : readSettings()
}

/** A failed provider check's reason, followed by the address to try when the configured one is clearly incomplete. */
function providerFailure(settings: RuntimeSettings | undefined, id: string, error: string): string {
  if (!settings || !/^Provider returned HTTP 404\b/.test(error)) return error
  const advice = addressAdvice(settings.providers.find((p) => p.id === id))
  return advice ? `${error.replace(/[.\s]+$/, "")}. ${advice}` : error
}

/** The answer to a provider check, the same for an open runtime and for none. */
function providerChecked(
  settings: RuntimeSettings | undefined,
  id: string,
  result: { ok: boolean; latency_ms: number; models: string[]; error: string | null },
): ApiResult {
  if (!result.ok) {
    const error = providerFailure(settings, id, result.error ?? "")
    return { ok: true, message: `The provider check failed: ${error}`, data: { ...result, error } }
  }
  const advice = settings && modelAdvice(settings, id, result.models)
  return { ok: true, message: "The provider answered.", data: { ...result, ...(advice ? { advice } : {}) } }
}

interface Applied {
  settings: RuntimeSettings
  revision: string
  changed: boolean
  before: RuntimeSettings
}

/**
 * The change is applied to the FRESH stored settings under the shared lock, never to a copy read earlier. A lock that
 * is busy is tried again between turns of the event loop (never by stalling it), for a bounded time; a change that
 * was refused or that began writing is never repeated.
 */
const serialTransport = new AsyncLocalStorage<SerialProviderChecks>()

/**
 * Marks work that runs inside a transport that answers ONE request at a time (the stdio bridge). There a settings
 * change never waits for the lock: a busy lock is answered at once as a definite non-commit, so a later request (an
 * operator stop) is never held behind it, and nothing is queued to apply later. Other callers wait, for a bounded time.
 */
export function inSerialTransport<T>(work: () => Promise<T>, checks = new SerialProviderChecks()): Promise<T> {
  return serialTransport.run(checks, work)
}

/** How long a caller that may wait is willing to wait for another process's settings change. */
const SETTINGS_WAIT_MS = 3000

async function applyChange(
  host: RuntimeHost,
  change: (fresh: RuntimeSettings) => RuntimeSettings,
  expected: string | undefined,
): Promise<Applied> {
  const immediate = serialTransport.getStore() !== undefined
  const until = Date.now() + SETTINGS_WAIT_MS
  for (;;) {
    try {
      return host.open
        ? host.open.changeSettings(change, expected, false)
        : commitSettings(settingsFile(), change, { ...(expected === undefined ? {} : { expected }), wait: false })
    } catch (error) {
      // Busy means nothing was written. A serialized transport answers that at once; others try again between turns
      // of the event loop until their time is up. Nothing is retried after a write began or was refused.
      if (!(error instanceof SettingsError && error.reason === "busy") || immediate || Date.now() >= until) throw error
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }
}

const REVISION = /^(absent|sr1_[0-9a-f]{64})$/
function expectedRevision(args: Args): string | undefined {
  const value = args.expected_revision
  if (value === undefined) return undefined
  if (typeof value !== "string" || !REVISION.test(value))
    throw new InputError("expected_revision must be the settings_revision of the view the change is based on.")
  return value
}

function strictTemplateTools(tools: string[], field: string): void {
  try {
    parseTemplateSelection(tools, field)
  } catch (error) {
    if (error instanceof ToolSelectionError) throw new InputError(error.message)
    throw error
  }
}

/**
 * A write to the master's tools. A list sent without a mode means that list exactly (so [] is none); the mode
 * "all" is a positive opt-in and cannot come with a list; "listed" without a list keeps the current one only if
 * it is already a list. Nothing here ever inherits a stale mode into a grant, and nothing malformed becomes one.
 */
function masterPatch(
  patch: Record<string, unknown>,
  current: { tools: string[]; tools_mode?: string },
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...patch }
  const mode = patch.tools_mode
  if (mode !== undefined && mode !== "all" && mode !== "listed")
    throw new InputError('master.tools_mode must be "all" or "listed".')
  let tools: string[] | undefined
  try {
    tools = parseMasterSelection(patch.tools)
  } catch (error) {
    if (error instanceof ToolSelectionError) throw new InputError(error.message)
    throw error
  }
  if (tools === undefined && mode === undefined) return out // an unrelated change keeps the stored tools untouched
  if (tools !== undefined && mode === "all" && tools.length)
    throw new InputError('master.tools_mode "all" cannot come with a tool list.')
  if (tools === undefined && mode === "all") out.tools = []
  else if (tools === undefined && mode === "listed") {
    const keepsList = current.tools_mode === "listed" || (current.tools_mode === undefined && current.tools.length > 0)
    if (!keepsList) throw new InputError('master.tools_mode "listed" needs the list of tools.')
    out.tools = current.tools
  }
  out.tools_mode = mode ?? "listed"
  return out
}

/** A full replacement inherits nothing: a list that is present means that list exactly. */
function replacementSettings(
  settings: Record<string, unknown>,
  current: { tools: string[]; tools_mode?: string },
): Record<string, unknown> {
  if (settings.master !== undefined && !isObject(settings.master)) throw new InputError("master must be an object.")
  const master = isObject(settings.master) ? settings.master : {}
  const states = master.tools !== undefined || master.tools_mode !== undefined
  // The old meaning of an omitted list is "all". A replacement that omits it cannot quietly restore that after a
  // list or an explicit none; it has to say what the master may use.
  const holdsList = current.tools_mode === "listed" || (current.tools_mode === undefined && current.tools.length > 0)
  if (!states && holdsList)
    throw new InputError(
      "A full replacement must state master.tools or master.tools_mode: the master currently has a tool list, and leaving it out would not keep it.",
    )
  return { ...settings, master: masterPatch(master, { tools: [] }) }
}

/** Settings changes by section. Unknown sections are refused, not ignored. */
async function settingsChange(host: RuntimeHost, args: Args): Promise<Applied> {
  const known = new Set([
    "settings",
    "provider",
    "remove_provider",
    "model_pricing",
    "master",
    "defaults",
    "runtime",
    "ui",
    "template",
    "remove_template",
    "import_templates",
    "mcp_server",
    "remove_mcp_server",
    "request_id",
    "operation_id",
    "expected_revision",
  ])
  for (const key of Object.keys(args)) if (!known.has(key)) throw new InputError(`Unknown settings section: ${key}.`)
  const expected = expectedRevision(args)
  if (containsRedaction(args))
    throw new SettingsError(
      "The settings include hidden text. Supply the original values without redaction markers or change only the fields you can verify.",
    )
  if (Object.hasOwn(args, "model_pricing")) {
    if (
      !expected ||
      Object.keys(args).some((k) => !["model_pricing", "expected_revision", "request_id", "operation_id"].includes(k))
    )
      throw new InputError("Update one model price by itself with the reviewed settings revision.")
    const change = validModelPrice(args.model_pricing)
    if (host.open?.redactor.holds(change.model)) throw new InputError("A protected value cannot be used as a model ID.")
    return applyChange(host, (next) => applyModelPrice(next, change), expected)
  }
  if (isObject(args.settings)) {
    const incoming = args.settings
    // A whole document, including a view that was sent back, replaces what is stored. That is only safe against the
    // revision it was read at, so it cannot be applied without one.
    if (expected === undefined)
      throw new InputError(
        "A full replacement needs expected_revision: send back the settings_revision of the view it came from.",
      )
    return applyChange(
      host,
      (fresh) => {
        const raw = replacementSettings(incoming, fresh.master)
        const providers = Array.isArray(raw.providers)
          ? raw.providers.map((p) =>
              resolveMasks(p, isObject(p) ? fresh.providers.find((stored) => stored.id === p.id) : undefined, true),
            )
          : raw.providers
        return validSettings({ ...raw, providers })
      },
      expected,
    )
  }
  // A targeted change applies to the fresh stored fields it names and leaves everything else as it is.
  return applyChange(
    host,
    (next) => {
      if (args.provider !== undefined) {
        const raw = args.provider
        const stored = isObject(raw) ? next.providers.find((p) => p.id === raw.id) : undefined
        const provider = mergeProvider(raw, stored)
        next.providers = [...next.providers.filter((p) => p.id !== provider.id), provider]
      }
      if (typeof args.remove_provider === "string") {
        if (next.master.provider === args.remove_provider)
          throw new InputError("The master AI uses this provider. Choose another provider for the master first.")
        next.providers = next.providers.filter((p) => p.id !== args.remove_provider)
      }
      for (const section of ["master", "defaults", "runtime", "ui"] as const)
        if (args[section] !== undefined) {
          if (!isObject(args[section])) throw new InputError(`${section} must be an object.`)
          const patch: Record<string, unknown> =
            section === "master" ? masterPatch(args[section], next.master) : { ...args[section] }
          // Nested limits apply field by field, so a limit the change does not name keeps its stored value.
          if (section === "master" && patch.limits !== undefined)
            patch.limits = mergeLimits(next.master.limits, patch.limits)
          if (section === "defaults" && patch.worker_limits !== undefined)
            patch.worker_limits = mergeLimits(next.defaults.worker_limits, patch.worker_limits)
          Object.assign(next[section], patch)
        }
      if (args.template !== undefined) {
        const template = validTemplate(args.template)
        strictTemplateTools(template.tools, "template.tools")
        if (BUILTIN_TEMPLATES.some((b) => b.id === template.id) && !isObject(args.template))
          throw new InputError("Invalid template.")
        next.templates = [...next.templates.filter((t) => t.id !== template.id), template]
      }
      if (typeof args.remove_template === "string")
        next.templates = next.templates.filter((t) => t.id !== args.remove_template)
      if (args.import_templates !== undefined) {
        if (!Array.isArray(args.import_templates) || args.import_templates.length > 50)
          throw new InputError("import_templates must be a list of up to 50 templates.")
        for (const [i, raw] of args.import_templates.entries()) {
          const template = validTemplate(raw, `import_templates[${i}]`)
          strictTemplateTools(template.tools, `import_templates[${i}].tools`)
          next.templates = [...next.templates.filter((t) => t.id !== template.id), template]
        }
      }
      if (args.mcp_server !== undefined) {
        const server = validMcpServer(args.mcp_server)
        next.mcp_servers = [...next.mcp_servers.filter((s) => s.id !== server.id), server]
      }
      if (typeof args.remove_mcp_server === "string")
        next.mcp_servers = next.mcp_servers.filter((s) => s.id !== args.remove_mcp_server)
      return next
    },
    expected,
  )
}

function credentials(host: RuntimeHost): CredentialStore {
  return host.open?.credentials ?? host.dependencies.credentials ?? new CredentialStore()
}

const DEPLOY_FIELDS = [
  ...WORKER_FIELDS,
  "role",
  "objective",
  "instructions",
  "reasoning_effort",
  "communication",
  "isolated",
  "tools",
  "tools_mode",
]

/** Check the whole shape before touching the project. Never echo an unknown
 * field name, which can contain arbitrary data. A missing optional field
 * in a typed call has the same effect as omission over JSON. */
function deploymentOptions(args: Args) {
  for (const key of Object.keys(args)) {
    if (["name", "template", "expected_revision", "action", "request_id", "operation_id"].includes(key)) continue
    if (!DEPLOY_FIELDS.includes(key))
      throw new InputError("Unknown deployment option. Choose from " + DEPLOY_FIELDS.join(", ") + ".")
    if (args[key] === null) throw new InputError(key + " cannot be null. Omit it to inherit its default.")
    if (key === "model" && typeof args[key] === "string" && (!args[key].trim() || args[key].trim() !== args[key]))
      throw new InputError("Use a nonempty model ID without surrounding spaces or omit model.")
  }
}

/** A desktop pipe can answer only one call at a time. Let the next request
 * (especially an emergency stop) through while a worker is winding down.
 * Never repeat the control or send a second reply to the same request. */
async function workerControlReply(
  host: RuntimeHost,
  runtime: NativeRuntime,
  id: string,
  action: "stop" | "restart",
  completion: Promise<void>,
): Promise<ApiResult> {
  const done = action === "stop" ? "Stopped." : "Restarted."
  if (!serialTransport.getStore()) {
    await completion
    return ok(done)
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const settled = await Promise.race([
      completion.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), 75)
      }),
    ])
    if (settled) return ok(done)
  } finally {
    clearTimeout(timer)
  }
  const label = action === "stop" ? "Stop" : "Restart"
  void completion
    .catch((error) => {
      // An unresolved command already posted its own specific notice.
      if (error instanceof UnconfirmedCommandExitError) return
      // The operator may already have changed projects. Never copy a delayed
      // failure (or its exception text) to a different project.
      if (host.open === runtime)
        runtime.notify("warning", label + " could not be confirmed", "Check the agent status before retrying.", {
          agent_id: id,
        })
    })
    .catch(() => {
      /* The original runtime can be closing. */
    })
  // The desktop may close or change projects as soon as this reply arrives.
  // Record only a stop. Recovery must never turn a pending restart into work.
  if (action === "stop") runtime.savePendingStop(id)
  return ok(label + " is still pending. Check Agents before retrying.", { agent_id: id, control_pending: action })
}

async function agentAction(
  host: RuntimeHost,
  args: Args,
  principal: OperatorPrincipal | undefined,
): Promise<ApiResult> {
  const action = oneOf(args, "action", [
    "deploy",
    "pause",
    "resume",
    "stop",
    "restart",
    "configure",
    "review_context",
    "recover",
    "review_attempt",
    "reconcile",
  ] as const)
  if (action === "deploy") {
    deploymentOptions(args)
    if (args.isolated !== undefined && typeof args.isolated !== "boolean")
      throw new InputError("isolated must be true or false.")
    // A blank optional description means the template default. Policies are never defaulted
    // from a malformed value, including a false or empty string.
    const description = (key: string) => args[key] !== undefined && args[key] !== ""
    const spec = {
      name: text(args, "name", WORKER_TEXT_LIMITS.name),
      template: text(args, "template", 48),
      ...(description("role") ? { role: text(args, "role", WORKER_TEXT_LIMITS.role) } : {}),
      ...(description("objective") ? { objective: text(args, "objective", WORKER_TEXT_LIMITS.objective) } : {}),
      ...(description("instructions") ? { instructions: text(args, "instructions", 16_000) } : {}),
      ...(args.provider !== undefined ? { provider: text(args, "provider", 48) } : {}),
      ...(args.model !== undefined ? { model: text(args, "model", WORKER_TEXT_LIMITS.model) } : {}),
      ...(args.reasoning_effort !== undefined
        ? { reasoning_effort: oneOf(args, "reasoning_effort", ["low", "medium", "high"] as const) }
        : {}),
      ...(args.permission_profile !== undefined
        ? {
            permission_profile: oneOf(args, "permission_profile", [
              "read_only",
              "supervised",
              "standard",
              "trusted",
            ] as const),
          }
        : {}),
      ...(args.communication !== undefined
        ? { communication: oneOf(args, "communication", ["master_only", "team", "none"] as const) }
        : {}),
      ...(args.execution_mode !== undefined
        ? { execution_mode: oneOf(args, "execution_mode", ["autonomous", "supervised"] as const) }
        : {}),
      // Present means a selection (an empty list is an explicit none). null or anything but a list is refused.
      ...(args.tools !== undefined ? { tools: toolList(args) } : {}),
      ...(args.tools_mode !== undefined ? { tools_mode: text(args, "tools_mode", 16) } : {}),
      ...(args.limits !== undefined ? { limits: workerLimits(args.limits) } : {}),
      ...(args.isolated !== undefined ? { isolated: args.isolated } : {}),
    }
    const reviewed = expectedRevision(args)
    if (containsRedaction(spec))
      throw new InputError("The deployment includes hidden text. Use the original values without redaction markers.")
    const { runtime, agent } = host.deployWorker(spec, reviewed)
    try {
      return ok(`Deployed ${agent.name}.`, { agent: runtime.agentView(agent) })
    } catch {
      throw new UnconfirmedDeploymentError()
    }
  }
  const id = text(args, "agent_id", 64)
  // Decisions and reviews may only affect an existing runtime.
  const open = () =>
    action === "review_context" || action === "recover" || action === "review_attempt" || action === "reconcile"
      ? activeRuntime(host)
      : host.getForControl({ agent: id })
  if (action === "review_attempt" || action === "reconcile") {
    // Operator-only, and only for the authenticated local console that supplied a principal for THIS call. The principal is never
    // read from the arguments, a component name or an actor, so a standalone host, a worker tool, a script and a passive read have
    // none and are refused before anything is looked at. Neither action opens a runtime, wakes a runner or touches a queue.
    if (!principal)
      throw new RuntimeError(
        "Only the authenticated local console may review or decide an attempt, so nothing was done.",
        "forbidden",
        { reason: "not_authorized" },
      )
    const runtime = open()
    if (action === "review_attempt") {
      const query = {
        ...(args.attempt_id !== undefined ? { attempt_id: text(args, "attempt_id", 64) } : {}),
        ...(args.receipt_id !== undefined ? { receipt_id: text(args, "receipt_id", 64) } : {}),
      }
      return ok("Attempts and decisions.", runtime.reviewAttempts(principal, id, query))
    }
    if (args.tokens_accepted !== undefined && typeof args.tokens_accepted !== "boolean")
      throw new RuntimeError("tokens_accepted must be true or false.", "invalid")
    if (args.stated !== undefined && args.stated !== null && !isObject(args.stated))
      throw new RuntimeError("stated must be an object with input_tokens, output_tokens and cost.", "invalid")
    const receipt = runtime.reconcileAttempt(principal, {
      agent_id: id,
      attempt_id: text(args, "attempt_id", 64),
      target: text(args, "target", 64),
      decision: oneOf(args, "decision", ["keep_unknown", "no_charge", "charged"] as const),
      receipt_key: text(args, "receipt_key", 64),
      stated: (args.stated ?? null) as never,
      tokens_accepted: args.tokens_accepted === true,
    })
    return ok(receipt["replayed"] === true ? "That decision was already recorded." : "Decision recorded.", { receipt })
  }
  if (action === "review_context") {
    // Operator-only, and only for a running runtime: it changes what an agent may send, and starts nothing.
    const decision = oneOf(args, "decision", ["continue", "fresh"] as const)
    const expected = args.expected_review
    return ok(open().reviewContext(id, decision, expected))
  }
  if (action === "recover") {
    // Operator-only, and only on a runtime that is ALREADY active: an invalid or stale request never opens one. It decides one
    // interrupted turn, by the identifier that was read; retry queues exactly one correlated item, decline starts nothing.
    const decision = oneOf(args, "decision", ["retry", "decline"] as const)
    const result = open().recoverInterruption(id, args.expected_interruption, decision)
    return ok(
      result.replayed === true
        ? "That decision was already recorded."
        : decision === "retry"
          ? "Retry queued."
          : "Declined.",
      result,
    )
  }
  if (action === "pause" || action === "resume") {
    // Lift a stop on an interrupted instance without starting it or consuming its queue.
    const runtime = host.startupPending ? activeRuntime(host) : open()
    runtime.setPaused("user", id, action === "pause")
    if (host.startupPending && action === "resume")
      return ok("Pause lifted. Review the queued work and start the runtime to finish recovery.")
    return ok(action === "pause" ? "Paused. A command already running may continue." : "Resumed.")
  }
  if (action === "stop") {
    if (id === MASTER_ID) throw new RuntimeError("The master cannot be stopped. Pause it instead.", "forbidden")
    const reason = text(args, "reason", 500, false) || "Stopped by the operator."
    const runtime = open()
    return workerControlReply(host, runtime, id, action, runtime.terminate(id, reason))
  }
  if (action === "restart") {
    const runtime = open()
    return workerControlReply(host, runtime, id, action, runtime.restart(id))
  }
  const patch = validWorkerChange(
    Object.fromEntries(
      Object.entries(args).filter(([key]) => !["agent_id", "action", "request_id", "operation_id"].includes(key)),
    ),
  )
  if (id === MASTER_ID) throw new RuntimeError("Configure the master in Settings.", "forbidden")
  const agent = open().configure(id, patch)
  // The same public view every other answer shows: the runtime's own bookkeeping on the agent never leaves this route.
  return ok("Updated.", { agent: publicAgent(agent) })
}

function taskAction(open: (targets: WorkTargets) => NativeRuntime, args: Args): ApiResult {
  const action = oneOf(args, "action", ["create", "assign", "update", "verify", "rework"] as const)
  if (action === "create") {
    // The bridge forwards the caller's request ID (or the transport's) as operation_id.
    const operation = text(args, "operation_id", 128, false)
    const spec = {
      title: text(args, "title", 200),
      description: text(args, "description", 20_000, false),
      criteria: list(args, "criteria"),
      priority: (args.priority
        ? oneOf(args, "priority", ["low", "normal", "high", "urgent"] as const)
        : "normal") as TaskPriority,
      depends_on: list(args, "depends_on"),
      assign_to: text(args, "assign_to", 64, false) || null,
    }
    const message = open({ tasks: spec.depends_on, worker: spec.assign_to, mayReplay: !!operation }).createTask(
      "user",
      spec,
      operation ? { operation_id: operation } : {},
    )
    return ok(message)
  }
  const taskId = text(args, "task_id", 64)
  if (action === "assign" || action === "rework") {
    const agentId = text(args, "agent_id", 64)
    const note = text(args, "note", 4000, false)
    // The route's own operation ID keys the assignment: a retry after a lost reply returns the recorded answer and sends nothing twice.
    const operation = text(args, "operation_id", 128, false)
    if (action === "rework" && args.replay_only !== undefined && typeof args.replay_only !== "boolean")
      throw new InputError("replay_only must be true or false.")
    if (action === "rework" && args.replay_only !== true && !isReworkRevision(args.expected_task))
      throw new InputError("Review the task first and supply its rework_revision as expected_task.")
    if (action === "rework" && args.replay_only === true && !operation)
      throw new InputError("Supply the original operation_id to look up the receipt.")
    const runtime = open({ tasks: [taskId], worker: agentId, mayReplay: !!operation })
    const message = runtime.assignTask("user", taskId, agentId, note, {
      ...(operation ? { operation_id: operation } : {}),
      ...(action === "rework"
        ? {
            rework: true,
            confirm_stopped: args.confirm_stopped === true,
            expected_task: args.expected_task === undefined ? undefined : text(args, "expected_task", 64),
            replay_only: args.replay_only === true,
          }
        : {}),
    })
    const replacement = action === "rework" ? runtime.replacementOf(taskId) : null
    return replacement ? ok(message, { task_id: replacement, rework_of: taskId }) : ok(message)
  } else if (action === "verify") {
    const agentId = text(args, "agent_id", 64)
    open({ tasks: [taskId], worker: agentId }).requestVerification("user", taskId, agentId)
  } else {
    const patch = {
      ...(args.status ? { status: oneOf(args, "status", ["cancelled", "failed", "queued"] as const) } : {}),
      ...(args.priority ? { priority: oneOf(args, "priority", ["low", "normal", "high", "urgent"] as const) } : {}),
      ...(args.note ? { note: text(args, "note", 4000) } : {}),
    }
    requireTaskChange(patch)
    // The route's operation ID (the bridge supplies one even when the user gave none) keys the non-status writer. A status patch keeps
    // its complete legacy branch, which ignores the key.
    const operation = text(args, "operation_id", 128, false)
    return ok(open({ tasks: [taskId] }).updateTask("user", taskId, patch, operation ? { operation_id: operation } : {}))
  }
  return ok("Task updated.")
}

/** The open runtime, or a refusal that opens nothing. */
function activeRuntime(host: RuntimeHost, purpose: "decision" | "receipt" = "decision"): NativeRuntime {
  if (host.open) return host.open
  throw new RuntimeError(
    purpose === "receipt"
      ? "The native runtime is not active. To check the saved result, start it with opencomms runtime start and repeat this command."
      : "The native runtime is not active, so nothing is waiting for a decision. Activate it first (opencomms runtime start).",
    "conflict",
    { reason: "not_active" },
  )
}

function uncertainPermission(): ApiResult {
  return {
    ok: false,
    code: "outcome_uncertain",
    message: "Permission change unconfirmed. Check decisions, grants and rules before trying again.",
    data: { permission_change: "unconfirmed" },
  }
}

function permissionAction(open: () => NativeRuntime, args: Args): ApiResult {
  const action = oneOf(args, "action", ["review", "decide", "revoke", "rule", "save_policy"] as const)
  // The bridge can supply both ids. No other option is metadata. In particular,
  // an unrecognized restriction must never become an unrestricted approval.
  const fields = (...allowed: string[]) => {
    for (const key of Object.keys(args))
      if (!["action", "request_id", "operation_id", ...allowed].includes(key))
        throw new InputError("Unexpected permission option. Check the action, target and restrictions.")
  }
  if (action === "review") {
    fields()
    const id = text(args, "request_id", 64)
    const runtime = open()
    const review = runtime.permissions.review(id)
    if (!review)
      throw new RuntimeError(
        "Complete details are unavailable. Check the pending request. If necessary, deny it and ask for a smaller change.",
        "conflict",
      )
    return ok("Untrusted file operation for review.", { ...review, project: runtime.projectDir })
  }
  if (action === "decide") {
    fields("decision", "scope", "duration_ms", "all_agents", "review_id")
    const decision = oneOf(args, "decision", [
      "once",
      "session",
      "scope",
      "persistent",
      "deny",
    ] as const) as DecisionKind
    const requestId = text(args, "request_id", 64)
    if (Object.hasOwn(args, "all_agents") && args.all_agents !== false)
      throw new InputError("Decide for one agent. Use an explicit operator policy rule for all agents.")
    if (Object.hasOwn(args, "duration_ms") && typeof args.duration_ms !== "number")
      throw new InputError("duration_ms must be an integer number of milliseconds.")
    const options = {
      ...(Object.hasOwn(args, "review_id") ? { review_id: text(args, "review_id", 64) } : {}),
      ...(Object.hasOwn(args, "scope") ? { scope: text(args, "scope", 2000) } : {}),
      ...(typeof args.duration_ms === "number" ? { duration_ms: args.duration_ms } : {}),
    }
    const runtime = open()
    const request = runtime.permissions.pendingRequests().find((r) => r.id === requestId)
    runtime.decidePermission(requestId, decision, options)
    return ok(decision === "deny" ? "Denied." : "Approved.", { permission: { id: requestId, ...request?.decision } })
  }
  if (action === "save_policy") {
    fields("expected_policy")
    const expected = text(args, "expected_policy", 64)
    const policy = open().permissions
    policy.savePolicy(expected)
    return ok("Active policy saved.", { policy_saved: expected, policy_revision: policy.policyRevision() })
  }
  const reviewedPolicy = () => {
    const policy = open().permissions
    if (Object.hasOwn(args, "expected_policy") && text(args, "expected_policy", 64) !== policy.policyRevision())
      throw new RuntimeError("Rules or grants changed. Refresh and review the policy again.", "conflict")
    return policy
  }
  if (action === "revoke") {
    fields("id", "expected_policy")
    const id = text(args, "id", 64)
    if (!reviewedPolicy().revoke(id)) throw new RuntimeError("No such grant or rule.", "not_found")
    return ok("Revoked.", { revoked: id })
  }
  fields("agent", "tool", "scope", "effect", "note", "expected_policy")
  const spec = {
    agent: text(args, "agent", 64),
    tool: text(args, "tool", 120),
    scope: text(args, "scope", 2000),
    effect: oneOf(args, "effect", ["allow", "ask", "deny"] as const),
    ...(Object.hasOwn(args, "note") ? { note: text(args, "note", 200) } : {}),
  }
  if (spec.effect === "allow" && (spec.tool === "*" || spec.tool === "run_command") && spec.scope === "*")
    throw new InputError("Choose a specific tool or a command scope. An allow rule cannot cover every command.")
  const rule = reviewedPolicy().addRule(spec)
  return ok("Rule added.", { rule })
}

/**
 * Every answer leaves through the same projection as the events and the saved files: a known credential value in
 * a message, an error or returned data is replaced, whichever operation produced it. With no runtime open there is
 * nothing known to project.
 */
export async function handleRuntimeCommand(
  host: RuntimeHost,
  cmd: string,
  args: Args,
  /** The authenticated local operator, supplied separately and only by the console's own request path. Never read from args. */
  principal?: OperatorPrincipal,
): Promise<ApiResult> {
  const result = await runtimeCommand(host, cmd, args, principal)
  // `open` never starts a runtime; with none open nothing is known and the answer is returned as it is.
  const redactor = host.open?.redactor
  if (!redactor) return result
  try {
    if (!redactor.deepHolds(result)) return result
    if (cmd === "runtime_permission" && args.action !== "review" && result.ok) return uncertainPermission()
    return redactor.deep(result)
  } catch (error) {
    if (cmd === "runtime_permission" && args.action !== "review" && (result.ok || result.code === "outcome_uncertain"))
      return uncertainPermission()
    if (!(error instanceof RedactionConflict)) throw error
    // A known value sits in this answer's structure (an identifier, a key): withhold the answer, never rewrite it.
    if (cmd === "runtime_agent" && args.action === "deploy" && result.ok)
      return failure(new UnconfirmedDeploymentError())
    if (cmd === "runtime_agent" && args.action === "configure" && result.ok)
      return failure(new UnconfirmedConfigurationError())
    if (
      cmd === "runtime_agent" &&
      ["stop", "pause", "restart", "resume"].includes(String(args.action)) &&
      (result.ok || result.code === "outcome_uncertain")
    )
      return failure(new UnconfirmedControlError())
    return {
      ok: false,
      code: "execution_failed",
      message:
        "This answer was withheld: a protected credential value appears in one of its identifiers or keys. Stop using the matching credential (replace or remove it), then restart OpenComms.",
    }
  }
}

async function runtimeCommand(
  host: RuntimeHost,
  cmd: string,
  args: Args,
  principal: OperatorPrincipal | undefined,
): Promise<ApiResult> {
  try {
    switch (cmd) {
      case "runtime_state": {
        // A read never starts anything: an open runtime answers for itself, otherwise the stored state is described.
        const seen = host.observe()
        if (seen.kind === "open") {
          const credentials = await seen.runtime.credentials.list()
          // The list is asynchronous. If the selected project changed, or this runtime was closed (or replaced by
          // another host generation on the same path) while it ran, the observation belongs to something that is no
          // longer the answer to this question, so it is refused rather than returned as current.
          if (host.open !== seen.runtime)
            throw new RuntimeError("The workspace changed while its state was being read. Read it again.", "busy")
          const snapshot = seen.runtime.snapshot({ reworkRevisions: true })
          const incomplete = host.startupPending
          return ok("Native runtime state.", {
            available: true,
            active: true,
            // ok only says the question was answered. Ready means open, a master configured and no stop in force.
            ready:
              !incomplete &&
              snapshot.withheld === undefined &&
              !(isObject(snapshot.permissions) && snapshot.permissions.storage_unverified === true) &&
              snapshot["configured"] === true &&
              snapshot["emergency_stopped"] !== true &&
              snapshot.settings_unavailable === undefined,
            passive: false,
            activation: "active",
            ...snapshot,
            ...(incomplete
              ? {
                  startup_pending: true,
                  startup_revision: host.startupRevision(snapshot),
                  queued_messages: seen.runtime.queuedBacklog(),
                  reason: "Runtime startup did not finish. Review queued work before starting again.",
                }
              : {}),
            credentials,
          })
        }
        if (seen.kind === "passive")
          return ok("The native runtime is not running here. Its stored state is shown without starting it.", {
            ...seen.view(),
            credentials: [],
          })
        // No project: the stored user settings and an empty project state. Nothing is opened, whatever was asked.
        return {
          ok: true,
          message: "User settings. Select a project to start a runtime.",
          data: {
            ...passiveView(null, { activation: "inactive", reason: "Select a project first." }, false),
            credentials: [],
          },
        }
      }
      case "runtime_events": {
        const since = num(args, "since", 0, 0, Number.MAX_SAFE_INTEGER)
        const wait = num(args, "wait_ms", 0, 0, 25_000)
        const limit = num(args, "limit", 500, 1, 2000)
        const seen = host.observe()
        // With no runtime open there is nothing to wait for and nothing to start: the empty answer has the same
        // shape as one from a runtime that has not had an event yet, so a client's first cursor stays valid.
        if (seen.kind !== "open")
          return ok("The native runtime is not running here, so there are no events.", {
            events: [],
            seq: 0,
            reset: false,
            active: false,
            activation: seen.kind === "passive" ? seen.activation : "inactive",
          })
        return ok("Runtime events.", {
          ...(await host.events(since, wait, limit)),
          event_stream: seen.runtime.eventStream,
        })
      }
      case "runtime_transcript": {
        const agentId = text(args, "agent_id", 64)
        const limit = num(args, "limit", 400, 1, 2000)
        const seen = host.observe()
        if (seen.kind === "open")
          return ok("Agent history.", { agent_id: agentId, items: seen.runtime.transcript(agentId, limit) })
        if (seen.kind === "none") throw new RuntimeError("Select a project first.", "not_configured")
        if (seen.activation === "unreadable") throw new RuntimeError(seen.inspection.reason, "limit")
        return ok("Agent history (stored, read without starting the runtime).", {
          agent_id: agentId,
          items: passiveTranscript(host.selected!, seen.inspection, agentId, limit),
          active: false,
          activation: seen.activation,
        })
      }
      case "runtime_chat": {
        // Chat always addresses the master. Never ignore a different target or a
        // caller's attempted restriction, and validate before taking a project lease.
        if (Object.keys(args).some((key) => !["content", "request_id", "operation_id"].includes(key)))
          throw new InputError("Unexpected chat option. Send only the message content to the master.")
        const content = text(args, "content", 20_000)
        requireChatContent(content)
        const runtime = host.getForWork()
        const message = runtime.chat(content)
        return ok("Sent to the master AI.", { message_id: message.id, event_stream: runtime.eventStream })
      }
      case "runtime_agent":
        return await agentAction(host, args, principal)
      case "runtime_task":
        return taskAction(
          (targets) =>
            args.action === "rework" && args.replay_only === true
              ? activeRuntime(host, "receipt")
              : host.getForControl(targets),
          args,
        )
      case "runtime_permission":
        // A request waits only inside a running runtime. With none open there is nothing to decide, and a decision is
        // never a reason to open one.
        return permissionAction(() => activeRuntime(host), args)
      case "runtime_settings": {
        const applied = await settingsChange(host, args)
        const before = applied.before.master
        const saved = applied.settings
        // Say so when an unmarked list that kept the reporting baseline became an exact list.
        const notes =
          before.tools_mode === undefined && before.tools.length && saved.master.tools_mode === "listed"
            ? [
                "The master's unmarked tool list kept the reporting baseline. It is now an exact list, so the baseline tools are no longer added. Add them to the list to keep them.",
              ]
            : []
        if (applied.changed && isObject(args.provider)) {
          const id = args.provider.id
          const note = providerReplacementNote(
            applied.before.providers.find((p) => p.id === id),
            saved.providers.find((p) => p.id === id),
          )
          if (note) notes.push(note)
        }
        return ok(applied.changed ? "Settings saved." : "Settings unchanged.", {
          settings: settingsView(saved),
          settings_revision: applied.revision,
          ...(notes.length ? { notes } : {}),
        })
      }
      case "runtime_credential": {
        const action = oneOf(args, "action", ["set", "delete", "list"] as const)
        const store = credentials(host)
        if (action === "list")
          return ok("Stored credentials.", { backend: store.backendDescription, credentials: await store.list() })
        const name = text(args, "name", 128)
        if (action === "set") await store.set(name, text(args, "secret", 16 * 1024))
        else await store.delete(name)
        return ok(action === "set" ? "Credential saved." : "Credential removed.", { name })
      }
      case "runtime_provider": {
        const serial = serialTransport.getStore()
        if (serial && args.action === "check_result") return serial.read(text(args, "check_id", 36))
        const action = oneOf(args, "action", ["test", "models"] as const)
        const id = text(args, "provider_id", 48)
        // A check authorizes that check and nothing else. With no runtime open, it runs on the stored settings and
        // credentials alone: no runtime is opened, no lease taken, no queued work woken.
        const runtime = host.open
        // The endpoint can change while the provider answers. A stale check cannot
        // say anything about the replacement endpoint, even when both have the same ID.
        const expected = expectedRevision(args)
        const verify = (actual: string) => {
          if (expected !== undefined && (actual !== expected || host.open !== runtime))
            throw new SettingsError(
              "The provider settings changed. Refresh settings and check the provider again.",
              "conflict",
              actual,
            )
        }
        const revision = currentView(host).revision
        verify(revision)
        const guidance = () => {
          if (host.open !== runtime && expected === undefined) return
          const next = currentView(host)
          verify(next.revision)
          return next.revision === revision ? next.settings : undefined
        }
        const check = async (signal?: AbortSignal): Promise<ApiResult> => {
          if (!runtime) {
            const dependencies = host.dependencies
            const cold = {
              credentials: dependencies.credentials ?? new CredentialStore(),
              expectedRevision: expected,
              signal,
              ...(dependencies.adapterFor ? { adapterFor: dependencies.adapterFor } : {}),
            }
            const masks = new Redactor(() => cold.credentials.knownSecrets())
            if (action === "test") {
              const result = await coldTest(id, cold)
              return masks.deep(providerChecked(guidance(), id, result))
            }
            try {
              const models = await coldModels(id, cold)
              if (expected !== undefined) guidance()
              return ok("Models.", { models })
            } catch (error) {
              if (error instanceof Error) error.message = masks.text(providerFailure(guidance(), id, error.message))
              throw error
            }
          }
          if (action === "test") {
            const result = await runtime.testProvider(id, expected, signal)
            return providerChecked(guidance(), id, result)
          }
          try {
            const models = await runtime.models(id, args.refresh === true, expected, signal)
            if (expected !== undefined) guidance()
            return ok("Models.", { models: models.map((m) => ({ ...m, id: runtime.redactText(m.id) })) })
          } catch (error) {
            const reason = runtime.redactText(error instanceof Error ? error.message : "The model listing failed.")
            throw new RuntimeError(providerFailure(guidance(), id, reason))
          }
        }
        if (!serial) return await check()
        const selected = host.selected
        return await serial.begin(
          (signal) => check(signal).catch(failure),
          () => host.selected === selected && host.open === runtime && currentView(host).revision === revision,
        )
      }
      case "runtime_control": {
        // Conversation with workers goes through the master AI only; the operator
        // controls lifecycle, configuration and the emergency stop.
        const action = oneOf(args, "action", ["emergency_stop", "activate"] as const)
        if (action === "activate") {
          if (Object.hasOwn(args, "expected_startup")) {
            const current = host.open
            if (
              !current ||
              typeof args.expected_startup !== "string" ||
              host.startupRevision(current.snapshot()) !== args.expected_startup
            )
              throw new RuntimeError(
                "The startup attempt, settings or queued work changed. Review the runtime again.",
                "conflict",
              )
          }
          // The one deliberate way to open an idle project's runtime (the CLI's explicit start). A stopped project
          // is not activated: it has to be resumed by the operator first.
          if (host.isStopped())
            return {
              ok: false,
              code: "execution_failed",
              message: "This project is stopped. Resume it before activating its native runtime.",
              data: { activation: "inactive" },
            }
          host.get()
          return ok("The native runtime is active.", { open: true, activation: "active" })
        }
        // Never start a runtime just to stop it: with none open here, nothing is running to stop.
        const runtime = host.open
        if (!runtime) return ok("No native runtime is open here, so nothing is running to stop.", { open: false })
        const outcome = runtime.emergencyStop()
        const detail =
          `${outcome.paused.length} paused, ${outcome.cancelled_requests} request(s) cancelled, ${outcome.in_flight.length} still settling.` +
          (outcome.command_exit_pending ? " Waiting for command exit. Check Agents before resuming." : "")
        if (!outcome.durable)
          return {
            ok: false,
            code: "execution_failed",
            message: `The stop is in force but could not be saved and will not survive a restart. ${detail} Run it again after fixing the problem.`,
            data: { open: true, ...outcome },
          }
        return ok(`Every agent was paused. ${detail}`, { open: true, ...outcome })
      }
      default:
        return { ok: false, code: "unsupported", message: "Unknown runtime operation." }
    }
  } catch (error) {
    const reply = failure(error)
    if (cmd === "runtime_permission" && args.action !== "review") {
      if (error instanceof PermissionSaveError)
        return {
          ...reply,
          data: { permission_change: error.outcome, ...(error.policyId ? { policy_id: error.policyId } : {}) },
        }
      if (
        !(error instanceof RuntimeError || error instanceof PermissionRefusal || error instanceof InputError) ||
        reply.code === "outcome_uncertain"
      )
        return uncertainPermission()
      return { ...reply, data: { ...(isObject(reply.data) ? reply.data : {}), permission_change: "refused" } }
    }
    if (cmd === "runtime_agent" && args.action === "deploy" && reply.code !== "outcome_uncertain") {
      // Only the runtime can distinguish a refusal from a lost reply. A generic transport
      // error can carry the same code as a validation error after publication.
      if (!(error instanceof RuntimeError || error instanceof InputError || error instanceof SettingsError))
        return failure(new UnconfirmedDeploymentError())
      return { ...reply, data: { ...(isObject(reply.data) ? reply.data : {}), deployment: "refused" } }
    }
    return reply
  }
}
