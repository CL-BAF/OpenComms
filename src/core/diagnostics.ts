/** Local observability. Only a closed vocabulary, measurements and pseudonymous references
 * may cross the log/export boundary. Never serialize errors, prompts, argv, host URLs,
 * filesystem paths, credentials, or free-form text supplied by a peer or adapter. */
import { createHmac } from "node:crypto"
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  writeFileSync,
} from "node:fs"
import { basename, isAbsolute, join, parse, relative, resolve } from "node:path"
import { VERSION } from "../version.js"
import { localNodeIdFor, ORCHESTRATOR_FILE, validateOrchestratorState } from "../orchestrator/state.js"
import { checkPrivateDirectory, documentRevision, ensurePrivateDirectory } from "./atomic-file.js"
import { projectBinding, type Validation } from "./document.js"
import { sameFile, withProjectLockSync } from "./project-lock.js"
import { validateState } from "./store.js"
import { STATE_DIR, STATE_FILE, type DeliveryStatus } from "./types.js"

export const DIAGNOSTIC_LOG_BYTES = 64 * 1024
export function diagnosticVersion(value: unknown): string | null {
  return typeof value === "string" && /^v?\d{1,6}\.\d{1,6}\.\d{1,6}(?:-(?:rc|alpha|beta)\.?\d{1,6})?$/.test(value)
    ? value
    : null
}
const generations = ["events.jsonl", "events.1.jsonl", "events.2.jsonl"]
const levels = ["debug", "info", "warn", "error"] as const
const components = [
  "cli",
  "tui",
  "gui",
  "desktop",
  "mcp",
  "coordinator",
  "transport",
  "integration",
  "orchestrator",
  "runtime",
  "storage",
] as const
const labels = {
  operation: "Operation recorded",
  request_completed: "Request completed",
  request_failed: "Request failed",
  request_denied: "Request denied",
  delivery_queued: "Waiting for delivery",
  delivery_attempted: "Delivery in flight",
  delivery_accepted: "Handover recorded",
  delivery_uncertain: "Check the receiving host before resolving the handover",
  delivery_failed: "Delivery failed",
  delivery_rejected: "Delivery rejected",
  delivery_stale: "Message expired",
  runtime_started: "Managed runtime started",
  runtime_stopped: "Managed runtime stopped",
  runtime_failed: "Managed runtime failed",
  coordination_stopped: "Coordination stopped",
  coordination_resumed: "Coordination resumed",
  task_updated: "Task changed",
  storage_failed: "Inspect project storage and recovery options",
  coordinator_error: "Coordinator error recorded",
  integration_updated: "Integration configuration changed",
  integration_failed: "Integration operation failed",
}
const references = [
  "agent_id",
  "member_id",
  "channel_id",
  "session_id",
  "message_id",
  "task_id",
  "correlation_id",
] as const
type Reference = (typeof references)[number]
type Code = keyof typeof labels
type Level = (typeof levels)[number]
type Component = (typeof components)[number]
export type DiagnosticInput = Partial<Record<Reference, string>> & {
  component: Component
  level?: Level
  code: string
  duration_ms?: number
}
type Entry = DiagnosticInput & { at: number; code: Code; level: Level }
type Source = "local_log" | "retained_message" | "coordinator_error" | "orchestration" | "health"
export type DiagnosticEvent = Entry & { message: string; source: Source }
type Candidate = { source: Source; at: number; input: DiagnosticInput }

const allowedCode = (code: unknown): Code =>
  typeof code === "string" && code.length <= 48 && Object.hasOwn(labels, code) ? (code as Code) : "operation"
const time = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= 8_640_000_000_000_000

function projectRoot(projectDir: string) {
  const root = resolve(projectDir)
  if (
    !projectDir.trim() ||
    root === parse(root).root ||
    basename(root).toLowerCase() === STATE_DIR ||
    !lstatSync(root).isDirectory()
  )
    throw new Error("Select a project directory.")
  const dir = join(root, STATE_DIR)
  checkPrivateDirectory(dir)
  return { root, dir, binding: projectBinding(root) }
}

// A project-specific reference lets readers correlate records without exposing the identifier.
// The final projection hashes *again*, so a hand-edited log cannot smuggle text into an export.
function entry(input: DiagnosticInput, at: number, binding: string): Entry {
  const code = allowedCode(input.code)
  const record: Entry = {
    at,
    component: components.includes(input.component) ? input.component : "coordinator",
    level:
      input.level && levels.includes(input.level)
        ? input.level
        : code.endsWith("_failed")
          ? "error"
          : code === "request_denied" || code === "delivery_uncertain"
            ? "warn"
            : "info",
    code,
  }
  if (
    typeof input.duration_ms === "number" &&
    Number.isFinite(input.duration_ms) &&
    input.duration_ms >= 0 &&
    input.duration_ms <= Number.MAX_SAFE_INTEGER
  )
    record.duration_ms = Math.round(input.duration_ms)
  for (const name of references) {
    const value = input[name]
    if (typeof value === "string" && value.length > 0 && value.length <= 512)
      record[name] = createHmac("sha256", binding).update(name).update("\0").update(value).digest("hex").slice(0, 20)
  }
  return record
}

function exported({ input, at, source }: Candidate, binding: string): DiagnosticEvent {
  const safe = entry(source === "local_log" ? input : entry(input, at, binding), at, binding)
  return { ...safe, source, message: labels[safe.code] }
}

function checkedFile(file: string, limit?: number) {
  const revision = documentRevision(file, limit)
  if (revision !== null && lstatSync(file).nlink !== 1) throw new Error("Refusing linked files.")
  return revision
}

// A format and project tag prevents rotation from replacing a foreign file at
// one of the fixed generation names. This is a safety check, not authentication.
const logTag = (binding: string) =>
  "opencomms-v1-" + createHmac("sha256", binding).update("diagnostic log").digest("hex").slice(0, 20)

function logFile(file: string, tag: string) {
  if (checkedFile(file, DIAGNOSTIC_LOG_BYTES) === null) return undefined
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const stat = fstatSync(fd, { bigint: true })
    if (stat.nlink !== 1n || !sameFile(stat, lstatSync(file, { bigint: true })))
      throw new Error("Unsafe diagnostic log.")
    const size = Number(stat.size)
    const marker = Buffer.from('{"log":' + JSON.stringify(tag) + ",")
    const head = Buffer.alloc(marker.length)
    if (!size || readSync(fd, head, 0, head.length, 0) !== head.length || !head.equals(marker))
      throw new Error("Inspect the existing diagnostic log before rotation.")
    if (readSync(fd, head, 0, 1, size - 1) !== 1) throw new Error("Diagnostic log changed.")
    return { size, partial: head[0] !== 10 }
  } finally {
    closeSync(fd)
  }
}

/** Synchronous, best effort and independent of the coordinator's state lease. Contention,
 * an unsafe target or a full disk must never invalidate a successful application operation. */
export function logDiagnostic(projectDir: string, input: DiagnosticInput): boolean {
  try {
    const { dir, binding } = projectRoot(projectDir)
    const tag = logTag(binding)
    const line = JSON.stringify({ log: tag, ...entry(input, Date.now(), binding) }) + "\n"
    const logs = join(dir, "logs")
    ensurePrivateDirectory(dir)
    ensurePrivateDirectory(logs)
    return withProjectLockSync(logs, () => {
      const files = generations.map((name) => join(logs, name))
      const file = files[0]!
      const active = logFile(file, tag)
      let create = !active
      if (active && active.size + Number(active.partial) + Buffer.byteLength(line) > DIAGNOSTIC_LOG_BYTES) {
        for (const target of files) logFile(target, tag)
        for (let i = files.length - 1; i > 0; i--) {
          if (checkedFile(files[i - 1]!, DIAGNOSTIC_LOG_BYTES) !== null) renameSync(files[i - 1]!, files[i]!)
        }
        create = true
      }
      const flags =
        constants.O_WRONLY |
        constants.O_APPEND |
        (constants.O_NOFOLLOW ?? 0) |
        (create ? constants.O_CREAT | constants.O_EXCL : 0)
      const fd = openSync(file, flags, 0o600)
      try {
        const stat = fstatSync(fd, { bigint: true })
        const target = lstatSync(file, { bigint: true })
        if (!stat.isFile() || stat.nlink !== 1n || !sameFile(stat, target)) return false
        writeFileSync(fd, !create && active?.partial ? "\n" + line : line, "utf8")
        return true
      } finally {
        closeSync(fd)
      }
    })
  } catch {
    return false
  }
}

type DocumentStatus = "absent" | "ok" | "invalid" | "unsafe" | "wrong_project" | "busy"
type Document<T> = { status: "ok"; value: T } | { status: Exclude<DocumentStatus, "ok">; value?: never }

/** A check must not trigger store migration, rejected-state backups, locks or automatic repair. */
function inspect<T>(
  file: string,
  validate: (value: unknown) => Validation<T>,
  belongs: (state: T) => boolean,
): Document<T> {
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const version = checkedFile(file)
      if (version === null) return { status: "absent" }
      const raw = readFileSync(file)
      if (version !== checkedFile(file)) continue
      try {
        const result = validate(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)))
        if (!result.ok) return { status: "invalid" }
        return belongs(result.state) ? { status: "ok", value: result.state } : { status: "wrong_project" }
      } catch {
        return { status: "invalid" }
      }
    }
    return { status: "busy" }
  } catch {
    return { status: "unsafe" }
  }
}

/** Internal input for local checks only. This contains private state. Export only diagnosticExport(). */
export function inspectProjectDocuments(projectDir: string) {
  try {
    const { root, dir, binding } = projectRoot(projectDir)
    const orchestration = inspect(join(dir, ORCHESTRATOR_FILE), validateOrchestratorState, (s) =>
      s.project_binding === undefined ? s.local_node_id === localNodeIdFor(root) : s.project_binding === binding,
    )
    // The GUI can associate a channel with a registered local managed worktree.
    // Treat it as metadata only. Never follow a stored path while checking a project.
    const managed =
      orchestration.value?.agents.filter(
        (agent) => agent.node_id === orchestration.value?.local_node_id && isAbsolute(agent.worktree),
      ) ?? []
    const state = inspect(
      join(dir, STATE_FILE),
      validateState,
      (s) =>
        (s.project_binding === undefined || s.project_binding === binding) &&
        Object.values(s.channels).every(
          (channel) =>
            relative(root, channel.worktree) === "" ||
            (s.project_binding === binding &&
              isAbsolute(channel.worktree) &&
              managed.some((agent) => relative(agent.worktree, channel.worktree) === "")),
        ),
    )
    return { state, orchestration, dir, binding }
  } catch {
    return null
  }
}

type LogStatus = "ok" | "absent" | "unsafe" | "partial"
function readEvents(dir: string, binding: string, rows: Candidate[]): LogStatus {
  const logs = join(dir, "logs")
  const tag = logTag(binding)
  let status: LogStatus = "absent"
  try {
    checkPrivateDirectory(logs)
    for (const name of generations) {
      const file = join(logs, name)
      const version = checkedFile(file, DIAGNOSTIC_LOG_BYTES)
      if (version === null) continue
      const raw = readFileSync(file)
      if (version !== checkedFile(file, DIAGNOSTIC_LOG_BYTES)) {
        status = "partial"
        continue
      }
      if (status === "absent") status = "ok"
      for (const line of raw.toString("utf8").split("\n").reverse()) {
        if (!line) continue
        try {
          const row = JSON.parse(line)
          if (
            !time(row?.at) ||
            row.log !== tag ||
            !levels.includes(row.level) ||
            !components.includes(row.component) ||
            allowedCode(row.code) !== row.code
          ) {
            status = "partial"
            continue
          }
          rows.push({ source: "local_log", at: row.at, input: row })
        } catch {
          status = "partial"
        }
      }
    }
    return status
  } catch {
    return "unsafe"
  }
}

const delivery: Record<DeliveryStatus, [Code, Level]> = {
  pending: ["delivery_queued", "info"],
  in_flight: ["delivery_attempted", "info"],
  delivered: ["delivery_accepted", "info"],
  uncertain: ["delivery_uncertain", "warn"],
  failed: ["delivery_failed", "error"],
  rejected: ["delivery_rejected", "warn"],
  stale: ["delivery_stale", "warn"],
}

/** A bounded, content-free local snapshot. Queue counts cover retained envelopes only.
 * A handover interval is not a provider response time, acknowledgement or token estimate. */
export function diagnosticExport(projectDir: string, options: { limit?: number } = {}) {
  const generated_at = Date.now()
  const limit = Number.isSafeInteger(options.limit) ? Math.max(1, Math.min(options.limit!, 500)) : 100
  const docs = inspectProjectDocuments(projectDir)
  const state = docs?.state.value
  const orchestration = docs?.orchestration.value
  const rows: Candidate[] = []
  const log = docs ? readEvents(docs.dir, docs.binding, rows) : "unsafe"
  const binding = docs?.binding ?? ""
  const record = (source: Source, at: unknown, input: DiagnosticInput) => {
    if (time(at)) rows.push({ source, at, input })
  }
  const queues = {
    available: !!state || docs?.state.status === "absent",
    pending: 0,
    in_flight: 0,
    delivered: 0,
    uncertain: 0,
    failed: 0,
    rejected: 0,
    stale: 0,
    oldest_pending_ms: null as number | null,
  }
  const timings: number[] = []
  for (const m of Object.values(state?.messages ?? {})) {
    queues[m.delivery_status]++
    const [code, level] = delivery[m.delivery_status]
    if (m.delivery_status === "pending" && time(m.timestamp) && m.timestamp <= generated_at)
      queues.oldest_pending_ms = Math.max(queues.oldest_pending_ms ?? 0, generated_at - m.timestamp)
    const delivered = m.delivery_status === "delivered" && time(m.delivered_at) ? m.delivered_at : undefined
    const started = time(m.delivery_started_at) ? m.delivery_started_at : undefined
    const duration_ms =
      started !== undefined && delivered !== undefined && delivered >= started && delivered <= generated_at
        ? delivered - started
        : undefined
    if (duration_ms !== undefined) timings.push(duration_ms)
    record("retained_message", delivered ?? started ?? m.timestamp, {
      component: "transport",
      code,
      level,
      message_id: m.message_id,
      channel_id: m.channel_id,
      member_id: m.recipient_session_id,
      correlation_id: m.correlation_id,
      duration_ms,
    })
  }
  for (const error of state?.errors ?? [])
    record("coordinator_error", error.at, { component: "coordinator", level: "error", code: "coordinator_error" })
  for (const event of orchestration?.events ?? []) {
    const code =
      event.type === "agent_failed"
        ? "runtime_failed"
        : event.type === "state_unreadable" || event.type === "state_rejected"
          ? "storage_failed"
          : event.task_id
            ? "task_updated"
            : allowedCode(event.type)
    record("orchestration", event.at, {
      component: "orchestrator",
      code,
      level: code.endsWith("_failed") ? "error" : "info",
      agent_id: event.agent_id ?? undefined,
      task_id: event.task_id ?? undefined,
    })
  }
  const healthy = !!docs && queues.available && (!!orchestration || docs.orchestration.status === "absent")
  if (!healthy) record("health", generated_at, { component: "storage", level: "error", code: "storage_failed" })
  const stopped = state?.coordination_stopped || orchestration?.coordination?.stopped
  rows.sort((a, b) => b.at - a.at)
  // Project only the requested rows. Most of the retained history is outside
  // a console's visible window and never needs to have its IDs hashed.
  const events: DiagnosticEvent[] = []
  const errors: DiagnosticEvent[] = []
  for (const row of rows) {
    const includeError = row.input.level === "error" && errors.length < limit
    if (!includeError && events.length >= limit) continue
    const safe = exported(row, binding)
    if (events.length < limit) events.push(safe)
    if (includeError) errors.push(safe)
  }
  timings.sort((a, b) => a - b)
  const percentile = (p: number) => timings[Math.ceil(timings.length * p) - 1] ?? null
  return {
    schema_version: 1,
    version: diagnosticVersion(VERSION),
    generated_at,
    health: {
      state: docs?.state.status ?? "unsafe",
      orchestrator: docs?.orchestration.status ?? "unsafe",
      log,
      coordination_stopped: stopped ? true : healthy ? false : null,
    },
    queues,
    handover_ms: { samples: timings.length, p50: percentile(0.5), p95: percentile(0.95) },
    events,
    errors,
  }
}
export type DiagnosticReport = ReturnType<typeof diagnosticExport>
