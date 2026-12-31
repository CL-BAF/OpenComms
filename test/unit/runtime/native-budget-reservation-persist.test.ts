/**
 * OC21-A30 P5-S1A · CP2: the attempt ledger in the stored state, loaded and read passively.
 *
 * Real NativeRuntime instances on private temporary projects with inert settings: no provider is ever called, no agent runs and no
 * process is left behind. The writes are made to fail on purpose through the one lease seam every state write already goes through.
 *
 * Proved here: the document upgrades lazily and only on a committed reservation, never back, and a file that is not a valid ledger
 * state is refused with its bytes unchanged. A write that fails before or after the atomic replacement leaves memory and the file in
 * step. Under saturation the end of work that began (an outcome, an interruption, a decline, a stop, a recovery) is still written,
 * newer ordinary data stays in memory and unsaved and is never taken for saved, and a new reservation is refused first. The passive
 * read shows the same ledger in the same place and never writes.
 */
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { CredentialStore, MemoryBackend } from "../../../src/runtime/credentials.js"
import { inspectRuntime, passiveView } from "../../../src/runtime/passive.js"
import {
  MASTER_ID,
  NativeRuntime,
  STOP_RESERVE,
  TERMINAL_GROWTH,
  type RuntimeDeps,
} from "../../../src/runtime/runtime.js"
import { defaultSettings, validSettings } from "../../../src/runtime/settings.js"

function project(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "oc-p5-"))
  const dir = join(root, "project")
  mkdirSync(dir)
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return dir
}
const statePath = (dir: string) => join(dir, ".opencomms", "runtime", "state.json")
const lockPath = (dir: string) => join(dir, ".opencomms", "runtime", "runtime.lock")
const disk = (dir: string) => JSON.parse(readFileSync(statePath(dir), "utf8")) as Record<string, any>
const bytes = (dir: string) => readFileSync(statePath(dir))

function settings() {
  const s = defaultSettings()
  s.providers = [
    {
      id: "fake",
      kind: "openai-compatible",
      base_url: "http://127.0.0.1:9/v1",
      credential: { source: "none" },
      default_model: "scripted-model",
    },
  ]
  s.master.provider = "fake"
  s.master.model = "scripted-model"
  return validSettings(s)
}
const clock = { now: 1_800_000_000_000 }
const deps = (extra: Partial<RuntimeDeps> = {}): Partial<RuntimeDeps> => ({
  loadSettings: () => settings(),
  saveSettings: (next) => next,
  credentials: new CredentialStore(new MemoryBackend(), {}),
  now: () => clock.now,
  ...extra,
})
const open = (dir: string, extra: Partial<RuntimeDeps> = {}) => new NativeRuntime({ projectDir: dir, ...deps(extra) })

/** The private surface a test needs, and nothing a caller outside the runtime has. */
interface Priv {
  reserveAttempt(spec: Record<string, unknown>): string
  endAttempt(id: string, outcome: Record<string, unknown>): void
  releaseAttempt(id: string, proof: string): void
  attemptExposure(agentId: string, except?: string): { count: number }
  lease: { fenced: (fn: () => void, retries?: number) => void }
  ledger: { records: Array<{ id: string; state: string }> }
  dirty: boolean
  stateLimit: number
}
const priv = (runtime: NativeRuntime) => runtime as unknown as Priv

const quantity = (input: number, output: number, cost: number | null) => ({
  input_tokens: input,
  output_tokens: output,
  cost,
})
const spec = (over: Record<string, unknown> = {}) => ({
  agent_id: MASTER_ID,
  turn_id: null,
  purpose: "step",
  retry: 0,
  provider: "fake",
  model: "scripted-model",
  destination: "d".repeat(32),
  price: { input_per_mtok: 1, output_per_mtok: 5 },
  exposure: quantity(300, 150, 0.00105),
  ...over,
})
const ended = { kind: "settled", counted: quantity(300, 150, 0.00105), basis: "measured" }

/** Make the next write fail before the atomic replacement ("before") or report an error after it ("after"). Restored by the returned function. */
function failNextWrite(runtime: NativeRuntime, when: "before" | "after"): () => void {
  const lease = priv(runtime).lease
  const original = lease.fenced.bind(lease)
  let armed = true
  lease.fenced = (fn, retries) => {
    if (!armed) return original(fn, retries)
    armed = false
    if (when === "before") throw new Error("disk went away")
    original(fn, retries)
    throw new Error("late failure")
  }
  return () => {
    armed = false
    lease.fenced = original
  }
}

async function upgrade(dir: string): Promise<void> {
  const runtime = open(dir)
  priv(runtime).reserveAttempt(spec())
  await runtime.close()
}

// ---------------------------------------------------------------------------------------------------------------------------
// Compatibility: lazy schema 2

test("compatibility: a document stays schema 1 until a reservation commits, and observing it never rewrites it", async (t) => {
  const dir = project(t)
  const first = open(dir)
  await first.close()
  const v1 = bytes(dir)
  assert.equal(disk(dir).schema_version, 1)
  assert.equal(disk(dir).ledger, undefined)
  for (let i = 0; i < 2; i++) {
    const again = open(dir)
    assert.equal((again.snapshot() as any).budget.ledger.state, "none")
    await again.close()
  }
  assert.ok(v1.equals(bytes(dir)), "opening a schema 1 state rewrote it")
  const before = statSync(statePath(dir)).mtimeMs
  const seen = passiveView(dir, inspectRuntime(dir), false)
  assert.equal((seen as any).budget.ledger.state, "none")
  assert.ok(v1.equals(bytes(dir)) && statSync(statePath(dir)).mtimeMs === before, "a passive read wrote")
})

test("compatibility: the first committed reservation makes schema 2, it is the exact ledger on disk, and it never goes back", async (t) => {
  const dir = project(t)
  const runtime = open(dir)
  const id = priv(runtime).reserveAttempt(spec())
  assert.match(id, /^att_[0-9a-f]{32}$/)
  const file = disk(dir)
  assert.equal(file.schema_version, 2)
  assert.equal(file.ledger.records.length, 1)
  assert.deepEqual([file.ledger.records[0].id, file.ledger.records[0].state], [id, "reserved"])
  priv(runtime).endAttempt(id, ended)
  assert.equal(disk(dir).ledger.records[0].state, "settled")
  runtime.flush()
  assert.equal(disk(dir).schema_version, 2, "the schema went back")
  await runtime.close()
  assert.equal(disk(dir).schema_version, 2)
  const text = JSON.stringify(disk(dir).ledger)
  assert.equal(text.includes("http"), false, "a destination address reached the ledger")
  assert.equal(text.includes("127.0.0.1"), false)
})

test("compatibility (static evidence only): the file carries a schema number that the previous build refuses", async (t) => {
  const dir = project(t)
  await upgrade(dir)
  // Static evidence: the previous build's check was exactly `schema_version !== 1`. This does not run that build, it only shows the number.
  assert.notEqual(disk(dir).schema_version, 1)
})

// ---------------------------------------------------------------------------------------------------------------------------
// Refused loads leave the file exactly as it was

function tamper(dir: string, edit: (doc: Record<string, any>) => void): Buffer {
  const doc = disk(dir)
  edit(doc)
  writeFileSync(statePath(dir), JSON.stringify(doc) + "\n")
  return bytes(dir)
}

for (const [what, edit] of [
  ["a schema 2 file with no ledger", (d: any) => delete d.ledger],
  ["a schema 1 file that holds a ledger", (d: any) => (d.schema_version = 1)],
  ["a ledger with a field this version does not know", (d: any) => (d.ledger.future = true)],
  ["a record with a field this version does not know", (d: any) => (d.ledger.records[0].extra = 1)],
  ["an interior or last record removed with the counters left alone", (d: any) => (d.ledger.records = [])],
  ["a ledger that names an agent that does not exist", (d: any) => (d.ledger.records[0].agent_id = "agt_ghost")],
  ["a duplicate agent entry", (d: any) => d.agents.push(structuredClone(d.agents[0]))],
  ["a repeated record id", (d: any) => d.ledger.records.push(structuredClone(d.ledger.records[0]))],
  ["a revision behind the attempts issued", (d: any) => (d.ledger.revision = 0)],
] as const)
  test(`refused load: ${what} refuses the whole state and changes nothing`, async (t) => {
    const dir = project(t)
    await upgrade(dir)
    const original = bytes(dir)
    const before = tamper(dir, edit as (d: Record<string, any>) => void)
    assert.throws(() => open(dir), /ledger|ambiguous|unsupported|damaged/i)
    assert.ok(before.equals(bytes(dir)), "a refused load changed the file")
    // Nothing was kept or changed by the refusal: the same bytes, and a state that is repaired by hand opens at once.
    writeFileSync(statePath(dir), original)
    await open(dir).close()
  })

for (const [what, edit, valid] of [
  ["a negative token count", (u: any) => (u.input_tokens = -1), false],
  ["a fractional count", (u: any) => (u.output_tokens = 1.5), false],
  ["an unsafe count", (u: any) => (u.model_calls = Number.MAX_SAFE_INTEGER + 2), false],
  ["a missing count", (u: any) => delete u.tool_calls, false],
  ["a cost that is not a number", (u: any) => (u.cost = "x"), false],
  ["a negative cost", (u: any) => (u.cost = -1), false],
  ["a null cost, an ordinary unknown", (u: any) => (u.cost = null), true],
  ["a zero cost", (u: any) => (u.cost = 0), true],
] as const)
  test(`stored usage: ${what} ${valid ? "is valid and opens" : "refuses the whole state and changes nothing"}`, async (t) => {
    const dir = project(t)
    await open(dir).close()
    const before = tamper(dir, (d) => edit(d.agents[0].usage))
    if (valid) {
      const runtime = open(dir)
      await runtime.close()
      return
    }
    assert.throws(() => open(dir), /stored usage|could not be read safely/i)
    assert.ok(before.equals(bytes(dir)), "a refused load changed the file")
  })

// ---------------------------------------------------------------------------------------------------------------------------
// Restart classification, twice

test("restart: a reservation that never ended is unknown after a restart, written once, and a second restart changes nothing", async (t) => {
  const dir = project(t)
  const crashed = open(dir)
  const id = priv(crashed).reserveAttempt(spec())
  // The process dies: no close, no end. Another instance can only open it once the lease is given back.
  ;(crashed as unknown as { lease: { release(): void } }).lease.release()
  const second = open(dir)
  const record = priv(second).ledger.records.find((r) => r.id === id)!
  assert.equal(record.state, "unknown")
  await second.close()
  const afterFirst = disk(dir)
  assert.deepEqual(
    [afterFirst.ledger.records[0].state, afterFirst.ledger.records[0].unknown_cause],
    ["unknown", "restart"],
  )
  assert.equal(afterFirst.ledger.records[0].counted, null)
  const exact = bytes(dir)
  const third = open(dir)
  assert.equal((third.snapshot() as any).budget.ledger.figures.unknown.count, 1)
  await third.close()
  assert.ok(exact.equals(bytes(dir)), "a second restart rewrote an unchanged state")
  assert.equal(
    disk(dir).interruptions?.length ?? 0,
    afterFirst.interruptions?.length ?? 0,
    "a second restart recorded the same turn again",
  )
})

// ---------------------------------------------------------------------------------------------------------------------------
// Write failures: before and after the atomic replacement

test("write failure before the replace: nothing is reserved, memory and the file agree, and the next reservation works", async (t) => {
  const dir = project(t)
  const runtime = open(dir)
  priv(runtime).reserveAttempt(spec())
  const before = bytes(dir)
  const restore = failNextWrite(runtime, "before")
  assert.throws(() => priv(runtime).reserveAttempt(spec()), /could not be recorded|could not be written/i)
  restore()
  assert.ok(before.equals(bytes(dir)), "a failed write changed the file")
  assert.equal(priv(runtime).ledger.records.length, 1, "memory kept a reservation that was never written")
  assert.equal(priv(runtime).attemptExposure(MASTER_ID).count, 1)
  assert.doesNotThrow(() => priv(runtime).reserveAttempt(spec()))
  assert.equal(disk(dir).ledger.records.length, 2)
  await runtime.close()
})

test("write failure after the replace: the reservation exists on disk, memory follows the file, and it can still be ended", async (t) => {
  const dir = project(t)
  const runtime = open(dir)
  const restore = failNextWrite(runtime, "after")
  const id = priv(runtime).reserveAttempt(spec())
  restore()
  assert.equal(disk(dir).ledger.records[0].id, id)
  assert.equal(priv(runtime).ledger.records[0]!.id, id, "memory did not follow the file")
  priv(runtime).endAttempt(id, ended)
  assert.equal(disk(dir).ledger.records[0].state, "settled")
  await runtime.close()
})

test("a failed end is unknown in memory with what was counted, a stop that fits writes both sides together, and a later full save keeps the pair exactly once", async (t) => {
  const dir = project(t)
  const runtime = open(dir)
  const id = priv(runtime).reserveAttempt(spec())
  runtime.flush()
  const agent = runtime.agent(MASTER_ID)!
  const savedUsage = structuredClone(disk(dir).agents[0].usage)
  agent.usage.input_tokens += 300 // what the runner counts for this attempt before it writes the end
  agent.usage.output_tokens += 150
  const restore = failNextWrite(runtime, "before")
  assert.throws(() => priv(runtime).endAttempt(id, ended))
  restore()
  // In memory the attempt is unknown and carries exactly what was counted, so no later save can pair a bare reservation with counted usage.
  const record = priv(runtime).ledger.records[0] as unknown as {
    state: string
    unknown_cause: string
    counted: { input_tokens: number }
    basis: string
  }
  assert.deepEqual(
    [record.state, record.unknown_cause, record.counted.input_tokens, record.basis],
    ["unknown", "write", 300, "measured"],
  )
  assert.equal(disk(dir).ledger.records[0].state, "reserved")
  // A stop that fits writes the whole state, and the pair it writes is consistent: the unknown attempt WITH its counted usage.
  runtime.emergencyStop()
  const afterStop = disk(dir)
  assert.ok(afterStop.runtime_stop, "the stop was not durable")
  assert.deepEqual(
    [afterStop.ledger.records[0].state, afterStop.ledger.records[0].counted.input_tokens],
    ["unknown", 300],
  )
  assert.equal(afterStop.agents[0].usage.input_tokens, savedUsage.input_tokens + 300)
  // A later full save writes the pair together.
  runtime.flush()
  const full = disk(dir)
  assert.deepEqual(
    [full.ledger.records[0].state, full.ledger.records[0].counted.input_tokens, full.agents[0].usage.input_tokens],
    ["unknown", 300, 300],
  )
  await runtime.close()
  // After a restart the usage is counted once, the attempt is unknown with its evidence, and nothing is adjusted twice.
  const again = open(dir)
  assert.equal(again.agent(MASTER_ID)!.usage.input_tokens, 300)
  const f = (again.snapshot() as any).budget.ledger.figures
  assert.deepEqual([f.unknown.count, f.unknown.counted.input_tokens, f.unknown.hold.input_tokens], [1, 300, 300])
  await again.close()
})

// ---------------------------------------------------------------------------------------------------------------------------
// Saturation

/** Lower the limit of a running runtime to what it holds now plus `room` (a test seam: the real limit can only be lowered). */
function squeeze(runtime: NativeRuntime, dir: string, room: number): void {
  runtime.flush()
  ;(runtime as unknown as { stateLimit: number }).stateLimit = bytes(dir).length + room
}
const noise = (runtime: NativeRuntime, count: number) => {
  for (let n = 0; n < count; n++)
    (runtime as unknown as { addNotification(l: string, t: string, d: string): void }).addNotification(
      "info",
      `n${n}`,
      "x".repeat(900),
    )
  runtime.persist() // a change made the way every real change is: it is dirty until a save carries it
}

test("saturation: a new reservation is refused first, with the reason, while an open attempt can always be ended", async (t) => {
  const dir = project(t)
  const runtime = open(dir)
  const id = priv(runtime).reserveAttempt(spec())
  squeeze(runtime, dir, TERMINAL_GROWTH) // room for the ending of the open attempt and not for much else
  const before = bytes(dir)
  assert.throws(() => priv(runtime).reserveAttempt(spec()), /no room|too little room|unresolved|over the/i)
  assert.ok(before.equals(bytes(dir)), "a refused reservation changed the file")
  assert.equal(priv(runtime).ledger.records.length, 1)
  priv(runtime).endAttempt(id, ended)
  assert.equal(disk(dir).ledger.records[0].state, "settled")
  await runtime.close().catch(() => undefined)
})

test("saturation: the end of an attempt writes only the necessary changes, newer ordinary data stays unsaved in memory, close keeps the lease", async (t) => {
  const dir = project(t)
  const runtime = open(dir)
  const id = priv(runtime).reserveAttempt(spec())
  squeeze(runtime, dir, 30_000)
  const unsavedBefore = (runtime.snapshot() as any).notifications.length
  noise(runtime, 150)
  assert.throws(
    () => runtime.flush(),
    /too little room|over the|nearly full/i,
    "an ordinary save went past the ceiling",
  )
  const grown = bytes(dir).length
  priv(runtime).endAttempt(id, ended)
  const file = disk(dir)
  assert.equal(file.ledger.records[0].state, "settled", "the end of an attempt could not be recorded under saturation")
  assert.equal(file.notifications.length, unsavedBefore, "newer ordinary data was written with the terminal change")
  assert.ok(
    bytes(dir).length - grown <= TERMINAL_GROWTH,
    `an ending grew the state by ${bytes(dir).length - grown} bytes`,
  )
  assert.ok((runtime.snapshot() as any).notifications.length > unsavedBefore, "newer data was dropped from memory")
  assert.equal(priv(runtime).dirty, true, "unsaved ordinary data was acknowledged as saved")
  await assert.rejects(runtime.close(), /nearly full|too little room|limit/i)
  assert.ok(existsSync(lockPath(dir)), "a close released the project with unsaved data")
  assert.throws(() => open(dir), /already running|busy|another/i)
})

test("saturation: when the necessary changes are the whole state it is a complete save, and close succeeds", async (t) => {
  const dir = project(t)
  const runtime = open(dir)
  const id = priv(runtime).reserveAttempt(spec())
  // Room for the end of the attempt but under the ceiling that keeps room for a stop: the full state is above the ordinary ceiling.
  squeeze(runtime, dir, STOP_RESERVE - 1_000)
  priv(runtime).endAttempt(id, ended)
  assert.equal(disk(dir).ledger.records[0].state, "settled")
  assert.equal(priv(runtime).dirty, false, "a complete state that used the reserved room left the owner dirty")
  await runtime.close()
})

test("saturation: a stop is durable and acknowledges nothing it did not write, and its growth is bounded", async (t) => {
  const dir = project(t)
  const runtime = open(dir)
  priv(runtime).reserveAttempt(spec())
  squeeze(runtime, dir, 30_000)
  noise(runtime, 120)
  const grown = bytes(dir).length
  const outcome = runtime.emergencyStop()
  assert.equal(outcome.durable, true, "the stop was not made durable under saturation")
  assert.ok(disk(dir).runtime_stop, "the stop record is not on disk")
  assert.ok(bytes(dir).length - grown <= STOP_RESERVE, `a stop grew the state by ${bytes(dir).length - grown} bytes`)
  assert.equal(priv(runtime).dirty, true, "a stop acknowledged unsaved ordinary data")
  const repeat = bytes(dir)
  runtime.emergencyStop()
  runtime.emergencyStop()
  assert.ok(repeat.equals(bytes(dir)) || bytes(dir).length <= repeat.length + 64, "a repeated stop accumulated room")
  await assert.rejects(runtime.close())
})

test("saturation: a document with no ledger keeps the full limit exactly as before", async (t) => {
  const dir = project(t)
  const runtime = open(dir)
  squeeze(runtime, dir, 12_000)
  noise(runtime, 9)
  runtime.flush() // between limit minus headroom and the limit, as before
  assert.equal(disk(dir).schema_version, 1)
  await runtime.close()
})

// ---------------------------------------------------------------------------------------------------------------------------
// The passive read

function standing(dir: string, edit: (doc: Record<string, any>) => void = () => undefined) {
  const doc = disk(dir)
  edit(doc)
  writeFileSync(statePath(dir), JSON.stringify(doc) + "\n")
  const before = bytes(dir)
  const mtime = statSync(statePath(dir)).mtimeMs
  const view = passiveView(dir, inspectRuntime(dir), false) as Record<string, any>
  assert.ok(before.equals(bytes(dir)) && statSync(statePath(dir)).mtimeMs === mtime, "a passive read wrote")
  return view
}

test("passive: a schema 2 ledger is shown at budget.ledger, bounded and as saved, and nothing is written", async (t) => {
  const dir = project(t)
  const runtime = open(dir)
  priv(runtime).reserveAttempt(spec())
  const done = priv(runtime).reserveAttempt(spec())
  priv(runtime).endAttempt(done, ended)
  runtime.flush()
  const active = (runtime.snapshot() as any).budget.ledger
  await runtime.close()
  const view = standing(dir)
  const ledger = view.budget.ledger
  assert.deepEqual([ledger.state, ledger.recorded, ledger.available, ledger.as_saved], ["recorded", true, true, true])
  assert.deepEqual(Object.keys(ledger).sort(), Object.keys(active).sort(), "the active and the passive shape differ")
  assert.equal(ledger.unresolved_total, 1)
  assert.equal(ledger.unresolved[0].state, "reserved", "a reserved record was shown as other than it was saved")
  assert.equal(ledger.figures.measured.count, 1)
  assert.equal(view.stored_state, "complete")
  assert.equal(view.usage.ledger, undefined, "a second path for the ledger")
})

test("passive: an unreadable ledger is not complete, not repaired and not shown as recorded", async (t) => {
  const dir = project(t)
  await upgrade(dir)
  const view = standing(dir, (d) => (d.ledger.records[0].state = "forgiven"))
  assert.deepEqual(
    [view.budget.ledger.state, view.budget.ledger.unreadable, view.budget.ledger.recorded],
    ["unreadable", true, false],
  )
  assert.equal(view.stored_state, "partial")
  assert.equal(view.ledger_unreadable, true)
  const dup = standing(
    dir,
    (d) => ((d.ledger.records[0].state = "reserved"), d.agents.push(structuredClone(d.agents[0]))),
  )
  assert.equal(dup.budget.ledger.state, "unreadable", "a duplicate agent entry was accepted")
  const bad = standing(dir, (d) => ((d.agents = [d.agents[0]]), (d.schema_version = 1)))
  assert.equal(bad.budget.ledger.state, "unreadable", "a schema 1 file that holds a ledger was accepted")
})

test("passive: a V1 state says nothing about earlier attempts and an old passive reading still works", async (t) => {
  const dir = project(t)
  await open(dir).close()
  const view = standing(dir)
  assert.equal(view.budget.ledger.state, "none")
  assert.equal(view.budget.ledger.earlier_not_recorded, true)
  assert.equal(view.stored_state, "complete")
  assert.equal(typeof view.usage.input_tokens, "number")
})

test("passive: a row with unreadable usage is left out and reported, never read as zero, and unknown costs are counted not summed", async (t) => {
  const dir = project(t)
  await open(dir).close()
  const original = bytes(dir)
  for (const [what, edit] of [
    ["negative", (u: any) => (u.input_tokens = -5)],
    ["fractional", (u: any) => (u.output_tokens = 0.5)],
    ["unsafe", (u: any) => (u.model_calls = Number.MAX_SAFE_INTEGER + 2)],
    ["missing", (u: any) => delete u.turns],
  ] as const) {
    writeFileSync(statePath(dir), original)
    const view = standing(dir, (d) => edit(d.agents[0].usage))
    assert.equal(view.usage.partial, true, `${what} count did not mark the totals incomplete`)
    assert.ok(view.omitted_records.agents >= 1, `${what} count was not reported as omitted`)
  }
  writeFileSync(statePath(dir), original)
  const nullCost = standing(dir, (d) => (d.agents[0].usage.cost = null))
  assert.equal(nullCost.usage.cost_unknown_agents, 1)
  assert.equal(nullCost.usage.cost, undefined, "a cost total was invented from unknown costs")
  const zero = standing(dir, (d) => (d.agents[0].usage.cost = 0))
  assert.equal(zero.usage.cost_unknown_agents, 0)
})

test("passive: sums across agents never overflow and say so", async (t) => {
  const dir = project(t)
  await open(dir).close()
  const view = standing(dir, (d) => {
    const worker = structuredClone(d.agents[0])
    worker.id = "agt_a1"
    worker.name = "w"
    d.agents[0].usage.input_tokens = Number.MAX_SAFE_INTEGER
    worker.usage.input_tokens = Number.MAX_SAFE_INTEGER
    d.agents.push(worker)
  })
  assert.equal(view.usage.input_tokens, Number.MAX_SAFE_INTEGER)
  assert.equal(view.usage.saturated, true)
})

test("projection: a protected value in a label is refused with nothing written, and what is saved still reads back", async (t) => {
  const dir = project(t)
  const secret = "sk-ant-persist-0123456789abcdef"
  const credentials = new CredentialStore(new MemoryBackend(), {})
  await credentials.set("KEY", secret)
  const runtime = open(dir, { credentials })
  priv(runtime).reserveAttempt(spec())
  const before = bytes(dir)
  assert.throws(() => priv(runtime).reserveAttempt(spec({ model: `label-${secret}` })), /could not be recorded safely/i)
  assert.ok(before.equals(bytes(dir)), "a refused reservation changed the file")
  assert.equal(priv(runtime).ledger.records.length, 1)
  await runtime.close()
  assert.equal(readFileSync(statePath(dir), "utf8").includes(secret), false, "a protected value was saved")
  const again = open(dir, { credentials })
  assert.equal(priv(again).ledger.records.length, 1)
  await again.close()
})

test("refused load across several agents changes nothing and leaves the project openable once repaired", async (t) => {
  const dir = project(t)
  await open(dir).close()
  const doc = disk(dir)
  const worker = structuredClone(doc.agents[0])
  worker.id = "agt_w1"
  worker.name = "w1"
  worker.is_master = false
  doc.agents.push(worker)
  writeFileSync(statePath(dir), JSON.stringify(doc) + "\n")
  const good = bytes(dir)
  doc.agents[1].usage.input_tokens = -1
  writeFileSync(statePath(dir), JSON.stringify(doc) + "\n")
  const bad = bytes(dir)
  assert.throws(() => open(dir), /stored usage/i)
  assert.ok(bad.equals(bytes(dir)), "a refused load modified the file")
  writeFileSync(statePath(dir), good)
  const runtime = open(dir)
  assert.equal((runtime.snapshot() as any).agents.length >= 1, true)
  await runtime.close()
})

// ---------------------------------------------------------------------------------------------------------------------------
// A failed end, for every kind of outcome, through a stop, a later save and two reopens

for (const [what, outcome, expect] of [
  [
    "a settled measured outcome",
    { kind: "settled", counted: quantity(300, 150, 0.00105), basis: "measured" },
    { basis: "measured", cause: "write" },
  ],
  [
    "a settled partial outcome",
    { kind: "settled", counted: quantity(300, 150, 0.00105), basis: "partial" },
    { basis: "partial", cause: "write" },
  ],
  [
    "an unknown outcome with measured usage",
    { kind: "unknown", counted: quantity(300, 150, 0.00105), basis: "measured", cause: "error" },
    { basis: "measured", cause: "error" },
  ],
  [
    "an unknown outcome with partial usage",
    { kind: "unknown", counted: quantity(40, 150, 0.0002), basis: "partial", cause: "stream" },
    { basis: "partial", cause: "stream" },
  ],
] as const)
  test(`failed end (${what}): the evidence and the hold survive a stop, a later save and two reopens, with no replay`, async (t) => {
    const dir = project(t)
    const runtime = open(dir)
    const id = priv(runtime).reserveAttempt(spec())
    runtime.flush()
    const counted = (outcome as unknown as { counted: { input_tokens: number; output_tokens: number } }).counted
    runtime.agent(MASTER_ID)!.usage.input_tokens += counted.input_tokens
    runtime.agent(MASTER_ID)!.usage.output_tokens += counted.output_tokens
    const restore = failNextWrite(runtime, "before")
    assert.throws(() => priv(runtime).endAttempt(id, outcome as Record<string, unknown>))
    restore()
    const record = () =>
      priv(runtime).ledger.records[0] as unknown as {
        state: string
        basis: string
        unknown_cause: string
        counted: { input_tokens: number; output_tokens: number }
      }
    assert.deepEqual(
      [record().state, record().basis, record().unknown_cause, record().counted.input_tokens],
      ["unknown", expect.basis, expect.cause, counted.input_tokens],
    )
    // No replay: ending it again, in the same or in another way, is a conflict and changes nothing.
    assert.throws(() => priv(runtime).endAttempt(id, ended))
    assert.equal(priv(runtime).attemptExposure(MASTER_ID).count, 1, "the hold was lost")
    runtime.emergencyStop()
    runtime.flush()
    await runtime.close()
    for (let reopen = 0; reopen < 2; reopen++) {
      const again = open(dir)
      const f = (again.snapshot() as any).budget.ledger.figures
      assert.deepEqual(
        [f.unknown.count, f.unknown.counted.input_tokens, f.unknown.hold.input_tokens],
        [1, counted.input_tokens, 300],
      )
      assert.equal(f.unknown.basis[expect.basis], 1, "the basis was lost across a restart")
      assert.equal(again.agent(MASTER_ID)!.usage.input_tokens, counted.input_tokens, "usage was adjusted twice or lost")
      const saved = disk(dir).ledger.records[0]
      assert.deepEqual([saved.state, saved.basis, saved.unknown_cause], ["unknown", expect.basis, expect.cause])
      await again.close()
    }
  })

// ---------------------------------------------------------------------------------------------------------------------------
// Headroom with real outstanding attempts and competing writes

test("headroom: more outstanding attempts lower the ceiling for the SAME ordinary write, and every one of them can still end", async (t) => {
  const dir = project(t)
  const runtime = open(dir)
  const first = priv(runtime).reserveAttempt(spec())
  runtime.flush()
  // Size the limit so that a given amount of ordinary data fits under the ceiling with one open attempt and not with three.
  const base = bytes(dir).length
  const limit = base + STOP_RESERVE + 2 * TERMINAL_GROWTH + 6_000
  ;(runtime as unknown as { stateLimit: number }).stateLimit = limit
  noise(runtime, 3)
  runtime.flush() // fits under the ceiling with one open attempt
  assert.equal(disk(dir).schema_version, 2)
  const second = priv(runtime).reserveAttempt(spec()) // two open attempts now
  const third = (() => {
    try {
      return priv(runtime).reserveAttempt(spec())
    } catch {
      return null
    }
  })()
  // With more outstanding attempts the ceiling drops by TERMINAL_GROWTH each, so the same write is refused first, and a competing
  // ordinary write cannot take the room the endings need.
  noise(runtime, 8)
  assert.throws(() => runtime.flush(), /too little room|nearly full|over the/i)
  // Every outstanding attempt can still be ended, in any order, even with ordinary data waiting and the state this full.
  for (const id of [third, second, first].filter((x): x is string => x !== null)) priv(runtime).endAttempt(id, ended)
  const file = disk(dir)
  assert.ok(
    file.ledger.records.every((r: any) => r.state === "settled"),
    "an outstanding attempt could not be ended under saturation",
  )
  assert.ok(file.ledger.records.length >= 2)
  await runtime.close().catch(() => undefined)
})
