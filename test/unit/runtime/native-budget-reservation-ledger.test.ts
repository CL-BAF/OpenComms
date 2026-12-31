/**
 * OC21-A30 P5-S1A · CP1: the attempt ledger as a pure value. No file, no clock, no network, no runtime.
 *
 * Proved here: bounded transitions, exact roll up, restart classification, estimate-not-bound holds, the strict codec and the
 * figures that keep measured, partial, estimated, held, unknown, rejected and no_call apart without ever turning an unknown cost into
 * zero, and without ever claiming an exact sum that overflowed.
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import {
  DEFAULT_EXPOSURE_OUTPUT,
  LedgerError,
  MAX_TERMINAL_PER_AGENT,
  MAX_TERMINAL_TOTAL,
  MAX_UNRESOLVED_PER_AGENT,
  MAX_UNRESOLVED_TOTAL,
  classifyRestart,
  emptyLedger,
  exposureOf,
  figures,
  noCall,
  parseLedger,
  reserve,
  settle,
  type Basis,
  type Ledger,
  type Price,
  type Quantity,
  type ReserveSpec,
} from "../../../src/runtime/budget-ledger.js"

const PRICE: Price = { input_per_mtok: 1, output_per_mtok: 5 }
const id = (n: number) => "att_" + n.toString(16).padStart(32, "0")
const q = (input: number, output: number, cost: number | null): Quantity => ({
  input_tokens: input,
  output_tokens: output,
  cost,
})
const spec = (n: number, over: Partial<ReserveSpec> = {}): ReserveSpec => ({
  id: id(n),
  agent_id: "master",
  turn_id: "trn_a",
  purpose: "step",
  retry: 0,
  provider: "fake",
  model: "m",
  destination: "d".repeat(16),
  price: PRICE,
  exposure: q(300, 150, 0.00105),
  ...over,
})
const NOW = 1_800_000_000_000
const add = (ledger: Ledger, n: number, over: Partial<ReserveSpec> = {}) => reserve(ledger, spec(n, over), NOW + n)
const ok = (cost: number | null = 0.00105, basis: Basis = "measured") => ({
  kind: "settled" as const,
  counted: q(300, 150, cost),
  basis,
})
const throws = (fn: () => unknown, code: string) =>
  assert.throws(fn, (error) => error instanceof LedgerError && error.code === code)
const clone = (value: unknown) => JSON.parse(JSON.stringify(value)) as Record<string, any>
const readsBack = (ledger: Ledger, ids?: string[]) =>
  assert.deepEqual(
    parseLedger(clone(ledger), ids ? new Set(ids) : undefined),
    ledger,
    "a valid ledger did not read back",
  )

test("reserve: the first reservation starts the ledger, issues sequences per agent and keeps ids unique", () => {
  const first = add(emptyLedger(), 1)
  assert.equal(first.ledger.since, NOW + 1)
  assert.equal(first.record.seq, 1)
  assert.equal(first.record.state, "reserved")
  assert.equal(first.record.revision, 1)
  const second = add(first.ledger, 2)
  const other = add(second.ledger, 3, { agent_id: "worker" })
  assert.deepEqual([second.record.seq, other.record.seq], [2, 1])
  assert.equal(other.ledger.since, NOW + 1, "the start moved")
  assert.equal(other.ledger.revision, 3)
  readsBack(other.ledger)
  throws(() => add(other.ledger, 1), "conflict")
  throws(() => reserve(other.ledger, spec(4, { id: "bad" }), NOW), "invalid")
  throws(() => reserve(other.ledger, spec(4, { exposure: q(-1, 0, 0) }), NOW), "invalid")
  throws(() => reserve(other.ledger, spec(4, { exposure: q(1.5, 0, 0) }), NOW), "invalid")
  throws(() => reserve(other.ledger, spec(4, { price: { input_per_mtok: -1, output_per_mtok: 1 } }), NOW), "invalid")
  throws(() => reserve(other.ledger, spec(4), -1), "invalid")
})

test("reserve: the admission price is a frozen copy, and a missing price never carries a number", () => {
  const price = { input_per_mtok: 1, output_per_mtok: 5 }
  const first = add(emptyLedger(), 1, { price })
  price.input_per_mtok = 999
  assert.equal(first.record.price!.input_per_mtok, 1, "the price was an alias of the caller's object")
  throws(() => add(emptyLedger(), 2, { price: null, exposure: q(1, 1, 0) }), "invalid")
  assert.equal(add(emptyLedger(), 3, { price: null, exposure: q(1, 1, null) }).record.exposure.cost, null)
})

test("reserve: a bound is refused before the excess, per agent and in all", () => {
  let ledger = emptyLedger()
  for (let n = 1; n <= MAX_UNRESOLVED_PER_AGENT; n++) ledger = add(ledger, n).ledger
  const refused = ledger
  throws(() => add(ledger, 999), "limit")
  assert.equal(ledger, refused, "a refused reserve changed the ledger")
  assert.equal(add(ledger, 999, { agent_id: "other" }).record.seq, 1, "another agent was refused too")
  let wide = emptyLedger()
  for (let n = 1; n <= MAX_UNRESOLVED_TOTAL; n++) wide = add(wide, n, { agent_id: `a${n % 16}` }).ledger
  throws(() => add(wide, 9999, { agent_id: "a99" }), "limit")
  readsBack(wide)
})

test("settle: measured, partial and estimated are kept apart, a rejection counts no use, and a replay changes nothing", () => {
  let ledger = emptyLedger()
  for (let n = 1; n <= 4; n++) ledger = add(ledger, n).ledger
  const a = settle(ledger, id(1), ok(), NOW + 10)
  const b = settle(a.ledger, id(2), ok(0.1, "estimated"), NOW + 11)
  const p = settle(b.ledger, id(3), ok(0.2, "partial"), NOW + 11)
  const c = settle(p.ledger, id(4), { kind: "rejected", counted: q(0, 0, 0) }, NOW + 12)
  assert.deepEqual(
    [a.record.revision, a.record.basis, b.record.basis, p.record.basis, c.record.basis],
    [2, "measured", "estimated", "partial", "none"],
  )
  const f = figures(c.ledger)
  assert.deepEqual([f.measured.count, f.partial.count, f.estimated.count, f.rejected, f.held.count], [1, 1, 1, 1, 0])
  readsBack(c.ledger)
  const replay = settle(c.ledger, id(1), ok(), NOW + 99)
  assert.equal(replay.replayed, true)
  assert.equal(replay.ledger, c.ledger, "a replay rewrote the ledger")
  throws(() => settle(c.ledger, id(1), ok(0.00105, "estimated"), NOW), "conflict")
  throws(() => settle(c.ledger, id(1), { kind: "settled", counted: q(1, 1, 0), basis: "measured" }, NOW), "conflict")
  throws(() => settle(c.ledger, id(1), { kind: "unknown", counted: null }, NOW), "conflict")
  throws(() => settle(c.ledger, id(77), ok(), NOW), "missing")
  const open = add(emptyLedger(), 1).ledger
  throws(() => settle(open, id(1), { kind: "settled", counted: null }, NOW), "invalid")
  throws(() => settle(open, id(1), { kind: "settled", counted: q(1, 1, 0), basis: "none" }, NOW), "invalid")
  throws(() => settle(open, id(1), { kind: "rejected", counted: q(5, 0, 0) }, NOW), "invalid")
  throws(() => settle(open, id(1), { kind: "unknown", counted: null, basis: "measured" }, NOW), "invalid")
})

test("settle: complete usage followed by an error is an unknown outcome that stays measured, and a conflicting replay cannot erase that", () => {
  const start = add(emptyLedger(), 1).ledger
  const unknown = settle(
    start,
    id(1),
    { kind: "unknown", counted: q(120, 30, 0.00027), basis: "measured", cause: "error" },
    NOW + 1,
  )
  assert.deepEqual(
    [unknown.record.state, unknown.record.basis, unknown.record.unknown_cause],
    ["unknown", "measured", "error"],
  )
  readsBack(unknown.ledger)
  assert.equal(
    settle(
      unknown.ledger,
      id(1),
      { kind: "unknown", counted: q(120, 30, 0.00027), basis: "measured", cause: "error" },
      NOW,
    ).replayed,
    true,
  )
  throws(
    () =>
      settle(
        unknown.ledger,
        id(1),
        { kind: "unknown", counted: q(120, 30, 0.00027), basis: "estimated", cause: "error" },
        NOW,
      ),
    "conflict",
  )
  throws(
    () =>
      settle(
        unknown.ledger,
        id(1),
        { kind: "unknown", counted: q(999, 30, 0.00027), basis: "measured", cause: "error" },
        NOW,
      ),
    "conflict",
  )
  throws(
    () =>
      settle(
        unknown.ledger,
        id(1),
        { kind: "unknown", counted: q(120, 30, 0.00027), basis: "measured", cause: "stream" },
        NOW,
      ),
    "conflict",
  )
  throws(() => settle(unknown.ledger, id(1), ok(), NOW), "conflict")
  // Partial evidence, an estimate and nothing observed are three more distinct facts.
  const partial = settle(start, id(1), { kind: "unknown", counted: q(120, 30, 0.00027), basis: "partial" }, NOW)
  const estimated = settle(start, id(1), { kind: "unknown", counted: q(120, 30, 0.00027) }, NOW)
  const bare = settle(start, id(1), { kind: "unknown", counted: null }, NOW)
  assert.deepEqual(
    [partial.record.basis, estimated.record.basis, bare.record.basis, bare.record.counted],
    ["partial", "estimated", "none", null],
  )
  assert.equal(bare.record.unknown_cause, "stream")
})

test("no_call: it needs an affirmative proof, only from reserved, and only the live process can say it", () => {
  const start = add(emptyLedger(), 1).ledger
  throws(() => noCall(start, id(1), "maybe" as never, NOW), "proof")
  throws(() => noCall(start, id(1), undefined as never, NOW), "proof")
  const ended = noCall(start, id(1), "denied", NOW + 1)
  assert.deepEqual(
    [ended.record.state, ended.record.proof, ended.record.counted, ended.record.basis],
    ["no_call", "denied", null, "none"],
  )
  readsBack(ended.ledger)
  assert.equal(noCall(ended.ledger, id(1), "denied", NOW).replayed, true)
  throws(() => noCall(ended.ledger, id(1), "cancelled", NOW), "conflict")
  throws(() => noCall(settle(start, id(1), ok(), NOW).ledger, id(1), "denied", NOW), "conflict")
  throws(
    () => noCall(settle(start, id(1), { kind: "unknown", counted: null }, NOW).ledger, id(1), "denied", NOW),
    "conflict",
  )
  throws(() => noCall(start, id(5), "denied", NOW), "missing")
})

test("restart: every reserved record becomes unknown with its cause, nothing is forgiven, and it is idempotent", () => {
  let ledger = emptyLedger()
  for (let n = 1; n <= 4; n++) ledger = add(ledger, n).ledger
  ledger = settle(ledger, id(1), ok(), NOW).ledger
  ledger = noCall(ledger, id(2), "never_started", NOW).ledger
  const restarted = classifyRestart(ledger, NOW + 5)
  assert.equal(restarted.changed, 2)
  const byId = new Map(restarted.ledger.records.map((r) => [r.id, r]))
  assert.deepEqual([byId.get(id(1))!.state, byId.get(id(2))!.state], ["settled", "no_call"])
  for (const n of [3, 4]) {
    const r = byId.get(id(n))!
    assert.deepEqual(
      [r.state, r.unknown_cause, r.counted, r.basis, r.revision],
      ["unknown", "restart", null, "none", 2],
    )
  }
  readsBack(restarted.ledger)
  const again = classifyRestart(restarted.ledger, NOW + 9)
  assert.equal(again.changed, 0)
  assert.equal(again.ledger, restarted.ledger)
  assert.equal(figures(restarted.ledger).unknown.count, 2)
})

test("compact: terminal records are bounded, folded once, and unresolved ones are never evicted, in any interleaving", () => {
  let ledger = emptyLedger()
  const total = { input: 0, output: 0, cost: 0, count: 0 }
  // Unresolved records first and in the middle, so that they must survive every roll up.
  ledger = add(ledger, 1_000_000).ledger
  for (let n = 1; n <= MAX_TERMINAL_PER_AGENT + 40; n++) {
    ledger = add(ledger, n).ledger
    if (n === 30) {
      ledger = add(ledger, 1_000_001).ledger
      ledger = settle(ledger, id(1_000_001), { kind: "unknown", counted: q(1, 1, 0), basis: "measured" }, NOW).ledger
    }
    ledger = settle(
      ledger,
      id(n),
      {
        kind: "settled",
        counted: q(n, 2 * n, n / 1e6),
        basis: n % 3 === 0 ? "partial" : n % 2 === 0 ? "measured" : "estimated",
      },
      NOW + n,
    ).ledger
    total.input += n
    total.output += 2 * n
    total.cost += n / 1e6
    total.count++
  }
  assert.equal(ledger.records.filter((r) => r.state === "settled").length, MAX_TERMINAL_PER_AGENT)
  assert.deepEqual(
    ledger.records
      .filter((r) => r.state === "reserved" || r.state === "unknown")
      .map((r) => r.id)
      .sort(),
    [id(1_000_000), id(1_000_001)].sort(),
    "an unresolved record was evicted",
  )
  const f = figures(ledger)
  const sum = (key: "input_tokens" | "output_tokens" | "count") => f.measured[key] + f.partial[key] + f.estimated[key]
  assert.equal(sum("count"), total.count, "a record was lost or counted twice by the roll up")
  assert.equal(sum("input_tokens"), total.input)
  assert.equal(sum("output_tokens"), total.output)
  assert.ok(Math.abs(f.measured.cost + f.partial.cost + f.estimated.cost - total.cost) < 1e-12)
  assert.equal(f.rolled_attempts, 40)
  readsBack(ledger)
  // The sequence survives the roll up: a new attempt never reuses a number.
  assert.equal(add(ledger, 2_000_000).record.seq, MAX_TERMINAL_PER_AGENT + 40 + 3)
  // A late duplicate settlement for a record that was folded away is a stale one: it finds nothing and debits nothing.
  const before = figures(ledger)
  throws(() => settle(ledger, id(1), ok(), NOW), "missing")
  assert.deepEqual(figures(ledger), before)
})

test("compact: the global terminal bound holds across many agents", () => {
  let ledger = emptyLedger()
  const agents = Math.ceil((MAX_TERMINAL_TOTAL + 200) / MAX_TERMINAL_PER_AGENT) + 1
  let n = 0
  for (let a = 0; a < agents; a++)
    for (let k = 0; k < MAX_TERMINAL_PER_AGENT; k++) {
      n++
      ledger = add(ledger, n, { agent_id: `agent${a}` }).ledger
      ledger = settle(ledger, id(n), ok(), NOW).ledger
    }
  assert.equal(ledger.records.filter((r) => r.state === "settled").length, MAX_TERMINAL_TOTAL)
  const f = figures(ledger)
  assert.equal(f.measured.count, n, "the roll up lost attempts")
  assert.equal(f.rolled_attempts, n - MAX_TERMINAL_TOTAL)
  readsBack(ledger)
})

test("figures: every kind stays apart, an unknown cost is never zero, and held amounts are never counted usage", () => {
  let ledger = emptyLedger()
  for (let k = 1; k <= 7; k++)
    ledger = add(ledger, k, k === 5 ? { price: null, exposure: q(100, 50, null) } : {}).ledger
  ledger = settle(ledger, id(1), ok(), NOW).ledger
  ledger = settle(ledger, id(2), { kind: "settled", counted: q(7, 3, 0.1), basis: "estimated" }, NOW).ledger
  ledger = settle(
    ledger,
    id(3),
    { kind: "unknown", counted: q(120, 30, 0.00027), basis: "measured", cause: "error" },
    NOW,
  ).ledger
  ledger = noCall(ledger, id(4), "prepare_failed", NOW).ledger
  ledger = settle(ledger, id(6), { kind: "rejected", counted: q(0, 0, 0) }, NOW).ledger
  const f = figures(ledger)
  assert.deepEqual([f.measured.count, f.partial.count, f.estimated.count], [1, 0, 1])
  assert.deepEqual([f.rejected, f.no_call], [1, 1])
  // Held: records 5 and 7 are still reserved, 5 has no complete price. None of it is in the counted figures.
  assert.deepEqual([f.held.count, f.held.unpriced], [2, 1])
  assert.equal(f.held.input_tokens, 300 + 100)
  assert.equal(f.measured.input_tokens + f.estimated.input_tokens, 300 + 7)
  // Unknown: the observed 120 and 30 are counted (already in usage), and the WHOLE estimate stays held, never reduced by them.
  assert.equal(f.unknown.count, 1)
  assert.equal(f.unknown.basis.measured, 1)
  assert.equal(f.unknown.counted.input_tokens, 120)
  assert.equal(f.unknown.hold.input_tokens, 300)
  assert.equal(f.unknown.hold.output_tokens, 150)
  assert.equal(f.unknown.hold.cost, 0.00105)
  // An unpriced settled attempt adds nothing to the known cost and is counted apart.
  let priced = add(emptyLedger(), 1, { price: null, exposure: q(1, 1, null) }).ledger
  priced = settle(priced, id(1), { kind: "settled", counted: q(7, 3, null), basis: "estimated" }, NOW).ledger
  const g = figures(priced).estimated
  assert.deepEqual([g.count, g.unpriced, g.cost], [1, 1, 0])
})

test("figures: a free rate pair is a known zero and a missing price is not", () => {
  let ledger = emptyLedger()
  ledger = add(ledger, 1, { price: { input_per_mtok: 0, output_per_mtok: 0 }, exposure: q(10, 10, 0) }).ledger
  ledger = add(ledger, 2, { price: null, exposure: q(10, 10, null) }).ledger
  ledger = settle(ledger, id(1), { kind: "settled", counted: q(10, 10, 0), basis: "measured" }, NOW).ledger
  ledger = settle(ledger, id(2), { kind: "settled", counted: q(10, 10, null), basis: "measured" }, NOW).ledger
  const f = figures(ledger)
  assert.deepEqual([f.measured.count, f.measured.unpriced, f.measured.cost], [2, 1, 0])
  readsBack(ledger)
})

test("figures: two uses of 300 in and 150 out at 1 and 5 per million are 0.0021", () => {
  let ledger = emptyLedger()
  for (const n of [1, 2]) {
    ledger = add(ledger, n).ledger
    ledger = settle(ledger, id(n), ok(), NOW).ledger
  }
  const f = figures(ledger)
  assert.ok(Math.abs(f.measured.cost - 0.0021) < 1e-12)
  assert.equal(f.measured.unpriced, 0)
})

test("figures: an overflowing sum keeps the finite subtotal, is marked unpriced or saturated, and is never claimed exact", () => {
  const huge = Number.MAX_VALUE / 1.5
  let ledger = emptyLedger()
  for (const n of [1, 2, 3])
    ledger = add(ledger, n, { exposure: q(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, huge) }).ledger
  const exposure = exposureOf(ledger, "master")
  assert.deepEqual([exposure.input_tokens, exposure.saturated], [Number.MAX_SAFE_INTEGER, true])
  assert.ok(Number.isFinite(exposure.cost), "an overflowing cost became infinite")
  assert.equal(exposure.cost, huge, "the finite subtotal was lost")
  assert.equal(exposure.unpriced, 2, "the cost that did not fit was not counted as unpriced")
  assert.equal(exposure.count, 3)
  const held = figures(ledger).held
  assert.deepEqual([held.saturated, held.unpriced, Number.isFinite(held.cost)], [true, 2, true])
  for (const n of [1, 2, 3])
    ledger = settle(
      ledger,
      id(n),
      { kind: "settled", counted: q(Number.MAX_SAFE_INTEGER, 1, huge), basis: "measured" },
      NOW,
    ).ledger
  const measured = figures(ledger).measured
  assert.deepEqual(
    [measured.saturated, measured.unpriced, Number.isFinite(measured.cost), measured.count],
    [true, 2, true, 3],
  )
  readsBack(ledger)
  // The old safe integer edges are exact and are not marked saturated until a sum reaches them.
  const edge = add(emptyLedger(), 9, { exposure: q(Number.MAX_SAFE_INTEGER, 0, 0) }).ledger
  assert.equal(exposureOf(edge, "master").saturated, false)
  assert.equal(exposureOf(edge, "master").input_tokens, Number.MAX_SAFE_INTEGER)
  throws(() => add(emptyLedger(), 10, { exposure: q(Number.MAX_SAFE_INTEGER + 1, 0, 0) }), "invalid")
})

test("exposure: the gated attempt does not deny itself, an unknown keeps its whole estimate and an unpriced one is counted apart", () => {
  let ledger = emptyLedger()
  ledger = add(ledger, 1).ledger
  ledger = add(ledger, 2, { price: null, exposure: q(100, 50, null) }).ledger
  ledger = add(ledger, 3).ledger
  ledger = settle(
    ledger,
    id(3),
    { kind: "unknown", counted: q(250, 140, 0.00095), basis: "measured", cause: "stream" },
    NOW,
  ).ledger
  const all = exposureOf(ledger, "master")
  assert.deepEqual([all.count, all.unpriced], [3, 1])
  assert.equal(all.input_tokens, 300 + 100 + 300)
  const except = exposureOf(ledger, "master", id(1))
  assert.equal(except.count, 2)
  assert.equal(except.input_tokens, 400)
  assert.deepEqual(exposureOf(ledger, "nobody"), {
    input_tokens: 0,
    output_tokens: 0,
    cost: 0,
    unpriced: 0,
    count: 0,
    saturated: false,
  })
  assert.ok(DEFAULT_EXPOSURE_OUTPUT > 0)
})

// ---------------------------------------------------------------------------------------------------------------------------
// The codec

const full = (): Ledger => {
  let ledger = emptyLedger()
  for (let n = 1; n <= 5; n++) ledger = add(ledger, n, n === 5 ? { agent_id: "worker" } : {}).ledger
  ledger = settle(ledger, id(1), ok(), NOW).ledger
  ledger = settle(
    ledger,
    id(2),
    { kind: "unknown", counted: q(1, 1, 0), basis: "measured", cause: "write" },
    NOW,
  ).ledger
  ledger = noCall(ledger, id(3), "denied", NOW).ledger
  return ledger
}
const withFolded = (): Ledger => {
  let ledger = emptyLedger()
  for (let n = 1; n <= MAX_TERMINAL_PER_AGENT + 3; n++) {
    ledger = add(ledger, n).ledger
    ledger = settle(ledger, id(n), ok(), NOW).ledger
  }
  return ledger
}

test("codec: a ledger round trips through JSON exactly and is accepted with its agent identities", () => {
  readsBack(full(), ["master", "worker"])
  readsBack(withFolded(), ["master"])
  assert.deepEqual(parseLedger(clone(emptyLedger())), emptyLedger())
})

function zero() {
  return { count: 0, input_tokens: 0, output_tokens: 0, cost: 0, unpriced: 0, saturated: false }
}

for (const [what, break_] of [
  ["a version it does not know", (l: any) => (l.version = 2)],
  ["a missing version", (l: any) => delete l.version],
  ["an unknown ledger field", (l: any) => (l.future = true)],
  ["an unknown record field", (l: any) => (l.records[0].extra = 1)],
  ["a record that lacks a field", (l: any) => delete l.records[0].counted],
  ["an unknown field inside a quantity", (l: any) => (l.records[0].exposure.reasoning = 1)],
  ["an unknown field inside a price", (l: any) => (l.records[0].price.cache = 1)],
  ["a repeated id", (l: any) => (l.records[1].id = l.records[0].id)],
  ["an id that is not an attempt id", (l: any) => (l.records[0].id = "att_zz")],
  ["a record out of order", (l: any) => (l.records[1].seq = 1)],
  ["a sequence behind its records", (l: any) => (l.seqs.master = 1)],
  ["an unknown state", (l: any) => (l.records[0].state = "forgiven")],
  ["a revision that does not match its state", (l: any) => (l.records[0].revision = 1)],
  ["a negative token count", (l: any) => (l.records[0].exposure.input_tokens = -1)],
  ["a fractional token count", (l: any) => (l.records[0].counted.output_tokens = 1.5)],
  ["an unsafe token count", (l: any) => (l.records[0].counted.input_tokens = Number.MAX_SAFE_INTEGER + 2)],
  ["a cost that is not a number", (l: any) => (l.records[0].counted.cost = "x")],
  ["a cost with no price behind it", (l: any) => ((l.records[0].price = null), (l.records[0].exposure.cost = 0.1))],
  ["a settled record that counted nothing", (l: any) => (l.records[0].counted = null)],
  ["a settled record with no basis", (l: any) => (l.records[0].basis = "none")],
  ["an unknown basis", (l: any) => (l.records[0].basis = "guessed")],
  ["a reserved record that carries an outcome", (l: any) => (l.records[3].proof = "denied")],
  ["a reserved record with a basis", (l: any) => (l.records[3].basis = "measured")],
  ["a no_call record with no proof", (l: any) => (l.records[2].proof = null)],
  [
    "a no_call record that counted usage",
    (l: any) => (l.records[2].counted = { input_tokens: 1, output_tokens: 1, cost: 0 }),
  ],
  ["an unknown record with no cause", (l: any) => (l.records[1].unknown_cause = null)],
  ["an unknown record that counted but has no basis", (l: any) => (l.records[1].basis = "none")],
  ["a record that ended before it began", (l: any) => (l.records[0].ended_at = l.records[0].at - 1)],
  ["a record older than the ledger", (l: any) => (l.since = l.records[0].at + 1)],
  ["a bad rolled aggregate", (l: any) => (l.rolled.master = { measured: { count: -1 } })],
  ["attempts but no start", (l: any) => (l.since = 0)],
  ["a start but no attempts", () => undefined],
] as const)
  test(`codec: ${what} refuses the whole ledger`, () => {
    if (what === "a start but no attempts") {
      const raw = clone(emptyLedger())
      raw["since"] = 5
      assert.throws(() => parseLedger(raw), LedgerError)
      return
    }
    const raw = clone(full())
    ;(break_ as (l: any) => void)(raw)
    assert.throws(
      () => parseLedger(raw),
      (error) => error instanceof LedgerError,
    )
  })

test("codec: a removed record, interior or last, or a doctored total, is caught by the attempts issued", () => {
  const interior = clone(full())
  interior.records.splice(1, 1)
  assert.throws(
    () => parseLedger(interior),
    (e) => e instanceof LedgerError && /issued/.test(e.message),
    "an interior record disappeared",
  )
  const lastOne = clone(full())
  lastOne.records.splice(3, 1) // the last record of master (id 4), counters unchanged
  assert.throws(
    () => parseLedger(lastOne),
    (e) => e instanceof LedgerError && /issued/.test(e.message),
    "the last record disappeared",
  )
  const unresolved = clone(full())
  unresolved.records = unresolved.records.filter((r: any) => r.state !== "unknown")
  assert.throws(() => parseLedger(unresolved), LedgerError, "an unresolved record was removed")
  const folded = clone(withFolded())
  folded.rolled.master.measured.count -= 1
  assert.throws(() => parseLedger(folded), LedgerError, "a doctored rolled count")
  const extra = clone(withFolded())
  extra.rolled.master.no_call = 1
  assert.throws(() => parseLedger(extra), LedgerError, "an extra aggregate")
  const missing = clone(full())
  delete missing.seqs.worker
  assert.throws(() => parseLedger(missing), LedgerError, "an agent with records and no sequence")
  const phantom = clone(full())
  phantom.seqs.ghost = 4
  assert.throws(() => parseLedger(phantom), LedgerError, "a sequence for attempts that have no record or total")
})

test("codec: impossible aggregates are refused", () => {
  for (const break_ of [
    (a: any) => (a.unpriced = a.count + 1),
    (a: any) => ((a.count = 0), (a.input_tokens = 1)),
    (a: any) => (a.cost = -1),
    (a: any) => (a.saturated = "yes"),
    (a: any) => (a.extra = 1),
  ]) {
    const raw = clone(withFolded())
    break_(raw.rolled.master.measured)
    assert.throws(() => parseLedger(raw), LedgerError)
  }
  const rejected = clone(full())
  rejected.records[0].state = "rejected"
  rejected.records[0].basis = "none"
  rejected.records[0].counted = { input_tokens: 9, output_tokens: 0, cost: 0 }
  assert.throws(() => parseLedger(rejected), LedgerError, "a rejection that counted use")
})

test("codec: an orphan agent identity is refused, in a record, a total and a sequence", () => {
  assert.throws(() => parseLedger(clone(full()), new Set(["master"])), LedgerError)
  const totals = clone(withFolded())
  totals.rolled["ghost"] = { measured: zero(), estimated: zero(), partial: zero(), rejected: 0, no_call: 0 }
  assert.throws(() => parseLedger(totals, new Set(["master"])), LedgerError)
  const seqs = clone(emptyLedger())
  seqs.seqs["ghost"] = 3
  assert.throws(() => parseLedger(seqs, new Set(["master"])), LedgerError)
})

test("codec: a ledger over the bounds a writer keeps is refused", () => {
  let wide = emptyLedger()
  for (let n = 1; n <= MAX_UNRESOLVED_TOTAL; n++) wide = add(wide, n, { agent_id: `a${n % 16}` }).ledger
  const raw = clone(wide)
  raw["records"].push({ ...raw["records"][0], id: id(99_999), seq: 99_999, agent_id: "a0" })
  assert.throws(() => parseLedger(raw), LedgerError)
  const tooMany = clone(emptyLedger())
  tooMany.records = new Array(MAX_TERMINAL_TOTAL + MAX_UNRESOLVED_TOTAL + 1).fill(0)
  assert.throws(() => parseLedger(tooMany), LedgerError)
})

test("codec: every transition of a long mixed history reads back exactly", () => {
  let ledger = emptyLedger()
  let n = 0
  for (let round = 0; round < 150; round++) {
    n++
    ledger = add(ledger, n, { agent_id: round % 3 === 0 ? "worker" : "master" }).ledger
    const kind = round % 5
    if (kind === 0) ledger = settle(ledger, id(n), ok(), NOW).ledger
    else if (kind === 1) ledger = noCall(ledger, id(n), "cancelled", NOW).ledger
    else if (kind === 2) ledger = settle(ledger, id(n), { kind: "rejected", counted: q(0, 0, 0) }, NOW).ledger
    else if (kind === 3 && round % 15 === 3)
      ledger = settle(
        ledger,
        id(n),
        { kind: "unknown", counted: q(5, 5, 0.1), basis: "partial", cause: "stream" },
        NOW,
      ).ledger
    else ledger = settle(ledger, id(n), ok(null, "estimated"), NOW).ledger
    readsBack(ledger, ["master", "worker"])
  }
  readsBack(classifyRestart(ledger, NOW + 1).ledger, ["master", "worker"])
})

// ---------------------------------------------------------------------------------------------------------------------------
// Edge cases found in review

test("time: a clock at zero is a logical timestamp of one, and the ledger still reads back", () => {
  const first = reserve(emptyLedger(), spec(1), 0)
  assert.equal(first.record.at, 1)
  assert.equal(first.ledger.since, 1)
  readsBack(first.ledger)
  const ended = settle(first.ledger, id(1), ok(), 0)
  assert.equal(ended.record.ended_at, 1)
  readsBack(ended.ledger)
  // A clock that then moves backwards lowers the start and never makes a written ledger unreadable.
  const later = reserve(reserve(emptyLedger(), spec(1), 500).ledger, spec(2), 3)
  assert.equal(later.ledger.since, 3)
  readsBack(later.ledger)
})

test("sums: folding two agents with mixed known and unpriced costs never double counts an unpriced attempt", () => {
  const known = (count: number, unpriced: number) => ({
    count,
    input_tokens: count,
    output_tokens: count,
    cost: Number.MAX_VALUE / 1.5,
    unpriced,
    saturated: false,
  })
  const empty = zero()
  const raw = clone(emptyLedger())
  raw.since = 5
  raw.revision = 7
  raw.rolled = {
    master: { measured: known(3, 1), partial: empty, estimated: empty, rejected: 0, no_call: 0 },
    worker: { measured: known(2, 1), partial: empty, estimated: empty, rejected: 0, no_call: 0 },
  }
  raw.seqs = { master: 3, worker: 2 }
  const ledger = parseLedger(raw, new Set(["master", "worker"]))
  const f = figures(ledger).measured
  assert.ok(Number.isFinite(f.cost), "an overflowing cost became infinite")
  assert.equal(f.cost, Number.MAX_VALUE / 1.5, "the finite subtotal was lost")
  // The second side's two attempts (one of them already unpriced) are all unpriced, once: 1 from the first plus 2.
  assert.equal(f.unpriced, 3)
  assert.ok(f.unpriced <= f.count)
  assert.equal(f.count, 5)
  // A fit that does not overflow adds both unpriced counts exactly.
  const small = clone(raw)
  small.rolled.master.measured.cost = 1
  small.rolled.worker.measured.cost = 2
  const fit = figures(parseLedger(small)).measured
  assert.deepEqual([fit.cost, fit.unpriced, fit.count], [3, 2, 5])
})

test("revision: an attempt is refused unless the ledger has room to finish everything it holds", () => {
  const edge = clone(emptyLedger())
  edge.revision = Number.MAX_SAFE_INTEGER - 2
  const ledger = parseLedger(edge)
  throws(() => add(ledger, 1), "limit")
  const roomy = clone(emptyLedger())
  roomy.revision = Number.MAX_SAFE_INTEGER - 3
  const one = add(parseLedger(roomy), 1)
  // With one hold the next reservation would leave no increment to finish both, so it is refused before the excess.
  throws(() => add(one.ledger, 2), "limit")
  // The hold that was admitted can still be ended.
  assert.equal(settle(one.ledger, id(1), ok(), NOW).record.state, "settled")
  assert.equal(noCall(one.ledger, id(1), "denied", NOW).record.state, "no_call")
  assert.equal(classifyRestart(one.ledger, NOW).changed, 1)
})

test("revision: it can never be behind the attempts issued, and the attempts issued must be a safe count", () => {
  const raw = clone(full())
  raw.revision = 2
  assert.throws(
    () => parseLedger(raw),
    (e) => e instanceof LedgerError && /revision/.test(e.message),
  )
  const unsafe = clone(full())
  unsafe.seqs.master = Number.MAX_SAFE_INTEGER
  unsafe.seqs.worker = Number.MAX_SAFE_INTEGER
  assert.throws(() => parseLedger(unsafe), LedgerError)
})

test("rejection: it never carries a positive cost or a basis, and an impossible outcome or cause fails before anything is saved", () => {
  const open = add(emptyLedger(), 1).ledger
  throws(() => settle(open, id(1), { kind: "rejected", counted: q(0, 0, 0.5) }, NOW), "invalid")
  throws(() => settle(open, id(1), { kind: "rejected", counted: q(0, 0, 0), basis: "measured" }, NOW), "invalid")
  assert.equal(settle(open, id(1), { kind: "rejected", counted: q(0, 0, null) }, NOW).record.state, "rejected")
  const raw = clone(settle(open, id(1), { kind: "rejected", counted: q(0, 0, 0) }, NOW).ledger)
  raw.records[0].counted.cost = 0.1
  assert.throws(() => parseLedger(raw), LedgerError)
  raw.records[0].counted.cost = 0
  raw.records[0].basis = "measured"
  assert.throws(() => parseLedger(raw), LedgerError)
  // Causes: only the live process ends unknown for stream, error or write. A restart is written only by the classification.
  throws(() => settle(open, id(1), { kind: "unknown", counted: null, cause: "restart" }, NOW), "invalid")
  throws(() => settle(open, id(1), { kind: "unknown", counted: null, cause: "weather" as never }, NOW), "invalid")
  throws(() => settle(open, id(1), { kind: "settled", counted: q(1, 1, 0), cause: "stream" }, NOW), "invalid")
  throws(() => settle(open, id(1), { kind: "forgiven" as never, counted: null }, NOW), "invalid")
  throws(() => noCall(open, id(1), "denied", -5), "invalid")
  throws(() => classifyRestart(open, Number.NaN), "invalid")
})

test("identities: an agent id that names something inherited or is not a plain identifier is refused, loaded or not", () => {
  for (const bad of [
    "__proto__",
    "constructor",
    "toString",
    "hasOwnProperty",
    "valueOf",
    "a b",
    "../x",
    "",
    "a".repeat(129),
    "-x",
  ])
    throws(() => add(emptyLedger(), 1, { agent_id: bad }), "invalid")
  for (const bad of ["__proto__", "constructor", "toString"]) {
    const rolled = clone(withFolded())
    Object.defineProperty(rolled.rolled, bad, {
      value: rolled.rolled.master,
      enumerable: true,
      configurable: true,
      writable: true,
    })
    assert.throws(() => parseLedger(rolled), LedgerError)
    const seqs = clone(withFolded())
    Object.defineProperty(seqs.seqs, bad, { value: 1, enumerable: true, configurable: true, writable: true })
    assert.throws(() => parseLedger(seqs), LedgerError)
    const record = clone(full())
    record.records[0].agent_id = bad
    assert.throws(() => parseLedger(record), LedgerError)
  }
  // Ordinary identifiers, including dots and dashes, are fine, and no message repeats the identifier it refused.
  const ok2 = add(emptyLedger(), 1, { agent_id: "agent-1.worker_2" })
  readsBack(ok2.ledger, ["agent-1.worker_2"])
  try {
    add(emptyLedger(), 1, { agent_id: "toString" })
  } catch (error) {
    assert.equal((error as Error).message.includes("toString"), false, "a diagnostic repeated the raw identifier")
  }
})
