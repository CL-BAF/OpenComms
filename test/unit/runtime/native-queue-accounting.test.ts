/** OC21-A41-S1: the pure queue policy. No runtime, no file, no clock: every case is a value in and a value out. */
import assert from "node:assert/strict"
import { test } from "node:test"
import type { AgentMessage } from "../../../src/runtime/model.js"
import {
  AGENT_BYTES,
  AGENT_ROWS,
  CONTENT_BYTES,
  CONTENT_CHARS,
  HARD_BYTES,
  HARD_ROWS,
  NEWCOMER_BYTES,
  NEWCOMER_ROWS,
  ORDINARY_BYTES,
  ORDINARY_ROWS,
  ROW_BYTES,
  classify,
  contentIssue,
  decide,
  exactRowBytes,
  persistedIssue,
  retain,
  rowBytes,
  tally,
  type Lane,
} from "../../../src/runtime/native-queue.js"

let counter = 0
function row(patch: Partial<AgentMessage> = {}): AgentMessage {
  counter++
  return {
    id: `msg_${String(counter).padStart(8, "0")}`,
    from: "agt_a",
    to: "master",
    content: "hello",
    priority: "normal",
    created_at: counter,
    hops: 0,
    reply_to: null,
    task_id: null,
    requires_ack: false,
    status: "queued",
    delivered_at: null,
    acked_at: null,
    ...patch,
  }
}

const none = new Set<string>()
const state = (list: AgentMessage[], pinned: ReadonlySet<string> = none) => tally(list, pinned)
const queued = (n: number, patch: Partial<AgentMessage> = {}) => Array.from({ length: n }, () => row(patch))
const asked = (n: number, from: string, to: string, bytes = 100) =>
  Array.from({ length: n }, () => ({ from, to, bytes }))

test("the formulas are the ones the policy states", () => {
  assert.equal(HARD_ROWS, 2000)
  assert.equal(ORDINARY_ROWS, 1900)
  assert.equal(AGENT_ROWS, 1800)
  assert.equal(ORDINARY_BYTES, 16 * 1024 * 1024)
  assert.equal(AGENT_BYTES, 15 * 1024 * 1024)
  assert.equal(HARD_BYTES, 20 * 1024 * 1024)
})

test("each row has one class in the stated precedence, and unresolved rows are exactly the first three", () => {
  const pinnedDelivered = row({ status: "delivered", delivered_at: 1 })
  const pinnedQueued = row()
  const waiting = row()
  const awaiting = row({ status: "delivered", requires_ack: true, delivered_at: 1 })
  const plainDelivered = row({ status: "delivered", delivered_at: 1 })
  const acknowledged = row({ status: "acknowledged", requires_ack: true, delivered_at: 1, acked_at: 2 })
  const dropped = row({ status: "dropped", drop_reason: "x" })
  const pinned = new Set([pinnedDelivered.id, pinnedQueued.id])
  const all = [pinnedDelivered, pinnedQueued, waiting, awaiting, plainDelivered, acknowledged, dropped]
  assert.deepEqual(
    all.map((m) => classify(m, pinned)),
    ["pinned", "pinned", "queued", "awaiting_ack", "disposable", "disposable", "disposable"],
  )
  const t = state(all, pinned)
  assert.equal(t.retained, 7)
  assert.equal(t.pinned + t.queued + t.awaiting_ack + t.disposable, 7, "every row once")
  assert.equal(t.unresolved, 4)
  assert.equal(t.available, ORDINARY_ROWS - 4)
})

test("a row that repeats an id is counted copy by copy, so waiting work can never be hidden by an earlier copy", () => {
  const first = row({ status: "delivered", delivered_at: 1 }) // disposable
  const second = { ...first, status: "queued" as const, delivered_at: null } // the same id, waiting
  const t = state([first, second])
  assert.equal(t.duplicate_ids, 1)
  assert.equal(t.retained, 2)
  assert.equal(t.unresolved, 1, "the waiting copy counts although the first copy with its id is history")
  // Ordering the copies the other way gives the same answer.
  assert.equal(state([second, first]).unresolved, 1)
  // Retention keeps both copies when the document is within its limits and never drops the waiting one when it is over.
  const filler = Array.from({ length: HARD_ROWS }, () => row({ status: "delivered", delivered_at: 1 }))
  const kept = retain([first, ...filler, second], none)
  assert.ok(kept.includes(second), "the waiting copy is never evicted")
  assert.equal(kept.length, HARD_ROWS)
  // A document that already repeats ids is not blocked from being written: only new work is judged.
  assert.equal(persistedIssue([first, second], none, [], "operator"), null)
})

test("measuring the same object twice follows every change that can alter its bytes", () => {
  const m = row({ content: "a".repeat(10) })
  const base = rowBytes(m)
  assert.equal(base, exactRowBytes(m))
  assert.equal(rowBytes(m), base, "unchanged: the same answer")
  // The same length, different escaping: one control character is six bytes as saved, a wide character is three bytes.
  m.content = "\u0001".repeat(10)
  assert.equal(rowBytes(m), exactRowBytes(m))
  assert.ok(rowBytes(m) > base)
  m.content = "あ".repeat(10)
  assert.equal(rowBytes(m), exactRowBytes(m))
  m.content = "\u0001".repeat(10)
  const control = rowBytes(m)
  m.content = "あ".repeat(10)
  assert.notEqual(rowBytes(m), control, "same length, different bytes")
  // A field that is missing is not a field that is empty, and an extension field changes the key list.
  const empty = row({ drop_reason: "" })
  const missing = { ...empty }
  delete (missing as { drop_reason?: string }).drop_reason
  assert.notEqual(rowBytes(empty), rowBytes(missing))
  const grown = row()
  const before = rowBytes(grown)
  ;(grown as unknown as Record<string, unknown>)["extension"] = "x".repeat(50)
  assert.equal(rowBytes(grown), exactRowBytes(grown))
  assert.ok(rowBytes(grown) > before)
  ;(grown as unknown as Record<string, unknown>)["extension"] = "y".repeat(80)
  assert.equal(rowBytes(grown), exactRowBytes(grown), "the same key with a different value")
  delete (grown as unknown as Record<string, unknown>)["extension"]
  assert.equal(rowBytes(grown), before)
  // A value that is not a primitive is never memoized.
  ;(grown as unknown as Record<string, unknown>)["nested"] = { a: 1 }
  const nested = rowBytes(grown)
  ;((grown as unknown as Record<string, unknown>)["nested"] as { a: number }).a = 1000000
  assert.equal(rowBytes(grown), exactRowBytes(grown))
  assert.ok(rowBytes(grown) > nested)
  // Status and timestamps.
  const s = row()
  const queuedBytes = rowBytes(s)
  s.status = "delivered"
  s.delivered_at = 1_700_000_000_000
  assert.equal(rowBytes(s), exactRowBytes(s))
  assert.notEqual(rowBytes(s), queuedBytes)
})

test("row bytes are the exact saved JSON with its separator, including escapes and the whole tally", () => {
  const list = [row({ content: 'quote " and \\ and \n' }), row({ content: "\u{1F600}あ" }), row({ content: "\u0000" })]
  for (const m of list) assert.equal(rowBytes(m), Buffer.byteLength(JSON.stringify(m), "utf8") + 1)
  const t = state(list)
  assert.equal(
    t.retained_bytes,
    list.reduce((sum, m) => sum + exactRowBytes(m), 0),
  )
  // A saved array is the rows, one comma between each, and two brackets: a separator per row is n, the array has n - 1 commas and
  // two brackets, so the count is exactly one byte under the array and every separator is counted.
  assert.equal(Buffer.byteLength(JSON.stringify(list), "utf8") - t.retained_bytes, 1)
})

test("operator lane: exact boundary at 1899, 1900 and one more", () => {
  const rows = (n: number) => state(queued(n))
  assert.deepEqual(decide(rows(1899), asked(1, "user", "master"), "operator"), { ok: true })
  const full = decide(rows(1900), asked(1, "user", "master"), "operator")
  assert.equal(full.ok, false)
  assert.equal(!full.ok && full.code, "rows")
  assert.equal(decide(rows(1898), asked(2, "user", "master"), "operator").ok, true)
  assert.equal(decide(rows(1899), asked(2, "user", "master"), "operator").ok, false, "a batch is all or none")
  // One operator, one recipient: nothing but the lane limit applies, however many rows that sender holds.
  const heavy = state(queued(1899, { from: "user", to: "master" }))
  assert.equal(decide(heavy, asked(1, "user", "master"), "operator").ok, true)
})

test("agent lane: the operator floor, the newcomer zone and the master inbox", () => {
  const sender = "agt_heavy"
  // Below the zone only the lane limit applies, for a heavy sender to a heavy recipient.
  const heavy = state(queued(1735, { from: sender, to: "agt_w" }))
  assert.equal(decide(heavy, asked(1, sender, "agt_w"), "agent").ok, true, "1736 is still outside the zone")
  const edge = state(queued(1736, { from: sender, to: "agt_w" }))
  const refused = decide(edge, asked(1, sender, "agt_w"), "agent")
  assert.equal(!refused.ok && refused.code, "fairness", "the 1737th row of one pair is kept for others")
  // A newcomer sender to a recipient that holds little is admitted in the zone, up to its own 64.
  assert.equal(decide(edge, asked(1, "agt_new", "agt_other"), "agent").ok, true)
  assert.equal(decide(edge, asked(64, "agt_new", "agt_other"), "agent").ok, true)
  assert.equal(decide(edge, asked(65, "agt_new", "agt_other"), "agent").ok, false)
  // The zone does not limit the master as a recipient (an existing popular recipient), but it still limits the sender.
  const popular = state(queued(1736, { from: "agt_x", to: "master" }))
  assert.equal(
    decide(popular, asked(1, "agt_new", "master"), "agent").ok,
    true,
    "a new sender may still report to the master",
  )
  assert.equal(decide(popular, asked(1, "agt_x", "master"), "agent").ok, false, "the heavy sender may not")
  // A new sender to a worker that already holds many is kept out of the zone.
  const crowdedWorker = state(queued(1736, { from: "agt_x", to: "agt_w" }))
  assert.equal(decide(crowdedWorker, asked(1, "agt_new", "agt_w"), "agent").ok, false)
  // The hard lane limit: 1800 for agents, and the operator still has the floor.
  const nearly = state(queued(1799, { from: "a1", to: "master" }))
  assert.equal(decide(nearly, asked(1, "agt_new", "agt_o"), "agent").ok, true)
  const lane = state(queued(1800, { from: "a1", to: "master" }))
  assert.equal(decide(lane, asked(1, "agt_new", "agt_o"), "agent").ok, false)
  assert.equal(decide(lane, asked(100, "user", "master"), "operator").ok, true, "the operator floor is still free")
  assert.equal(decide(lane, asked(101, "user", "master"), "operator").ok, false)
  // A broadcast is one batch: in the zone it needs the master to hold little as a sender, in the open zone nothing else.
  const open = state(queued(100, { from: "agt_x", to: "agt_w" }))
  assert.equal(decide(open, asked(40, "master", "agt_1"), "agent").ok, true)
  assert.equal(decide(edge, asked(40, "master", "agt_1"), "agent").ok, true, "master holds nothing as a sender")
  assert.equal(decide(edge, asked(65, "master", "agt_1"), "agent").ok, false, "but not 65 in one batch")
  const busyMaster = state([
    ...queued(1736, { from: sender, to: "agt_w" }),
    ...queued(60, { from: "master", to: "agt_2" }),
  ])
  assert.equal(decide(busyMaster, asked(10, "master", "agt_3"), "agent").ok, false)
})

test("bytes: the lane limits, the newcomer byte zone, and a heavy pair cannot hide behind few rows", () => {
  const big = 90_000
  // 15 MiB is the agent lane limit and 16 MiB the operator's.
  const fill = (bytes: number, from: string, to: string) => {
    const t = state(queued(1, { from, to }))
    t.unresolved_bytes = bytes
    t.bySender.set(from, { rows: 5, bytes })
    t.byRecipient.set(to, { rows: 5, bytes })
    return t
  }
  assert.equal(decide(fill(AGENT_BYTES - big, "agt_h", "agt_w"), asked(1, "agt_new", "agt_o", big), "agent").ok, true)
  const over = decide(fill(AGENT_BYTES - big + 1, "agt_h", "agt_w"), asked(1, "agt_new", "agt_o", big), "agent")
  assert.equal(!over.ok && over.code, "bytes")
  assert.equal(
    decide(fill(AGENT_BYTES - big + 1, "agt_h", "agt_w"), asked(1, "user", "master", big), "operator").ok,
    true,
  )
  assert.equal(
    decide(fill(ORDINARY_BYTES - big + 1, "agt_h", "agt_w"), asked(1, "user", "master", big), "operator").ok,
    false,
  )
  // Few rows but many bytes: the zone starts 1 MiB before the lane limit and the heavy sender is kept out of it.
  const zone = fill(AGENT_BYTES - NEWCOMER_BYTES, "agt_h", "agt_w")
  const refused = decide(zone, asked(1, "agt_h", "agt_o", 1000), "agent")
  assert.equal(!refused.ok && refused.code, "fairness")
  assert.equal(decide(zone, asked(1, "agt_new", "agt_o", 1000), "agent").ok, true)
  assert.equal(
    decide(zone, asked(1, "agt_new", "agt_o", NEWCOMER_BYTES), "agent").ok,
    true,
    "exactly 1 MiB is still a newcomer",
  )
  const early = fill(AGENT_BYTES - 2 * NEWCOMER_BYTES + 10, "agt_h", "agt_w")
  const limited = decide(early, asked(1, "agt_new", "agt_o", NEWCOMER_BYTES + 5), "agent")
  assert.equal(!limited.ok && limited.code, "fairness", "a newcomer's own bytes are limited in the zone")
  assert.equal(
    decide(zone, asked(1, "agt_new", "agt_w", 1000), "agent").ok,
    false,
    "a worker that already holds the bytes",
  )
  assert.equal(decide(zone, asked(1, "agt_new", "master", 1000), "agent").ok, true, "the master inbox is not limited")
  // The same rule for a fan out under byte pressure, with a sender that holds nothing.
  assert.equal(decide(zone, asked(10, "master", "agt_1", 50_000), "agent").ok, true)
  assert.equal(decide(zone, asked(30, "master", "agt_1", 50_000), "agent").ok, false)
  assert.equal(NEWCOMER_ROWS, 64)
})

test("settlement lane exists only as a policy value: 1999 and 2000 boundary, not reachable by an ordinary lane", () => {
  const at = (n: number) => state(queued(n))
  const ask = (n: number, lane: Lane) => decide(at(n), asked(1, "runtime", "master"), lane).ok
  assert.equal(ask(1899, "settlement"), true)
  assert.equal(ask(1999, "settlement"), true)
  assert.equal(ask(2000, "settlement"), false, "the hard limit is the hard limit")
  assert.equal(ask(1899, "operator"), true)
  assert.equal(ask(1900, "operator"), false, "the same state is full for ordinary input")
  assert.equal(ask(1800, "agent"), false)
})

test("per message limits: characters, UTF-8 bytes and escaped row, each at and beyond its boundary", () => {
  assert.equal(contentIssue("a".repeat(CONTENT_CHARS), null), null)
  assert.match(contentIssue("a".repeat(CONTENT_CHARS + 1), null)!, /20000 character/)
  // 16,000 three byte characters are exactly 48,000 bytes.
  assert.equal(contentIssue("あ".repeat(CONTENT_BYTES / 3), null), null)
  assert.match(contentIssue("あ".repeat(CONTENT_BYTES / 3 + 1), null)!, /48000 byte/)
  // Control characters are six bytes each as saved: find the exact edge of the row limit.
  const build = (n: number) => row({ content: "\u0001".repeat(n) })
  const edge = (() => {
    let n = 1
    while (exactRowBytes(build(n + 1)) <= ROW_BYTES) n++
    return n
  })()
  assert.equal(contentIssue(build(edge).content, build(edge)), null)
  assert.ok(exactRowBytes(build(edge)) <= ROW_BYTES)
  const over = build(edge + 1)
  assert.match(contentIssue(over.content, over)!, /as saved/)
  assert.ok(edge < CONTENT_BYTES, "this limit bites before the content limits for control text")
})

test("retention: unresolved rows are never evicted, ties keep their order, and old timestamps stay ordered", () => {
  // Under every limit the very same list comes back.
  const small = [row(), row()]
  assert.equal(retain(small, none), small)
  // Over the row limit, the oldest disposable rows go first and a queued row older than all of them stays.
  const oldest = row({ created_at: 1 })
  const history = Array.from({ length: HARD_ROWS }, (_, i) =>
    row({ status: "delivered", delivered_at: 1, created_at: 10 + i }),
  )
  const kept = retain([oldest, ...history], none)
  assert.equal(kept.length, HARD_ROWS)
  assert.ok(kept.includes(oldest))
  assert.ok(!kept.includes(history[0]!), "the oldest disposable row was evicted")
  // Unresolved rows are kept even when they alone exceed the hard limit.
  const waiting = queued(HARD_ROWS + 25)
  assert.equal(retain([...history.slice(0, 10), ...waiting], none).length, HARD_ROWS + 25)
  // Equal timestamps across classes keep their order (a queued row, a pinned delivered row, a disposable row, in that order).
  const a = row({ created_at: 50 })
  const b = row({ status: "delivered", delivered_at: 1, created_at: 50 })
  const c = row({ status: "delivered", delivered_at: 1, created_at: 50 })
  const filler = Array.from({ length: HARD_ROWS }, (_, i) =>
    row({ status: "delivered", delivered_at: 1, created_at: 100 + i }),
  )
  const ordered = retain([...filler, a, b, c], new Set([b.id]))
  const tail = ordered.filter((m) => m.created_at === 50)
  assert.deepEqual(
    tail.map((m) => m.id),
    [a.id, b.id, c.id],
    "the three ties are all kept, in their original order",
  )
  assert.equal(ordered.length, HARD_ROWS)
  // Old, out of order timestamps are ordered by time after an eviction, with ties left as they were.
  const early = row({ created_at: 5 })
  const late = row({ created_at: 9_000_000 })
  const mixed = retain([late, ...filler, early], none)
  assert.equal(mixed[0], early.created_at <= filler[0]!.created_at ? early : mixed[0])
  assert.ok(mixed.indexOf(early) < mixed.indexOf(late))
  // The byte limit evicts disposable rows too, oldest first, and never a waiting one.
  const heavy = Array.from({ length: 300 }, (_, i) =>
    row({ status: "delivered", delivered_at: 1, created_at: 1000 + i, content: "x".repeat(ROW_BYTES - 1000) }),
  )
  const live = row({ created_at: 2000, content: "y".repeat(ROW_BYTES - 1000) })
  const trimmed = retain([...heavy, live], none)
  assert.ok(trimmed.includes(live))
  assert.ok(trimmed.length < heavy.length + 1)
  assert.ok(trimmed.reduce((sum, m) => sum + exactRowBytes(m), 0) <= HARD_BYTES)
})

test("the exact check on the saved document counts each row as it will be saved", () => {
  const rows = queued(3)
  assert.equal(persistedIssue(rows, none, rows, "operator"), null)
  const long = row({ content: "a".repeat(CONTENT_CHARS + 1) })
  assert.match(persistedIssue([long], none, [long], "operator")!, /character/)
  assert.equal(persistedIssue([long], none, [], "operator"), null, "an old row is not judged again, only new ones")
  // An older state that is already over a limit is recoverable: only what the request adds is judged, and an addition that needs
  // no queue place (a recorded drop) is still accepted.
  const full = queued(ORDINARY_ROWS + 1)
  const drop = row({ status: "dropped", drop_reason: "Hop limit 1 reached; possible message loop." })
  assert.equal(persistedIssue([...full, drop], none, [drop], "operator"), null)
  const one = row()
  assert.match(persistedIssue([...full, one], none, [one], "operator")!, /queue is full/)
  assert.equal(persistedIssue([...full, one], none, [one], "settlement"), null)
})

test("every proposed id must be saved exactly once with its status: a drop included, an absent row never passes", () => {
  const sent = row()
  const drop = row({ status: "dropped", drop_reason: "Hop limit 1 reached; possible message loop." })
  assert.equal(persistedIssue([sent, drop], none, [sent, drop], "operator"), null, "both present, drop intact")
  assert.match(persistedIssue([sent], none, [sent, drop], "operator")!, /exactly once/, "an absent row is a refusal")
  assert.match(
    persistedIssue([sent, sent, drop], none, [sent, drop], "operator")!,
    /exactly once/,
    "and a repeated one",
  )
  assert.match(
    persistedIssue([{ ...sent, status: "delivered" }, drop], none, [sent, drop], "operator")!,
    /another status/,
    "and a changed status",
  )
  assert.match(
    persistedIssue([sent, { ...drop, status: "queued" }], none, [sent, drop], "operator")!,
    /another status/,
    "a drop saved as queued is not the drop that was decided",
  )
})

test("a receipt is never the 2,001st retained row: a recorded drop needs real room, by count and by bytes", () => {
  const drop = () => row({ status: "dropped", drop_reason: "Hop limit 1 reached; possible message loop." })
  // Every row unresolved: nothing can be evicted, so the drop is not kept and the request is refused.
  const full = queued(HARD_ROWS)
  const refused = drop()
  assert.equal(retain([...full, refused], none).includes(refused), false)
  assert.match(persistedIssue(retain([...full, refused], none), none, [refused], "operator")!, /exactly once/)
  // A drop that displaces the oldest disposable history is accepted, and the file stays at the hard limit.
  const history = Array.from({ length: 5 }, () => row({ status: "delivered", delivered_at: 1 }))
  const waiting = queued(HARD_ROWS - 5)
  const kept = drop()
  const doc = retain([...history, ...waiting, kept], none)
  assert.equal(doc.length, HARD_ROWS)
  assert.ok(doc.includes(kept) && !doc.includes(history[0]!))
  assert.equal(persistedIssue(doc, none, [kept], "operator"), null)
  // The same by bytes: the unresolved rows alone nearly fill the hard byte limit, so a small drop does not fit either.
  const heavy = Array.from({ length: 215 }, () => row({ content: "q".repeat(CONTENT_CHARS), from: "user" }))
  const bytesFull = tally(heavy, none, undefined, exactRowBytes).retained_bytes
  assert.ok(bytesFull < HARD_BYTES)
  const filler = Array.from({ length: 600 }, () => row({ content: "z".repeat(CONTENT_CHARS), status: "dropped" }))
  const lastDrop = drop()
  const bytesDoc = retain([...filler, ...heavy, lastDrop], none)
  assert.ok(
    bytesDoc.reduce((sum, m) => sum + exactRowBytes(m), 0) <= HARD_BYTES + 1,
    "eviction brought it under the limit",
  )
  assert.equal(persistedIssue(bytesDoc, none, [lastDrop], "operator"), null)
  // Legacy state that is over a limit stays recoverable: an old over-cap document is not refused for that alone.
  assert.equal(persistedIssue(queued(HARD_ROWS + 25), none, [], "operator"), null)
})

test("a proposed id repeated inside one batch does not collapse", () => {
  const one = row()
  assert.match(persistedIssue([one], none, [one, one], "operator")!, /repeats a message id/)
})

test("the same fairness rules are decided again over the rows as they will be SAVED, after a projection that makes them larger", () => {
  // 740 waiting rows from one sender to the master. As resident they fit under the crowded zone, as saved (each text grew when a
  // protected value was masked) they do not, so the one small new message from the same sender is refused.
  const resident = Array.from({ length: 740 }, () => row({ from: "agt_x", to: "master", content: "v".repeat(16_000) }))
  const saved = resident.map((m) => ({ ...m, content: "[REDACTED]".repeat(2_000) }))
  const mine = row({ from: "agt_x", to: "master", content: "small" })
  const residentBytes = tally(resident, none).unresolved_bytes
  const savedBytes = tally(saved, none, undefined, exactRowBytes).unresolved_bytes
  assert.ok(residentBytes < AGENT_BYTES - NEWCOMER_BYTES, "as resident it is allowed")
  assert.ok(savedBytes > AGENT_BYTES - NEWCOMER_BYTES && savedBytes < AGENT_BYTES, "as saved it is in the crowded zone")
  assert.equal(
    decide(tally(resident, none), [{ from: "agt_x", to: "master", bytes: exactRowBytes(mine) }], "agent").ok,
    true,
  )
  assert.match(persistedIssue([...saved, mine], none, [mine], "agent")!, /last places are kept for others/)
  // A different, small sender is still admitted in the same zone.
  const other = row({ from: "agt_y", to: "master", content: "small" })
  assert.equal(persistedIssue([...saved, other], none, [other], "agent"), null)
})
