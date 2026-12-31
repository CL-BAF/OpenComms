/**
 * OC21-A30 P5-S1B · B1 (pure): an operator decision about an unknown attempt, as a value. No file, no clock, no network, no runtime.
 *
 * Proved here: the ledger becomes version 2 only when a decision is stored, and sparsely. A statement is a final total, only the
 * positive part above what was counted is applied, once, and an unknown cost never becomes a known one. A receipt replays exactly,
 * a key never serves another decision, a keep needs a fresh reading each time, an evicted receipt authorises nothing, and the
 * revision room for an ending AND a decision is kept for every outstanding attempt.
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import {
  LedgerError,
  MAX_RECEIPTS,
  MAX_TERMINAL_PER_AGENT,
  classifyRestart,
  emptyLedger,
  figures,
  parseLedger,
  projectLedger,
  reserve,
  resolveAttempt,
  settle,
  upgradeLedger,
  type Ledger,
  type Price,
  type Quantity,
  type ResolveInput,
} from "../../../src/runtime/budget-ledger.js"

const PRICE: Price = { input_per_mtok: 1, output_per_mtok: 5 }
const NOW = 1_800_000_000_000
const id = (n: number) => "att_" + n.toString(16).padStart(32, "0")
const hex = (n: number) => n.toString(16).padStart(32, "0")
const rcp = (n: number) => "rcp_" + hex(n)
const q = (input: number, output: number, cost: number | null): Quantity => ({
  input_tokens: input,
  output_tokens: output,
  cost,
})
const clone = (value: unknown) => JSON.parse(JSON.stringify(value)) as Record<string, any>
const throws = (fn: () => unknown, code: string) =>
  assert.throws(fn, (error) => error instanceof LedgerError && error.code === code)
const reads = (ledger: Ledger) => assert.deepEqual(parseLedger(clone(ledger)), ledger)

function open(ledger: Ledger, n: number, agent = "master", price: Price | null = PRICE): Ledger {
  return reserve(
    ledger,
    {
      id: id(n),
      agent_id: agent,
      turn_id: null,
      purpose: "step",
      retry: 0,
      provider: "fake",
      model: "m",
      destination: "d".repeat(16),
      price,
      exposure: q(300, 150, price ? 0.00105 : null),
    },
    NOW + n,
  ).ledger
}
/** An attempt that ended unknown with this much counted (null = nothing observed). */
function unknown(
  ledger: Ledger,
  n: number,
  counted: Quantity | null,
  agent = "master",
  price: Price | null = PRICE,
): Ledger {
  const reserved = open(ledger, n, agent, price)
  return settle(
    reserved,
    id(n),
    counted
      ? { kind: "unknown", counted, basis: "partial", cause: "stream" }
      : { kind: "unknown", counted: null, basis: "none", cause: "error" },
    NOW + 1000 + n,
  ).ledger
}
function input(ledger: Ledger, n: number, over: Partial<ResolveInput> = {}): ResolveInput {
  const record = ledger.records.find((r) => r.id === id(n))!
  return {
    key: hex(1000 + n),
    scope: hex(7),
    receipt_id: rcp(n),
    agent_id: record.agent_id,
    attempt_id: id(n),
    attempt_revision: record.revision,
    ledger_revision: ledger.revision,
    decision: "keep_unknown",
    stated: null,
    tokens_accepted: false,
    ...over,
  }
}
const decide = (ledger: Ledger, n: number, over: Partial<ResolveInput> = {}) =>
  resolveAttempt(ledger, input(ledger, n, over), NOW + 5000)

// ---------------------------------------------------------------------------------------------------------------------------
// Version 2 is lazy and sparse

test("upgrade: a version 1 ledger changes only by its version and an empty receipt list, and reads back", () => {
  let ledger = emptyLedger()
  for (let n = 1; n <= 40; n++)
    ledger = settle(
      open(ledger, n, n % 2 ? "master" : "worker"),
      id(n),
      { kind: "settled", counted: q(1, 1, 0.00001), basis: "measured" },
      NOW + 2000 + n,
    ).ledger
  ledger = unknown(ledger, 41, q(10, 5, 0.0001))
  const before = JSON.stringify(ledger).length
  const up = upgradeLedger(ledger)
  assert.equal(up.version, 2)
  const grown = JSON.stringify(up).length - before
  assert.ok(grown < 80, `a sparse upgrade grew by ${grown} bytes`)
  assert.equal(JSON.stringify(up.records), JSON.stringify(ledger.records), "a record was touched")
  assert.deepEqual(up.rolled, ledger.rolled)
  reads(up)
  assert.equal(upgradeLedger(up), up)
})

test("upgrade: nothing is version 2 until a decision is stored, and a keep stores one", () => {
  const ledger = unknown(emptyLedger(), 1, null)
  assert.equal(ledger.version, 1)
  assert.equal(ledger.receipts, undefined)
  const kept = decide(ledger, 1)
  assert.equal(kept.ledger.version, 2)
  assert.equal(kept.ledger.receipts!.length, 1)
  reads(kept.ledger)
})

test("codec: version 1 refuses version 2 fields and version 2 refuses a missing or half filled one", () => {
  const v1 = unknown(emptyLedger(), 1, null)
  const withReceipts = clone(v1)
  withReceipts.receipts = []
  withReceipts.receipts_evicted = 0
  throws(() => parseLedger(withReceipts), "invalid")
  const resolved = decide(unknown(emptyLedger(), 2, q(10, 5, 0.0001)), 2, {
    decision: "no_charge",
    tokens_accepted: true,
  }).ledger
  const noReceipts = clone(resolved)
  delete noReceipts.receipts
  throws(() => parseLedger(noReceipts), "invalid")
  let folded = unknown(emptyLedger(), 1, q(300, 150, 0.00105))
  folded = decide(folded, 1, { decision: "no_charge", tokens_accepted: true }).ledger
  for (let n = 2; n <= MAX_TERMINAL_PER_AGENT + 3; n++)
    folded = settle(
      open(folded, n),
      id(n),
      { kind: "settled", counted: q(1, 1, 0.00001), basis: "measured" },
      NOW + 7000 + n,
    ).ledger
  reads(folded)
  const half = clone(folded)
  delete half.rolled.master.applied
  throws(() => parseLedger(half), "invalid")
  const asV1 = clone(resolved)
  asV1.version = 1
  delete asV1.receipts
  delete asV1.receipts_evicted
  throws(() => parseLedger(asV1), "invalid")
  const lost = clone(resolved)
  delete lost.records[0].resolution
  throws(() => parseLedger(lost), "invalid")
})

// ---------------------------------------------------------------------------------------------------------------------------
// What a statement does

test("charged: the statement is the final total, only the positive part above what was counted is applied", () => {
  const ledger = unknown(emptyLedger(), 1, q(300, 150, 0.00105))
  const out = decide(ledger, 1, { decision: "charged", stated: q(500, 200, null), tokens_accepted: false })
  assert.equal(out.ledger.records[0]!.state, "resolved")
  assert.equal(out.ledger.records[0]!.revision, 3)
  assert.deepEqual(
    [out.delta!.input_tokens, out.delta!.output_tokens],
    [200, 50],
    "the delta is not stated minus counted",
  )
  assert.ok(Math.abs(out.delta!.cost! - 0.00045) < 1e-12)
  // The original evidence stays beside the decision.
  const record = out.ledger.records[0]!
  assert.deepEqual(record.counted, q(300, 150, 0.00105))
  assert.equal(record.basis, "partial")
  assert.equal(record.unknown_cause, "stream")
  assert.equal(record.resolution!.tokens_accepted, true, "a stated charge states the tokens, so it accepts them")
  assert.equal(out.receipt.discrepancy, "none")
  reads(out.ledger)
})

test("charged: a statement below what was counted is disclosed and subtracts nothing", () => {
  const ledger = unknown(emptyLedger(), 1, q(300, 150, 0.00105))
  const out = decide(ledger, 1, { decision: "charged", stated: q(100, 100, 0.0001) })
  assert.deepEqual(out.delta, q(0, 0, 0))
  assert.equal(out.receipt.discrepancy, "lower_than_counted")
  assert.deepEqual(out.ledger.records[0]!.counted, q(300, 150, 0.00105))
  // One token above and one below: only the part above is applied.
  const mixed = decide(ledger, 1, { decision: "charged", stated: q(400, 10, null) })
  assert.deepEqual([mixed.delta!.input_tokens, mixed.delta!.output_tokens], [100, 0])
  assert.equal(mixed.receipt.discrepancy, "lower_than_counted")
})

test("charged: an operator cost for an attempt with no complete price never becomes a known cost", () => {
  const ledger = unknown(emptyLedger(), 1, q(300, 150, null), "master", null)
  const out = decide(ledger, 1, { decision: "charged", stated: q(500, 200, 9.99) })
  assert.deepEqual([out.delta!.input_tokens, out.delta!.output_tokens], [200, 50])
  assert.equal(out.delta!.cost, null, "a stated cost for an unpriced call became a known number")
  assert.equal(out.ledger.records[0]!.counted!.cost, null, "the historical unknown cost was changed")
  const f = figures(out.ledger)
  assert.equal(f.applied.unpriced, 1, "the unapplied cost is not counted as a known sum")
})

test("charged: an attempt with nothing counted takes the whole statement and keeps a null counted", () => {
  const ledger = unknown(emptyLedger(), 1, null)
  const out = decide(ledger, 1, { decision: "charged", stated: q(1000, 500, null) })
  assert.deepEqual([out.delta!.input_tokens, out.delta!.output_tokens], [1000, 500])
  assert.equal(out.ledger.records[0]!.counted, null)
  assert.equal(out.ledger.records[0]!.basis, "none")
})

test("charged: it needs figures, only a charge carries them, and an attestation of no charge needs the tokens accepted", () => {
  const ledger = unknown(emptyLedger(), 1, null)
  throws(() => decide(ledger, 1, { decision: "charged", stated: null }), "invalid")
  throws(() => decide(ledger, 1, { decision: "keep_unknown", stated: q(1, 1, null) }), "invalid")
  throws(() => decide(ledger, 1, { decision: "no_charge", stated: q(1, 1, null), tokens_accepted: true }), "invalid")
  throws(() => decide(ledger, 1, { decision: "no_charge", tokens_accepted: false }), "invalid")
  throws(() => decide(ledger, 1, { decision: "wrong" as never }), "invalid")
  throws(() => decide(ledger, 1, { tokens_accepted: "yes" as never }), "invalid")
  throws(() => decide(ledger, 1, { tokens_accepted: 1 as never }), "invalid")
  throws(() => decide(ledger, 1, { key: "nothex" }), "invalid")
  throws(() => decide(ledger, 1, { decision: "charged", stated: q(-1, 0, null) }), "invalid")
  throws(() => decide(ledger, 1, { decision: "charged", stated: q(1.5, 0, null) }), "invalid")
  assert.equal(ledger.version, 1, "a refusal changed the ledger")
})

test("no_charge: it is an attestation that never erases what was counted, and its tokens are accepted on the record", () => {
  const ledger = unknown(emptyLedger(), 1, q(300, 150, 0.00105))
  const out = decide(ledger, 1, { decision: "no_charge", tokens_accepted: true })
  const record = out.ledger.records[0]!
  assert.equal(record.state, "resolved")
  assert.deepEqual(record.counted, q(300, 150, 0.00105), "counted evidence was erased")
  assert.equal(record.basis, "partial")
  assert.notEqual(record.state, "no_call", "an attestation is not a proof that nothing was sent")
  assert.equal(record.proof, null)
  assert.deepEqual(record.resolution!.delta, q(0, 0, 0))
  assert.equal(record.resolution!.tokens_accepted, true)
  assert.equal(out.delta, null)
})

test("a decision releases the hold only when it is a final decision, and keep leaves the fence intact", () => {
  const ledger = unknown(emptyLedger(), 1, null)
  const kept = decide(ledger, 1)
  assert.equal(kept.ledger.records[0]!.state, "unknown")
  assert.equal(figures(kept.ledger).unknown.count, 1, "keep released the hold")
  const done = decide(kept.ledger, 1, {
    key: hex(99),
    receipt_id: rcp(99),
    decision: "no_charge",
    tokens_accepted: true,
  })
  assert.equal(figures(done.ledger).unknown.count, 0)
  assert.equal(figures(done.ledger).resolved.count, 1)
})

// ---------------------------------------------------------------------------------------------------------------------------
// Receipts: replay, keys, staleness, eviction

test("replay: the same decision again returns the same receipt and changes nothing, even when the flag was left out on a charge", () => {
  const ledger = unknown(emptyLedger(), 1, q(300, 150, 0.00105))
  const request = input(ledger, 1, { decision: "charged", stated: q(500, 200, null), tokens_accepted: false })
  const first = resolveAttempt(ledger, request, NOW + 5000)
  const again = resolveAttempt(first.ledger, request, NOW + 9000)
  assert.equal(again.replayed, true)
  assert.equal(again.ledger, first.ledger)
  assert.deepEqual(again.receipt, first.receipt)
  // The flag the caller sends does not matter for a charge: it states the tokens.
  const flagged = resolveAttempt(first.ledger, { ...request, tokens_accepted: true }, NOW + 9000)
  assert.equal(flagged.replayed, true)
  // Keep and no_charge replay too.
  const kept = decide(unknown(emptyLedger(), 2, null), 2)
  const k = input(unknown(emptyLedger(), 2, null), 2)
  assert.equal(resolveAttempt(kept.ledger, k, NOW + 9000).replayed, true)
})

test("replay: the same key for another target, decision, figure, scope or flag is a conflict and changes nothing", () => {
  const ledger = unknown(unknown(emptyLedger(), 1, null), 2, null)
  const first = decide(ledger, 1, { decision: "charged", stated: q(500, 200, null) })
  const base = input(ledger, 1, { decision: "charged", stated: q(500, 200, null) })
  const after = first.ledger
  for (const over of [
    { attempt_id: id(2) },
    { decision: "no_charge" as const, stated: null, tokens_accepted: true },
    { stated: q(501, 200, null) },
    { scope: hex(8) },
    { attempt_revision: 5 },
    { ledger_revision: ledger.revision + 1 },
  ])
    throws(() => resolveAttempt(after, { ...base, ...over }, NOW + 9000), "conflict")
  assert.equal(after.records.find((r) => r.id === id(2))!.state, "unknown")
})

test("keep: a key used for a keep cannot be reused for a later decision, and a repeat needs a fresh reading and a fresh key", () => {
  const ledger = unknown(emptyLedger(), 1, null)
  const first = decide(ledger, 1)
  // The same key and the old reading replays. The same key with the NEW reading is another decision and is refused.
  const fresh = input(first.ledger, 1)
  throws(() => resolveAttempt(first.ledger, { ...fresh, key: input(ledger, 1).key }, NOW + 9000), "conflict")
  throws(
    () =>
      resolveAttempt(
        first.ledger,
        { ...fresh, key: input(ledger, 1).key, decision: "charged", stated: q(1, 1, null) },
        NOW + 9000,
      ),
    "conflict",
  )
  // The old reading with a NEW key is stale.
  throws(
    () => resolveAttempt(first.ledger, { ...input(ledger, 1), key: hex(500), receipt_id: rcp(500) }, NOW + 9000),
    "conflict",
  )
  // A fresh reading and a fresh key is accepted, and each keep moves the revision.
  const second = resolveAttempt(first.ledger, { ...fresh, key: hex(501), receipt_id: rcp(501) }, NOW + 9000)
  assert.equal(second.replayed, false)
  assert.ok(second.ledger.revision > first.ledger.revision)
  assert.equal(second.ledger.receipts!.length, 2)
})

test("stale: a changed ledger, a changed attempt, a missing attempt, a reserved attempt and an ended attempt are all refused", () => {
  let ledger = unknown(emptyLedger(), 1, null)
  const reading = input(ledger, 1)
  ledger = open(ledger, 2)
  throws(() => resolveAttempt(ledger, reading, NOW + 9000), "conflict")
  throws(() => decide(ledger, 2), "conflict")
  throws(() => resolveAttempt(ledger, { ...input(ledger, 1), attempt_id: id(3) }, NOW + 9000), "missing")
  const settled = settle(
    ledger,
    id(2),
    { kind: "settled", counted: q(1, 1, 0.00001), basis: "measured" },
    NOW + 8000,
  ).ledger
  throws(() => decide(settled, 2), "conflict")
  const done = decide(settled, 1, { decision: "no_charge", tokens_accepted: true }).ledger
  throws(() => decide(done, 1, { key: hex(77), receipt_id: rcp(77) }), "conflict")
})

test("eviction: the oldest receipts go, are counted, and can neither replay nor authorise another decision, and nothing is dropped", () => {
  let ledger = unknown(emptyLedger(), 1, q(300, 150, 0.00105))
  const first = decide(ledger, 1, { decision: "charged", stated: q(500, 200, null) })
  ledger = first.ledger
  ledger = unknown(ledger, 2, null)
  // Many keeps on the second attempt push the first receipt out.
  for (let i = 0; i < MAX_RECEIPTS + 3; i++)
    ledger = resolveAttempt(
      ledger,
      { ...input(ledger, 2), key: hex(2000 + i), receipt_id: rcp(2000 + i) },
      NOW + 6000 + i,
    ).ledger
  assert.equal(ledger.receipts!.length, MAX_RECEIPTS)
  assert.ok(ledger.receipts_evicted! >= 4, "an eviction was not counted")
  assert.equal(
    ledger.receipts!.some((r) => r.id === first.receipt.id),
    false,
  )
  // The first decision's evidence and applied amount live on the record, not on the receipt.
  const record = ledger.records.find((r) => r.id === id(1))!
  assert.equal(record.state, "resolved")
  assert.deepEqual(record.resolution!.delta.input_tokens, 200)
  // The evicted receipt no longer replays, so the same request is a new decision and finds the attempt already decided.
  throws(
    () =>
      resolveAttempt(ledger, input(first.ledger, 1, { decision: "charged", stated: q(500, 200, null) }), NOW + 9000),
    "conflict",
  )
  reads(ledger)
})

test("compaction: a folded resolved attempt keeps its counted evidence and what the decision applied, and the ledger still reads back", () => {
  let ledger = unknown(emptyLedger(), 1, q(300, 150, 0.00105))
  ledger = decide(ledger, 1, { decision: "charged", stated: q(500, 200, null) }).ledger
  for (let n = 2; n <= MAX_TERMINAL_PER_AGENT + 3; n++)
    ledger = settle(
      open(ledger, n),
      id(n),
      { kind: "settled", counted: q(1, 1, 0.00001), basis: "measured" },
      NOW + 7000 + n,
    ).ledger
  assert.equal(
    ledger.records.some((r) => r.id === id(1)),
    false,
    "the resolved record was not folded",
  )
  const rolled = ledger.rolled.master!
  assert.equal(rolled.resolved!.count, 1)
  assert.equal(rolled.applied!.input_tokens, 200)
  assert.equal(rolled.applied!.output_tokens, 50)
  assert.equal(rolled.resolved!.input_tokens, 300)
  const f = figures(ledger)
  assert.equal(f.resolved.count, 1)
  assert.equal(f.applied.input_tokens, 200)
  reads(ledger)
  // Its receipt is kept, so the audit survives compaction as a receipt and a rolled count.
  assert.equal(ledger.receipts!.length, 1)
})

test("restart: a restart classification and a decision compose, and a classified attempt can be decided", () => {
  let ledger = open(emptyLedger(), 1)
  ledger = classifyRestart(ledger, NOW + 2000).ledger
  assert.equal(ledger.records[0]!.unknown_cause, "restart")
  const out = decide(ledger, 1, { decision: "no_charge", tokens_accepted: true })
  assert.equal(out.ledger.records[0]!.unknown_cause, "restart", "the cause was lost")
  reads(out.ledger)
})

// ---------------------------------------------------------------------------------------------------------------------------
// Revision room at the edge of the safe integers

const edge = (ledger: Ledger, revision: number): Ledger => parseLedger({ ...clone(ledger), revision })

test("room: three increments admit ONE attempt (reserve, end or restart, decision), exactly, and what was admitted can always be decided", () => {
  const at = (back: number) => edge(emptyLedger(), Number.MAX_SAFE_INTEGER - back)
  // The exact boundary: -3 admits, -2 refuses.
  throws(() => open(at(2), 1), "limit")
  const reserved = open(at(3), 1)
  assert.equal(reserved.revision, Number.MAX_SAFE_INTEGER - 2)
  // reserve -> end unknown -> decide, with nothing left over that was not budgeted.
  const ended = settle(
    reserved,
    id(1),
    { kind: "unknown", counted: null, basis: "none", cause: "error" },
    NOW + 2000,
  ).ledger
  const decided = decide(ended, 1, { decision: "no_charge", tokens_accepted: true })
  assert.equal(decided.ledger.records[0]!.state, "resolved")
  assert.equal(decided.ledger.revision, Number.MAX_SAFE_INTEGER)
  // reserve -> restart classification (ONE increment, however many were reserved) -> decide.
  const restarted = classifyRestart(reserved, NOW + 2000).ledger
  assert.equal(restarted.records[0]!.unknown_cause, "restart")
  const viaRestart = decide(restarted, 1, { decision: "charged", stated: q(1, 1, null) })
  assert.equal(viaRestart.ledger.records[0]!.state, "resolved")
  assert.equal(viaRestart.ledger.revision, Number.MAX_SAFE_INTEGER)
  reads(viaRestart.ledger)
})

test("room: what is already outstanding is protected too, so a second attempt is refused before it could strand the first", () => {
  // With a reserved attempt outstanding (it still needs an end and a decision) a second one needs its own three on top.
  const first = open(edge(emptyLedger(), Number.MAX_SAFE_INTEGER - 5), 1)
  throws(() => open(first, 2), "limit")
  const roomy = open(edge(emptyLedger(), Number.MAX_SAFE_INTEGER - 6), 1)
  const both = open(roomy, 2)
  // Everything admitted can be ended, restarted and decided in order.
  const restarted = classifyRestart(both, NOW + 3000).ledger
  const one = decide(restarted, 1, { decision: "no_charge", tokens_accepted: true }).ledger
  const two = decide(one, 2, { decision: "no_charge", tokens_accepted: true })
  assert.equal(
    two.ledger.records.every((r) => r.state === "resolved"),
    true,
  )
  assert.ok(two.ledger.revision <= Number.MAX_SAFE_INTEGER)
})

test("room: an optional keep leaves the room every outstanding attempt needs, and a final decision needs only its own step", () => {
  const reserved = open(edge(emptyLedger(), Number.MAX_SAFE_INTEGER - 3), 1)
  const ended = settle(
    reserved,
    id(1),
    { kind: "unknown", counted: null, basis: "none", cause: "error" },
    NOW + 2000,
  ).ledger
  // revision is MAX-1: one keep would take the last step and leave none for the final decision, so it is refused outright.
  throws(
    () => resolveAttempt(ended, { ...input(ended, 1), key: hex(3000), receipt_id: rcp(3000) }, NOW + 6000),
    "limit",
  )
  const final = resolveAttempt(
    ended,
    { ...input(ended, 1), key: hex(4000), receipt_id: rcp(4000), decision: "no_charge", tokens_accepted: true },
    NOW + 7000,
  )
  assert.equal(final.ledger.records[0]!.state, "resolved")
  // One step earlier a single keep is admitted and the final decision still follows.
  const roomy = settle(
    open(edge(emptyLedger(), Number.MAX_SAFE_INTEGER - 4), 1),
    id(1),
    { kind: "unknown", counted: null, basis: "none", cause: "error" },
    NOW + 2000,
  ).ledger
  const kept = resolveAttempt(roomy, { ...input(roomy, 1), key: hex(3001), receipt_id: rcp(3001) }, NOW + 6000)
  throws(
    () => resolveAttempt(kept.ledger, { ...input(kept.ledger, 1), key: hex(3002), receipt_id: rcp(3002) }, NOW + 6001),
    "limit",
  )
  const done = resolveAttempt(
    kept.ledger,
    { ...input(kept.ledger, 1), key: hex(4001), receipt_id: rcp(4001), decision: "no_charge", tokens_accepted: true },
    NOW + 7000,
  )
  assert.equal(done.ledger.records[0]!.state, "resolved")
})

test("room: a decision on a ledger at the very last revision is refused, and the ledger value is unchanged", () => {
  const ledger = edge(unknown(emptyLedger(), 1, null), Number.MAX_SAFE_INTEGER)
  throws(() => decide(ledger, 1, { decision: "no_charge", tokens_accepted: true }), "limit")
})

// ---------------------------------------------------------------------------------------------------------------------------
// Projection

test("projection: a version 2 ledger projects the newest receipts only, with no key, scope digest or text", () => {
  let ledger = unknown(emptyLedger(), 1, null)
  for (let i = 0; i < 30; i++)
    ledger = resolveAttempt(
      ledger,
      { ...input(ledger, 1), key: hex(5000 + i), receipt_id: rcp(5000 + i) },
      NOW + 6000 + i,
    ).ledger
  const view = projectLedger(ledger, { asSaved: false }) as any
  assert.equal(view.version, 2)
  assert.equal(view.receipts.kept, 30)
  assert.equal(view.receipts.recent.length, 20)
  const text = JSON.stringify(view)
  assert.equal(text.includes(hex(5000)), false, "a key digest was projected")
  assert.equal(text.includes(hex(7)), false, "a scope digest was projected")
  assert.deepEqual(Object.keys(view.receipts.recent[0]).sort(), [
    "agent_id",
    "at",
    "attempt_id",
    "attempt_revision",
    "decision",
    "delta",
    "discrepancy",
    "id",
    "ledger_revision",
    "stated",
    "tokens_accepted",
  ])
})

// ---------------------------------------------------------------------------------------------------------------------------
// Reading back: receipts and records must agree

/** A ledger with one charged decision, one no_charge and a keep, built through the transitions. A second agent has an attempt too. */
function decided(): Ledger {
  let ledger = unknown(unknown(unknown(emptyLedger(), 1, q(300, 150, 0.00105)), 2, null), 3, q(50, 20, 0.0002))
  ledger = settle(
    open(ledger, 4, "worker"),
    id(4),
    { kind: "settled", counted: q(1, 1, 0.00001), basis: "measured" },
    NOW + 3000,
  ).ledger
  ledger = decide(ledger, 3).ledger
  ledger = resolveAttempt(
    ledger,
    { ...input(ledger, 1), key: hex(11), receipt_id: rcp(11), decision: "charged", stated: q(500, 200, null) },
    NOW + 6000,
  ).ledger
  ledger = resolveAttempt(
    ledger,
    { ...input(ledger, 2), key: hex(12), receipt_id: rcp(12), decision: "no_charge", tokens_accepted: true },
    NOW + 6100,
  ).ledger
  return ledger
}
/** A ledger whose resolved record was folded away and whose first receipts were evicted. */
function folded(): Ledger {
  let ledger = unknown(emptyLedger(), 1, q(300, 150, 0.00105))
  ledger = decide(ledger, 1, { decision: "charged", stated: q(500, 200, null) }).ledger
  ledger = unknown(ledger, 2, null)
  for (let i = 0; i < MAX_RECEIPTS + 2; i++)
    ledger = resolveAttempt(
      ledger,
      { ...input(ledger, 2), key: hex(2000 + i), receipt_id: rcp(2000 + i) },
      NOW + 6000 + i,
    ).ledger
  for (let n = 3; n <= MAX_TERMINAL_PER_AGENT + 4; n++)
    ledger = settle(
      open(ledger, n),
      id(n),
      { kind: "settled", counted: q(1, 1, 0.00001), basis: "measured" },
      NOW + 9000 + n,
    ).ledger
  return ledger
}

test("reader: a ledger written by the transitions reads back exactly", () => {
  const ledger = decided()
  reads(ledger)
  assert.equal(ledger.receipts!.length, 3)
  assert.equal(figures(ledger).resolved.count, 2)
  reads(folded())
})

const agg = (count = 0) => ({ count, input_tokens: 0, output_tokens: 0, cost: 0, unpriced: 0, saturated: false })
const resolvedOf = (d: Record<string, any>, decision: string) =>
  d.records.find((r: any) => r.state === "resolved" && r.resolution.decision === decision)
const mutations: Array<[string, RegExp, (d: Record<string, any>) => void, (() => Ledger)?]> = [
  ["a receipt that names another agent", /another agent/, (d) => (d.receipts[1].agent_id = "worker")],
  [
    "a receipt for an attempt that does not exist",
    /is gone|does not exist/,
    (d) => (d.receipts[0].attempt_id = id(99)),
  ],
  [
    "a receipt made on a revision an unknown attempt never has",
    /revision an unknown/,
    (d) => (d.receipts[0].attempt_revision = 7),
  ],
  [
    "a receipt for an attempt that was never unknown",
    /never unknown/,
    (d) => {
      d.receipts[0].attempt_id = id(4)
      d.receipts[0].agent_id = "worker"
    },
  ],
  ["a receipt from after the ledger", /after the ledger/, (d) => (d.receipts[2].ledger_revision = d.revision)],
  [
    "receipt revisions that do not increase",
    /not increasing/,
    (d) => (d.receipts[1].ledger_revision = d.receipts[0].ledger_revision),
  ],
  ["a receipt time that goes backward", /goes backward/, (d) => (d.receipts[2].at = d.receipts[1].at - 1)],
  ["a receipt that repeats another's id", /repeated/, (d) => (d.receipts[1].id = d.receipts[0].id)],
  ["a receipt that repeats another's key", /repeated/, (d) => (d.receipts[1].key = d.receipts[0].key)],
  [
    "a record that names another attempt's receipt",
    /does not match its attempt|name one receipt/,
    (d) => (resolvedOf(d, "charged").resolution.receipt = d.receipts[2].id),
  ],
  [
    "a final receipt whose attempt is still unknown",
    /does not match its attempt/,
    (d) => {
      const r = resolvedOf(d, "no_charge")
      r.state = "unknown"
      r.revision = 2
      delete r.resolution
    },
  ],
  [
    "a final receipt turned into a keep",
    /receipt and its resolved record differ/,
    (d) => (d.receipts[2].decision = "keep_unknown"),
  ],
  ["a final receipt that differs on the statement", /differ/, (d) => (d.receipts[1].stated.input_tokens += 1)],
  ["a final receipt that differs on the delta", /differ/, (d) => (d.receipts[1].delta.input_tokens += 1)],
  [
    "a final receipt that differs on the token decision",
    /differ|token exposure/,
    (d) => (d.receipts[2].tokens_accepted = false),
  ],
  ["a final receipt that differs on the time", /differ/, (d) => (d.receipts[2].at += 1)],
  [
    "a final receipt that differs on the discrepancy",
    /differ/,
    (d) => (d.receipts[1].discrepancy = "lower_than_counted"),
  ],
  [
    "a resolution whose delta is not the one the statement gives",
    /delta is not the one/,
    (d) => (resolvedOf(d, "charged").resolution.delta.input_tokens = 1),
  ],
  [
    "a resolution whose stated figures were changed",
    /delta is not the one/,
    (d) => (resolvedOf(d, "charged").resolution.stated.output_tokens = 100000),
  ],
  [
    "a resolution older than its attempt's end",
    /older than its attempt/,
    (d) => {
      const r = resolvedOf(d, "charged")
      r.resolution.at = r.at
    },
  ],
  [
    "an attestation that carries figures",
    /cannot carry figures/,
    (d) => (resolvedOf(d, "no_charge").resolution.delta.input_tokens = 5),
  ],
  [
    "a keep that follows the final decision",
    /keep follows the final/,
    (d) => {
      const final = d.receipts[1]
      d.revision += 2
      d.receipts.push({
        ...structuredClone(final),
        id: rcp(600),
        key: hex(600),
        decision: "keep_unknown",
        stated: null,
        delta: null,
        ledger_revision: d.revision - 1,
        at: d.receipts[2].at + 5,
      })
    },
  ],
  [
    "a second final decision for one attempt",
    /finalized twice/,
    (d) => {
      const final = d.receipts[1]
      d.revision += 2
      d.receipts.push({
        ...structuredClone(final),
        id: rcp(601),
        key: hex(601),
        ledger_revision: d.revision - 1,
        at: d.receipts[2].at + 5,
      })
    },
  ],
  [
    "a resolved record whose receipt was never made",
    /names a receipt that does not exist/,
    (d) => (resolvedOf(d, "charged").resolution.receipt = rcp(500)),
  ],
  ["older receipts evicted from a list that is not full", /before the list was full/, (d) => (d.receipts_evicted = 3)],
  [
    "more attempts resolved than decisions were made",
    /more attempts were resolved/,
    (d) => (d.receipts_evicted = 0),
    folded,
  ],
  [
    "more decisions than the revision allows",
    /more decisions than the ledger revision/,
    (d) => (d.receipts_evicted = 1_000_000_000),
    folded,
  ],
  [
    "resolved and applied counted differently",
    /counts resolved and applied differently/,
    (d) => (d.rolled.master.applied = agg(0)),
    folded,
  ],
]
for (const [what, why, edit, build] of mutations)
  test(`reader: ${what} refuses the whole ledger`, () => {
    const raw = clone((build ?? decided)())
    edit(raw)
    assert.throws(
      () => parseLedger(raw),
      (error) => error instanceof LedgerError && error.code === "invalid" && why.test(error.message),
      what,
    )
  })

test("reader: a legitimate evicted receipt and a folded record are accepted and never resurrected", () => {
  let ledger = unknown(emptyLedger(), 1, q(300, 150, 0.00105))
  ledger = decide(ledger, 1, { decision: "charged", stated: q(500, 200, null) }).ledger
  ledger = unknown(ledger, 2, null)
  for (let i = 0; i < MAX_RECEIPTS + 2; i++)
    ledger = resolveAttempt(
      ledger,
      { ...input(ledger, 2), key: hex(2000 + i), receipt_id: rcp(2000 + i) },
      NOW + 6000 + i,
    ).ledger
  for (let n = 3; n <= MAX_TERMINAL_PER_AGENT + 4; n++)
    ledger = settle(
      open(ledger, n),
      id(n),
      { kind: "settled", counted: q(1, 1, 0.00001), basis: "measured" },
      NOW + 9000 + n,
    ).ledger
  assert.ok(ledger.receipts_evicted! > 0)
  assert.equal(
    ledger.records.some((r) => r.id === id(1)),
    false,
    "the resolved record was kept after folding",
  )
  reads(ledger)
  assert.equal(
    ledger.receipts!.some((r) => r.attempt_id === id(1)),
    false,
    "an evicted receipt came back",
  )
})

test("clock: a wall clock that moves backward never writes a decision older than the attempt or the last receipt", () => {
  let ledger = unknown(emptyLedger(), 1, null)
  const first = resolveAttempt(ledger, { ...input(ledger, 1), key: hex(31), receipt_id: rcp(31) }, NOW + 90_000)
  ledger = first.ledger
  const back = resolveAttempt(
    ledger,
    { ...input(ledger, 1), key: hex(32), receipt_id: rcp(32), decision: "no_charge", tokens_accepted: true },
    5,
  )
  assert.ok(back.receipt.at >= first.receipt.at, "the receipt time went backward")
  assert.ok(back.ledger.records[0]!.resolution!.at >= first.receipt.at)
  reads(back.ledger)
})

test("receipts returned are copies: changing one changes neither the ledger nor a later replay", () => {
  const ledger = unknown(emptyLedger(), 1, q(300, 150, 0.00105))
  const request = input(ledger, 1, { decision: "charged", stated: q(500, 200, null) })
  const first = resolveAttempt(ledger, request, NOW + 5000)
  first.receipt.delta!.input_tokens = 999999
  first.receipt.stated!.output_tokens = 1
  first.delta!.input_tokens = 7
  assert.equal(first.ledger.receipts![0]!.delta!.input_tokens, 200)
  const again = resolveAttempt(first.ledger, request, NOW + 6000)
  assert.equal(again.replayed, true)
  assert.equal(again.receipt.delta!.input_tokens, 200)
  again.receipt.delta!.input_tokens = 5
  again.delta!.output_tokens = 5
  assert.equal(first.ledger.receipts![0]!.delta!.input_tokens, 200)
  assert.equal(first.ledger.receipts![0]!.delta!.output_tokens, 50)
  assert.notEqual(again.receipt, first.ledger.receipts![0])
})

// ---------------------------------------------------------------------------------------------------------------------------
// Folded and evicted receipts

/** Attempt 1 is decided (a keep, then a final) and then folded away. The worker folded only ordinary outcomes. */
function foldedWithReceipts(): Ledger {
  let ledger = unknown(emptyLedger(), 1, q(300, 150, 0.00105))
  ledger = decide(ledger, 1).ledger
  ledger = resolveAttempt(
    ledger,
    { ...input(ledger, 1), key: hex(21), receipt_id: rcp(21), decision: "charged", stated: q(500, 200, null) },
    NOW + 6000,
  ).ledger
  for (let n = 2; n <= MAX_TERMINAL_PER_AGENT + 3; n++)
    ledger = settle(
      open(ledger, n),
      id(n),
      { kind: "settled", counted: q(1, 1, 0.00001), basis: "measured" },
      NOW + 7000 + n,
    ).ledger
  for (let n = 200; n <= 200 + MAX_TERMINAL_PER_AGENT + 3; n++)
    ledger = settle(
      open(ledger, n, "worker"),
      id(n),
      { kind: "settled", counted: q(1, 1, 0.00001), basis: "measured" },
      NOW + 9000 + n,
    ).ledger
  return ledger
}

test("folded receipts: a decided attempt that was folded away leaves its receipts, and the ledger reads back", () => {
  const ledger = foldedWithReceipts()
  assert.equal(
    ledger.records.some((r) => r.id === id(1)),
    false,
  )
  assert.equal(ledger.receipts!.length, 2)
  assert.equal(ledger.rolled.master!.resolved!.count, 1)
  assert.equal(ledger.rolled.worker!.resolved, undefined)
  reads(ledger)
})

const foldedMutations: Array<[string, RegExp, (d: Record<string, any>) => void]> = [
  ["a kept keep whose later final decision is missing", /lost the final decision/, (d) => d.receipts.pop()],
  [
    "receipts for a folded attempt under an owner that folded only ordinary outcomes",
    /folded no resolved attempt/,
    (d) => d.receipts.forEach((r: any) => (r.agent_id = "worker")),
  ],
  [
    "more folded attempts named than the owner folded",
    /more attempts are named than the owner folded/,
    (d) => {
      const [keep, final] = d.receipts
      d.revision += 4
      d.receipts.push(
        {
          ...structuredClone(keep),
          id: rcp(700),
          key: hex(700),
          attempt_id: id(99),
          ledger_revision: d.revision - 3,
          at: final.at + 10,
        },
        {
          ...structuredClone(final),
          id: rcp(701),
          key: hex(701),
          attempt_id: id(99),
          ledger_revision: d.revision - 2,
          at: final.at + 20,
        },
      )
    },
  ],
  [
    "a folded attempt with a receipt made on another revision",
    /revision an unknown attempt never has/,
    (d) => (d.receipts[0].attempt_revision = 3),
  ],
  [
    "a folded attempt's final that attests no charge without accepting the tokens",
    /token exposure/,
    (d) => {
      d.receipts[1].decision = "no_charge"
      d.receipts[1].stated = null
      d.receipts[1].delta = null
      d.receipts[1].tokens_accepted = false
    },
  ],
  [
    "a keep that carries a discrepancy",
    /Only a charge can differ/,
    (d) => (d.receipts[0].discrepancy = "lower_than_counted"),
  ],
  [
    "a delta larger than the statement",
    /cannot exceed the statement/,
    (d) => (d.receipts[1].delta.input_tokens = 9999),
  ],
  [
    "a keep that follows a final for a folded attempt",
    /keep follows the final/,
    (d) => {
      const final = d.receipts[1]
      d.revision += 2
      d.receipts.push({
        ...structuredClone(d.receipts[0]),
        id: rcp(702),
        key: hex(702),
        ledger_revision: d.revision - 1,
        at: final.at + 5,
      })
    },
  ],
  [
    "a second final for a folded attempt",
    /finalized twice/,
    (d) => {
      const final = d.receipts[1]
      d.revision += 2
      d.receipts.push({
        ...structuredClone(final),
        id: rcp(703),
        key: hex(703),
        ledger_revision: d.revision - 1,
        at: final.at + 5,
      })
    },
  ],
]
for (const [what, why, edit] of foldedMutations)
  test(`folded receipts: ${what} refuses the whole ledger`, () => {
    const raw = clone(foldedWithReceipts())
    edit(raw)
    assert.throws(
      () => parseLedger(raw),
      (error) => error instanceof LedgerError && error.code === "invalid" && why.test(error.message),
      what,
    )
  })

test("retained receipts: a keep older than its attempt's ending is refused", () => {
  const raw = clone(decided())
  const keep = raw.receipts[0]
  const record = raw.records.find((r: any) => r.id === keep.attempt_id)
  keep.at = record.ended_at - 1
  assert.ok(keep.at >= raw.since)
  throws(() => parseLedger(raw), "invalid")
})

test("evicted receipts: a kept keep whose final decision was evicted first is refused, and a normal eviction is accepted", () => {
  const base = folded()
  assert.ok(base.receipts_evicted! > 0)
  reads(base)
  const done = resolveAttempt(
    base,
    { ...input(base, 2), key: hex(800), receipt_id: rcp(800), decision: "no_charge", tokens_accepted: true },
    NOW + 90_000,
  ).ledger
  reads(done)
  const bad = clone(done)
  const n = bad.receipts.length
  const last = bad.receipts[n - 1]
  bad.receipts[n - 1] = {
    ...structuredClone(bad.receipts[n - 2]),
    id: rcp(801),
    key: hex(801),
    ledger_revision: last.ledger_revision,
    at: last.at,
  }
  throws(() => parseLedger(bad), "invalid")
})

test("final receipts: no more are kept than attempts were resolved", () => {
  const raw = clone(decided())
  raw.records.find((r: any) => r.state === "resolved" && r.resolution.decision === "no_charge").resolution.receipt =
    raw.receipts[1].id
  throws(() => parseLedger(raw), "invalid")
})
