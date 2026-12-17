/** Local observability. Only a closed vocabulary, measurements and pseudonymous references
 * may cross the log/export boundary. Never serialize errors, prompts, argv, host URLs,
 * filesystem paths, credentials, or free-form text supplied by a peer or adapter. */
import { createHmac } from "node:crypto"
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, renameSync, writeFileSync } from "node:fs"
import { basename, isAbsolute, join, parse, relative, resolve } from "node:path"
import { VERSION } from "../version.js"
import { localNodeIdFor, ORCHESTRATOR_FILE, validateOrchestratorState } from "../orchestrator/state.js"
import { checkPrivateDirectory, documentRevision, ensurePrivateDirectory, MAX_DOCUMENT_BYTES } from "./atomic-file.js"
import { projectBinding, type Validation } from "./document.js"
import { assertLease, sameFile, withProjectLockSync } from "./project-lock.js"
import { validateState } from "./store.js"
import { STATE_DIR, STATE_FILE, type DeliveryStatus } from "./types.js"
import { deliverySnapshot, observedTime, type DeliveryObservation } from "./diagnostic-delivery.js"
import {
  allowedCode,
  categories,
  counters,
  eventKinds,
  levels,
  orchestrationCode,
  type Code,
  type Level,
} from "./diagnostic-events.js"

export const DIAGNOSTIC_LOG_BYTES = 64 * 1024
export function diagnosticVersion(value: unknown): string | null {
  return typeof value === "string" && /^v?\d{1,6}\.\d{1,6}\.\d{1,6}(?:-(?:rc|alpha|beta)\.?\d{1,6})?$/.test(value)
    ? value
    : null
}
const generations = ["events.jsonl", "events.1.jsonl", "events.2.jsonl"]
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
type Component = (typeof components)[number]
export type DiagnosticInput = Partial<Record<Reference, string>> & {
  component: Component
  level?: Level
  code: string
  duration_ms?: number
}
type Entry = DiagnosticInput & { at: number; code: Code; level: Level }
type Source = "local_log" | "retained_message" | "coordinator_error" | "orchestration" | "health"
export type DiagnosticEvent = Entry &
  Partial<DeliveryObservation> & {
    message: string
    source: Source
    event_id: string
    category: (typeof categories)[number]
  }
type Candidate = {
  source: Source
  at: number
  input: DiagnosticInput & { code: Code; level: Level }
  observation?: DeliveryObservation
}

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
    level: input.level && levels.includes(input.level) ? input.level : eventKinds[code][1],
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

/** Project the same observation identically in both windows. Preserve the
 * multiplicity of identical records, including equal-millisecond entries. */
function projector(binding: string) {
  const occurrences = new Map<string, number>()
  return ({ input, at, source, observation }: Candidate): DiagnosticEvent => {
    const safe = entry(source === "local_log" ? input : entry(input, at, binding), at, binding)
    const [category, , message] = eventKinds[safe.code]
    const fields = { ...safe, source, ...observation }
    const key = JSON.stringify(fields)
    const ordinal = occurrences.get(key) ?? 0
    occurrences.set(key, ordinal + 1)
    const event_id = createHmac("sha256", binding)
      .update("event\0")
      .update(key)
      .update("\0" + ordinal)
      .digest("hex")
      .slice(0, 20)
    return { ...fields, category, message, event_id }
  }
}

function checkedFile(file: string, limit?: number) {
  const revision = documentRevision(file, limit)
  if (revision !== null && lstatSync(file).nlink !== 1) throw new Error("Refusing linked files.")
  return revision
}

/** Read the bounded size of the inspected file through its verified handle.
 * A lock-free read may race an append or a replacement. Never mix revisions. */
function readSnapshot(file: string, revision: string, limit = MAX_DOCUMENT_BYTES): Buffer | null {
  let fd: number | undefined
  try {
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    const opened = fstatSync(fd, { bigint: true })
    const current = lstatSync(file, { bigint: true })
    if (!opened.isFile() || !current.isFile() || opened.nlink > 1n || current.nlink !== 1n || opened.size > limit)
      throw new Error("Unsafe diagnostic input.")
    if (opened.nlink === 0n || !sameFile(opened, current)) return null
    const raw = Buffer.allocUnsafe(Number(opened.size))
    for (let offset = 0; offset < raw.length;) {
      const size = readSync(fd, raw, offset, raw.length - offset, offset)
      if (!size) return null
      offset += size
    }
    return checkedFile(file, limit) === revision ? raw : null
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
    throw error
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

// A format and project tag prevents rotation from replacing a foreign file at
// one of the fixed generation names. This is a safety check, not authentication.
const logTag = (binding: string) =>
  "opencomms-v1-" + createHmac("sha256", binding).update("diagnostic log").digest("hex").slice(0, 20)

function logFile(file: string, tag: string) {
  const revision = checkedFile(file, DIAGNOSTIC_LOG_BYTES)
  if (revision === null) return undefined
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
    return { size, partial: head[0] !== 10, revision }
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
        const versions = files.map((target) => logFile(target, tag)?.revision ?? null)
        if (versions[0] !== active.revision) return false
        for (let i = files.length - 1; i > 0; i--) {
          const source = files[i - 1]!,
            target = files[i]!
          if (versions[i - 1] === null) continue
          assertLease(logs)
          if (
            checkedFile(source, DIAGNOSTIC_LOG_BYTES) !== versions[i - 1] ||
            checkedFile(target, DIAGNOSTIC_LOG_BYTES) !== versions[i]
          )
            return false
          renameSync(source, target)
          versions[i - 1] = null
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
        if (
          !create &&
          (Number(stat.size) !== active?.size || checkedFile(file, DIAGNOSTIC_LOG_BYTES) !== active.revision)
        )
          return false
        assertLease(logs)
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
type Document<T> =
  { status: "ok"; value: T; size_bytes: number } | { status: Exclude<DocumentStatus, "ok">; value?: never }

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
      const raw = readSnapshot(file, version)
      if (!raw) continue
      try {
        const result = validate(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)))
        if (!result.ok) return { status: "invalid" }
        return belongs(result.state)
          ? { status: "ok", value: result.state, size_bytes: raw.length }
          : { status: "wrong_project" }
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
  try {
    checkPrivateDirectory(logs)
    const files = generations.map((name) => join(logs, name))
    // Read one consistent set of generations. A rotation between opening
    // files can otherwise duplicate the same observation in two generations.
    for (let attempt = 0; attempt < 2; attempt++) {
      const revisions = files.map((file) => checkedFile(file, DIAGNOSTIC_LOG_BYTES))
      const snapshots = files.map((file, i) => {
        const revision = revisions[i]
        return revision ? readSnapshot(file, revision, DIAGNOSTIC_LOG_BYTES) : undefined
      })
      if (
        snapshots.some((raw) => raw === null) ||
        files.some((file, i) => checkedFile(file, DIAGNOSTIC_LOG_BYTES) !== revisions[i])
      )
        continue
      let status: LogStatus = "absent"
      for (const raw of snapshots) {
        if (!raw) continue
        if (status === "absent") status = "ok"
        if (raw.at(-1) !== 10) status = "partial"
        for (const line of raw.toString("utf8").split("\n").reverse()) {
          if (!line) continue
          try {
            const row = JSON.parse(line)
            if (
              line.includes("\uFFFD") ||
              row?.log !== tag ||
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
    }
    return "partial"
  } catch {
    return "unsafe"
  }
}

const delivery: Record<DeliveryStatus, Code> = {
  pending: "delivery_queued",
  in_flight: "delivery_attempted",
  delivered: "delivery_accepted",
  uncertain: "delivery_uncertain",
  failed: "delivery_failed",
  rejected: "delivery_rejected",
  stale: "delivery_stale",
}

/** Bound projection work independently of the validated document size.
 * Keep the newest rows and a separate window of errors across each chunk. */
function eventWindow(limit: number, generatedAt: number) {
  let rows: Candidate[] = []
  const by_level = counters(levels),
    by_category = counters(categories)
  let total = 0
  let invalid = 0
  const recent = (a: Candidate, b: Candidate) => b.at - a.at
  return {
    collect(row: Candidate) {
      if (!observedTime(row.at, generatedAt)) {
        invalid++
        return
      }
      total++
      by_level[row.input.level]++
      by_category[eventKinds[row.input.code][0]]++
      rows.push(row)
      if (rows.length >= 4096) {
        let errors = 0
        rows.sort(recent)
        rows = rows.filter((r, i) => {
          if (r.input.level === "error" && ++errors <= limit) return true
          return i < limit
        })
      }
    },
    get invalid() {
      return invalid
    },
    project(binding: string) {
      const safe = projector(binding)
      const events: DiagnosticEvent[] = [],
        errors: DiagnosticEvent[] = []
      rows.sort(recent)
      for (const row of rows) {
        const includeError = row.input.level === "error" && errors.length < limit
        if (!includeError && events.length >= limit) continue
        const item = safe(row)
        if (events.length < limit) events.push(item)
        if (includeError) errors.push(item)
        if (events.length === limit && errors.length === Math.min(limit, by_level.error)) break
      }
      return {
        events,
        errors,
        summary: {
          total,
          by_level,
          by_category,
          events_truncated: total > limit,
          errors_truncated: by_level.error > limit,
        },
      }
    },
  }
}

/** A bounded, content-free local snapshot. Queue counts cover retained envelopes only.
 * Saved runtime status is historical. It cannot establish connectivity or provider usage. */
export function diagnosticExport(projectDir: string, options: { limit?: number } = {}) {
  const limit = Number.isSafeInteger(options.limit) ? Math.max(1, Math.min(options.limit!, 500)) : 100
  const docs = inspectProjectDocuments(projectDir)
  const state = docs?.state.value
  const orchestration = docs?.orchestration.value
  const local: Candidate[] = []
  let log = docs ? readEvents(docs.dir, docs.binding, local) : "unsafe"
  const generated_at = Date.now()
  const window = eventWindow(limit, generated_at)
  for (const row of local) window.collect(row)
  if (window.invalid) log = "partial"

  const snapshot = deliverySnapshot(
    state?.messages,
    !!state || docs?.state.status === "absent",
    generated_at,
    (m, at, observation, duration_ms) => {
      const code = delivery[m.delivery_status]
      window.collect({
        source: "retained_message",
        at,
        observation,
        input: {
          component: "transport",
          code,
          level: eventKinds[code][1],
          message_id: m.message_id,
          channel_id: m.channel_id,
          member_id: m.recipient_session_id,
          correlation_id: m.correlation_id,
          duration_ms,
        },
      })
    },
  )
  const { invalid_timestamps, timing_samples_truncated, ...metrics } = snapshot

  for (let i = (state?.errors.length ?? 0) - 1; i >= 0; i--) {
    const error = state!.errors[i]!
    window.collect({
      source: "coordinator_error",
      at: error.at,
      input: { component: "coordinator", level: "error", code: "coordinator_error" },
    })
  }

  const hosts = new Map<string, string>()
  const statusCounts = counters(["starting", "running", "idle", "stale", "stopped", "failed"] as const)
  for (const agent of orchestration?.agents ?? []) {
    statusCounts[agent.status]++
    hosts.set(agent.id, agent.host)
  }

  for (let i = (orchestration?.events.length ?? 0) - 1; i >= 0; i--) {
    const event = orchestration!.events[i]!
    const code = orchestrationCode(event.type, event.task_id, event.agent_id ? hosts.get(event.agent_id) : undefined)
    window.collect({
      source: "orchestration",
      at: event.at,
      input: {
        component: "orchestrator",
        code,
        level: eventKinds[code][1],
        agent_id: event.agent_id ?? undefined,
        task_id: event.task_id ?? undefined,
      },
    })
  }
  const healthy = !!docs && metrics.queues.available && (!!orchestration || docs.orchestration.status === "absent")
  if (!healthy)
    window.collect({
      source: "health",
      at: generated_at,
      input: { component: "storage", level: "error", code: "storage_failed" },
    })
  const stopped = state?.coordination_stopped || orchestration?.coordination?.stopped
  const { events, errors, summary } = window.project(docs?.binding ?? "")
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
    ...metrics,
    runtimes: orchestration
      ? { available: true, ...statusCounts }
      : { available: false, starting: null, running: null, idle: null, stale: null, stopped: null, failed: null },
    summary: { ...summary, invalid_timestamps: invalid_timestamps + window.invalid, timing_samples_truncated },
    events,
    errors,
  }
}
export type DiagnosticReport = ReturnType<typeof diagnosticExport>
