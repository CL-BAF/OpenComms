/**
 * Admission to the native message queue (OC21-A41, stage S1). Pure: nothing here reads a file, a clock or the runtime.
 *
 * One policy decides every ordinary admission, from the retained messages and the batch alone, so the same request on the same
 * state always gets the same answer and a request opens again the moment it fits. There is no stored hysteresis and no counter
 * that can go stale: every figure below is recomputed from the retained rows on each decision.
 *
 * Classes (a row has exactly one, in this order of precedence):
 *   pinned        named by an open turn or an undecided interruption, so recovery needs it
 *   queued        waiting for its recipient
 *   awaiting_ack  delivered, an acknowledgement is required and not yet given (A41-K owns what that means later)
 *   disposable    everything else (delivered, acknowledged or dropped history), the only class that is ever evicted
 * "Unresolved" is the first three. They are never dropped to make room. A legacy document that repeats an id is counted copy by
 * copy (never merged), so a repeated id can only make the answer stricter, never hide waiting work.
 *
 * Rows (hard 2000 retained, unchanged):
 *   ORDINARY_ROWS = HARD_ROWS - SETTLEMENT_ROWS          = 1900  unresolved rows ordinary input may fill
 *   AGENT_ROWS    = ORDINARY_ROWS - OPERATOR_FLOOR_ROWS  = 1800  unresolved rows agent-sent input may fill
 *   operator message (the console chat):  admitted when  unresolved + n <= 1900.  Nothing else applies, so one operator and one
 *     recipient can fill the whole lane.
 *   agent message:  admitted when  unresolved + n <= 1800, and, in the last NEWCOMER_ROWS of that lane (unresolved + n > 1736) or
 *     the last NEWCOMER_BYTES of its bytes (see below), only when every sender of the batch already holds at most 64 rows and
 *     1 MiB (after the batch), and so does every recipient other than the master. So one heavy sender, or many senders to one
 *     worker, can use up to 1736 rows (or 14 MiB), and the remainder stays for parties that are not already using the queue. The
 *     master's inbox is not limited by this rule, because every worker reports to it. The lane floor protects the operator and
 *     this rule protects a new sender. Fairness is NOT promised for any other pattern of recipients.
 *   settlement (reserved for later stages: no S1 path and no caller value can choose it):  admitted up to 2000 rows and 20 MiB.
 * Bytes (the JSON row as saved, escaped, plus one byte for its separator: n rows count n bytes of separators where the saved array
 * has n - 1 commas and two brackets, so a count is exactly one byte under the array):
 *   ORDINARY_BYTES = 16 MiB of unresolved rows, AGENT_BYTES = 15 MiB (the operator floor keeps 1 MiB), HARD_BYTES = 20 MiB for every
 *   retained row. Only disposable rows are evicted to stay under the hard limits.
 * Per message: at most 20,000 characters, 48,000 UTF-8 bytes of content and 96,000 bytes as a row, each checked on the text as sent
 * and again on the text as it would be saved (after redaction). Longer input is refused with a typed error, never cut.
 *
 * The whole document limit (64 MiB), the terminal reserve and the verified commit stay authoritative in the runtime's writer.
 */
import type { AgentMessage } from "./model.js"

export const HARD_ROWS = 2000
export const SETTLEMENT_ROWS = 100
export const ORDINARY_ROWS = HARD_ROWS - SETTLEMENT_ROWS
export const OPERATOR_FLOOR_ROWS = 100
export const AGENT_ROWS = ORDINARY_ROWS - OPERATOR_FLOOR_ROWS
export const NEWCOMER_ROWS = 64

const MiB = 1024 * 1024
export const ORDINARY_BYTES = 16 * MiB
export const OPERATOR_FLOOR_BYTES = 1 * MiB
export const AGENT_BYTES = ORDINARY_BYTES - OPERATOR_FLOOR_BYTES
export const NEWCOMER_BYTES = 1 * MiB
export const HARD_BYTES = 20 * MiB

export const CONTENT_CHARS = 20_000
export const CONTENT_BYTES = 48_000
export const ROW_BYTES = 96_000

/** Who is asking. Chosen by the runtime's own call site, never from a priority, a text or a caller's value. */
export type Lane = "operator" | "agent" | "settlement"

export type MessageClass = "pinned" | "queued" | "awaiting_ack" | "disposable"

export interface Pressure {
  /** Retained rows. */
  retained: number
  pinned: number
  queued: number
  awaiting_ack: number
  disposable: number
  /** pinned + queued + awaiting_ack. */
  unresolved: number
  /** Rows an ordinary operator message may still take (never below 0). */
  available: number
  retained_bytes: number
  unresolved_bytes: number
  /** Age in milliseconds of the oldest unresolved row at `now`, or null. */
  oldest_unresolved_ms: number | null
  /** Rows whose id repeats an earlier row's. Each copy is still counted. */
  duplicate_ids: number
}

/** Exactly the bytes of one saved row: escaped JSON and one separator. No cache: it is a function of the row as it is now. */
export const exactRowBytes = (message: unknown): number => Buffer.byteLength(JSON.stringify(message), "utf8") + 1

/**
 * A memo of exactRowBytes. It is valid only while EVERY own field of the row is what it was when measured: the snapshot holds each
 * key and value, a missing field is not an empty one, an extra field changes the key list, and a value that is not a primitive is
 * never memoized. Anything that does not match is measured again. The exact check at the commit never uses it.
 */
const memo = new WeakMap<object, { keys: string[]; values: unknown[]; bytes: number }>()

export function rowBytes(message: AgentMessage): number {
  const keys = Object.keys(message)
  const values = keys.map((k) => (message as unknown as Record<string, unknown>)[k])
  const seen = memo.get(message)
  if (
    seen &&
    seen.keys.length === keys.length &&
    keys.every((k, i) => seen.keys[i] === k && Object.is(seen.values[i], values[i]))
  )
    return seen.bytes
  const bytes = exactRowBytes(message)
  if (values.every((v) => v === null || ["string", "number", "boolean", "undefined"].includes(typeof v)))
    memo.set(message, { keys, values, bytes })
  else memo.delete(message)
  return bytes
}

export function classify(message: AgentMessage, pinned: ReadonlySet<string>): MessageClass {
  if (pinned.has(message.id)) return "pinned"
  if (message.status === "queued") return "queued"
  if (message.status === "delivered" && message.requires_ack) return "awaiting_ack"
  return "disposable"
}

export const isUnresolved = (c: MessageClass) => c !== "disposable"

export interface Held {
  rows: number
  bytes: number
}

export interface Tally extends Pressure {
  bySender: Map<string, Held>
  byRecipient: Map<string, Held>
}

const add = (map: Map<string, Held>, id: string, bytes: number) => {
  const held = map.get(id)
  if (held) {
    held.rows++
    held.bytes += bytes
  } else map.set(id, { rows: 1, bytes })
}

/** One pass over the retained rows. Every row is counted in its own class, including a row that repeats an id. */
export function tally(
  list: readonly AgentMessage[],
  pinned: ReadonlySet<string>,
  now?: number,
  measure: (m: AgentMessage) => number = rowBytes,
): Tally {
  const out: Tally = {
    retained: 0,
    pinned: 0,
    queued: 0,
    awaiting_ack: 0,
    disposable: 0,
    unresolved: 0,
    available: 0,
    retained_bytes: 0,
    unresolved_bytes: 0,
    oldest_unresolved_ms: null,
    duplicate_ids: 0,
    bySender: new Map(),
    byRecipient: new Map(),
  }
  const seen = new Set<string>()
  let oldest: number | null = null
  for (const m of list) {
    if (seen.has(m.id)) out.duplicate_ids++
    else seen.add(m.id)
    const cls = classify(m, pinned)
    const bytes = measure(m)
    out.retained++
    out.retained_bytes += bytes
    out[cls]++
    if (isUnresolved(cls)) {
      out.unresolved++
      out.unresolved_bytes += bytes
      add(out.bySender, m.from, bytes)
      add(out.byRecipient, m.to, bytes)
      if (oldest === null || m.created_at < oldest) oldest = m.created_at
    }
  }
  out.available = Math.max(0, ORDINARY_ROWS - out.unresolved)
  out.oldest_unresolved_ms = oldest === null || now === undefined ? null : Math.max(0, now - oldest)
  return out
}

export type Refusal = { ok: true } | { ok: false; code: "rows" | "bytes" | "fairness"; message: string }

export const laneRows = (lane: Lane) =>
  lane === "settlement" ? HARD_ROWS : lane === "operator" ? ORDINARY_ROWS : AGENT_ROWS
export const laneBytes = (lane: Lane) =>
  lane === "settlement" ? HARD_BYTES : lane === "operator" ? ORDINARY_BYTES : AGENT_BYTES

/** The master's id. Every worker reports to it, so it is never limited as a recipient in the last places of the agent lane. */
const MASTER = "master"

/**
 * Whether a batch may join the unresolved rows. `rows` are only the messages that would be queued: a recorded drop needs no queue
 * room (it is disposable history). Pure and deterministic.
 */
export function decide(
  state: Pick<Tally, "unresolved" | "unresolved_bytes" | "bySender" | "byRecipient">,
  rows: ReadonlyArray<{ from: string; to: string; bytes: number }>,
  lane: Lane,
): Refusal {
  if (rows.length === 0) return { ok: true }
  const n = rows.length
  const bytes = rows.reduce((sum, r) => sum + r.bytes, 0)
  const cap = laneRows(lane)
  if (state.unresolved + n > cap)
    return {
      ok: false,
      code: "rows",
      message: `The message queue is full: ${state.unresolved} of ${cap} places are in use and this needs ${n}. Nothing was sent. Try again after the waiting messages are handled.`,
    }
  const byteCap = laneBytes(lane)
  if (state.unresolved_bytes + bytes > byteCap)
    return {
      ok: false,
      code: "bytes",
      message: `The waiting messages already hold ${state.unresolved_bytes} of ${byteCap} bytes and this adds ${bytes}. Nothing was sent. Shorten the text or try again after the waiting messages are handled.`,
    }
  const crowded =
    state.unresolved + n > cap - NEWCOMER_ROWS || state.unresolved_bytes + bytes > byteCap - NEWCOMER_BYTES
  if (lane === "agent" && crowded) {
    const sender = new Map<string, Held>()
    const recipient = new Map<string, Held>()
    for (const r of rows) {
      const s = sender.get(r.from) ?? { rows: 0, bytes: 0 }
      sender.set(r.from, { rows: s.rows + 1, bytes: s.bytes + r.bytes })
      const t = recipient.get(r.to) ?? { rows: 0, bytes: 0 }
      recipient.set(r.to, { rows: t.rows + 1, bytes: t.bytes + r.bytes })
    }
    const over = (held: Held | undefined, adds: Held) =>
      (held?.rows ?? 0) + adds.rows > NEWCOMER_ROWS || (held?.bytes ?? 0) + adds.bytes > NEWCOMER_BYTES
    for (const [id, adds] of sender)
      if (over(state.bySender.get(id), adds))
        return {
          ok: false,
          code: "fairness",
          message: `The queue is nearly full and this sender already has ${state.bySender.get(id)?.rows ?? 0} messages waiting, so the last places are kept for others. Nothing was sent.`,
        }
    for (const [id, adds] of recipient)
      if (id !== MASTER && over(state.byRecipient.get(id), adds))
        return {
          ok: false,
          code: "fairness",
          message: `The queue is nearly full and this recipient already has ${state.byRecipient.get(id)?.rows ?? 0} messages waiting, so the last places are kept for others. Nothing was sent.`,
        }
  }
  return { ok: true }
}

/** What one admitted message turned into. A recorded drop is a result, not an error: it keeps its id and its reason. */
export interface Admitted {
  id: string
  status: "queued" | "dropped"
  reason?: string
  /** The row as committed. Internal: it is never put on the wire by this module. */
  message: AgentMessage
}

/**
 * The exact check on a document as it would be written, after redaction, no memo. The same rules that decided the admission are
 * decided again here, over the rows exactly as they would be saved: the older rows (each copy of a repeated id counted) and the
 * complete new batch. Every proposed id must be present exactly once with the status it was proposed with (a recorded drop
 * included), so an absent or changed row is a refusal and never a pass. It returns the first violated limit as a sentence, or
 * null. An older state that is already over a limit is not refused for that alone: only what this request adds is judged.
 */
export function persistedIssue(
  rows: readonly AgentMessage[],
  pinned: ReadonlySet<string>,
  proposed: readonly AgentMessage[],
  lane: Lane,
): string | null {
  const wanted = new Map(proposed.map((m) => [m.id, m]))
  if (wanted.size !== proposed.length) return "This request repeats a message id. Nothing was sent."
  const copies = new Map<string, AgentMessage[]>()
  const older: AgentMessage[] = []
  for (const m of rows) {
    if (wanted.has(m.id)) copies.set(m.id, [...(copies.get(m.id) ?? []), m])
    else older.push(m)
  }
  const added: AgentMessage[] = []
  for (const [id, want] of wanted) {
    const own = copies.get(id) ?? []
    if (own.length !== 1)
      return "The saved messages would not hold every message of this request exactly once. Nothing was sent."
    const m = own[0]!
    if (m.status !== want.status)
      return "A message of this request would be saved with another status. Nothing was sent."
    const issue = contentIssue(m.content, m)
    if (issue) return issue
    added.push(m)
  }
  const refusal = decide(
    tally(older, pinned, undefined, exactRowBytes),
    added.filter((m) => m.status === "queued").map((m) => ({ from: m.from, to: m.to, bytes: exactRowBytes(m) })),
    lane,
  )
  if (!refusal.ok) return refusal.message
  // Only disposable rows can be evicted to fit the hard row and byte limits, so only they make a document over a limit a refusal.
  // A receipt is never the 2,001st retained row: when eviction could not make room, the document still holds disposable rows
  // over the limit (or, for a new recorded drop, it no longer holds the drop at all, which is refused above).
  let total = 0
  let disposable = 0
  let disposableRows = 0
  for (const m of [...older, ...added]) {
    const bytes = exactRowBytes(m)
    total += bytes
    if (!isUnresolved(classify(m, pinned))) {
      disposable += bytes
      disposableRows++
    }
  }
  if (rows.length > HARD_ROWS && disposableRows > 0)
    return `The saved messages would be ${rows.length} rows, over ${HARD_ROWS}. Nothing was sent.`
  if (total > HARD_BYTES && disposable > 0)
    return `The saved messages would be ${total} bytes, over ${HARD_BYTES}. Nothing was sent.`
  return null
}

/** The first violated per-message limit of a text and its row, or null. Characters are UTF-16 units, the unit the old cut used. */
export function contentIssue(content: string, row: unknown | null): string | null {
  if (content.length > CONTENT_CHARS)
    return `The message is ${content.length} characters, over the ${CONTENT_CHARS} character limit. Nothing was sent. Shorten it.`
  const utf8 = Buffer.byteLength(content, "utf8")
  if (utf8 > CONTENT_BYTES)
    return `The message is ${utf8} bytes, over the ${CONTENT_BYTES} byte limit. Nothing was sent. Shorten it.`
  if (row !== null) {
    const bytes = exactRowBytes(row)
    if (bytes > ROW_BYTES)
      return `The message needs ${bytes} bytes as saved, over the ${ROW_BYTES} byte limit. Nothing was sent. Shorten it or remove control characters.`
  }
  return null
}

/**
 * The rows to keep in a document: every unresolved row always, and the newest disposable rows that fit the remaining rows and bytes.
 * Eviction takes the oldest disposable rows in list order. When nothing is evicted the list is returned as it is. When rows are
 * evicted the rest keep their order and are ordered by creation time with a stable sort, so equal timestamps keep their relative
 * order across classes and only a genuinely older row moves.
 */
export function retain(list: AgentMessage[], pinned: ReadonlySet<string>): AgentMessage[] {
  let bytes = 0
  for (const m of list) bytes += rowBytes(m)
  let total = list.length
  if (total <= HARD_ROWS && bytes <= HARD_BYTES) return list
  const drop = new Set<number>()
  for (let i = 0; i < list.length && (total > HARD_ROWS || bytes > HARD_BYTES); i++) {
    const m = list[i]!
    if (classify(m, pinned) !== "disposable") continue
    drop.add(i)
    total--
    bytes -= rowBytes(m)
  }
  return list.filter((_, i) => !drop.has(i)).sort((a, b) => a.created_at - b.created_at)
}
