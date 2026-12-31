/**
 * Passive observation of a project's native runtime (OC21-A22, O2).
 *
 * Looking at a runtime must not be a way of starting it. Everything here reads and nothing here writes: no lease is
 * taken, no mutex, no folder or file is created, no runner is recovered or woken, no queued message is consumed and no
 * external service is asked anything. What it can say is what is stored and who appears to own it, never that the
 * runtime is "ready": only an open runtime can say that, and only the code that opens it may.
 *
 * Every file is checked before it is believed: the parent folders must be real directories (not links), the file a
 * regular single-name file, read through one descriptor that must be the file the path named, never past its limit,
 * and complete. Anything that cannot be checked is reported as unreadable, never as free and never with its content.
 */
import { closeSync, fstatSync, lstatSync, openSync, readSync } from "node:fs"
import { join } from "node:path"
import { processIsGone } from "../core/project-lock.js"
import { parseLedger, projectLedger, type Ledger } from "./budget-ledger.js"
import { ACTIVE_STATUSES } from "./model.js"
import { readOwner } from "./ownership.js"
import { MASTER_ID, RuntimeError, STATE_READ_LIMIT, transcriptView } from "./runtime.js"
import { readSettings, settingsView, type RuntimeSettings } from "./settings.js"
import { allTemplates } from "./templates.js"
import { taskStateIssue } from "./task-assignment.js"

/** active: open in this process. inactive: nothing owns it. owned_elsewhere: another process (or an unconfirmed owner) holds it. unreadable: its storage cannot be read safely. */
export type Activation = "active" | "inactive" | "owned_elsewhere" | "unreadable"

export interface Inspection {
  activation: Exclude<Activation, "active">
  /** A fixed sentence. It never contains a path, stored text or a secret. */
  reason: string
  /** The stored document, only when it was read and its shape confirmed. */
  document?: StoredView
}

/** What is kept of a stored document: only validated, whitelisted fields, and a count of what was left out. */
interface StoredView {
  agents: Array<Record<string, unknown>>
  tasks: Array<Record<string, unknown>>
  messages: Array<Record<string, unknown>>
  notes: Array<Record<string, unknown>>
  notifications: Array<Record<string, unknown>>
  stats: { messages_sent?: number; messages_by_priority?: Record<string, number> }
  runtime_stop?: { at: number; agent_ids: string[] }
  /** Agents whose turn was open when the state was saved, and the bounded, safe summary of recorded interruptions. */
  open_turn_agents: string[]
  interruptions: Array<Record<string, unknown>>
  /** Every stored message waiting for delivery, whatever a view shows, and whether some records could not be read. */
  queued: number
  queued_unknown: boolean
  omitted: { agents: number; tasks: number; messages: number; notes: number; notifications: number }
  /**
   * The attempt ledger as stored. "none": a schema 1 document, which never recorded attempts, so nothing is implied about earlier ones.
   * "unreadable": the ledger failed its codec or does not match the agents that were read, and it is neither used nor repaired.
   */
  ledger: { state: "none" } | { state: "unreadable" } | { state: "ok"; ledger: Ledger }
}

const CONVERSATION_LIMIT = 64 * 1024 * 1024
const SAFE_ID = /^(agt|master)_[a-z0-9]{1,40}$|^master$/

type Read = { state: "absent" } | { state: "unreadable" } | { state: "ok"; bytes: Buffer }

/** A directory that really is one (not a link), or why not. */
function directory(path: string): "ok" | "absent" | "unreadable" {
  try {
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false })
    if (!stat) return "absent"
    return stat.isDirectory() && !stat.isSymbolicLink() ? "ok" : "unreadable"
  } catch {
    return "unreadable"
  }
}

/** One ordinary file, read through a checked descriptor within `limit`. */
function readChecked(file: string, limit: number): Read {
  let fd: number | undefined
  try {
    const before = lstatSync(file, { bigint: true, throwIfNoEntry: false })
    if (!before) return { state: "absent" }
    if (!before.isFile() || before.isSymbolicLink() || before.nlink > 1n || before.size > BigInt(limit))
      return { state: "unreadable" }
    fd = openSync(file, "r")
    const opened = fstatSync(fd, { bigint: true })
    // A handle and a path lookup report different device numbers on Windows, so the file index alone identifies it there.
    if (opened.ino !== before.ino || (process.platform !== "win32" && opened.dev !== before.dev) || opened.nlink > 1n)
      return { state: "unreadable" }
    const size = Number(before.size)
    const buffer = Buffer.alloc(size + 1)
    let length = 0
    for (;;) {
      const got = readSync(fd, buffer, length, size + 1 - length, length)
      if (got === 0) break
      length += got
      if (length > size) return { state: "unreadable" } // grew under the read
    }
    if (length !== size || BigInt(length) !== opened.size) return { state: "unreadable" }
    const after = lstatSync(file, { bigint: true, throwIfNoEntry: false })
    if (!after || after.ino !== before.ino || after.size !== before.size || after.mtimeNs !== before.mtimeNs)
      return { state: "unreadable" } // replaced or rewritten while it was read
    return { state: "ok", bytes: buffer.subarray(0, length) }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { state: "absent" } : { state: "unreadable" }
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/**
 * Who holds the runtime lease, decided by the SAME reader and the same rules that acquiring it uses: a complete record
 * of a conclusively gone process is free; anything else that exists, including a record the writer would refuse as
 * ambiguous (malformed, incomplete, oversize, linked), is not free.
 */
function leaseOwner(runtimeDir: string): "free" | "held" | "uncertain" {
  const read = readOwner(join(runtimeDir, "runtime.lock"))
  if (read.state === "missing") return "free"
  if (read.state === "unreadable") return "uncertain"
  return processIsGone(read.owner.pid) ? "free" : "held"
}

// ---- projection: field by field, typed and clipped; anything else is dropped, and a record that fails is counted ----

type Raw = Record<string, unknown>
const isRaw = (value: unknown): value is Raw => !!value && typeof value === "object" && !Array.isArray(value)
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value)
const clip = (value: unknown, max: number): string | null => (typeof value === "string" ? value.slice(0, max) : null)
const oneOf = <T extends string>(value: unknown, options: readonly T[]): T | null =>
  typeof value === "string" && (options as readonly string[]).includes(value) ? (value as T) : null
const textList = (value: unknown, max: number, each: number): string[] | null =>
  Array.isArray(value) && value.length <= max && value.every((item) => typeof item === "string")
    ? (value as string[]).map((item) => item.slice(0, each))
    : null
const nullableText = (value: unknown, max: number): string | null | undefined =>
  value === null ? null : typeof value === "string" ? value.slice(0, max) : undefined

const AGENT_STATUSES = [
  "created",
  "initializing",
  "idle",
  "running",
  "waiting_message",
  "waiting_permission",
  "paused",
  "blocked",
  "failed",
  "completed",
  "terminated",
] as const
const TASK_STATUSES = ["queued", "active", "blocked", "completed", "failed", "cancelled"] as const
const TASK_PRIORITIES = ["low", "normal", "high", "urgent"] as const
const MESSAGE_PRIORITIES = ["info", "normal", "important", "urgent", "blocking"] as const
const MESSAGE_STATUSES = ["queued", "delivered", "acknowledged", "dropped"] as const
const VERIFICATIONS = ["not_requested", "pending", "passed", "failed"] as const
const LEVELS = ["info", "success", "warning", "error"] as const

function projectUsage(value: unknown): Raw | null {
  if (!isRaw(value)) return null
  const out: Raw = {}
  for (const key of [
    "input_tokens",
    "output_tokens",
    "tool_calls",
    "tool_failures",
    "runtime_ms",
    "turns",
    "model_calls",
  ]) {
    // A count is a non-negative whole number that fits a safe integer. A negative, fractional or unsafe one would silently lower a
    // total, so the whole row is left out and reported as omitted instead of being read as something smaller.
    const v = value[key]
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) return null
    out[key] = v
  }
  if (value["cost"] !== null && (!finite(value["cost"]) || value["cost"] < 0)) return null
  out["cost"] = value["cost"]
  out["estimated"] = value["estimated"] === true
  return out
}

function projectLimits(value: unknown): Raw | null {
  if (!isRaw(value)) return null
  const out: Raw = {}
  for (const key of ["max_tokens", "max_cost", "max_tool_calls", "max_runtime_ms", "max_steps_per_turn"]) {
    if (value[key] !== null && !finite(value[key])) return null
    out[key] = value[key] ?? null
  }
  return out
}

function projectAgent(value: unknown): Raw | null {
  if (!isRaw(value)) return null
  const id = clip(value["id"], 64)
  const name = clip(value["name"], 200)
  const role = clip(value["role"], 200)
  const provider = clip(value["provider"], 100)
  const model = clip(value["model"], 200)
  const status = oneOf(value["status"], AGENT_STATUSES)
  const usage = projectUsage(value["usage"])
  const limits = projectLimits(value["limits"])
  const tools = textList(value["tools"], 200, 100)
  if (
    !id ||
    !SAFE_ID.test(id) ||
    !name ||
    role === null ||
    !provider ||
    !model ||
    !status ||
    !usage ||
    !limits ||
    !tools
  )
    return null
  if (!finite(value["created_at"]) || !finite(value["updated_at"]) || !finite(value["depth"])) return null
  return {
    id,
    name,
    role,
    is_master: value["is_master"] === true,
    template_id: nullableText(value["template_id"], 100) ?? null,
    provider,
    model,
    reasoning_effort: oneOf(value["reasoning_effort"], ["low", "medium", "high"] as const),
    permission_profile: clip(value["permission_profile"], 30),
    communication: clip(value["communication"], 30),
    execution_mode: clip(value["execution_mode"], 30),
    limits,
    tools,
    parent: nullableText(value["parent"], 64) ?? null,
    depth: value["depth"],
    status,
    status_detail: nullableText(value["status_detail"], 500) ?? null,
    ...(value["command_exit_unconfirmed"] === true ? { command_exit_unconfirmed: true } : {}),
    ...(value["stop_requested"] === true && !value["is_master"] ? { control_pending: "stop" } : {}),
    objective: nullableText(value["objective"], 2000) ?? null,
    created_at: value["created_at"],
    updated_at: value["updated_at"],
    restart_count: finite(value["restart_count"]) ? value["restart_count"] : 0,
    usage,
  }
}

function projectTask(value: unknown): Raw | null {
  if (!isRaw(value)) return null
  const id = clip(value["id"], 64)
  const title = clip(value["title"], 200)
  const status = oneOf(value["status"], TASK_STATUSES)
  const priority = oneOf(value["priority"], TASK_PRIORITIES)
  const criteria = textList(value["criteria"], 50, 500)
  const depends = textList(value["depends_on"], 100, 64)
  const verification = value["verification"]
  const check = isRaw(verification) ? oneOf(verification["status"], VERIFICATIONS) : null
  if (!id || title === null || !status || !priority || !criteria || !depends || !check) return null
  if (!finite(value["created_at"]) || !finite(value["updated_at"])) return null
  const v = verification as Raw
  return {
    id,
    title,
    description: clip(value["description"], 2000) ?? "",
    criteria,
    priority,
    status,
    assignee: nullableText(value["assignee"], 64) ?? null,
    created_by: clip(value["created_by"], 64) ?? "",
    depends_on: depends,
    progress: nullableText(value["progress"], 1000) ?? null,
    result: nullableText(value["result"], 2000) ?? null,
    verification: {
      status: check,
      verifier: nullableText(v["verifier"], 64) ?? null,
      notes: nullableText(v["notes"], 500) ?? null,
    },
    created_at: value["created_at"],
    updated_at: value["updated_at"],
    // A control is shown by what it decided and what is known of its effects, never by its keyed decision (the shared shape check
    // has already shown that the record is exactly what its writer wrote).
    ...(isRaw(value["control"])
      ? {
          control: {
            kind: value["control"]["kind"],
            effects: value["control"]["effects"],
            notice: value["control"]["notice"],
          },
        }
      : {}),
  }
}

function projectMessage(value: unknown): Raw | null {
  if (!isRaw(value)) return null
  const id = clip(value["id"], 64)
  const from = clip(value["from"], 64)
  const to = clip(value["to"], 64)
  const content = clip(value["content"], 2000)
  const priority = oneOf(value["priority"], MESSAGE_PRIORITIES)
  const status = oneOf(value["status"], MESSAGE_STATUSES)
  if (!id || !from || !to || content === null || !priority || !status) return null
  if (!finite(value["created_at"]) || !finite(value["hops"])) return null
  const drop = clip(value["drop_reason"], 500)
  return {
    id,
    from,
    to,
    content,
    priority,
    created_at: value["created_at"],
    hops: value["hops"],
    reply_to: nullableText(value["reply_to"], 64) ?? null,
    task_id: nullableText(value["task_id"], 64) ?? null,
    requires_ack: value["requires_ack"] === true,
    status,
    delivered_at: finite(value["delivered_at"]) ? value["delivered_at"] : null,
    acked_at: finite(value["acked_at"]) ? value["acked_at"] : null,
    ...(drop ? { drop_reason: drop } : {}),
  }
}

function projectNote(value: unknown): Raw | null {
  if (!isRaw(value)) return null
  const id = clip(value["id"], 64)
  const key = clip(value["key"], 200)
  const content = clip(value["content"], 4000)
  const author = clip(value["author"], 64)
  if (!id || !key || content === null || !author || !finite(value["updated_at"])) return null
  return {
    id,
    agent_id: nullableText(value["agent_id"], 64) ?? null,
    key,
    content,
    author,
    updated_at: value["updated_at"],
  }
}

function projectNotification(value: unknown): Raw | null {
  if (!isRaw(value)) return null
  const id = clip(value["id"], 64)
  const level = oneOf(value["level"], LEVELS)
  const title = clip(value["title"], 200)
  const detail = clip(value["detail"], 1000)
  if (!id || !level || title === null || detail === null || !finite(value["at"])) return null
  const agent = clip(value["agent_id"], 64)
  const task = clip(value["task_id"], 64)
  return {
    id,
    at: value["at"],
    level,
    title,
    detail,
    ...(agent ? { agent_id: agent } : {}),
    ...(task ? { task_id: task } : {}),
  }
}

/** Project a list: valid records only, newest `keep` of them, and how many were left out as invalid. */
function projectList(value: unknown, one: (item: unknown) => Raw | null): { items: Raw[]; omitted: number } | null {
  if (value === undefined) return { items: [], omitted: 0 }
  if (!Array.isArray(value)) return null
  const items: Raw[] = []
  let omitted = 0
  for (const item of value) {
    const projected = one(item)
    if (projected) items.push(projected)
    else omitted++
  }
  return { items, omitted }
}

const INTERRUPTION_CAUSES = ["stop", "close", "pause", "budget", "restart"]
const INTERRUPTION_PROVIDERS = ["not_sent", "in_flight", "settled", "unconfirmed"]

/** An interruption record as a view: ids, kinds and counts only, never text. Anything not exactly in shape is left out. */
function projectInterruption(item: unknown): Raw | null {
  if (!isRaw(item) || !isRaw(item["effect"])) return null
  const e = item["effect"]
  const d = item["decision"]
  if (
    typeof item["id"] !== "string" ||
    !/^int_[0-9a-f]{20}$/.test(item["id"]) ||
    typeof item["agent_id"] !== "string" ||
    !SAFE_ID.test(item["agent_id"]) ||
    !finite(item["at"]) ||
    !INTERRUPTION_CAUSES.includes(item["cause"] as string) ||
    !INTERRUPTION_PROVIDERS.includes(e["provider"] as string) ||
    ![e["steps"], e["tools_resolved"], e["tools_not_started"], e["tools_unknown"]].every(finite)
  )
    return null
  return {
    id: item["id"],
    agent_id: item["agent_id"],
    at: item["at"],
    cause: item["cause"],
    effect: {
      provider: e["provider"],
      steps: e["steps"],
      tools_resolved: e["tools_resolved"],
      tools_not_started: e["tools_not_started"],
      tools_unknown: e["tools_unknown"],
    },
    decision: isRaw(d) && (d["choice"] === "retry" || d["choice"] === "decline") ? { choice: d["choice"] } : null,
  }
}

/** The stored document, projected through the whitelists above, or null when its shape cannot be trusted at all. */
function projectable(value: unknown): StoredView | null {
  if (
    !isRaw(value) ||
    (value["schema_version"] !== 1 &&
      value["schema_version"] !== 2 &&
      value["schema_version"] !== 3 &&
      value["schema_version"] !== 4 &&
      value["schema_version"] !== 5 &&
      value["schema_version"] !== 6)
  )
    return null
  // The one structural check of the task state that activation and every save apply. A document that activation would refuse (a
  // schema 3 that does not say whether it holds a ledger or lacks its assign receipts, a marker of schema 3 inside an older schema,
  // a malformed assignment record, dispatch identity or provenance, receipts that are over full, repeated or for an unknown task, a
  // repeated agent identity in schema 3) is never shown as readable, so it is never shown as complete. The reader still takes
  // nothing from those records, and the whitelists below are unchanged.
  if (taskStateIssue(value) !== null) return null
  const ledgerExpected =
    value["schema_version"] === 2 ||
    ((value["schema_version"] === 3 ||
      value["schema_version"] === 4 ||
      value["schema_version"] === 5 ||
      value["schema_version"] === 6) &&
      value["ledger_expected"] === true)
  const agents = projectList(value["agents"], projectAgent)
  const tasks = projectList(value["tasks"], projectTask)
  const messages = projectList(value["messages"], projectMessage)
  const notes = projectList(value["notes"], projectNote)
  const notifications = projectList(value["notifications"], projectNotification)
  if (!agents || !tasks || !messages || !notes || !notifications || !Array.isArray(value["agents"])) return null
  const stop = value["runtime_stop"]
  let runtimeStop: StoredView["runtime_stop"]
  if (stop !== undefined) {
    if (!isRaw(stop) || !finite(stop["at"]) || !textList(stop["agent_ids"], 200, 64)) return null
    runtimeStop = { at: stop["at"], agent_ids: textList(stop["agent_ids"], 200, 64)! }
  }
  const turns = Array.isArray(value["turns"]) ? value["turns"] : []
  const openTurnAgents = turns
    .map((t) => (isRaw(t) && typeof t["agent_id"] === "string" && SAFE_ID.test(t["agent_id"]) ? t["agent_id"] : ""))
    .filter(Boolean)
    .slice(0, 256)
  const interruptions = projectList(
    Array.isArray(value["interruptions"]) ? value["interruptions"].slice(-256) : undefined,
    projectInterruption,
  )
  // The ledger is read only through its own strict codec, against exactly the agents that were read. Anything else is unreadable: it is
  // never repaired, never stripped and never shown as if it were complete, and nothing is written by looking at it.
  let ledger: StoredView["ledger"] = { state: "none" }
  if (ledgerExpected) {
    try {
      // An identity that appears twice is ambiguous, so the ledger cannot be tied to an agent.
      if (
        agents.omitted > 0 ||
        value["ledger"] === undefined ||
        new Set(agents.items.map((a) => String(a["id"]))).size !== agents.items.length
      )
        throw new Error("not verifiable")
      ledger = {
        state: "ok",
        ledger: parseLedger(value["ledger"], new Set(agents.items.map((a) => String(a["id"])))),
      }
    } catch {
      ledger = { state: "unreadable" }
    }
  } else if (value["ledger"] !== undefined) ledger = { state: "unreadable" }
  const stats = isRaw(value["stats"]) ? value["stats"] : {}
  const byPriority = isRaw(stats["messages_by_priority"])
    ? Object.fromEntries(
        Object.entries(stats["messages_by_priority"]).filter(
          (entry): entry is [string, number] =>
            (MESSAGE_PRIORITIES as readonly string[]).includes(entry[0]) && finite(entry[1]),
        ),
      )
    : undefined
  return {
    agents: agents.items,
    tasks: tasks.items,
    messages: messages.items,
    notes: notes.items,
    notifications: notifications.items,
    stats: {
      ...(finite(stats["messages_sent"]) ? { messages_sent: stats["messages_sent"] } : {}),
      ...(byPriority ? { messages_by_priority: byPriority } : {}),
    },
    ...(runtimeStop ? { runtime_stop: runtimeStop } : {}),
    open_turn_agents: openTurnAgents,
    ledger,
    interruptions: interruptions?.items ?? [],
    queued: messages.items.filter((m) => m["status"] === "queued").length,
    queued_unknown: messages.omitted > 0,
    omitted: {
      agents: agents.omitted,
      tasks: tasks.omitted,
      messages: messages.omitted,
      notes: notes.omitted,
      notifications: notifications.omitted,
    },
  }
}

/** The ledger as a snapshot shows it: the same path and shape a running runtime uses, marked as saved. */
function ledgerView(stored: StoredView["ledger"] | undefined): Raw {
  if (!stored || stored.state === "none") return projectLedger("none", { asSaved: true })
  if (stored.state === "unreadable") return projectLedger("unreadable", { asSaved: true })
  return projectLedger(stored.ledger, { asSaved: true })
}

/**
 * What can be said about `projectDir`'s runtime without opening it. The directory chain is checked from the project
 * down; a link or a non-directory anywhere is unreadable, and nothing is created.
 */
export function inspectRuntime(projectDir: string): Inspection {
  const root = join(projectDir, ".opencomms")
  const dir = join(root, "runtime")
  for (const path of [root, dir]) {
    const found = directory(path)
    if (found === "absent")
      return { activation: "inactive", reason: "No native runtime has been started for this project yet." }
    if (found === "unreadable")
      return { activation: "unreadable", reason: "The native runtime storage for this project cannot be read safely." }
  }
  const owner = leaseOwner(dir)
  const read = readChecked(join(dir, "state.json"), STATE_READ_LIMIT)
  if (read.state === "unreadable")
    return {
      activation: "unreadable",
      reason: "The native runtime state cannot be read safely. It was left untouched.",
    }
  let document: StoredView | undefined
  if (read.state === "ok") {
    let parsed: unknown
    try {
      parsed = JSON.parse(read.bytes.toString("utf8"))
    } catch {
      return {
        activation: "unreadable",
        reason: "The native runtime state cannot be read safely. It was left untouched.",
      }
    }
    const shaped = projectable(parsed)
    if (!shaped)
      return {
        activation: "unreadable",
        reason: "The native runtime state cannot be read safely. It was left untouched.",
      }
    document = shaped
  }
  const withDocument = document ? { document } : {}
  if (owner === "held")
    return {
      activation: "owned_elsewhere",
      reason: "Another OpenComms process owns this project's native runtime.",
      ...withDocument,
    }
  if (owner === "uncertain")
    return {
      activation: "owned_elsewhere",
      reason: "Who owns this project's native runtime could not be confirmed, so it is treated as owned.",
      ...withDocument,
    }
  return {
    activation: "inactive",
    reason: document
      ? "The native runtime is not running. Its stored state is shown as it was saved."
      : "No native runtime has been started for this project yet.",
    ...withDocument,
  }
}

/**
 * A view in the shape of a live snapshot, built from what is stored. It claims nothing about readiness: `available`,
 * `active` and `ready` are false because nothing is open here. Agents that were mid-work when the state was last saved
 * are marked interrupted_unconfirmed without changing anything on disk.
 */
export function passiveView(
  projectDir: string | null,
  inspection: Inspection,
  stopped: boolean,
): Record<string, unknown> {
  const doc = inspection.document
  let settings: RuntimeSettings | null = null
  let settingsRevision: string | null = null
  try {
    const stored = readSettings()
    settings = stored.settings
    settingsRevision = stored.revision
  } catch (error) {
    // Without a project this is a request for the settings themselves.
    // A project can still show its saved work when user settings are unreadable.
    if (projectDir === null) throw error
  }
  // What was saved is shown as it was saved. A mid-work status is called interrupted only when the lease is proven
  // free; while another process may own it, the status is simply stale, and nothing is inferred about that owner.
  const proven = inspection.activation === "inactive"
  const openTurns = new Set(doc?.open_turn_agents ?? [])
  const agents: Raw[] = (doc?.agents ?? []).map((agent) => ({
    ...agent,
    status_as_saved: true,
    ...(proven && (ACTIVE_STATUSES.has(agent["status"] as never) || openTurns.has(String(agent["id"])))
      ? { interrupted_unconfirmed: true }
      : {}),
  }))
  const live = agents.filter((a) => a["status"] !== "terminated")
  const master = agents.find((a) => a["id"] === MASTER_ID) ?? null
  // A figure that is missing or not finite in a row that was kept is never read as zero: the totals say they are incomplete instead.
  let unreadableUsage = false
  let saturated = false
  const sum = (pick: (usage: Raw) => unknown) =>
    (doc?.agents ?? []).reduce((total, agent) => {
      const value = pick(agent["usage"] as Raw)
      if (!finite(value)) unreadableUsage = true
      const next = total + (finite(value) ? value : 0)
      // A sum that no longer fits a safe integer stops there and says so, rather than claiming an exact figure.
      if (!Number.isSafeInteger(next)) {
        saturated = true
        return Number.MAX_SAFE_INTEGER
      }
      return next
    }, 0)
  const stop = doc?.runtime_stop
  const tasks = doc?.tasks ?? []
  const omitted = doc?.omitted
  const dropped = omitted ? Object.values(omitted).reduce((a, b) => a + b, 0) : 0
  return {
    seq: 0,
    project: inspection.activation === "unreadable" ? null : projectDir,
    available: false,
    active: false,
    ready: false,
    passive: true,
    activation: inspection.activation,
    reason: inspection.reason,
    ...(doc
      ? {
          // A ledger that could not be read is not a complete state, whatever else was.
          stored_state: dropped || doc.ledger.state === "unreadable" ? "partial" : "complete",
          ...(doc.ledger.state === "unreadable" ? { ledger_unreadable: true } : {}),
          omitted_records: omitted,
          queued_messages: doc.queued,
          ...(doc.queued_unknown ? { queued_unknown: true } : {}),
        }
      : { stored_state: "none" }),
    configured: !!master && master["status"] !== "terminated",
    emergency_stopped: stopped || !!stop?.agent_ids.length,
    project_stop: stopped,
    runtime_stop: stop
      ? { active: true, at: stop.at, agent_ids: [...stop.agent_ids], durable: true, unsettled: [] }
      : { active: false, at: null, agent_ids: [], durable: true, unsettled: [] },
    master,
    interruptions: (doc?.interruptions ?? []).slice(-64),
    agents: live,
    terminated: agents.filter((a) => a["status"] === "terminated").slice(-20),
    tasks: tasks.slice(-500),
    messages: (doc?.messages ?? []).slice(-300),
    // Requests waiting for an operator live only in a running runtime: not known here, which is not the same as none.
    permissions: { unavailable: true, pending: [], history: [], grants: [], rules: [] },
    notifications: (doc?.notifications ?? []).slice(-50).reverse(),
    notes: (doc?.notes ?? []).slice(-200),
    // Only counts that were stored and validated; anything not stored is left out, not reported as zero.
    usage: {
      input_tokens: sum((u) => u["input_tokens"]),
      output_tokens: sum((u) => u["output_tokens"]),
      tool_calls: sum((u) => u["tool_calls"]),
      tool_failures: sum((u) => u["tool_failures"]),
      runtime_ms: sum((u) => u["runtime_ms"]),
      ...(doc?.stats.messages_sent !== undefined ? { messages_sent: doc.stats.messages_sent } : {}),
      ...(doc?.stats.messages_by_priority ? { messages_by_priority: doc.stats.messages_by_priority } : {}),
      tasks: { total: tasks.length, completed: tasks.filter((t) => t["status"] === "completed").length },
      // Agents with no readable usage were left out above, and the counts of a record that was not stored are not zero.
      saturated,
      partial: dropped > 0 || unreadableUsage || (doc?.agents ?? []).some((a) => a["usage"] === undefined),
      // An agent whose cost is unknown is counted, not summed as zero. The total cost is not reported here at all.
      cost_unknown_agents: (doc?.agents ?? []).filter((a) => (a["usage"] as Raw | undefined)?.["cost"] === null).length,
    },
    budget: { ledger: ledgerView(doc?.ledger) },
    ...(settings
      ? {
          limits: settings.runtime,
          settings: settingsView(settings),
          settings_revision: settingsRevision,
          templates: allTemplates(settings.templates),
        }
      : { settings_unavailable: "The runtime settings cannot be read safely." }),
  }
}

/** An agent's stored history, read-only and bounded. Not found, damaged or oversize is an explicit refusal. */
export function passiveTranscript(
  projectDir: string,
  inspection: Inspection,
  agentId: string,
  limit: number,
): Array<Record<string, unknown>> {
  if (!SAFE_ID.test(agentId) || !inspection.document?.agents.some((a) => a.id === agentId))
    throw new RuntimeError(`No agent ${agentId}.`, "not_found")
  const dir = join(projectDir, ".opencomms", "runtime", "agents", agentId)
  const parents = [join(projectDir, ".opencomms", "runtime", "agents"), dir].map(directory)
  if (parents.includes("unreadable"))
    throw new RuntimeError("This agent's stored history cannot be read safely. It was left untouched.", "limit")
  if (parents.includes("absent")) return []
  const read = readChecked(join(dir, "conversation.jsonl"), CONVERSATION_LIMIT)
  if (read.state === "absent") return []
  if (read.state === "unreadable")
    throw new RuntimeError("This agent's stored history cannot be read safely. It was left untouched.", "limit")
  const entries: Parameters<typeof transcriptView>[0] = []
  for (const line of read.bytes.toString("utf8").split("\n")) {
    if (!line.trim()) continue
    try {
      const entry = JSON.parse(line) as (typeof entries)[number]
      if (entry && entry.message && typeof entry.message.role === "string") entries.push(entry)
    } catch {
      // A torn final line after a crash is skipped, as the runtime itself does.
    }
  }
  return transcriptView(entries.slice(-Math.min(Math.max(limit, 1), 2000)))
}
