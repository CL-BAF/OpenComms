/**
 * Pure decisions for assigning and handing over a native task (OC21-A41, stage S2B1). Nothing here reads a file, a clock or the
 * runtime: the runtime hands over the facts and applies the answer inside one admitted proposal.
 *
 * A handover is made only when nothing shows that the earlier owner has received or touched the work. This is an internal
 * consistency check, not an authenticated proof: it holds while the legacy writers (report, update, release, terminate) are still
 * being converted, and it fails closed. The proof is structural, never read from prose:
 *
 *  - The assignment record carries a SEAL: the exact `updated_at` and history length the task had right after the writer that made
 *    the record. Every legacy writer that touches a task appends a history entry and moves `updated_at`, so an intact seal shows
 *    that nothing (a release, a report, a progress note, a failure, an update, a requeue) has touched the task since, whatever any
 *    text says. A task without an intact seal is never handed over, with a dispatch row or without one.
 *  - The task's own fields must be as the assignment left them: no progress, no result, no verification.
 *  - The dispatch row is looked up by id and must be exactly one row, matching the task id, the owner, the origin (the runtime or
 *    the master), the tag and the generation, and still queued and undelivered, or a recorded drop that was never delivered. No
 *    other retained row may carry a live dispatch tag for the task, and no open turn or interruption may name the row.
 *  - A blocked, sealed assignment with dependencies and no dispatch may be handed over before or after review.
 *
 * Delivery and acknowledgement are never inferred from anything else, and an acknowledgement alone proves nothing.
 */
import type { AgentMessage, ObjectiveSource, RuntimeTask, TaskAssignment, TaskClaim, TurnIntent } from "./model.js"

/** The longest note an assignment may carry, in UTF-16 units. */
export const NOTE_LIMIT = 4000
/** Keyed assign receipts, kept apart from the 2,000 create receipts so neither can take the other's place. Never evicted. */
export const MAX_ASSIGN_RECEIPTS = 2000
/** The history a task keeps. A seal at this length cannot be told from a trimmed one, so it proves nothing. */
export const HISTORY_LIMIT = 200
/** Keyed task operations of the kinds B2 adds (schema 4), one collection with a kind per entry. Never evicted. */
export const MAX_TASK_OPS = 2000
/** The kinds a task operation receipt may have. A new kind is added here and nowhere else. */
export const TASK_OP_KINDS = ["update"] as const
/** The notes one task may hold. Each is at most NOTE_LIMIT units, so a task's notes are bounded in count and in size. */
export const MAX_NOTES = 32

const ID = /^[A-Za-z0-9_.:-]{1,128}$/

/** `value` as an assignment record if it is exactly one. A shape check only: it never judges the task around it. */
export function readAssignment(value: unknown): TaskAssignment | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null
  const v = value as Record<string, unknown>
  const keys = Object.keys(v).sort().join(",")
  if (keys !== "dispatch,generation,note,owner" && keys !== "dispatch,generation,note,owner,sealed") return null
  const { generation, owner, dispatch, note } = v
  if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 1) return null
  if (typeof owner !== "string" || !ID.test(owner)) return null
  if (dispatch !== null && (typeof dispatch !== "string" || !ID.test(dispatch))) return null
  if (typeof note !== "string" || note.length > NOTE_LIMIT) return null
  if (v.sealed === undefined) return { generation, owner, dispatch, note }
  const seal = v.sealed
  if (typeof seal !== "object" || seal === null || Array.isArray(seal)) return null
  const s = seal as Record<string, unknown>
  if (Object.keys(s).sort().join(",") !== "at,entries") return null
  if (typeof s.at !== "number" || !Number.isFinite(s.at)) return null
  if (typeof s.entries !== "number" || !Number.isSafeInteger(s.entries) || s.entries < 1 || s.entries > HISTORY_LIMIT)
    return null
  return { generation, owner, dispatch, note, sealed: { at: s.at, entries: s.entries } }
}

/** `value` as the dispatch identity of a queue row if it is exactly one. */
export function readDispatch(value: unknown): { task: string; generation: number } | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null
  const v = value as Record<string, unknown>
  if (Object.keys(v).sort().join(",") !== "generation,task") return null
  if (typeof v.task !== "string" || !ID.test(v.task)) return null
  if (typeof v.generation !== "number" || !Number.isSafeInteger(v.generation) || v.generation < 1) return null
  return { task: v.task, generation: v.generation }
}

/** What the runtime knows, handed over as plain facts. */
export interface Facts {
  /** How many retained tasks carry this task's id (it must be exactly one). */
  tasks: number
  /** Every retained queue row with this id. */
  rows(id: string): AgentMessage[]
  /** Every retained queue row whose dispatch tag names this task, in any state. */
  tagged: AgentMessage[]
  /** Every id an open turn or any interruption names. */
  named: ReadonlySet<string>
  master: string
  /** True if any prerequisite is missing or has no independent passed review. */
  waiting: boolean
}

export type Settlement = { ok: true; retire: string | null } | { ok: false; reason: string }

const refuse = (reason: string): { ok: false; reason: string } => ({ ok: false, reason })

const NOTHING = "Nothing was changed."

/** The seal on the task's record is intact: no writer has touched the task since the writer that sealed it. */
export function sealIntact(task: RuntimeTask): boolean {
  const seal = task.assignment?.sealed
  if (!seal || seal.entries >= HISTORY_LIMIT) return false
  const last = task.history[task.history.length - 1]
  return (
    task.updated_at === seal.at && task.history.length === seal.entries && last !== undefined && last.at === seal.at
  )
}

/**
 * A task with no owner and no assignment record that was provably NEVER assigned: untouched, still in its first state, with a
 * history that is whole (a trimmed one cannot show it) and names no assignment, no row of the task in the queue and no result or
 * review. An ownerless task that fails this may be an old requeue, and is held.
 */
export function neverAssigned(task: RuntimeTask, facts: Facts): boolean {
  if (task.assignment !== undefined || task.assignee !== null) return false
  const owned = task.history.some((h) => /^(re)?assigned (to|from)\b/.test(h.change))
  return (
    clean(task) &&
    task.status === "queued" &&
    !owned &&
    task.history.length < HISTORY_LIMIT &&
    facts.tagged.length === 0
  )
}

/** The task carries nothing a new owner must not inherit. */
const clean = (task: RuntimeTask): boolean =>
  task.progress === null && task.result === null && task.verification.status === "not_requested"

/**
 * The one dispatch row a record names, checked against everything that identifies it, or the reason it cannot be trusted. Also
 * refuses while any OTHER retained row carries a live dispatch tag for the task.
 */
export function identify(
  task: RuntimeTask,
  record: TaskAssignment,
  facts: Facts,
): { ok: true; row: AgentMessage } | { ok: false; reason: string } {
  if (record.dispatch === null) return refuse("no dispatch row is recorded")
  const rows = facts.rows(record.dispatch)
  if (rows.length === 0)
    return refuse(`The dispatch row for the current owner is not in the queue any more. ${NOTHING}`)
  if (rows.length > 1) return refuse(`More than one queue row carries the current dispatch's id. ${NOTHING}`)
  const row = rows[0]!
  if (
    row.dispatch?.task !== task.id ||
    row.dispatch.generation !== record.generation ||
    row.task_id !== task.id ||
    row.to !== record.owner ||
    (row.from !== "runtime" && row.from !== facts.master)
  )
    return refuse(`The dispatch row does not match the task's assignment record. ${NOTHING}`)
  // What the row says about its delivery must agree with itself: a delivered row has a delivery time, an acknowledged one has both,
  // a queued one has neither. A contradiction is a hold, whatever the clocks say (a clock that moved is never a reason by itself).
  if (!deliveryAgrees(row))
    return refuse(`The dispatch row's state and its delivery times contradict each other. ${NOTHING}`)
  // A recorded drop that is the current dispatch must say why it was dropped.
  if (row.status === "dropped" && !hasReason(row))
    return refuse(`The dispatch row is a drop with no recorded reason. ${NOTHING}`)
  // Every OTHER row that carries this task's tag must be a RETIRED EARLIER generation, exactly. A second row of the current
  // generation, a future generation, or a drop with no reason or with a time is a hold.
  for (const other of facts.tagged) {
    if (other === row) continue
    if (!retired(other, task, record.generation))
      return refuse(
        `The task has another dispatch row that is not a retired earlier one, so which is current cannot be shown. ${NOTHING}`,
      )
  }
  return { ok: true, row }
}

/** A time that is present is a finite number. Anything else (missing, text, not finite) is neither absent nor present. */
const isTime = (value: unknown): boolean => typeof value === "number" && Number.isFinite(value)

const hasReason = (row: AgentMessage): boolean => typeof row.drop_reason === "string" && row.drop_reason.length > 0

/** Whether a queue row's status agrees with its delivery and acknowledgement times. No clock is compared with another. */
export function deliveryAgrees(row: AgentMessage): boolean {
  switch (row.status) {
    case "queued":
    case "dropped":
      return row.delivered_at === null && row.acked_at === null
    case "delivered":
      return isTime(row.delivered_at) && row.acked_at === null
    case "acknowledged":
      return isTime(row.delivered_at) && isTime(row.acked_at)
    default:
      return false
  }
}

/**
 * A retired earlier generation, exactly: tagged for this task and carrying this task's id, a generation strictly older than the
 * current one, dropped with a recorded reason, and neither delivered nor acknowledged.
 */
function retired(row: AgentMessage, task: RuntimeTask, generation: number): boolean {
  return (
    row.dispatch?.task === task.id &&
    row.task_id === task.id &&
    row.dispatch.generation < generation &&
    row.status === "dropped" &&
    hasReason(row) &&
    row.delivered_at === null &&
    row.acked_at === null
  )
}

/** The tagged rows that are not a retired earlier generation of the current record: anything that could still be, or claim to be, work. */
const live = (rows: AgentMessage[], task: RuntimeTask, generation: number) =>
  rows.filter((m) => !retired(m, task, generation))

/** Is the task's record consistent with the task and the queue, in any delivery state? A same-owner request needs only this. */
export function consistent(task: RuntimeTask, facts: Facts): { ok: true } | { ok: false; reason: string } {
  const record = task.assignment
  if (facts.tasks !== 1) return refuse(`More than one retained task carries this task's id. ${NOTHING}`)
  if (record === undefined || task.assignee !== record.owner)
    return refuse(`The task's owner cannot be matched to its assignment record. ${NOTHING}`)
  if (record.dispatch === null) {
    // No dispatch is recorded, so a live tagged row of this task contradicts the record: which work is current cannot be shown.
    if (live(facts.tagged, task, record.generation).length > 0)
      return refuse(`The task has a live dispatch row that its assignment record does not name. ${NOTHING}`)
    return { ok: true }
  }
  const found = identify(task, record, facts)
  return found.ok ? { ok: true } : found
}

/** May `task` be handed to another owner, and which one queued row must be retired for that? */
export function settle(task: RuntimeTask, facts: Facts): Settlement {
  if (facts.tasks !== 1) return refuse(`More than one retained task carries this task's id. ${NOTHING}`)
  const record = task.assignment
  if (record === undefined) {
    if (task.assignee !== null)
      return refuse(
        `This is a legacy task: its owner was saved without an assignment record, so its state cannot be checked. ${NOTHING}`,
      )
    if (!neverAssigned(task, facts))
      return refuse(
        `This task was owned or touched before, so a first assignment cannot be shown to be safe. ${NOTHING}`,
      )
    return { ok: true, retire: null }
  }
  if (task.assignee === null || task.assignee !== record.owner)
    return refuse(`The task has no owner, or an owner that its assignment record does not name. ${NOTHING}`)
  if (record.generation >= Number.MAX_SAFE_INTEGER)
    return refuse(`The assignment generation cannot be raised any further. ${NOTHING}`)
  if (!clean(task) || !sealIntact(task))
    return refuse(
      `The task was touched after it was assigned (a report, progress, an update or a release), so its state cannot be handed to a new owner. ${NOTHING}`,
    )
  if (record.dispatch === null) {
    // A recipient may still be stopped when review finishes. The intact seal and a blocked assignment
    // with no prior claim protect that recovery path. Active work (including the master) stays held.
    if (task.status !== "blocked" || !task.depends_on.length || task.claim || task.control)
      return refuse(
        record.owner === facts.master
          ? `The master owns this task and may be working on it. ${NOTHING}`
          : `This task is active and no dispatch is recorded for its owner, so it cannot be shown to be unstarted. ${NOTHING}`,
      )
    if (live(facts.tagged, task, record.generation).length > 0)
      return refuse(`The task has a live dispatch row that its record does not name. ${NOTHING}`)
    return { ok: true, retire: null }
  }
  const found = identify(task, record, facts)
  if (!found.ok) return found
  const row = found.row
  if (facts.named.has(row.id))
    return refuse(`An open turn or an interruption names the dispatch to the current owner. ${NOTHING}`)
  if (row.status === "queued" && row.delivered_at === null && row.acked_at === null) return { ok: true, retire: row.id }
  if (row.status === "dropped" && row.delivered_at === null && row.acked_at === null && hasReason(row))
    return { ok: true, retire: null }
  return refuse(`The task was already delivered to its owner. ${NOTHING}`)
}

// ---------------------------------------------------------------------------------------------------------------------------
// The objective a task assignment writes on its owner (OC21-A41-S2B1-R2)
// ---------------------------------------------------------------------------------------------------------------------------

/** `value` as an objective provenance record if it is exactly one. A shape check only. */
export function readObjectiveSource(value: unknown): ObjectiveSource | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null
  const v = value as Record<string, unknown>
  if (Object.keys(v).sort().join(",") !== "generation,prior,set,task") return null
  if (typeof v.task !== "string" || !ID.test(v.task)) return null
  if (typeof v.generation !== "number" || !Number.isSafeInteger(v.generation) || v.generation < 1) return null
  if (typeof v.set !== "string" || v.set.length > 4000) return null
  if (v.prior !== null && (typeof v.prior !== "string" || v.prior.length > 4000)) return null
  return { task: v.task, generation: v.generation, set: v.set, prior: v.prior }
}

/** What an agent's objective and provenance become. `from: null` removes the provenance. */
export interface ObjectiveEdit {
  objective: string | null
  from: ObjectiveSource | null
}

interface Holder {
  objective: string | null
  objective_from?: ObjectiveSource
}

/**
 * The objective after `task` (at `generation`) is assigned to the agent. A dispatching assignment names the task as the objective
 * and records what the agent had before any task did (kept from the provenance while it is still current, so a second task never
 * overwrites a deployment objective). A waiting assignment only fills an objective the agent does not have. Returns null when
 * nothing changes.
 */
export function claimObjective(
  agent: Holder,
  task: { id: string; title: string },
  generation: number,
  dispatching: boolean,
): ObjectiveEdit | null {
  const from = agent.objective_from
  const current = from !== undefined && agent.objective === from.set
  if (!dispatching && agent.objective != null) return null
  const prior = dispatching ? (current ? from.prior : agent.objective) : null
  return { objective: task.title, from: { task: task.id, generation, set: task.title, prior } }
}

/** A live task the agent still owns, under its own current record. */
export interface OwnedTask {
  id: string
  title: string
  generation: number
  status: string
  updated_at: number
}

/**
 * The previous owner's objective when `task` (at `generation`) leaves it, in the same proposal as the handover. Only an objective
 * that THIS assignment wrote is retired (the provenance names this task and this generation, and the objective is still what it
 * wrote). It becomes the title of the most recently updated ACTIVE task the agent still owns, or else exactly what the agent had
 * before (its deployment objective, or none). A task that is still waiting on a prerequisite is offered only when the agent would
 * otherwise have no objective at all, as a waiting assignment would be. Returns null when the agent's objective is not this
 * assignment's.
 */
export function retireObjective(
  agent: Holder,
  task: { id: string },
  generation: number,
  owned: OwnedTask[],
): ObjectiveEdit | null {
  const from = agent.objective_from
  if (!from || from.task !== task.id || from.generation !== generation) return null
  // The text was changed by something else since: it is left exactly as it is, and only the stale provenance is dropped.
  if (agent.objective !== from.set) return { objective: agent.objective, from: null }
  const newest = (list: OwnedTask[]) =>
    list.reduce<OwnedTask | undefined>((a, b) => (!a || b.updated_at >= a.updated_at ? b : a), undefined)
  const others = owned.filter((candidate) => candidate.id !== task.id)
  const pick =
    newest(others.filter((o) => o.status === "active")) ??
    (from.prior === null ? newest(others.filter((o) => o.status === "blocked")) : undefined)
  if (pick)
    return {
      objective: pick.title,
      from: { task: pick.id, generation: pick.generation, set: pick.title, prior: from.prior },
    }
  return { objective: from.prior, from: null }
}

// ---------------------------------------------------------------------------------------------------------------------------
// One structural check of the task state, for activation, for every write and for the passive reader (OC21-A41-S2B1-V-R1)
// ---------------------------------------------------------------------------------------------------------------------------

const HEX64 = /^[0-9a-f]{64}$/
const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

function previousVerdict(value: unknown) {
  if (!object(value) || value.status !== "failed") return false
  return (
    Object.keys(value).every((key) => ["status", "verifier", "notes", "request_id", "turn_id"].includes(key)) &&
    (value.verifier === null || (typeof value.verifier === "string" && ID.test(value.verifier))) &&
    (value.notes === null || (typeof value.notes === "string" && value.notes.length <= 20000)) &&
    (value.request_id === undefined || (typeof value.request_id === "string" && ROW_ID.test(value.request_id))) &&
    (value.turn_id === undefined || (typeof value.turn_id === "string" && TURN_ID.test(value.turn_id)))
  )
}

/** Whether a collection of receipts is structurally readable: a list within its cap, exact fields, a known task, no repeated key. */
function receiptsReadable(value: unknown, known: ReadonlySet<string>, cap: number, kinds?: readonly string[]): boolean {
  if (value === undefined) return true
  if (!Array.isArray(value) || value.length > cap) return false
  const keys = new Set<string>()
  for (const entry of value as unknown[]) {
    if (!object(entry)) return false
    const { key, intent, task_id: task, message, at } = entry
    // A collection of operations says what each entry is, and only the kinds the runtime knows are readable.
    if (kinds && (typeof entry.kind !== "string" || !kinds.includes(entry.kind))) return false
    if (typeof key !== "string" || !HEX64.test(key) || keys.has(key)) return false
    if (typeof intent !== "string" || !HEX64.test(intent)) return false
    if (typeof task !== "string" || !known.has(task)) return false
    if (typeof message !== "string" || message.length > 500) return false
    if (typeof at !== "number" || !Number.isFinite(at)) return false
    keys.add(key)
  }
  return true
}

/**
 * Why the stored document is structurally unreadable as task state, or null. A fixed sentence, never a stored value. This is the one
 * check that activation, every save (on the projected document) and the passive reader share, so a document that one refuses is
 * never shown as readable by another. It judges SHAPE only: a task whose owner and queue disagree is a hold when someone tries to
 * assign it, never a reason to refuse the file. Schema 1 and 2 keep their rules (a repeated agent identity is only refused with a
 * ledger, which its own codec does), schema 3 refuses it with or without one.
 */
export function taskStateIssue(doc: unknown): string | null {
  if (!object(doc)) return "the saved state is not a document"
  const version = doc.schema_version
  if (version !== 1 && version !== 2 && version !== 3 && version !== 4 && version !== 5 && version !== 6)
    return "the saved state has an unsupported version"
  if (version >= 3) {
    if (typeof doc.ledger_expected !== "boolean" || !Array.isArray(doc.assign_receipts))
      return "a version 3 or later state does not say whether it holds an attempt ledger, or lacks its assign receipts"
  } else if ("ledger_expected" in doc) return "an older version carries a version 3 marker"
  // Schema 4 and later always carry their task operations, even when there are none, and nothing older may carry them.
  if (version >= 4) {
    if (!Array.isArray(doc.task_ops)) return "a version 4 or later state lacks its task operations"
  } else if ("task_ops" in doc) return "an older version carries a version 4 marker"
  // Schema 5 says which features a reader must know to use the file safely. Anything it does not know, or anything missing, repeated
  // or of another shape, is refused whole, so a control can never be ignored and then revived by a reader that does not know it.
  if (version === 5) {
    const required = doc.requires
    if (!Array.isArray(required) || required.length !== 1 || required[0] !== "task_control")
      return "a version 5 state does not name exactly the features this version knows"
  } else if (version === 6) {
    // Schema 6 names exactly the features its content uses: the claim always, and the control as well when any task holds one. A
    // feature that is missing, repeated, unknown, or named without being used is refused, so neither can be ignored by a reader.
    const used = Array.isArray(doc.tasks) ? (doc.tasks as unknown[]) : []
    const controlled = used.some((task) => object(task) && task.control !== undefined)
    const required = doc.requires
    const expected = controlled ? ["task_control", "task_claim"] : ["task_claim"]
    if (
      !Array.isArray(required) ||
      required.length !== expected.length ||
      required.some((name, i) => name !== expected[i])
    )
      return "a version 6 state does not name exactly the features this version knows"
  } else if ("requires" in doc) return "an older version carries a version 5 marker"
  const list = (value: unknown): unknown[] | null => (value === undefined ? [] : Array.isArray(value) ? value : null)
  const tasks = list(doc.tasks)
  const messages = list(doc.messages)
  const agents = list(doc.agents)
  if (!tasks || !messages || !agents) return "the saved tasks, messages or agents are not lists"
  const known = new Set<string>()
  const decisions = new Set<string>()
  // Replacements are appended after their source, in the same document as the forward link.
  const replacements = new Map<string, string>()
  // Only schema 6 needs a second pass comparing claims with their assignments and queue rows.
  const checked: ClaimRecords | undefined =
    version === 6 ? { claims: new Map(), assignments: new Map(), dispatches: new Map() } : undefined
  for (const task of tasks) {
    if (!object(task)) return "a saved task is not a record"
    const expected = typeof task.id === "string" ? replacements.get(task.id) : undefined
    if (task.rework_of !== expected) return "a replacement does not match its earlier task"
    if (expected !== undefined) replacements.delete(task.id as string)
    if (
      task.prior_verifications !== undefined &&
      (!Array.isArray(task.prior_verifications) ||
        task.prior_verifications.length > 8 ||
        !task.prior_verifications.every(previousVerdict))
    )
      return "a prior verdict is malformed"
    if (typeof task.id === "string") known.add(task.id)
    if (object(task.verification) && task.verification.replaced_by !== undefined) {
      const next = task.verification.replaced_by
      if (
        typeof task.id !== "string" ||
        !ID.test(task.id) ||
        typeof next !== "string" ||
        !ID.test(next) ||
        known.has(next) ||
        replacements.has(next) ||
        !(
          task.status === "failed" ||
          task.status === "cancelled" ||
          (task.status === "completed" && task.verification.status === "failed")
        )
      )
        return "an invalid task replacement was recorded"
      replacements.set(next, task.id)
    }
    // A control is the first state schema 5 exists for. It must be exactly what its writer wrote, agree with the task's status, and
    // keep its keyed decision (private to the task) unique among all tasks.
    if (task.claim !== undefined) {
      // The claim belongs to schema 6 alone, and must be exactly what its writer wrote (the comparison with the record and the queue
      // follows below, once every task and row has been seen).
      if (version !== 6) return "an older version carries a version 6 task record"
      const claim = readClaim(task.claim)
      if (claim === null) return "a task claim record is malformed"
      checked?.claims.set(task, claim)
    }
    if (task.control !== undefined) {
      if (version < 5) return "an older version carries a version 5 task record"
      const issue = controlIssue(task.control, task.status)
      if (issue) return issue
      const op = (task.control as Record<string, unknown>).op
      if (object(op)) {
        if (decisions.has(op.key as string)) return "a keyed task decision is repeated"
        decisions.add(op.key as string)
      }
    }
    if (task.assignment !== undefined) {
      const record = readAssignment(task.assignment)
      if (record === null) return "a task assignment record is malformed"
      if (task.claim !== undefined) checked?.assignments.set(task, record)
    }
    if (task.notes !== undefined && !notesReadable(task.notes)) return "a task note record is malformed"
    // The instruction revision: absent is the legacy 1 (a task an older version saved), present is a safe whole number of at least 1,
    // never a value that would read as 1 by a fallback and never one that could wrap.
    if (task.revision !== undefined && !(Number.isSafeInteger(task.revision) && (task.revision as number) >= 1))
      return "a task instruction revision is malformed"
    // The first B2 state is what makes a document schema 4. An older document that carries a note or a revision above 1 is
    // ambiguous (altered or downgraded) and is not read.
    if (version < 4 && ((task.notes as unknown[] | undefined)?.length || (task.revision as number | undefined)! > 1))
      return "an older version carries version 4 task fields"
  }
  if (replacements.size) return "a replacement task is missing"
  // From schema 5 a task id is never repeated: a control on one of two tasks that share an id could not be told from the other.
  if (version >= 5 && known.size !== tasks.length) return "a task identity is repeated or missing"
  for (const row of messages) {
    if (!object(row)) return "a saved queue row is not a record"
    if (row.dispatch !== undefined) {
      const tag = readDispatch(row.dispatch)
      if (tag === null) return "a dispatch identity is malformed"
      checked?.dispatches.set(row, tag)
    }
  }
  const ids = new Set<string>()
  for (const agent of agents) {
    if (!object(agent)) return "a saved agent is not a record"
    if (agent.objective_from !== undefined && readObjectiveSource(agent.objective_from) === null)
      return "an objective provenance record is malformed"
    if (typeof agent.id === "string") ids.add(agent.id)
  }
  if (version >= 3 && ids.size !== agents.length) return "an agent identity is repeated or missing"
  if (!receiptsReadable(doc.receipts, known, 2000)) return "the create receipts are not readable"
  if (!receiptsReadable(doc.assign_receipts, known, MAX_ASSIGN_RECEIPTS)) return "the assign receipts are not readable"
  if (!receiptsReadable(doc.task_ops, known, MAX_TASK_OPS, TASK_OP_KINDS)) return "the task operations are not readable"
  // The checks of schema 5 keep applying in schema 6 (there only when the file really holds a control, which its features say).
  const holdsControl = tasks.some((task) => object(task) && task.control !== undefined)
  if (version === 5 || (version === 6 && holdsControl)) {
    const issue = controlsIssue(doc, tasks, messages)
    if (issue) return issue
  }
  return checked ? claimsIssue(doc, tasks, messages, checked) : null
}

/** The ids a claim names, exactly as the runtime writes them and as an open turn can be read back (its triggers are such rows). */
const TURN_ID = /^trn_[0-9a-f]{20}$/
const ROW_ID = /^msg_[0-9a-f]{20}$/

/** `value` as the claim of a task if it is exactly one. A shape check only: it never judges the task or the queue around it. */
export function readClaim(value: unknown): TaskClaim | null {
  if (!object(value)) return null
  if (Object.keys(value).sort().join(",") !== "actor,at,dispatch,generation,revision,turn") return null
  const { actor, generation, revision, dispatch, turn, at } = value
  if (typeof actor !== "string" || !ID.test(actor)) return null
  if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 1) return null
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1) return null
  if (typeof dispatch !== "string" || !ROW_ID.test(dispatch)) return null
  if (typeof turn !== "string" || !TURN_ID.test(turn)) return null
  if (typeof at !== "number" || !Number.isFinite(at)) return null
  return { actor, generation, revision, dispatch, turn, at }
}

/** Parsed values for one document check. A subsequent check always parses the records again. */
interface ClaimRecords {
  claims: Map<object, TaskClaim>
  assignments: Map<object, TaskAssignment>
  dispatches: Map<object, { task: string; generation: number }>
}

/**
 * The part of schema 6 that compares a claim with the records it speaks about. A file that says it has claims must have at least
 * one (no writer removes one). Each claim is the evidence of exactly one pickup and stays tied to the assignment it was made under:
 * it is of the task's CURRENT generation and instruction revision (there is no replacement history yet, so no older or newer claim
 * is read as a transfer), by the task's current owner and assignee, through the record's own dispatch. That dispatch is exactly one
 * retained row, tagged for this task and generation, sent to the claim's actor, never dropped, and delivered (or acknowledged) at
 * the claim's own time with creation, delivery and acknowledgement in order. One dispatch is claimed once, and one turn belongs to
 * one actor. The claimed row is named once by the claim's own turn when that turn is open (and that turn is the actor's), and by no
 * other open turn. An open turn of the same actor with other inputs is ordinary. A claim on a task that was controlled stays as
 * history. Nothing here says that a claim is current: that is the open turn's, and never the claim's.
 */
function claimsIssue(
  doc: Record<string, unknown>,
  tasks: unknown[],
  messages: unknown[],
  checked?: ClaimRecords,
): string | null {
  const claimed = tasks.filter((task) => object(task) && task.claim !== undefined) as Array<Record<string, unknown>>
  if (claimed.length === 0) return "a version 6 state holds no task claim"
  const rows = new Map<unknown, Array<Record<string, unknown>>>()
  for (const row of messages) {
    if (!object(row)) continue
    const same = rows.get(row.id)
    if (same) same.push(row)
    else rows.set(row.id, [row])
  }
  // The agents the file retains (a terminated agent's record stays, so its old claim stays readable as history), and the rows that
  // are tagged for each task. Nothing here reads a historical record as authority to act: it only checks that the claim names a
  // real, retained, non-master actor and that its row is the one live dispatch the task has.
  const agents = new Set<unknown>(
    (Array.isArray(doc.agents) ? (doc.agents as unknown[]) : []).map((agent) => (object(agent) ? agent.id : undefined)),
  )
  const tagged = new Map<unknown, Array<Record<string, unknown>>>()
  for (const row of messages) {
    if (!object(row) || !object(row.dispatch)) continue
    const same = tagged.get(row.dispatch.task)
    if (same) same.push(row)
    else tagged.set(row.dispatch.task, [row])
  }
  const dispatches = new Set<string>()
  const turnActors = new Map<string, string>()
  for (const task of claimed) {
    const claim = checked?.claims.get(task) ?? readClaim(task.claim)
    if (claim === null) return "a task claim record is malformed"
    if (claim.actor === "master") return "a task claim names the master as its actor"
    if (!agents.has(claim.actor)) return "a task claim names an actor that the saved state does not retain"
    if (dispatches.has(claim.dispatch)) return "one dispatch is claimed by more than one task"
    dispatches.add(claim.dispatch)
    const turnActor = turnActors.get(claim.turn)
    if (turnActor !== undefined && turnActor !== claim.actor) return "one turn is claimed by more than one actor"
    turnActors.set(claim.turn, claim.actor)
    const record =
      checked?.assignments.get(task) ?? (task.assignment === undefined ? null : readAssignment(task.assignment))
    if (record === null) return "a task claim names a task that has no assignment record"
    if (claim.generation !== record.generation) return "a task claim is not of the current generation of its task"
    if (claim.actor !== record.owner || claim.dispatch !== record.dispatch || task.assignee !== claim.actor)
      return "a task claim does not match the owner and dispatch of its assignment record"
    const revision = task.revision === undefined ? 1 : task.revision
    if (claim.revision !== revision) return "a task claim is not of the current instruction revision of its task"
    const found = rows.get(claim.dispatch) ?? []
    if (found.length !== 1) return "the dispatch row of a task claim is missing or repeated"
    const row = found[0]!
    const tag = checked?.dispatches.get(row) ?? readDispatch(row.dispatch)
    if (tag === null || tag.task !== task.id || tag.generation !== claim.generation || row.task_id !== task.id)
      return "the dispatch row of a task claim is not tagged for its task and generation"
    if (row.to !== claim.actor) return "the dispatch row of a task claim was sent to another actor"
    // Only the runtime or the master dispatches work (the same two senders a handover accepts).
    if (row.from !== "runtime" && row.from !== "master")
      return "the dispatch row of a task claim was not sent by the runtime or the master"
    // The claimed row is the task's ONE live dispatch: every other row tagged for the task is a retired earlier generation exactly
    // (dropped with a reason, never delivered), the same rule a handover applies.
    for (const other of tagged.get(task.id) ?? []) {
      if (other === row) continue
      const tag = checked?.dispatches.get(other) ?? readDispatch(other.dispatch)
      const reason = typeof other.drop_reason === "string" && other.drop_reason.length > 0
      const earlier = tag !== null && tag.task === task.id && tag.generation < claim.generation
      if (!earlier || other.task_id !== task.id || other.status !== "dropped" || !reason)
        return "the task of a claim has another dispatch row that is not a retired earlier one"
      if (other.delivered_at !== null || other.acked_at !== null)
        return "the task of a claim has an earlier dispatch row that was delivered"
    }
    if (row.status !== "delivered" && row.status !== "acknowledged")
      return "the dispatch row of a task claim was never delivered"
    // The delivery is exactly what the acknowledgement proves (K1): never dropped, and created, delivered and acknowledged in order.
    if (row.drop_reason !== undefined) return "the dispatch row of a task claim carries a drop"
    const time = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value)
    if (!time(row.created_at) || !time(row.delivered_at) || row.created_at > row.delivered_at)
      return "the dispatch row of a task claim has no ordered delivery"
    if (row.status === "delivered" ? row.acked_at !== null : !time(row.acked_at) || row.acked_at < row.delivered_at)
      return "the dispatch row of a task claim has no ordered acknowledgement"
    if (row.delivered_at !== claim.at) return "a task claim does not carry the delivery time of its dispatch row"
  }
  const seen = new Set<unknown>()
  for (const turn of Array.isArray(doc.turns) ? (doc.turns as unknown[]) : []) {
    if (!object(turn)) continue
    if (seen.has(turn.id)) return "two open turns share one identity"
    seen.add(turn.id)
    const triggers = Array.isArray(turn.triggers) ? (turn.triggers as unknown[]) : []
    for (const task of claimed) {
      const claim = task.claim as Record<string, unknown>
      const times = triggers.filter((id) => id === claim.dispatch).length
      // The claim's own turn, while it is open, is its actor's and names the row once. No other open turn names it at all.
      if (claim.turn === turn.id ? turn.agent_id !== claim.actor || times !== 1 : times !== 0)
        return "an open turn does not agree with the claim that names it or its dispatch"
    }
  }
  return null
}

/** Facts used to check one report, either in memory or in the saved document. */
interface ReportState {
  agents: { id: string }[]
  tasks: RuntimeTask[]
  messages: AgentMessage[]
  turns?: TurnIntent[]
}

/**
 * Return only the facts that must still match the pickup. Progress, history and the pre-pickup seal can change during a turn.
 * Reuse the storage checks for the claim, assignment, delivery and triggers. History alone is valid on disk, so require the
 * claiming turn to be open as well. Keep the check local to this task and its dispatch, including any conflicting rows.
 */
export function reportPickup(state: ReportState, actor: string, id: string) {
  const tasks = state.tasks.filter((candidate) => candidate.id === id)
  const task = tasks[0]
  if (tasks.length !== 1 || !task || task.status !== "active" || task.control !== undefined) return null
  const claim = readClaim(task.claim)
  if (!claim || claim.actor !== actor) return null
  const turns = (state.turns ?? []).filter((entry) => entry.agent_id === actor)
  const turn = turns[0]
  if (turns.length !== 1 || !turn || turn.id !== claim.turn) return null
  for (const other of state.tasks) {
    if (other === task || !other.claim) continue
    if (other.claim.dispatch === claim.dispatch || (other.claim.turn === turn.id && other.claim.actor !== actor))
      return null
  }
  const rows = state.messages.filter((row) => row.id === claim.dispatch || row.dispatch?.task === id)
  if (claimsIssue({ agents: state.agents, turns: state.turns }, tasks, rows) !== null) return null
  return { claim, assignment: task.assignment, turn, row: rows.find((row) => row.id === claim.dispatch)! }
}

/** A worker submission and a legacy verdict without a traceable review are never scheduling authority. */
export function verifiedPrerequisite(task: RuntimeTask | undefined): boolean {
  const review = task?.verification
  return !!(
    task &&
    task.status === "completed" &&
    !task.control &&
    task.assignee &&
    review?.status === "passed" &&
    !review.replaced_by &&
    review.verifier &&
    review.verifier !== task.assignee &&
    review.verifier !== task.claim?.actor &&
    review.request_id &&
    review.turn_id &&
    typeof review.notes === "string" &&
    review.notes.trim()
  )
}

/** A correlated message, older review or queued request cannot stand in for this turn's saved delivery. */
export function reviewPickup(state: ReportState, actor: string, id: string) {
  const tasks = state.tasks.filter((t) => t.id === id)
  const task = tasks[0]
  if (
    tasks.length !== 1 ||
    !task ||
    task.status !== "completed" ||
    task.control ||
    !task.assignee ||
    task.assignee === actor ||
    task.claim?.actor === actor
  )
    return null
  const review = task.verification
  if (review.status !== "pending" || review.verifier !== actor || !review.request_id) return null
  const rows = state.messages.filter((row) => row.id === review.request_id)
  const row = rows[0]
  if (
    rows.length !== 1 ||
    !row ||
    row.task_id !== id ||
    row.to !== actor ||
    row.dispatch ||
    row.reply_to !== null ||
    (row.from !== "runtime" && row.from !== "master") ||
    row.hops !== 0 ||
    (row.status !== "delivered" && row.status !== "acknowledged") ||
    !deliveryAgrees(row)
  )
    return null
  const turns = (state.turns ?? []).filter((t) => t.agent_id === actor || t.triggers.includes(row.id))
  const turn = turns[0]
  if (turns.length !== 1 || !turn || turn.agent_id !== actor || turn.triggers.filter((r) => r === row.id).length !== 1)
    return null
  return { turn, row, review, assignee: task.assignee, revision: task.revision, result: task.result }
}

/**
 * The part of schema 5 that compares a control with the records it speaks about. A file that says it has controls must have at least
 * one (there is no writer that removes one), a control's key is never also a task operation's, the owner and generation a control
 * keeps are exactly its own assignment record's (and none is made up for a task with no record), and a controlled task keeps nothing
 * that could still be taken as work: no queued dispatch row and no pending review. A claim that nothing was started is refused when a
 * dispatch row of the task was delivered, or an open turn or an interruption names it. Rows that are not dispatches, such as a worker's
 * own report or a status notice, and tasks that were cancelled or failed without a control, are left alone.
 */
function controlsIssue(doc: Record<string, unknown>, tasks: unknown[], messages: unknown[]): string | null {
  const controlled = tasks.filter((task) => object(task) && task.control !== undefined) as Array<
    Record<string, unknown>
  >
  if (controlled.length === 0) return "a version 5 state holds no task control"
  const operations = new Set<unknown>(
    (Array.isArray(doc.task_ops) ? (doc.task_ops as unknown[]) : []).map((entry) =>
      object(entry) ? entry.key : undefined,
    ),
  )
  const named = new Set<unknown>()
  for (const turn of Array.isArray(doc.turns) ? (doc.turns as unknown[]) : [])
    if (object(turn) && Array.isArray(turn.triggers)) for (const id of turn.triggers as unknown[]) named.add(id)
  for (const record of Array.isArray(doc.interruptions) ? (doc.interruptions as unknown[]) : []) {
    if (!object(record)) continue
    if (Array.isArray(record.triggers)) for (const id of record.triggers as unknown[]) named.add(id)
    if (object(record.decision) && record.decision.item !== undefined) named.add(record.decision.item)
  }
  const dispatches = new Map<unknown, Array<Record<string, unknown>>>()
  for (const row of messages) {
    if (!object(row) || !object(row.dispatch)) continue
    const task = row.dispatch.task
    dispatches.set(task, [...(dispatches.get(task) ?? []), row])
  }
  for (const task of controlled) {
    const control = task.control as Record<string, unknown>
    const op = control.op
    if (object(op) && operations.has(op.key)) return "a keyed task decision is also a task operation key"
    const record = task.assignment === undefined ? null : readAssignment(task.assignment)
    if (record === null) {
      if (control.owner !== undefined || control.generation !== undefined)
        return "a task control names an owner that its task has no assignment record of"
    } else if (control.owner !== record.owner || control.generation !== record.generation)
      return "a task control does not match the assignment record of its task"
    if (object(task.verification) && task.verification.status === "pending")
      return "a controlled task still has a review that waits for a verdict"
    for (const row of dispatches.get(task.id) ?? []) {
      if (row.status === "queued") return "a controlled task still has a queued dispatch row"
      if (
        control.effects === "none" &&
        (row.status === "delivered" || row.status === "acknowledged" || named.has(row.id))
      )
        return "a task control says nothing was started although its work was delivered or is in a turn"
    }
  }
  return null
}

/** The longest reply a keyed control keeps on its task. */
export const CONTROL_REPLY_LIMIT = 600

/**
 * Why a stored control record is not exactly what its writer wrote, or null. Exact keys, a kind that is the task's own status, the
 * operator or the master as the actor, a known effects and notice state, an owner and a generation only together, and a keyed
 * decision of exactly a key, an intent and a reply.
 */
export function controlIssue(value: unknown, status: unknown): string | null {
  const bad = "a task control record is malformed"
  if (!object(value)) return bad
  const allowed = new Set(["kind", "at", "actor", "effects", "notice", "owner", "generation", "op"])
  for (const key of Object.keys(value)) if (!allowed.has(key)) return bad
  if (value.kind !== "cancelled" && value.kind !== "failed") return bad
  if (value.kind !== status) return "a task control does not agree with the status of its task"
  if (typeof value.at !== "number" || !Number.isFinite(value.at)) return bad
  if (value.actor !== "user" && value.actor !== "master") return bad
  if (value.effects !== "none" && value.effects !== "unconfirmed") return bad
  if (value.notice !== "pending" && value.notice !== "none") return bad
  if ((value.owner === undefined) !== (value.generation === undefined)) return bad
  if (value.owner !== undefined && (typeof value.owner !== "string" || !ID.test(value.owner))) return bad
  if (
    value.generation !== undefined &&
    (typeof value.generation !== "number" || !Number.isSafeInteger(value.generation) || value.generation < 1)
  )
    return bad
  if (value.op !== undefined) {
    const op = value.op
    if (!object(op) || Object.keys(op).sort().join(",") !== "intent,key,reply") return bad
    if (typeof op.key !== "string" || !HEX64.test(op.key)) return bad
    if (typeof op.intent !== "string" || !HEX64.test(op.intent)) return bad
    if (typeof op.reply !== "string" || op.reply.length > CONTROL_REPLY_LIMIT) return bad
  }
  return null
}

/** A task as every client sees it: the keyed decision of its control is private to the runtime and is never shown. */
export function publicTask<T extends { control?: RuntimeTask["control"] }>(task: T): T {
  if (!task.control?.op) return task
  const { op: _private, ...visible } = task.control
  return { ...task, control: visible }
}

/**
 * What a control of `task` says about its effects, and nothing more: "none" only when the work was provably never started (the
 * proofs a priority change uses, and never the master's own work), otherwise "unconfirmed". It is never "undone".
 */
export function controlEffects(task: RuntimeTask, facts: Facts): "none" | "unconfirmed" {
  const plan = updatePlan(task, facts)
  return plan.ok && task.assignee !== facts.master ? "none" : "unconfirmed"
}

/** Notes are a list of at most MAX_NOTES exact records {at, actor, text}, each text within NOTE_LIMIT. */
function notesReadable(value: unknown): boolean {
  if (!Array.isArray(value) || value.length > MAX_NOTES) return false
  for (const entry of value as unknown[]) {
    if (!object(entry) || Object.keys(entry).sort().join(",") !== "actor,at,text") return false
    if (typeof entry.at !== "number" || !Number.isFinite(entry.at)) return false
    // Only the operator ("user") and the master write notes, and the actor is the caller's identity, never anything the text says.
    if (entry.actor !== "user" && entry.actor !== "master") return false
    if (typeof entry.text !== "string" || entry.text.length > NOTE_LIMIT) return false
  }
  return true
}

/**
 * May a priority change be applied to `task`, and does it need a replacement dispatch? Pure, on the same facts the handover uses.
 * It is held, with the sentence to say, for anything that is not provably unstarted: an unresolved effect (a row an open turn or an
 * interruption names), work that was delivered or dropped, a contradictory or legacy assignment, a task touched after it was
 * assigned, and any progress, result or review evidence. A task that is waiting, owned by the master, or not owned at all has no row
 * to replace. `replace` names the ONE queued row to retire when the dispatch is still unread.
 */
export function updatePlan(
  task: RuntimeTask,
  facts: Facts,
): { ok: true; replace: string | null } | { ok: false; reason: string } {
  if (facts.tasks !== 1) return refuse(`More than one retained task carries this task's id. ${NOTHING}`)
  const record = task.assignment
  if (record === undefined) {
    if (task.assignee !== null)
      return refuse(
        `This is a legacy task: its owner was saved without an assignment record, so it cannot be changed safely. ${NOTHING}`,
      )
    // Not owned: only a task that was provably never assigned. An old requeue (an assignment in its history, a tagged row, an old
    // result or a pending review) is held.
    if (!neverAssigned(task, facts))
      return refuse(`This task was owned or touched before, so it cannot be changed safely. ${NOTHING}`)
    return { ok: true, replace: null }
  }
  if (task.assignee === null || task.assignee !== record.owner)
    return refuse(`The task has no owner, or an owner that its assignment record does not name. ${NOTHING}`)
  if (record.generation >= Number.MAX_SAFE_INTEGER)
    return refuse(`The assignment generation cannot be raised any further. ${NOTHING}`)
  if (!clean(task) || !sealIntact(task))
    return refuse(
      `The task was touched after it was assigned (a report, progress, an update or a release), or holds evidence, so it cannot be changed safely. ${NOTHING}`,
    )
  if (record.dispatch === null) {
    if (live(facts.tagged, task, record.generation).length > 0)
      return refuse(`The task has a live dispatch row that its record does not name. ${NOTHING}`)
    // Nothing was dispatched: a task that waits on a prerequisite, or one the master owns (it works without a dispatch).
    if (record.owner === facts.master || (task.status === "blocked" && facts.waiting))
      return { ok: true, replace: null }
    return refuse(
      `This task is active and no dispatch is recorded for its owner, so it cannot be shown to be unstarted. ${NOTHING}`,
    )
  }
  const found = identify(task, record, facts)
  if (!found.ok) return found
  if (facts.named.has(found.row.id))
    return refuse(`An open turn or an interruption names the dispatch to the current owner. ${NOTHING}`)
  if (found.row.status === "queued" && found.row.delivered_at === null && found.row.acked_at === null)
    return { ok: true, replace: found.row.id }
  return refuse(
    `The work was already delivered to its owner, or its dispatch was dropped, so the change waits for the claim work. ${NOTHING}`,
  )
}
