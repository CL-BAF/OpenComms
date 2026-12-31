/**
 * The attempt ledger: a durable account of every billable provider attempt, kept apart from the running totals.
 *
 * This module is pure. It reads and writes nothing and has no clock of its own. Every function takes the ledger as a value and returns
 * a new one, so a caller can build the next document, write it, and adopt it in memory only when the write is known to have happened.
 *
 * What it keeps, per attempt: an identity of its own (never the provider's request id, the outcome, the task or the turn, which it
 * only refers to), the authorised binding as non-secret facts, the exposure that was reserved before anything could leave, and exactly
 * one outcome. An exposure is a planning ESTIMATE made before the request. No provider promises an upper bound, so nothing here calls
 * it one and nothing subtracts from it as if it were.
 *
 * Outcomes, which are never merged into one number:
 *   settled   the provider completed the attempt.
 *   rejected  an explicit client refusal with nothing delivered. Counted as no use, only as a labelled assumption.
 *   no_call   this process positively proved that nothing was dispatched. It needs an affirmative proof from a fixed list.
 *   unknown   the request may have left and no complete answer came back (or a restart found it reserved). It keeps whatever was
 *             observed, and its whole reserved estimate stays held until something exact resolves it.
 *   reserved  not ended yet. A record still reserved after a restart is classified unknown, never forgiven.
 * What was counted carries its basis, kept distinct: measured (the provider reported complete usage, which an unknown outcome can
 * also have), partial (some reported fields, the rest estimated), estimated (nothing reported) and none (nothing counted).
 *
 * Bounds: unresolved records (reserved and unknown) are never evicted. Terminal records are kept at most MAX_TERMINAL_PER_AGENT per
 * agent and MAX_TERMINAL_TOTAL in all. Older ones are folded exactly once into per agent aggregates, so no total is ever lost or
 * counted twice, and the number of attempts issued per agent always equals the records kept plus the records folded. A reservation
 * that would exceed an unresolved bound is refused before the excess.
 */

export const LEDGER_VERSION = 1
/** The version a ledger has once an operator decision is stored in it. It adds a resolved state, receipts and two roll up aggregates. */
export const LEDGER_VERSION_RESOLVED = 2
/** The receipts kept. Older ones are evicted and counted, and an evicted receipt can authorise nothing. */
export const MAX_RECEIPTS = 128
export const MAX_TERMINAL_PER_AGENT = 64
export const MAX_TERMINAL_TOTAL = 1024
export const MAX_UNRESOLVED_PER_AGENT = 32
export const MAX_UNRESOLVED_TOTAL = 256
/** The output exposure reserved when a request names no output cap. A labelled estimate and never a bound. */
export const DEFAULT_EXPOSURE_OUTPUT = 4096

export type AttemptState = "reserved" | "settled" | "rejected" | "unknown" | "no_call" | "resolved"
export type TerminalState = "settled" | "rejected" | "no_call" | "resolved"
export type UnknownCause = "stream" | "error" | "restart" | "write"
/** How what was counted is known. measured: complete provider usage. partial: some provider fields. estimated: none. none: nothing. */
export type Basis = "measured" | "partial" | "estimated" | "none"
/** What this process may offer as an affirmative proof that nothing was dispatched. A bare absence of evidence is not one. */
export const NO_CALL_PROOFS = ["denied", "cancelled", "prepare_failed", "never_started"] as const
export type NoCallProof = (typeof NO_CALL_PROOFS)[number]

export interface Price {
  input_per_mtok: number
  output_per_mtok: number
}

/** Tokens and cost. A cost of null is an unknown cost (an incomplete price) and is never zero. */
export interface Quantity {
  input_tokens: number
  output_tokens: number
  cost: number | null
}

export interface AttemptRecord {
  id: string
  agent_id: string
  /** The turn this attempt belongs to, or null for a direct summary with no open turn. An id grants nothing. */
  turn_id: string | null
  /** Per agent, strictly increasing, never reused after a roll up. */
  seq: number
  purpose: "step" | "summary"
  /** 0 for the first attempt of a step, n for the n-th retry. */
  retry: number
  at: number
  state: AttemptState
  /** 1 when reserved, 2 once it has ended. */
  revision: number
  provider: string
  model: string
  /** A digest of the destination, never the destination itself. */
  destination: string
  /** A frozen copy of the price the attempt was admitted under. */
  price: Price | null
  /** The planning estimate reserved before the request could leave. */
  exposure: Quantity
  /** What was added to the agent's usage when the attempt ended. */
  counted: Quantity | null
  basis: Basis
  unknown_cause: UnknownCause | null
  proof: NoCallProof | null
  ended_at: number | null
  /** Present (null or an object) only in a version 2 ledger. What an operator decided about this attempt, once it was unknown. */
  resolution?: Resolution | null
}

/** The decision that resolved an unknown attempt. The evidence the attempt already had (counted, basis, cause) is kept beside it. */
export interface Resolution {
  decision: "no_charge" | "charged"
  receipt: string
  /** The final total the operator stated for this attempt, or null for an attestation with no figures. Never a measured bill. */
  stated: Quantity | null
  /** What this decision added to the agent's usage: only the positive difference above what was already counted, once. */
  delta: Quantity
  /** Whether the operator explicitly accepted the token exposure that nothing observed. */
  tokens_accepted: boolean
  at: number
}

export interface Receipt {
  id: string
  /** A digest of the key the operator surface chose. The key itself, and any free text, is never kept. */
  key: string
  decision: "keep_unknown" | "no_charge" | "charged"
  agent_id: string
  attempt_id: string
  /** The attempt's revision and the ledger's revision the decision was made against. */
  attempt_revision: number
  ledger_revision: number
  /** A digest of the owner, server, selection and project scope the decision was verified under. */
  scope: string
  stated: Quantity | null
  /** The part of the statement that was added to the usage. Null when nothing was added (a keep, an attestation, an unknown cost). */
  delta: Quantity | null
  tokens_accepted: boolean
  /** lower_than_counted when the statement was below what was already counted: the higher count stays. */
  discrepancy: "none" | "lower_than_counted"
  at: number
}

/**
 * An exact aggregate. `cost` is only the sum of the costs that were known and finite, `unpriced` counts the attempts whose cost was
 * not (so it can never exceed `count`), and `saturated` says that a token sum reached the largest safe integer and is "at least".
 */
export interface Aggregate {
  count: number
  input_tokens: number
  output_tokens: number
  cost: number
  unpriced: number
  saturated: boolean
}

export interface Rolled {
  measured: Aggregate
  partial: Aggregate
  estimated: Aggregate
  rejected: number
  no_call: number
  /** Version 2 only. The counted evidence of resolved attempts that were folded away, and what their decisions added. */
  resolved?: Aggregate
  applied?: Aggregate
}

export interface Ledger {
  version: typeof LEDGER_VERSION | typeof LEDGER_VERSION_RESOLVED
  /** Rises with every committed change, so a stale writer or reader is recognised. */
  revision: number
  /** When the first attempt was reserved (0 before any). Usage from before it is not in the ledger and is never reported as if it were. */
  since: number
  records: AttemptRecord[]
  /** Terminal records that were folded away, per agent. */
  rolled: Record<string, Rolled>
  /** The number of attempts ever issued per agent, which is also the last sequence number issued. */
  seqs: Record<string, number>
  /** Version 2 only. The newest receipts, and how many older ones were evicted (an audit count that never goes down). */
  receipts?: Receipt[]
  receipts_evicted?: number
}

export class LedgerError extends Error {
  constructor(
    readonly code: "invalid" | "limit" | "conflict" | "missing" | "proof",
    message: string,
  ) {
    super(message)
    this.name = "LedgerError"
  }
}

const SAFE = Number.MAX_SAFE_INTEGER
const emptyAggregate = (): Aggregate => ({
  count: 0,
  input_tokens: 0,
  output_tokens: 0,
  cost: 0,
  unpriced: 0,
  saturated: false,
})
const emptyRolled = (): Rolled => ({
  measured: emptyAggregate(),
  partial: emptyAggregate(),
  estimated: emptyAggregate(),
  rejected: 0,
  no_call: 0,
})

export function emptyLedger(): Ledger {
  return { version: LEDGER_VERSION, revision: 0, since: 0, records: [], rolled: {}, seqs: {} }
}

const isTerminal = (state: AttemptState): state is TerminalState =>
  state === "settled" || state === "rejected" || state === "no_call" || state === "resolved"
export const isUnresolved = (state: AttemptState): boolean => state === "reserved" || state === "unknown"

/** A token sum that stops at the largest safe integer and says so, instead of claiming an exact figure it cannot hold. */
function addTokens(a: number, b: number): { value: number; saturated: boolean } {
  const sum = a + b
  return sum <= SAFE ? { value: sum, saturated: false } : { value: SAFE, saturated: true }
}

/** A cost sum that keeps the finite subtotal. A cost that would overflow is counted as unpriced instead of being added. */
function addCost(known: number, unpriced: number, cost: number | null): { known: number; unpriced: number } {
  if (cost === null || !Number.isFinite(cost)) return { known, unpriced: unpriced + 1 }
  const next = known + cost
  return Number.isFinite(next) ? { known: next, unpriced } : { known, unpriced: unpriced + 1 }
}

function fold(into: Aggregate, q: Quantity): Aggregate {
  const input = addTokens(into.input_tokens, q.input_tokens)
  const output = addTokens(into.output_tokens, q.output_tokens)
  const cost = addCost(into.cost, into.unpriced, q.cost)
  return {
    count: Math.min(SAFE, into.count + 1),
    input_tokens: input.value,
    output_tokens: output.value,
    cost: cost.known,
    unpriced: cost.unpriced,
    saturated: into.saturated || input.saturated || output.saturated,
  }
}

function sumAggregate(a: Aggregate, b: Aggregate): Aggregate {
  const input = addTokens(a.input_tokens, b.input_tokens)
  const output = addTokens(a.output_tokens, b.output_tokens)
  const next = a.cost + b.cost
  const finite = Number.isFinite(next)
  return {
    count: Math.min(SAFE, a.count + b.count),
    input_tokens: input.value,
    output_tokens: output.value,
    // A subtotal that would overflow keeps the finite one and the whole of the other side is counted as unpriced.
    cost: finite ? next : a.cost,
    // When b is not added, every attempt of b (its unpriced ones included) is unpriced: its own count, never both.
    unpriced: Math.min(SAFE, finite ? a.unpriced + b.unpriced : a.unpriced + b.count),
    saturated: a.saturated || b.saturated || input.saturated || output.saturated,
  }
}

// ---------------------------------------------------------------------------------------------------------------------------
// Transitions

export interface ReserveSpec {
  /** Generated by the caller (random, opaque), so this module stays deterministic. */
  id: string
  agent_id: string
  turn_id: string | null
  purpose: "step" | "summary"
  retry: number
  provider: string
  model: string
  destination: string
  price: Price | null
  exposure: Quantity
}

const withRecords = (ledger: Ledger, records: AttemptRecord[], extra: Partial<Ledger> = {}): Ledger => {
  if (ledger.revision >= SAFE) throw new LedgerError("limit", "The ledger revision cannot rise any further.")
  return { ...ledger, ...extra, revision: ledger.revision + 1, records }
}

/**
 * Reserve an attempt. Refused (before anything is written) when the unresolved bounds would be exceeded, when the id is already
 * used, or when the spec is malformed. The new record is `reserved` and carries its exposure estimate.
 */
/** The revisions that what is outstanding may still need: an ending and a decision for a reserved attempt, a decision for an unknown one. */
function revisionNeed(ledger: Ledger): number {
  let need = 0
  for (const r of ledger.records) need += r.state === "reserved" ? 2 : r.state === "unknown" ? 1 : 0
  return need
}

export function reserve(ledger: Ledger, spec: ReserveSpec, now: number): { ledger: Ledger; record: AttemptRecord } {
  checkId(spec.id)
  checkAgent(spec.agent_id)
  if (spec.turn_id !== null) checkText(spec.turn_id, "turn_id")
  checkText(spec.provider, "provider")
  checkText(spec.model, "model")
  checkText(spec.destination, "destination")
  if (spec.purpose !== "step" && spec.purpose !== "summary")
    throw new LedgerError("invalid", "The purpose is not valid.")
  checkCount(spec.retry, "retry")
  checkCount(now, "time")
  checkQuantity(spec.exposure, "exposure")
  if (spec.price !== null) checkPrice(spec.price)
  checkPricing(spec.price, spec.exposure, "exposure")
  if (ledger.records.some((r) => r.id === spec.id))
    throw new LedgerError("conflict", "That attempt id is already used.")
  const unresolved = ledger.records.filter((r) => isUnresolved(r.state))
  // Room to FINISH what is held: the reservation itself, one transition for every unresolved attempt including this one, and one
  // restart classification. Admitting the last possible increment would leave a hold that nothing could ever end.
  // The room is for the endings AND the final decisions of everything outstanding, this attempt included: a reserved attempt needs
  // one increment to end (a restart ends every reserved attempt in ONE increment, so it never needs more) and one for its decision,
  // and an unknown one needs its decision. One new attempt needs three increments: reserve, end or restart, decision.
  if (ledger.revision + 1 + revisionNeed(ledger) + 2 > SAFE)
    throw new LedgerError("limit", "The ledger has no room left to finish another attempt, so nothing new is reserved.")
  if (Object.values(ledger.seqs).reduce((a, b) => a + b, 0) >= SAFE)
    throw new LedgerError("limit", "Too many attempts were issued in this project for any more to be counted.")
  if (unresolved.filter((r) => r.agent_id === spec.agent_id).length >= MAX_UNRESOLVED_PER_AGENT)
    throw new LedgerError("limit", "This agent already has too many unresolved attempts, so nothing new is reserved.")
  if (unresolved.length >= MAX_UNRESOLVED_TOTAL)
    throw new LedgerError("limit", "Too many attempts are unresolved in this project, so nothing new is reserved.")
  // A reservation time is a logical timestamp of at least 1, so the first one is never confused with "no start" (0). Whether a grant is
  // still valid is judged against the true current clock by the caller and never by anything stored here.
  const logical = Math.max(1, now)
  const last = ownCount(ledger.seqs, spec.agent_id)
  if (last >= SAFE) throw new LedgerError("limit", "The sequence of this agent cannot rise any further.")
  const seq = last + 1
  const record: AttemptRecord = {
    id: spec.id,
    agent_id: spec.agent_id,
    turn_id: spec.turn_id,
    seq,
    purpose: spec.purpose,
    retry: spec.retry,
    at: logical,
    state: "reserved",
    revision: 1,
    provider: spec.provider,
    model: spec.model,
    destination: spec.destination,
    // A frozen copy: a later change to the caller's price object can never alter what this attempt was admitted under.
    price:
      spec.price === null
        ? null
        : { input_per_mtok: spec.price.input_per_mtok, output_per_mtok: spec.price.output_per_mtok },
    exposure: {
      input_tokens: spec.exposure.input_tokens,
      output_tokens: spec.exposure.output_tokens,
      cost: spec.exposure.cost,
    },
    counted: null,
    basis: "none",
    unknown_cause: null,
    proof: null,
    ended_at: null,
  }
  return {
    ledger: withRecords(ledger, [...ledger.records, record], {
      // The earliest reservation time seen, so a clock that moved backwards can never make a written ledger unreadable.
      since: ledger.since === 0 ? logical : Math.min(ledger.since, logical),
      seqs: { ...ledger.seqs, [spec.agent_id]: seq },
    }),
    record,
  }
}

export interface Outcome {
  kind: "settled" | "rejected" | "unknown"
  /** What the agent's usage was credited with. Null only for an unknown outcome that observed nothing. */
  counted: Quantity | null
  /** How what was counted is known. Defaults to measured for a settled outcome and estimated for an unknown one that counted something. */
  basis?: Basis
  cause?: UnknownCause
}

const sameQuantity = (a: Quantity | null, b: Quantity | null): boolean =>
  a === b ||
  (a !== null &&
    b !== null &&
    a.input_tokens === b.input_tokens &&
    a.output_tokens === b.output_tokens &&
    a.cost === b.cost)

/** The basis an outcome carries, checked against what it counted. */
function basisOf(outcome: Outcome): Basis {
  if (outcome.kind === "rejected") {
    // A rejection is an assumption of no use. It is neither measured nor estimated, and it never carries a positive cost.
    if (outcome.basis !== undefined && outcome.basis !== "none")
      throw new LedgerError("invalid", "A rejection is an assumption and has no basis.")
    if (outcome.counted && outcome.counted.cost !== null && outcome.counted.cost > 0)
      throw new LedgerError("invalid", "A rejection is assumed to have cost nothing.")
    return "none"
  }
  if (outcome.counted === null) {
    if (outcome.basis !== undefined && outcome.basis !== "none")
      throw new LedgerError("invalid", "Nothing was counted, so there is no basis.")
    return "none"
  }
  const basis = outcome.basis ?? (outcome.kind === "settled" ? "measured" : "estimated")
  if (basis !== "measured" && basis !== "partial" && basis !== "estimated")
    throw new LedgerError("invalid", "What was counted needs a basis that says how it is known.")
  return basis
}

/**
 * End a reserved attempt. Idempotent: the same outcome again is a replay and changes nothing. A different outcome, or the same one
 * with different evidence (another basis or other counted figures), for an attempt that already ended is refused, so a late or
 * duplicate report can never double count, overwrite or blur what was recorded.
 */
export function settle(
  ledger: Ledger,
  id: string,
  outcome: Outcome,
  now: number,
): { ledger: Ledger; record: AttemptRecord; replayed: boolean } {
  const at = ledger.records.findIndex((r) => r.id === id)
  if (at < 0) throw new LedgerError("missing", "No such attempt.")
  const current = ledger.records[at]!
  if (outcome.kind !== "settled" && outcome.kind !== "rejected" && outcome.kind !== "unknown")
    throw new LedgerError("invalid", "The outcome is not valid.")
  checkCount(now, "time")
  if (outcome.counted !== null) checkQuantity(outcome.counted, "counted")
  const basis = basisOf(outcome)
  // Only the live process ends an attempt unknown for these causes. "restart" is written only by the restart classification.
  if (outcome.kind === "unknown" && outcome.cause !== undefined && !LIVE_CAUSES.includes(outcome.cause))
    throw new LedgerError("invalid", "The cause of an unknown outcome is not valid.")
  if (outcome.kind !== "unknown" && outcome.cause !== undefined)
    throw new LedgerError("invalid", "Only an unknown outcome has a cause.")
  const cause = outcome.kind === "unknown" ? (outcome.cause ?? "stream") : null
  if (current.state !== "reserved") {
    const same =
      current.state === outcome.kind &&
      sameQuantity(current.counted, outcome.counted) &&
      current.basis === basis &&
      current.unknown_cause === cause
    if (same) return { ledger, record: current, replayed: true }
    throw new LedgerError("conflict", "That attempt already ended with a different outcome.")
  }
  if (outcome.kind !== "unknown" && outcome.counted === null)
    throw new LedgerError("invalid", "A settled or rejected attempt must say what it counted.")
  if (
    outcome.kind === "rejected" &&
    outcome.counted &&
    (outcome.counted.input_tokens !== 0 || outcome.counted.output_tokens !== 0)
  )
    throw new LedgerError("invalid", "A rejection is assumed to have used nothing, so it cannot count use.")
  if (outcome.counted) checkPricing(current.price, outcome.counted, "counted")
  const record: AttemptRecord = {
    ...current,
    state: outcome.kind,
    revision: 2,
    counted: outcome.counted ? { ...outcome.counted } : null,
    basis,
    unknown_cause: cause,
    ended_at: Math.max(now, current.at),
  }
  const records = ledger.records.map((r, i) => (i === at ? record : r))
  return { ledger: compact(withRecords(ledger, records)), record, replayed: false }
}

/**
 * Record that nothing was dispatched. It needs one of the fixed affirmative proofs. Only a reserved attempt can become no_call, and
 * only the live process that saw it can say so: after a restart the same record is unknown.
 */
export function noCall(
  ledger: Ledger,
  id: string,
  proof: NoCallProof,
  now: number,
): { ledger: Ledger; record: AttemptRecord; replayed: boolean } {
  if (!(NO_CALL_PROOFS as readonly string[]).includes(proof))
    throw new LedgerError("proof", "Nothing may be recorded as not sent without an affirmative proof.")
  checkCount(now, "time")
  const at = ledger.records.findIndex((r) => r.id === id)
  if (at < 0) throw new LedgerError("missing", "No such attempt.")
  const current = ledger.records[at]!
  if (current.state !== "reserved") {
    if (current.state === "no_call" && current.proof === proof) return { ledger, record: current, replayed: true }
    throw new LedgerError("conflict", "That attempt already ended with a different outcome.")
  }
  const record: AttemptRecord = {
    ...current,
    state: "no_call",
    revision: 2,
    proof,
    ended_at: Math.max(now, current.at),
  }
  const records = ledger.records.map((r, i) => (i === at ? record : r))
  return { ledger: compact(withRecords(ledger, records)), record, replayed: false }
}

/** After a restart nothing can prove that a reserved request did not leave: every one is unknown, held and shown. */
export function classifyRestart(ledger: Ledger, now: number): { ledger: Ledger; changed: number } {
  checkCount(now, "time")
  let changed = 0
  const records = ledger.records.map((r) => {
    if (r.state !== "reserved") return r
    changed++
    return {
      ...r,
      state: "unknown" as const,
      revision: 2,
      unknown_cause: "restart" as const,
      ended_at: Math.max(now, r.at),
    }
  })
  return changed ? { ledger: withRecords(ledger, records), changed } : { ledger, changed }
}

// ---------------------------------------------------------------------------------------------------------------------------
// An operator decision about an unknown attempt

/** The same ledger at version 2: records carry a null resolution, roll ups carry the two resolved aggregates, receipts start empty. */
export function upgradeLedger(ledger: Ledger): Ledger {
  if (ledger.version >= LEDGER_VERSION_RESOLVED) return ledger
  // Sparse: a record has a resolution and a roll up has its resolved aggregates only once a decision gives it one, so a large
  // legitimate history grows by a few bytes, and no record or agent is touched.
  return { ...ledger, version: LEDGER_VERSION_RESOLVED, receipts: [], receipts_evicted: 0 }
}

export interface ResolveInput {
  /** A digest of the key the operator surface chose for this decision (32 hex). */
  key: string
  /** A digest of the verified owner, server, selection and project scope (32 hex). */
  scope: string
  receipt_id: string
  agent_id: string
  attempt_id: string
  /** What the operator read: the attempt's revision and the ledger's revision. A decision made on a view that moved is refused. */
  attempt_revision: number
  ledger_revision: number
  decision: "keep_unknown" | "no_charge" | "charged"
  /** For charged: the FINAL total stated for the attempt. Both token totals are required. A cost is optional. */
  stated: Quantity | null
  /** An explicit acceptance of the token exposure that nothing observed. */
  tokens_accepted: boolean
}

const HEX32 = /^[0-9a-f]{32}$/
const RECEIPT_ID = /^rcp_[0-9a-f]{32}$/

/**
 * Decide one unknown attempt. Only an unknown attempt can be decided: a reserved one is still in flight, and an ended or folded one is
 * not open. The intent must be fresh (the ledger and the attempt as the operator read them), except for an exact replay of a receipt
 * still kept, which returns that receipt and changes nothing. The same key for anything else is refused. A statement is a final total:
 * only the positive part above what was already counted is applied, once, and a lower statement never subtracts. A cost stated for an
 * attempt that had no complete price is kept on the record but never applied, so an unknown cost never becomes a known number.
 * Releasing an unknown attempt (no_charge or charged) needs the token exposure to be stated or explicitly accepted.
 */
export function resolveAttempt(
  ledger: Ledger,
  input: ResolveInput,
  now: number,
): { ledger: Ledger; receipt: Receipt; replayed: boolean; delta: Quantity | null } {
  if (!HEX32.test(input.key) || !HEX32.test(input.scope) || !RECEIPT_ID.test(input.receipt_id))
    throw new LedgerError("invalid", "The decision is not valid.")
  checkId(input.attempt_id)
  checkAgent(input.agent_id)
  checkCount(input.attempt_revision, "attempt revision")
  checkCount(input.ledger_revision, "ledger revision")
  checkCount(now, "time")
  if (input.decision !== "keep_unknown" && input.decision !== "no_charge" && input.decision !== "charged")
    throw new LedgerError("invalid", "The decision is not valid.")
  if (input.stated !== null) checkQuantity(input.stated, "stated")
  if (typeof input.tokens_accepted !== "boolean")
    throw new LedgerError("invalid", "The token acceptance must be true or false.")
  const existing = ledger.receipts?.find((r) => r.key === input.key)
  if (existing) {
    const same =
      existing.attempt_id === input.attempt_id &&
      existing.agent_id === input.agent_id &&
      existing.decision === input.decision &&
      existing.scope === input.scope &&
      existing.tokens_accepted === (input.decision === "charged" ? true : input.tokens_accepted) &&
      existing.attempt_revision === input.attempt_revision &&
      existing.ledger_revision === input.ledger_revision &&
      sameQuantity(existing.stated, input.stated)
    if (same)
      return {
        ledger,
        receipt: cloneReceipt(existing),
        replayed: true,
        delta: existing.delta ? { ...existing.delta } : null,
      }
    throw new LedgerError("conflict", "That receipt key was used for another decision.")
  }
  if (input.ledger_revision !== ledger.revision)
    throw new LedgerError("conflict", "The ledger moved since it was read.")
  const at = ledger.records.findIndex((r) => r.id === input.attempt_id && r.agent_id === input.agent_id)
  if (at < 0) throw new LedgerError("missing", "No such attempt.")
  const record = ledger.records[at]!
  if (record.state === "reserved")
    throw new LedgerError("conflict", "A request that is still in flight cannot be decided.")
  if (record.state !== "unknown")
    throw new LedgerError("conflict", "Only an attempt whose outcome is unknown can be decided.")
  if (record.revision !== input.attempt_revision)
    throw new LedgerError("conflict", "The attempt moved since it was read.")
  // A final decision takes one revision and only needs that. An optional keep_unknown also leaves the room every outstanding attempt
  // still needs (this one's final decision included), so a string of optional looks can never strand the others.
  if (
    input.decision === "keep_unknown" ? ledger.revision + 1 + revisionNeed(ledger) > SAFE : ledger.revision + 1 > SAFE
  )
    throw new LedgerError("limit", "The ledger has no room left to record this decision.")
  if (input.decision === "no_charge" && !input.tokens_accepted)
    throw new LedgerError(
      "invalid",
      "An attestation of no charge says nothing about tokens, so the token exposure must be accepted.",
    )
  if (input.decision === "charged" && input.stated === null)
    throw new LedgerError("invalid", "A charge needs the final totals the operator states.")
  if (input.decision !== "charged" && input.stated !== null)
    throw new LedgerError("invalid", "Only a charge states figures.")
  const base = upgradeLedger(ledger)
  // Logical time: a wall clock that moved backward never writes a decision older than the attempt's end or the last receipt.
  const last = base.receipts?.length ? base.receipts[base.receipts.length - 1]!.at : 0
  const at_ = Math.max(now, record.ended_at ?? record.at, record.at, last)
  let delta: Quantity | null = null
  let discrepancy: Receipt["discrepancy"] = "none"
  let resolution: Resolution | null = null
  if (input.decision !== "keep_unknown") {
    const computed = computeDelta(record, input.decision === "charged" ? input.stated : null)
    delta = computed.delta
    discrepancy = computed.discrepancy
    resolution = {
      decision: input.decision,
      receipt: input.receipt_id,
      stated: input.decision === "charged" ? (input.stated ? { ...input.stated } : null) : null,
      delta: { ...delta },
      tokens_accepted: input.decision === "charged" ? true : input.tokens_accepted,
      at: at_,
    }
  }
  const receipt: Receipt = {
    id: input.receipt_id,
    key: input.key,
    decision: input.decision,
    agent_id: input.agent_id,
    attempt_id: input.attempt_id,
    attempt_revision: input.attempt_revision,
    ledger_revision: input.ledger_revision,
    scope: input.scope,
    stated: input.stated ? { ...input.stated } : null,
    delta: input.decision === "charged" && delta ? { ...delta } : null,
    tokens_accepted: input.decision === "charged" ? true : input.tokens_accepted,
    discrepancy,
    at: at_,
  }
  const receipts = [...(base.receipts ?? []), receipt]
  let evicted = base.receipts_evicted ?? 0
  while (receipts.length > MAX_RECEIPTS) {
    receipts.shift()
    evicted++
  }
  const records = base.records.map((r, i) =>
    i === at && resolution ? { ...r, state: "resolved" as const, revision: 3, resolution } : r,
  )
  const next = compact(withRecords(base, records, { receipts, receipts_evicted: evicted }))
  return {
    ledger: next,
    receipt: cloneReceipt(receipt),
    replayed: false,
    delta: input.decision === "charged" && delta ? { ...delta } : null,
  }
}

function cloneReceipt(r: Receipt): Receipt {
  return { ...r, stated: r.stated ? { ...r.stated } : null, delta: r.delta ? { ...r.delta } : null }
}

/**
 * The part of an operator's statement that is applied: the positive difference above what was counted, per token kind, and a cost only
 * where the attempt had a complete price and a known counted cost (so an unknown cost never becomes a known number). A lower statement
 * is disclosed and subtracts nothing. Shared by the transition and by the reader, so a stored delta is always re-checked as calculated.
 */
export function computeDelta(
  record: AttemptRecord,
  stated: Quantity | null,
): { delta: Quantity; discrepancy: Receipt["discrepancy"] } {
  if (stated === null) return { delta: { input_tokens: 0, output_tokens: 0, cost: 0 }, discrepancy: "none" }
  const counted = record.counted
  const haveIn = counted?.input_tokens ?? 0
  const haveOut = counted?.output_tokens ?? 0
  const dIn = Math.max(0, stated.input_tokens - haveIn)
  const dOut = Math.max(0, stated.output_tokens - haveOut)
  let discrepancy: Receipt["discrepancy"] = "none"
  if (stated.input_tokens < haveIn || stated.output_tokens < haveOut) discrepancy = "lower_than_counted"
  // A null cost on a decision means money that cannot be priced: stated tokens with no rate, or a stated amount the attempt has no
  // complete price to carry. It is never silently skipped, so a known subtotal that cannot be the whole cost is made unknown. Zero
  // new tokens with no stated amount is no money at all, and a known zero rate prices tokens at a known zero.
  const money = dIn > 0 || dOut > 0 || (stated.cost ?? 0) > 0
  let dCost: number | null = money ? null : 0
  if (record.price !== null && (counted === null || counted.cost !== null)) {
    const haveCost = counted?.cost ?? 0
    if (stated.cost !== null) {
      dCost = Math.max(0, stated.cost - haveCost)
      if (stated.cost < haveCost) discrepancy = "lower_than_counted"
    } else dCost = (dIn / 1e6) * record.price.input_per_mtok + (dOut / 1e6) * record.price.output_per_mtok
    if (!Number.isFinite(dCost)) dCost = null
  }
  return { delta: { input_tokens: dIn, output_tokens: dOut, cost: dCost }, discrepancy }
}

/**
 * Keep at most MAX_TERMINAL_PER_AGENT terminal records per agent and MAX_TERMINAL_TOTAL in all. The oldest are folded into the
 * per agent aggregates, once, and removed. Unresolved records are never touched.
 */
export function compact(ledger: Ledger): Ledger {
  const terminal = ledger.records.filter((r) => isTerminal(r.state))
  const perAgent = new Map<string, AttemptRecord[]>()
  for (const r of terminal) perAgent.set(r.agent_id, [...(perAgent.get(r.agent_id) ?? []), r])
  const drop = new Set<string>()
  for (const list of perAgent.values())
    if (list.length > MAX_TERMINAL_PER_AGENT)
      for (const r of list.slice(0, list.length - MAX_TERMINAL_PER_AGENT)) drop.add(r.id)
  const remaining = terminal.filter((r) => !drop.has(r.id))
  if (remaining.length > MAX_TERMINAL_TOTAL)
    for (const r of remaining.slice(0, remaining.length - MAX_TERMINAL_TOTAL)) drop.add(r.id)
  if (!drop.size) return ledger
  const rolled = { ...ledger.rolled }
  for (const r of ledger.records) {
    if (!drop.has(r.id)) continue
    const into = rolled[r.agent_id] ?? emptyRolled()
    if (r.state === "resolved") {
      // The counted evidence stays (an attempt with nothing counted is an unpriced zero, never a known one), and what the decision
      // added is kept apart, so folding a record away loses neither.
      const evidence = r.counted ?? { input_tokens: 0, output_tokens: 0, cost: null }
      rolled[r.agent_id] = {
        ...into,
        resolved: fold(into.resolved ?? emptyAggregate(), evidence),
        applied: fold(
          into.applied ?? emptyAggregate(),
          r.resolution?.delta ?? { input_tokens: 0, output_tokens: 0, cost: 0 },
        ),
      }
    } else if (r.state === "settled") {
      const key = r.basis === "measured" ? "measured" : r.basis === "partial" ? "partial" : "estimated"
      rolled[r.agent_id] = { ...into, [key]: fold(into[key], r.counted!) }
    } else if (r.state === "rejected") rolled[r.agent_id] = { ...into, rejected: into.rejected + 1 }
    else if (r.state === "no_call") rolled[r.agent_id] = { ...into, no_call: into.no_call + 1 }
  }
  return { ...ledger, rolled, records: ledger.records.filter((r) => !drop.has(r.id)) }
}

// ---------------------------------------------------------------------------------------------------------------------------
// Figures and exposure

/**
 * What an attempt holds while it is unresolved. The reserved exposure is a planning estimate and not a bound, so after an unknown
 * outcome it is NOT reduced by what was observed: the whole estimate stays held, on top of what was counted, until something exact
 * resolves it. A cost that has no complete price stays null (an unpriced hold) and is never zero.
 */
export function balanceOf(record: AttemptRecord): Quantity {
  if (record.state !== "reserved" && record.state !== "unknown") return { input_tokens: 0, output_tokens: 0, cost: 0 }
  return { ...record.exposure }
}

export interface Exposure {
  input_tokens: number
  output_tokens: number
  /** The sum of the costs that were known and finite. */
  cost: number
  /** How many outstanding attempts have no known cost, because they had no complete price or it would not fit. */
  unpriced: number
  count: number
  /** True when a token sum reached the largest safe integer, so the figure is "at least". */
  saturated: boolean
}

const emptyExposure = (): Exposure => ({
  input_tokens: 0,
  output_tokens: 0,
  cost: 0,
  unpriced: 0,
  count: 0,
  saturated: false,
})

function hold(into: Exposure, b: Quantity): void {
  const input = addTokens(into.input_tokens, b.input_tokens)
  const output = addTokens(into.output_tokens, b.output_tokens)
  const cost = addCost(into.cost, into.unpriced, b.cost)
  into.input_tokens = input.value
  into.output_tokens = output.value
  into.cost = cost.known
  into.unpriced = cost.unpriced
  into.count = Math.min(SAFE, into.count + 1)
  into.saturated = into.saturated || input.saturated || output.saturated
}

/**
 * The unresolved exposure of an agent's attempts, which admission adds to the usage already counted. `except` leaves out the attempt
 * that is being gated itself, so it never denies itself with its own reserve.
 */
export function exposureOf(ledger: Ledger, agentId: string, except?: string): Exposure {
  const out = emptyExposure()
  for (const r of ledger.records)
    if (r.agent_id === agentId && r.id !== except && isUnresolved(r.state)) hold(out, balanceOf(r))
  return out
}

export interface Figures {
  measured: Aggregate
  partial: Aggregate
  estimated: Aggregate
  rejected: number
  no_call: number
  /** Reserved and not ended. Never part of what was counted. */
  held: Exposure
  /**
   * Ended unknown. What was observed is already in `counted` (and in the agent's usage), the whole reserved estimate stays held in
   * `hold`, and the two are never added together into a usage figure.
   */
  unknown: {
    count: number
    counted: Aggregate
    hold: Exposure
    basis: { measured: number; partial: number; estimated: number; none: number }
  }
  /** Terminal records that were folded away. They are already inside the other figures. */
  rolled_attempts: number
  /** Version 2. Attempts an operator resolved: the counted evidence they kept, and apart from it what the decisions added to usage. */
  resolved: Aggregate
  applied: Aggregate
  /** Receipts kept, and older ones evicted since the first. */
  receipts: { kept: number; evicted: number }
}

/** Every figure, kept apart. Cost is a known sum plus an unpriced count: an unknown cost is never added as zero. */
export function figures(ledger: Ledger, agentId?: string): Figures {
  let measured = emptyAggregate()
  let partial = emptyAggregate()
  let estimated = emptyAggregate()
  let rejected = 0
  let noCallCount = 0
  let rolledAttempts = 0
  let resolved = emptyAggregate()
  let applied = emptyAggregate()
  for (const [id, rolled] of Object.entries(ledger.rolled)) {
    if (agentId !== undefined && id !== agentId) continue
    measured = sumAggregate(measured, rolled.measured)
    partial = sumAggregate(partial, rolled.partial)
    estimated = sumAggregate(estimated, rolled.estimated)
    rejected += rolled.rejected
    noCallCount += rolled.no_call
    if (rolled.resolved) resolved = sumAggregate(resolved, rolled.resolved)
    if (rolled.applied) applied = sumAggregate(applied, rolled.applied)
    rolledAttempts +=
      rolled.measured.count +
      rolled.partial.count +
      rolled.estimated.count +
      rolled.rejected +
      rolled.no_call +
      (rolled.resolved?.count ?? 0)
  }
  const held = emptyExposure()
  const unknownHold = emptyExposure()
  const basis = { measured: 0, partial: 0, estimated: 0, none: 0 }
  let unknownCount = 0
  let unknownCounted = emptyAggregate()
  for (const r of ledger.records) {
    if (agentId !== undefined && r.agent_id !== agentId) continue
    if (r.state === "settled") {
      if (r.basis === "measured") measured = fold(measured, r.counted!)
      else if (r.basis === "partial") partial = fold(partial, r.counted!)
      else estimated = fold(estimated, r.counted!)
    } else if (r.state === "rejected") rejected++
    else if (r.state === "no_call") noCallCount++
    else if (r.state === "resolved") {
      resolved = fold(resolved, r.counted ?? { input_tokens: 0, output_tokens: 0, cost: null })
      applied = fold(applied, r.resolution?.delta ?? { input_tokens: 0, output_tokens: 0, cost: 0 })
    } else if (r.state === "reserved") hold(held, balanceOf(r))
    else {
      unknownCount++
      basis[r.basis]++
      if (r.counted) unknownCounted = fold(unknownCounted, r.counted)
      hold(unknownHold, balanceOf(r))
    }
  }
  return {
    measured,
    partial,
    estimated,
    rejected,
    no_call: noCallCount,
    held,
    unknown: { count: unknownCount, counted: unknownCounted, hold: unknownHold, basis },
    rolled_attempts: rolledAttempts,
    resolved,
    applied,
    receipts: { kept: ledger.receipts?.length ?? 0, evicted: ledger.receipts_evicted ?? 0 },
  }
}

// ---------------------------------------------------------------------------------------------------------------------------
// The codec. A ledger read from disk or from another process is never trusted: anything malformed refuses the whole of it.

const ID = /^att_[0-9a-f]{32}$/
const STATES: readonly string[] = ["reserved", "settled", "rejected", "unknown", "no_call", "resolved"]
const CAUSES: readonly string[] = ["stream", "error", "restart", "write"]
const LIVE_CAUSES: readonly string[] = ["stream", "error", "write"]
const BASES: readonly string[] = ["measured", "partial", "estimated", "none"]
const MAX_TEXT = 256

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

/** A shape with a key this version does not know was written by another version: it is refused, never stripped. */
function exactKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  what: string,
  optional: readonly string[] = [],
): void {
  for (const key of Object.keys(value))
    if (!allowed.includes(key) && !optional.includes(key))
      throw new LedgerError("invalid", `The ${what} has a field this version does not know.`)
  for (const key of allowed)
    if (!(key in value)) throw new LedgerError("invalid", `The ${what} lacks a required field.`)
}
const RECORD_KEYS = [
  "id",
  "agent_id",
  "turn_id",
  "seq",
  "purpose",
  "retry",
  "at",
  "state",
  "revision",
  "provider",
  "model",
  "destination",
  "price",
  "exposure",
  "counted",
  "basis",
  "unknown_cause",
  "proof",
  "ended_at",
] as const
const LEDGER_KEYS = ["version", "revision", "since", "records", "rolled", "seqs"] as const
const LEDGER_KEYS_V2 = [...LEDGER_KEYS, "receipts", "receipts_evicted"] as const
const AGGREGATE_KEYS = ["count", "input_tokens", "output_tokens", "cost", "unpriced", "saturated"] as const
const ROLLED_KEYS = ["measured", "partial", "estimated", "rejected", "no_call"] as const
const RESOLUTION_KEYS = ["decision", "receipt", "stated", "delta", "tokens_accepted", "at"] as const
const RECEIPT_KEYS = [
  "id",
  "key",
  "decision",
  "agent_id",
  "attempt_id",
  "attempt_revision",
  "ledger_revision",
  "scope",
  "stated",
  "delta",
  "tokens_accepted",
  "discrepancy",
  "at",
] as const
const QUANTITY_KEYS = ["input_tokens", "output_tokens", "cost"] as const
const PRICE_KEYS = ["input_per_mtok", "output_per_mtok"] as const

function checkId(id: unknown): void {
  if (typeof id !== "string" || !ID.test(id)) throw new LedgerError("invalid", "An attempt id is not valid.")
}
/**
 * An agent identity is used as a dictionary key. It must be a plain identifier that names nothing inherited, so a loaded ledger can
 * never reach a prototype member, and nothing of it is repeated in a message.
 */
function checkAgent(value: unknown): void {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value) ||
    value in Object.prototype ||
    value === "__proto__"
  )
    throw new LedgerError("invalid", "An agent identity is not valid.")
}
/** A count read from a dictionary by an own key only. */
function ownCount(table: Record<string, number>, key: string): number {
  return Object.prototype.hasOwnProperty.call(table, key) ? table[key]! : 0
}
function checkText(value: unknown, what: string): void {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_TEXT || /[\u0000-\u001f]/.test(value))
    throw new LedgerError("invalid", `The ${what} is not valid.`)
}
function checkCount(value: unknown, what: string): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw new LedgerError("invalid", `The ${what} is not valid.`)
}
function checkQuantity(q: unknown, what: string): void {
  if (!isObject(q)) throw new LedgerError("invalid", `The ${what} is not valid.`)
  exactKeys(q, QUANTITY_KEYS, what)
  checkCount(q["input_tokens"], `${what} input`)
  checkCount(q["output_tokens"], `${what} output`)
  const cost = q["cost"]
  if (cost !== null && (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0))
    throw new LedgerError("invalid", `The ${what} cost is not valid.`)
}
function checkPrice(p: unknown): void {
  if (
    !isObject(p) ||
    typeof p["input_per_mtok"] !== "number" ||
    typeof p["output_per_mtok"] !== "number" ||
    !Number.isFinite(p["input_per_mtok"]) ||
    !Number.isFinite(p["output_per_mtok"]) ||
    p["input_per_mtok"] < 0 ||
    p["output_per_mtok"] < 0
  )
    throw new LedgerError("invalid", "A price is not valid.")
  exactKeys(p, PRICE_KEYS, "price")
}
/** Semantic pricing: a missing price never implies a cost, so a record with no price cannot carry a numeric one. */
function checkPricing(price: Price | null, q: Quantity, what: string): void {
  if (price === null && q.cost !== null)
    throw new LedgerError("invalid", `The ${what} has a cost but no complete price.`)
}
function checkAggregate(a: unknown): Aggregate {
  if (!isObject(a)) throw new LedgerError("invalid", "An aggregate is not valid.")
  exactKeys(a, AGGREGATE_KEYS, "aggregate")
  checkCount(a["count"], "count")
  checkCount(a["input_tokens"], "input")
  checkCount(a["output_tokens"], "output")
  checkCount(a["unpriced"], "unpriced")
  if (typeof a["cost"] !== "number" || !Number.isFinite(a["cost"]) || a["cost"] < 0)
    throw new LedgerError("invalid", "An aggregate cost is not valid.")
  if (typeof a["saturated"] !== "boolean") throw new LedgerError("invalid", "An aggregate flag is not valid.")
  if ((a["unpriced"] as number) > (a["count"] as number))
    throw new LedgerError("invalid", "An aggregate has more unpriced attempts than attempts.")
  if (a["count"] === 0 && (a["input_tokens"] !== 0 || a["output_tokens"] !== 0 || a["cost"] !== 0 || a["saturated"]))
    throw new LedgerError("invalid", "An empty aggregate carries figures.")
  return {
    count: a["count"] as number,
    input_tokens: a["input_tokens"] as number,
    output_tokens: a["output_tokens"] as number,
    cost: a["cost"],
    unpriced: a["unpriced"] as number,
    saturated: a["saturated"],
  }
}

function checkResolution(raw: unknown, attemptAt: number): Resolution {
  if (!isObject(raw)) throw new LedgerError("invalid", "A resolution is not valid.")
  exactKeys(raw, RESOLUTION_KEYS, "resolution")
  if (raw["decision"] !== "no_charge" && raw["decision"] !== "charged")
    throw new LedgerError("invalid", "A resolution decision is not valid.")
  if (typeof raw["receipt"] !== "string" || !RECEIPT_ID.test(raw["receipt"]))
    throw new LedgerError("invalid", "A resolution receipt is not valid.")
  if (raw["stated"] !== null) checkQuantity(raw["stated"], "stated")
  checkQuantity(raw["delta"], "delta")
  if (typeof raw["tokens_accepted"] !== "boolean") throw new LedgerError("invalid", "A resolution flag is not valid.")
  checkCount(raw["at"], "at")
  if ((raw["at"] as number) < attemptAt) throw new LedgerError("invalid", "A resolution is older than its attempt.")
  const delta = raw["delta"] as Quantity
  if (raw["decision"] === "no_charge") {
    if (
      raw["stated"] !== null ||
      raw["tokens_accepted"] !== true ||
      delta.input_tokens !== 0 ||
      delta.output_tokens !== 0 ||
      delta.cost !== 0
    )
      throw new LedgerError(
        "invalid",
        "An attestation of no charge cannot carry figures or leave the tokens unaccepted.",
      )
  } else if (raw["stated"] === null || raw["tokens_accepted"] !== true)
    throw new LedgerError("invalid", "A charge needs its stated totals.")
  return {
    decision: raw["decision"],
    receipt: raw["receipt"],
    stated: raw["stated"] === null ? null : { ...(raw["stated"] as Quantity) },
    delta: { ...delta },
    tokens_accepted: raw["tokens_accepted"],
    at: raw["at"] as number,
  }
}

function checkReceipt(raw: unknown, ledgerRevision: number): Receipt {
  if (!isObject(raw)) throw new LedgerError("invalid", "A receipt is not valid.")
  exactKeys(raw, RECEIPT_KEYS, "receipt")
  if (typeof raw["id"] !== "string" || !RECEIPT_ID.test(raw["id"]))
    throw new LedgerError("invalid", "A receipt id is not valid.")
  if (
    typeof raw["key"] !== "string" ||
    !HEX32.test(raw["key"]) ||
    typeof raw["scope"] !== "string" ||
    !HEX32.test(raw["scope"])
  )
    throw new LedgerError("invalid", "A receipt digest is not valid.")
  if (raw["decision"] !== "keep_unknown" && raw["decision"] !== "no_charge" && raw["decision"] !== "charged")
    throw new LedgerError("invalid", "A receipt decision is not valid.")
  checkAgent(raw["agent_id"])
  checkId(raw["attempt_id"])
  checkCount(raw["attempt_revision"], "attempt revision")
  checkCount(raw["ledger_revision"], "ledger revision")
  if ((raw["ledger_revision"] as number) > ledgerRevision)
    throw new LedgerError("invalid", "A receipt is from the future.")
  if (raw["stated"] !== null) checkQuantity(raw["stated"], "stated")
  if (raw["delta"] !== null) checkQuantity(raw["delta"], "delta")
  if (typeof raw["tokens_accepted"] !== "boolean") throw new LedgerError("invalid", "A receipt flag is not valid.")
  if (raw["discrepancy"] !== "none" && raw["discrepancy"] !== "lower_than_counted")
    throw new LedgerError("invalid", "A receipt discrepancy is not valid.")
  checkCount(raw["at"], "at")
  if (raw["decision"] !== "charged" && (raw["stated"] !== null || raw["delta"] !== null))
    throw new LedgerError("invalid", "Only a charge carries figures.")
  if (raw["decision"] === "no_charge" && raw["tokens_accepted"] !== true)
    throw new LedgerError("invalid", "An attestation of no charge needs the token exposure accepted.")
  if (raw["decision"] !== "charged" && raw["discrepancy"] !== "none")
    throw new LedgerError("invalid", "Only a charge can differ from what was counted.")
  if (raw["decision"] === "charged") {
    const stated = raw["stated"] as Quantity
    const delta = raw["delta"] as Quantity
    if (delta.input_tokens > stated.input_tokens || delta.output_tokens > stated.output_tokens)
      throw new LedgerError("invalid", "A delta cannot exceed the statement it came from.")
  }
  if (
    raw["decision"] === "charged" &&
    (raw["stated"] === null || raw["delta"] === null || raw["tokens_accepted"] !== true)
  )
    throw new LedgerError("invalid", "A charge needs its figures.")
  return {
    id: raw["id"],
    key: raw["key"],
    decision: raw["decision"],
    agent_id: raw["agent_id"] as string,
    attempt_id: raw["attempt_id"] as string,
    attempt_revision: raw["attempt_revision"] as number,
    ledger_revision: raw["ledger_revision"] as number,
    scope: raw["scope"],
    stated: raw["stated"] === null ? null : { ...(raw["stated"] as Quantity) },
    delta: raw["delta"] === null ? null : { ...(raw["delta"] as Quantity) },
    tokens_accepted: raw["tokens_accepted"],
    discrepancy: raw["discrepancy"],
    at: raw["at"] as number,
  }
}

/**
 * Receipts and resolved records must agree one to one wherever both are kept. A receipt names its agent and attempt, a final receipt
 * belongs to exactly one resolved record that names it back, and every figure on both is recomputed from the attempt's own evidence.
 * Folded records and evicted receipts are accepted without being resurrected, and anything that cannot have been written by the
 * protocol (an orphan, a future or reordered receipt, a double finalization, an impossible count) refuses the whole ledger.
 */
function checkResolvedConsistency(ledger: Ledger, issuedTotal: number): void {
  const bad = (what: string): never => {
    throw new LedgerError("invalid", `The receipts and the resolved attempts disagree: ${what}.`)
  }
  const receipts = ledger.receipts ?? []
  const evicted = ledger.receipts_evicted ?? 0
  if (evicted > 0 && receipts.length !== MAX_RECEIPTS) bad("older receipts were evicted before the list was full")
  if (
    !Number.isSafeInteger(issuedTotal + receipts.length + evicted) ||
    issuedTotal + receipts.length + evicted > ledger.revision
  )
    bad("more decisions than the ledger revision allows")
  const retained = new Map(ledger.records.map((r) => [r.id, r]))
  const byId = new Map(receipts.map((r) => [r.id, r]))
  const finals = new Set<string>()
  // Attempts a kept receipt names that are not kept as records, by owner. Only a resolved attempt can have been folded away with
  // a receipt (an unknown one is never folded), so each of them is a resolved attempt the owner folded.
  const absent = new Map<string, Set<string>>()
  const absentFinal = new Map<string, Set<string>>()
  const keepsFor = new Set<string>()
  let previousRevision = -1
  let previousAt = 0
  for (const r of receipts) {
    if (r.ledger_revision <= previousRevision) bad("a receipt revision is not increasing")
    if (r.ledger_revision + 1 > ledger.revision) bad("a receipt is from after the ledger")
    if (r.at < previousAt || r.at < ledger.since) bad("a receipt time goes backward")
    previousRevision = r.ledger_revision
    previousAt = r.at
    if (!Object.prototype.hasOwnProperty.call(ledger.seqs, r.agent_id)) bad("a receipt names an agent with no attempts")
    if (r.attempt_revision !== 2) bad("a receipt was made on a revision an unknown attempt never has")
    const record = retained.get(r.attempt_id)
    if (record) {
      if (record.agent_id !== r.agent_id) bad("a receipt names another agent than its attempt")
      if (record.state !== "unknown" && record.state !== "resolved")
        bad("a receipt is for an attempt that was never unknown")
      if (r.at < (record.ended_at ?? record.at)) bad("a receipt is older than its attempt's ending")
    } else {
      const folded = ledger.rolled[r.agent_id]?.resolved?.count ?? 0
      if (folded === 0) bad("a receipt names an attempt that is gone, and its owner folded no resolved attempt")
      const set = absent.get(r.agent_id) ?? new Set<string>()
      set.add(r.attempt_id)
      absent.set(r.agent_id, set)
    }
    if (r.decision === "keep_unknown") {
      if (finals.has(r.attempt_id)) bad("a keep follows the final decision")
      keepsFor.add(r.attempt_id)
      continue
    }
    if (finals.has(r.attempt_id)) bad("an attempt was finalized twice")
    finals.add(r.attempt_id)
    if (!record) {
      const set = absentFinal.get(r.agent_id) ?? new Set<string>()
      set.add(r.attempt_id)
      absentFinal.set(r.agent_id, set)
    } else if (record.state !== "resolved" || record.resolution?.receipt !== r.id)
      bad("a final receipt does not match its attempt")
  }
  // First in, first out: a kept keep always has the final decision that followed it, and an attempt that was folded away is one of
  // the resolved attempts its owner counted, so no owner has more of them than it folded.
  for (const [agent, ids] of absent) {
    const folded = ledger.rolled[agent]?.resolved?.count ?? 0
    if (ids.size > folded) bad("more attempts are named than the owner folded")
    for (const id of ids)
      if (!absentFinal.get(agent)?.has(id))
        bad("a kept receipt for a folded attempt has lost the final decision that followed it")
  }
  for (const record of ledger.records)
    if (record.state === "resolved" && keepsFor.has(record.id) && !byId.has(record.resolution!.receipt))
      bad("a keep is kept but the final decision that followed it was evicted first")
  const named = new Set<string>()
  let retainedResolved = 0
  for (const record of ledger.records) {
    if (record.state !== "resolved") continue
    retainedResolved++
    const res = record.resolution!
    if (named.has(res.receipt)) bad("two records name one receipt")
    named.add(res.receipt)
    const expected = computeDelta(record, res.decision === "charged" ? res.stated : null)
    if (!sameQuantity(expected.delta, res.delta)) bad("a delta is not the one its statement gives")
    if (res.at < (record.ended_at ?? record.at)) bad("a decision is older than its attempt's end")
    const r = byId.get(res.receipt)
    if (!r) {
      if (evicted === 0) bad("a resolved record names a receipt that does not exist")
      continue
    }
    if (
      r.agent_id !== record.agent_id ||
      r.attempt_id !== record.id ||
      r.decision !== res.decision ||
      r.tokens_accepted !== res.tokens_accepted ||
      r.at !== res.at ||
      r.discrepancy !== expected.discrepancy ||
      !sameQuantity(r.stated, res.stated) ||
      !sameQuantity(r.delta, res.decision === "charged" ? res.delta : null)
    )
      bad("a receipt and its resolved record differ")
  }
  let foldedResolved = 0
  for (const rolled of Object.values(ledger.rolled)) {
    if ((rolled.resolved?.count ?? 0) !== (rolled.applied?.count ?? 0))
      bad("a rolled total counts resolved and applied differently")
    foldedResolved += rolled.resolved?.count ?? 0
  }
  const finalReceipts = receipts.filter((r) => r.decision !== "keep_unknown").length
  if (retainedResolved + foldedResolved > finalReceipts + evicted)
    bad("more attempts were resolved than decisions were made")
  if (finalReceipts > retainedResolved + foldedResolved)
    bad("more final decisions are kept than attempts were resolved")
}

/**
 * Parse and validate a stored ledger. It refuses, as a whole, a duplicate id, a record out of order, an impossible state, a number
 * that is not safe, a record that is terminal without what that outcome needs, a bound that is exceeded, a total that does not match
 * the records it covers, a field it does not know and any bad aggregate. It never repairs and never strips: a damaged or future
 * ledger is refused so that nothing is silently forgiven.
 */
export function parseLedger(raw: unknown, agentIds?: ReadonlySet<string>): Ledger {
  if (!isObject(raw) || (raw["version"] !== LEDGER_VERSION && raw["version"] !== LEDGER_VERSION_RESOLVED))
    throw new LedgerError("invalid", "The ledger version is not supported.")
  const version = raw["version"] as 1 | 2
  const v2 = version === LEDGER_VERSION_RESOLVED
  exactKeys(raw, v2 ? LEDGER_KEYS_V2 : LEDGER_KEYS, "ledger")
  checkCount(raw["revision"], "revision")
  checkCount(raw["since"], "since")
  if (!Array.isArray(raw["records"])) throw new LedgerError("invalid", "The ledger has no records.")
  if (raw["records"].length > MAX_TERMINAL_TOTAL + MAX_UNRESOLVED_TOTAL)
    throw new LedgerError("limit", "The ledger holds more records than any version writes.")
  const since = raw["since"] as number
  const seen = new Set<string>()
  const last = new Map<string, number>()
  const records: AttemptRecord[] = []
  for (const item of raw["records"]) {
    if (!isObject(item)) throw new LedgerError("invalid", "A record is not valid.")
    exactKeys(item, RECORD_KEYS, "record", v2 ? ["resolution"] : [])
    checkId(item["id"])
    const id = item["id"] as string
    if (seen.has(id)) throw new LedgerError("invalid", "A record id is repeated.")
    seen.add(id)
    checkAgent(item["agent_id"])
    const agent = item["agent_id"] as string
    if (item["turn_id"] !== null) checkText(item["turn_id"], "turn_id")
    checkCount(item["seq"], "seq")
    const seq = item["seq"] as number
    if (seq < 1 || seq <= (last.get(agent) ?? 0)) throw new LedgerError("invalid", "A record is out of order.")
    last.set(agent, seq)
    if (item["purpose"] !== "step" && item["purpose"] !== "summary")
      throw new LedgerError("invalid", "A purpose is not valid.")
    checkCount(item["retry"], "retry")
    checkCount(item["at"], "at")
    if ((item["at"] as number) < since) throw new LedgerError("invalid", "A record is older than the ledger.")
    if (typeof item["state"] !== "string" || !STATES.includes(item["state"]))
      throw new LedgerError("invalid", "A state is not valid.")
    const state = item["state"] as AttemptState
    if (state === "resolved" && !v2) throw new LedgerError("invalid", "A resolved record needs a newer ledger.")
    if (item["revision"] !== (state === "reserved" ? 1 : state === "resolved" ? 3 : 2))
      throw new LedgerError("invalid", "A revision does not match its state.")
    checkText(item["provider"], "provider")
    checkText(item["model"], "model")
    checkText(item["destination"], "destination")
    if (item["price"] !== null) checkPrice(item["price"])
    checkQuantity(item["exposure"], "exposure")
    checkPricing(item["price"] as Price | null, item["exposure"] as Quantity, "exposure")
    if (item["counted"] !== null) {
      checkQuantity(item["counted"], "counted")
      checkPricing(item["price"] as Price | null, item["counted"] as Quantity, "counted")
    }
    const basis = item["basis"]
    if (typeof basis !== "string" || !BASES.includes(basis)) throw new LedgerError("invalid", "A basis is not valid.")
    const cause = item["unknown_cause"]
    if (cause !== null && (typeof cause !== "string" || !CAUSES.includes(cause)))
      throw new LedgerError("invalid", "A cause is not valid.")
    const proof = item["proof"]
    if (proof !== null && (typeof proof !== "string" || !(NO_CALL_PROOFS as readonly string[]).includes(proof)))
      throw new LedgerError("invalid", "A proof is not valid.")
    const ended = item["ended_at"]
    if (ended !== null) {
      checkCount(ended, "ended_at")
      if ((ended as number) < (item["at"] as number))
        throw new LedgerError("invalid", "A record ended before it began.")
    }
    // What each state needs, and what it must not carry.
    if (
      state === "reserved" &&
      (item["counted"] !== null || cause !== null || proof !== null || ended !== null || basis !== "none")
    )
      throw new LedgerError("invalid", "A reserved record carries an outcome.")
    if (
      state === "settled" &&
      (item["counted"] === null || ended === null || cause !== null || proof !== null || basis === "none")
    )
      throw new LedgerError("invalid", "A settled record is incomplete.")
    if (state === "rejected") {
      const counted = item["counted"] as Quantity | null
      if (counted === null || ended === null || cause !== null || proof !== null || basis !== "none")
        throw new LedgerError("invalid", "A rejected record is incomplete.")
      if (counted.input_tokens !== 0 || counted.output_tokens !== 0 || (counted.cost !== null && counted.cost !== 0))
        throw new LedgerError("invalid", "A rejected record counts use that a rejection cannot have.")
    }
    if (state === "unknown") {
      if (cause === null || ended === null || proof !== null)
        throw new LedgerError("invalid", "An unknown record is incomplete.")
      if ((item["counted"] === null) !== (basis === "none"))
        throw new LedgerError("invalid", "An unknown record's basis does not match what it counted.")
    }
    if (
      state === "no_call" &&
      (proof === null || item["counted"] !== null || ended === null || cause !== null || basis !== "none")
    )
      throw new LedgerError("invalid", "A no_call record needs its proof and nothing counted.")
    let resolution: Resolution | null = null
    if (v2) {
      if (state === "resolved") {
        // It was unknown, and it keeps the evidence it had: what was counted, how it is known and why it was unknown.
        if (cause === null || ended === null || proof !== null)
          throw new LedgerError("invalid", "A resolved record lost the evidence it had.")
        if ((item["counted"] === null) !== (basis === "none"))
          throw new LedgerError("invalid", "A resolved record's basis does not match what it counted.")
        resolution = checkResolution(item["resolution"], item["at"] as number)
      } else if ("resolution" in item) throw new LedgerError("invalid", "Only a resolved record carries a resolution.")
    }
    records.push({
      id,
      agent_id: agent,
      turn_id: item["turn_id"] as string | null,
      seq,
      purpose: item["purpose"],
      retry: item["retry"] as number,
      at: item["at"] as number,
      state,
      revision: item["revision"] as number,
      provider: item["provider"] as string,
      model: item["model"] as string,
      destination: item["destination"] as string,
      price: item["price"] === null ? null : { ...(item["price"] as Price) },
      exposure: { ...(item["exposure"] as Quantity) },
      counted: item["counted"] === null ? null : { ...(item["counted"] as Quantity) },
      basis: basis as Basis,
      unknown_cause: cause as UnknownCause | null,
      proof: proof as NoCallProof | null,
      ended_at: ended as number | null,
      ...(v2 && state === "resolved" ? { resolution } : {}),
    })
  }
  if (!isObject(raw["rolled"]) || !isObject(raw["seqs"]))
    throw new LedgerError("invalid", "The ledger totals are missing.")
  const rolled: Record<string, Rolled> = {}
  for (const [agent, value] of Object.entries(raw["rolled"])) {
    checkAgent(agent)
    if (!isObject(value)) throw new LedgerError("invalid", "A rolled total is not valid.")
    exactKeys(value, ROLLED_KEYS, "rolled total", v2 ? ["resolved", "applied"] : [])
    if ("resolved" in value !== "applied" in value)
      throw new LedgerError("invalid", "A rolled total has half of its resolved figures.")
    checkCount(value["rejected"], "rejected")
    checkCount(value["no_call"], "no_call")
    rolled[agent] = {
      measured: checkAggregate(value["measured"]),
      partial: checkAggregate(value["partial"]),
      estimated: checkAggregate(value["estimated"]),
      rejected: value["rejected"] as number,
      no_call: value["no_call"] as number,
      ...("resolved" in value
        ? { resolved: checkAggregate(value["resolved"]), applied: checkAggregate(value["applied"]) }
        : {}),
    }
  }
  const seqs: Record<string, number> = {}
  for (const [agent, value] of Object.entries(raw["seqs"])) {
    checkAgent(agent)
    checkCount(value, "seq")
    if ((value as number) < 1) throw new LedgerError("invalid", "A sequence that was never issued is listed.")
    seqs[agent] = value as number
  }
  // The attempts ever issued for an agent are exactly the ones kept plus the ones folded. A removed record, interior or last, with
  // the counters left alone makes these differ, and so does an extra or a missing aggregate.
  const identities = new Set([...records.map((r) => r.agent_id), ...Object.keys(rolled), ...Object.keys(seqs)])
  for (const agent of identities) {
    const issued = Object.prototype.hasOwnProperty.call(seqs, agent) ? seqs[agent] : undefined
    if (issued === undefined) throw new LedgerError("invalid", "An agent has records or totals but no sequence.")
    const kept = records.filter((r) => r.agent_id === agent).length
    const r = rolled[agent]
    const folded = r
      ? r.measured.count + r.partial.count + r.estimated.count + r.rejected + r.no_call + (r.resolved?.count ?? 0)
      : 0
    if (kept + folded !== issued)
      throw new LedgerError("invalid", "The attempts issued do not match the attempts kept and folded.")
    if ((last.get(agent) ?? 0) > issued) throw new LedgerError("invalid", "A sequence is behind its records.")
  }
  // Every issue and every ending raised the revision, so it can never be behind the attempts issued, and no total may be unsafe.
  const issuedTotal = Object.values(seqs).reduce((a, b) => a + b, 0)
  if (!Number.isSafeInteger(issuedTotal)) throw new LedgerError("invalid", "The attempts issued are not a safe count.")
  if ((raw["revision"] as number) < issuedTotal)
    throw new LedgerError("invalid", "The ledger revision is behind the attempts issued.")
  // Every identity belongs to a live or terminated agent: no orphan record, total or sequence is accepted.
  if (agentIds)
    for (const id of identities)
      if (!agentIds.has(id)) throw new LedgerError("invalid", "The ledger names an agent that does not exist.")
  if (identities.size > 0 && since === 0) throw new LedgerError("invalid", "The ledger has attempts but no start.")
  if (identities.size === 0 && since !== 0) throw new LedgerError("invalid", "The ledger has a start but no attempts.")
  const receipts: Receipt[] = []
  let evicted = 0
  if (v2) {
    if (!Array.isArray(raw["receipts"]) || raw["receipts"].length > MAX_RECEIPTS)
      throw new LedgerError("invalid", "The receipts are not valid.")
    checkCount(raw["receipts_evicted"], "receipts_evicted")
    evicted = raw["receipts_evicted"] as number
    const ids = new Set<string>()
    const keys = new Set<string>()
    for (const item of raw["receipts"]) {
      const receipt = checkReceipt(item, raw["revision"] as number)
      if (ids.has(receipt.id) || keys.has(receipt.key)) throw new LedgerError("invalid", "A receipt is repeated.")
      ids.add(receipt.id)
      keys.add(receipt.key)
      receipts.push(receipt)
    }
    // A resolved record names its receipt. If that receipt is not kept, older receipts must have been evicted.
    for (const r of records)
      if (r.state === "resolved" && !ids.has(r.resolution!.receipt) && evicted === 0)
        throw new LedgerError("invalid", "A resolved record names a receipt that does not exist.")
  }
  const ledger: Ledger = {
    version,
    revision: raw["revision"] as number,
    since,
    records,
    rolled,
    seqs,
    ...(v2 ? { receipts, receipts_evicted: evicted } : {}),
  }
  if (v2) checkResolvedConsistency(ledger, issuedTotal)
  // The bounds are the ones a writer keeps. A ledger over them was not written by this protocol.
  const unresolved = records.filter((r) => isUnresolved(r.state))
  if (unresolved.length > MAX_UNRESOLVED_TOTAL) throw new LedgerError("limit", "Too many unresolved records.")
  const byAgent = new Map<string, number>()
  for (const r of unresolved) byAgent.set(r.agent_id, (byAgent.get(r.agent_id) ?? 0) + 1)
  for (const n of byAgent.values())
    if (n > MAX_UNRESOLVED_PER_AGENT) throw new LedgerError("limit", "Too many unresolved records for an agent.")
  const terminalByAgent = new Map<string, number>()
  for (const r of records)
    if (isTerminal(r.state)) terminalByAgent.set(r.agent_id, (terminalByAgent.get(r.agent_id) ?? 0) + 1)
  for (const n of terminalByAgent.values())
    if (n > MAX_TERMINAL_PER_AGENT) throw new LedgerError("limit", "Too many terminal records for an agent.")
  if (records.filter((r) => isTerminal(r.state)).length > MAX_TERMINAL_TOTAL)
    throw new LedgerError("limit", "Too many terminal records.")
  return ledger
}

/** Whether a ledger holds anything that must survive a save: a record, a rolled total or an issued sequence. */
export function hasContent(ledger: Ledger): boolean {
  return ledger.records.length > 0 || Object.keys(ledger.rolled).length > 0 || Object.keys(ledger.seqs).length > 0
}

// ---------------------------------------------------------------------------------------------------------------------------
// The projection: one bounded, read only shape for every snapshot, running or passive.

const PROJECTED_AGENTS = 64
const PROJECTED_UNRESOLVED = 50
const PROJECTED_RECEIPTS = 20

/**
 * The ledger as a snapshot shows it. The same path and shape for a running runtime and for a passive read of the saved file. It says
 * explicitly when there is nothing to show (`none`: the state never kept attempts, and earlier ones are not implied), when the stored
 * ledger could not be read (`unreadable`: neither used nor repaired), and when a list was cut (`*_truncated` with the full total).
 * Nothing in it refers to a prompt, a context, a destination or a credential, and no live object of the ledger is attached to it.
 */
export function projectLedger(
  input: Ledger | "none" | "unreadable",
  options: { asSaved: boolean },
): Record<string, unknown> {
  if (input === "none")
    return {
      state: "none",
      recorded: false,
      available: false,
      earlier_not_recorded: true,
      as_saved: options.asSaved,
      note: "This project has not recorded attempts, and nothing is implied about earlier ones.",
    }
  if (input === "unreadable")
    return {
      state: "unreadable",
      recorded: false,
      available: false,
      unreadable: true,
      earlier_not_recorded: true,
      as_saved: options.asSaved,
      note: "The stored attempt ledger could not be read safely. It was not used and not repaired.",
    }
  const ids = Object.keys(input.seqs)
  const unresolved = input.records.filter((r) => isUnresolved(r.state))
  return {
    state: "recorded",
    recorded: true,
    available: true,
    // Usage counted before the first attempt was reserved is in the agents' totals and not in the ledger.
    earlier_not_recorded: true,
    as_saved: options.asSaved,
    version: input.version,
    revision: input.revision,
    since: input.since === 0 ? null : input.since,
    figures: structuredClone(figures(input)),
    by_agent: Object.fromEntries(ids.slice(0, PROJECTED_AGENTS).map((id) => [id, structuredClone(figures(input, id))])),
    by_agent_total: ids.length,
    by_agent_truncated: ids.length > PROJECTED_AGENTS,
    unresolved: unresolved.slice(0, PROJECTED_UNRESOLVED).map((r) => ({
      id: r.id,
      agent_id: r.agent_id,
      turn_id: r.turn_id,
      purpose: r.purpose,
      retry: r.retry,
      state: r.state,
      at: r.at,
      provider: r.provider,
      model: r.model,
      basis: r.basis,
      unknown_cause: r.unknown_cause,
      exposure: { ...r.exposure },
      counted: r.counted === null ? null : { ...r.counted },
    })),
    unresolved_total: unresolved.length,
    unresolved_truncated: unresolved.length > PROJECTED_UNRESOLVED,
    ...(input.receipts
      ? {
          receipts: {
            kept: input.receipts.length,
            evicted: input.receipts_evicted ?? 0,
            recent: input.receipts.slice(-PROJECTED_RECEIPTS).map((r) => ({
              id: r.id,
              decision: r.decision,
              agent_id: r.agent_id,
              attempt_id: r.attempt_id,
              attempt_revision: r.attempt_revision,
              ledger_revision: r.ledger_revision,
              stated: r.stated ? { ...r.stated } : null,
              delta: r.delta ? { ...r.delta } : null,
              tokens_accepted: r.tokens_accepted,
              discrepancy: r.discrepancy,
              at: r.at,
            })),
          },
        }
      : {}),
  }
}
