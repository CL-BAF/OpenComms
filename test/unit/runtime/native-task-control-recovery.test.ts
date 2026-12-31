/**
 * OC21-A41-S2B2-2F (file 2 of 3): RED tests for what a cancel or fail of a native task must survive: a full queue, full receipt
 * collections, a saved state with no room left, a definite or an ambiguous write failure, a restart, and the reader fence.
 *
 * The cases are written as INVARIANTS wherever the design may legitimately choose between two answers, so that no case pins an
 * internal spelling and none can pass for the wrong reason. The invariants are these. A control that returns has committed: it is in
 * the saved file when it returns. A control that is refused has changed nothing: not the file, not the memory, not an event, not a
 * row. A refusal is typed and says what to retry. No control reports success while any part of it, or any unsaved ordinary data it
 * was saved with, is silently lost. A replay of a key answers with the original reply and does nothing more.
 *
 * Titles carry the tag of the run that is reported with the file. RED fails on the current legacy status branch. CONTROL passes today.
 * Setups are small seeded real states, never long loops. Every world is private, with an inert adapter and an owned destination that
 * must receive nothing.
 */
import assert from "node:assert/strict"
import fs, { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { masterTools } from "../../../src/runtime/agent-tools.js"
import { CredentialStore, MemoryBackend } from "../../../src/runtime/credentials.js"
import {
  MASTER_ID,
  NativeRuntime,
  RuntimeError,
  STOP_RESERVE,
  TERMINAL_GROWTH,
  UnconfirmedWriteError,
  type RuntimeDeps,
} from "../../../src/runtime/runtime.js"
import { defaultSettings, validSettings } from "../../../src/runtime/settings.js"
import { FakeProvider } from "./fake-provider.js"
import { ScriptedAdapter } from "./scripted-provider.js"

/** A saved document or a view, read loosely. */
type Doc = Record<string, any>

interface World {
  runtime: NativeRuntime
  dir: string
  seen: Array<{ type: string; text: string }>
  reopen(): Promise<NativeRuntime>
  reseed(edit: (doc: Doc) => void): Promise<NativeRuntime>
  /** A second, private project that starts from the exact saved bytes given, as a restart on a copy of the file would. */
  openCopy(text: string): { runtime: NativeRuntime; dir: string }
}

const statePath = (dir: string) => join(dir, ".opencomms", "runtime", "state.json")
const bytes = (dir: string) => readFileSync(statePath(dir), "utf8")
const disk = (dir: string): Doc => JSON.parse(bytes(dir)) as Doc

async function world(t: TestContext): Promise<World> {
  const provider = await new FakeProvider().start()
  const root = mkdtempSync(join(tmpdir(), "oc-ctlr-"))
  const dir = join(root, "project")
  mkdirSync(dir)
  const s = defaultSettings()
  s.providers = [
    {
      id: "fake",
      kind: "openai-compatible",
      base_url: provider.base,
      credential: { source: "none" },
      default_model: "scripted-model",
    },
  ]
  s.master.provider = "fake"
  s.master.model = "scripted-model"
  const valid = validSettings(s)
  const adapter = new ScriptedAdapter(() => ({ text: "ok" }))
  const credentials = new CredentialStore(new MemoryBackend(), {})
  const seen: Array<{ type: string; text: string }> = []
  const opened: NativeRuntime[] = []
  const copies: NativeRuntime[] = []
  const make = (extra: Partial<RuntimeDeps> = {}) => {
    const runtime = new NativeRuntime({
      projectDir: dir,
      loadSettings: () => valid,
      saveSettings: (next) => next,
      credentials,
      adapterFor: () => adapter,
      ...extra,
    })
    runtime.subscribe((event) => seen.push({ type: event.type, text: JSON.stringify(event) }))
    opened.push(runtime)
    return runtime
  }
  const first = make()
  t.after(async () => {
    try {
      for (const runtime of [...copies, ...[...opened].reverse()]) await runtime.close().catch(() => undefined)
    } finally {
      await provider.stop()
      rmSync(root, { recursive: true, force: true })
    }
    assert.equal(provider.requests.length, 0, "the owned destination received a request")
  })
  const closeLast = async () => {
    await opened
      .at(-1)!
      .close()
      .catch(() => undefined)
  }
  return {
    runtime: first,
    dir,
    seen,
    async reopen() {
      await closeLast()
      return make()
    },
    async reseed(edit) {
      await closeLast()
      const doc = JSON.parse(readFileSync(statePath(dir), "utf8")) as Doc
      edit(doc)
      writeFileSync(statePath(dir), JSON.stringify(doc) + "\n")
      return make()
    },
    openCopy(text) {
      const copy = join(root, `copy-${copies.length}`)
      mkdirSync(join(copy, ".opencomms", "runtime"), { recursive: true })
      writeFileSync(statePath(copy), text)
      const runtime = new NativeRuntime({
        projectDir: copy,
        loadSettings: () => valid,
        saveSettings: (next) => next,
        credentials,
        adapterFor: () => adapter,
      })
      copies.push(runtime) // never the one a reopen closes
      return { runtime, dir: copy }
    },
  }
}

const worker = (runtime: NativeRuntime, name: string) => runtime.deploy("user", { name, template: "general" }).id
const spec = (over: Partial<{ title: string; assign_to: string | null }> = {}) => ({
  title: "a task",
  description: "do it",
  criteria: ["it is done"],
  priority: "normal" as const,
  depends_on: [] as string[],
  assign_to: null as string | null,
  ...over,
})
type Patch = { status?: string; priority?: string; note?: string }
type Update = (actor: string, task: string, change: Patch, options?: { operation_id?: string }) => unknown
const control = (runtime: NativeRuntime, task: string, patch: Patch, operation?: string, actor = "user") =>
  (runtime.updateTask as unknown as Update).call(
    runtime,
    actor,
    task,
    patch,
    operation ? { operation_id: operation } : undefined,
  )
type Assign = (actor: string, task: string, agent: string, note: string, options?: { operation_id?: string }) => unknown
const assign = (runtime: NativeRuntime, task: string, agent: string, note = "", operation?: string) =>
  (runtime.assignTask as unknown as Assign).call(
    runtime,
    "user",
    task,
    agent,
    note,
    operation ? { operation_id: operation } : undefined,
  )
const taskId = (dir: string, title: string) =>
  (disk(dir).tasks as Doc[]).find((task) => task.title === title)!.id as string
const taskOf = (dir: string, id: string): Doc => (disk(dir).tasks as Doc[]).find((task) => task.id === id)!
const snapshotTask = (runtime: NativeRuntime, id: string): Doc =>
  ((runtime.snapshot() as Doc)["tasks"] as Doc[]).find((task) => task.id === id)!
const keyConflict = (error: unknown) =>
  error instanceof RuntimeError && error.code === "conflict" && /operation id was already used/i.test(error.message)
function attempt<T>(call: () => T): { value: T | undefined; error: unknown } {
  try {
    return { value: call(), error: null }
  } catch (error) {
    return { value: undefined, error }
  }
}

/** The private surface a test needs to squeeze room, hold an attempt open and break a write, as the persistence tests do. */
interface Priv {
  reserveAttempt(spec: Record<string, unknown>): string
  endAttempt(id: string, outcome: Record<string, unknown>): void
  lease: { fenced: (fn: () => void, retries?: number) => void }
  addNotification(level: string, title: string, detail: string): void
  dirty: boolean
  stateLimit: number
}
const priv = (runtime: NativeRuntime) => runtime as unknown as Priv
const quantity = (input: number, output: number, cost: number | null) => ({
  input_tokens: input,
  output_tokens: output,
  cost,
})
const attemptSpec = () => ({
  agent_id: MASTER_ID,
  turn_id: null,
  purpose: "step",
  retry: 0,
  provider: "fake",
  model: "scripted-model",
  destination: "d".repeat(32),
  price: { input_per_mtok: 1, output_per_mtok: 5 },
  exposure: quantity(300, 150, 0.00105),
})
const ended = { kind: "settled", counted: quantity(300, 150, 0.00105), basis: "measured" }
const noise = (runtime: NativeRuntime, count: number) => {
  for (let n = 0; n < count; n++) priv(runtime).addNotification("info", `n${n}`, "x".repeat(900))
  runtime.persist()
}
/** The state may grow by `room` bytes more than it holds now before the limit this runtime reads back is reached. */
function squeeze(runtime: NativeRuntime, dir: string, room: number): void {
  runtime.flush()
  priv(runtime).stateLimit = bytes(dir).length + room
}

for (const action of ["stop", "pause"] as const) {
  for (const masterHeld of [false, true]) {
    test(
      "a durable emergency stop covers an unsaved " + action + " when the master was already held=" + masterHeld,
      async (t) => {
        const w = await world(t)
        const r = w.runtime
        const id = worker(r, "Affected")
        const kept = worker(r, "Already paused")
        r.setPaused("user", kept, true)
        if (masterHeld) r.setPaused("user", MASTER_ID, true)
        const open = priv(r).reserveAttempt(attemptSpec())
        if (masterHeld) priv(r).endAttempt(open, ended)
        squeeze(r, w.dir, STOP_RESERVE + (masterHeld ? 0 : TERMINAL_GROWTH) + 16)
        const before = bytes(w.dir)
        noise(r, 3)
        const refused = (error: unknown) => error instanceof RuntimeError && error.detail?.["active_only"] === true
        if (action === "pause") assert.throws(() => r.setPaused("user", id, true), refused)
        else await assert.rejects(r.terminate(id, "test stop"), refused)
        assert.equal(bytes(w.dir), before)
        const stopped = r.emergencyStop()
        assert.equal(stopped.durable, true)
        assert.equal(priv(r).dirty, true, "ordinary unsaved data stays dirty")
        const saved = bytes(w.dir)
        assert.equal(saved.includes("x".repeat(500)), false)
        const recovered = w.openCopy(saved).runtime
        recovered.setPaused("user", MASTER_ID, false)
        const holds = (recovered.snapshot().runtime_stop as { agent_ids: string[] }).agent_ids
        assert.equal(recovered.runner(id)?.agent.status, "paused", "the prior worker must not become available")
        assert.ok(holds.includes(id))
        assert(!holds.includes(kept), "an earlier saved pause remains independent")
        assert.throws(() => recovered.setPaused(MASTER_ID, id, false), /operator/)
        assert.throws(() => recovered.createTask("user", spec({ assign_to: id })), /emergency stop/i)
        // Completing work after the partial write cannot drop the saved barrier.
        if (!masterHeld) priv(r).endAttempt(open, ended)
        assert.equal(disk(w.dir).ledger.records[0].state, "settled")
        assert.ok(disk(w.dir).runtime_stop.agent_ids.includes(id))
        assert.equal(r.emergencyStop().durable, true)
        assert.ok(disk(w.dir).runtime_stop.agent_ids.includes(id))
        priv(r).stateLimit += 100000
        r.flush()
        const after = w.openCopy(bytes(w.dir)).runtime
        assert.equal(after.runner(id)?.agent.status, action === "stop" ? undefined : "paused")
        assert(
          !(after.snapshot().runtime_stop as { agent_ids: string[] }).agent_ids.includes(id),
          "a complete save uses the actual control",
        )
      },
    )
  }
}

test("an emergency stop cannot claim a failed pause was saved without room for any record", async (t) => {
  const w = await world(t)
  const r = w.runtime
  const id = worker(r, "Affected")
  r.setPaused("user", MASTER_ID, true)
  squeeze(r, w.dir, 1)
  const before = bytes(w.dir)
  noise(r, 3)
  assert.throws(() => r.setPaused("user", id, true), /in memory/)
  assert.equal(r.emergencyStop().durable, false)
  assert.equal(bytes(w.dir), before)
  priv(r).stateLimit += 100000
  assert.equal(r.emergencyStop().durable, true)
  assert.equal(w.openCopy(bytes(w.dir)).runtime.runner(id)?.agent.status, "paused")
})

/** Make the next write fail before the replacement ("before") or report an error after it ("after"). */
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
/**
 * The replacement really happens and then reports an error: a confirmed commit whose acknowledgement is lost. The returned handle
 * says whether the fault actually fired, so a case can never pass because the fault never happened. Private test fixture only.
 */
function loseAck(t: TestContext, match: (document: string) => boolean) {
  const original = fs.renameSync
  let left = 1
  let fired = false
  t.mock.method(fs, "renameSync", (from: string, to: string) => {
    if (!String(to).endsWith("state.json") || left <= 0 || !match(readFileSync(String(from), "utf8")))
      return original(from, to)
    left--
    original(from, to)
    fired = true
    throw new Error("the acknowledgement was lost")
  })
  syncBuiltinESMExports()
  t.after(() => {
    try {
      t.mock.restoreAll()
    } finally {
      syncBuiltinESMExports()
    }
  })
  return { fired: () => fired }
}
/** Make the readback after a replacement unable to prove anything: the truly unconfirmed outcome (the seam of A41-S1-R2). */
function blindReadback(runtime: NativeRuntime): void {
  ;(runtime as unknown as { confirmWrite: () => string }).confirmWrite = () => "unknown"
}

async function assigned(t: TestContext) {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  worker(w.runtime, "B")
  w.runtime.createTask("user", spec({ title: "work" }))
  const id = taskId(w.dir, "work")
  assign(w.runtime, id, a, "assignment note", "op-assign")
  w.runtime.flush()
  return { w, a, id }
}

/**
 * A key is bound to its workspace. The saved bytes copied to another folder are another workspace, so the same key there neither
 * answers the original reply nor changes that copy.
 */
function copyCannotReplay(w: World, saved: string, id: string, patch: Patch, operation: string, original: unknown) {
  const copy = w.openCopy(saved)
  const outcome = attempt(() => control(copy.runtime, id, patch, operation))
  assert.notEqual(outcome.value, original, "a copied workspace answered the original reply")
  assert.ok(outcome.error instanceof RuntimeError, "and it refuses, as the task is already decided there")
  // (No flush: a refused control writes nothing, and a flush would rewrite the file with whatever the opening normalized.)
  assert.equal(bytes(copy.dir), saved, "and the copy was not mutated by the same key")
}

/** The invariant of an answer. A success is saved when it returns, and a refusal is typed and moved nothing. */
function holds(
  w: World,
  runtime: NativeRuntime,
  id: string,
  before: string,
  outcome: { error: unknown },
  kind = "cancelled",
) {
  if (outcome.error === null) {
    assert.equal(taskOf(w.dir, id).status, kind, "a control that returned is the latest saved state")
  } else {
    assert.ok(outcome.error instanceof RuntimeError, `a typed refusal, not ${String(outcome.error)}`)
    assert.equal(bytes(w.dir), before, "a refused control wrote nothing")
    assert.notEqual(snapshotTask(runtime, id).status, kind, "and applied nothing in memory")
  }
}

// =========================================================================================================================
// 1. No slot, no receipt slot
// =========================================================================================================================

/** Rows of unrelated, queued, untagged input that bring the queue to exactly `total` unresolved rows. */
function fillQueue(doc: Doc, total: number, to: string): void {
  const rows = doc.messages as Doc[]
  const unresolved = rows.filter((m) => m.status === "queued" || (m.status === "delivered" && m.requires_ack)).length
  const need = total - unresolved
  assert.ok(need >= 0 && need <= 2_000, `the seed needs ${need} rows`)
  const newest = Math.max(0, ...rows.map((m) => m.created_at as number))
  for (let k = 0; k < need; k++)
    rows.push({
      id: "msg_" + createHash("sha256").update(`fill:${k}`).digest("hex").slice(0, 20),
      from: "user",
      to,
      content: `Filler ${k}.`,
      priority: "normal",
      created_at: newest + 1 + k,
      hops: 0,
      reply_to: null,
      task_id: null,
      requires_ack: false,
      status: "queued",
      delivered_at: null,
      acked_at: null,
    })
}

test("CONTROL (red before 2W1):with 2,000 unresolved rows (operator, agent and settlement reserves all full) a cancel still takes effect and is saved when it returns", async (t) => {
  const { w, a, id } = await assigned(t)
  const full = await w.reseed((doc) => fillQueue(doc, 2_000, a))
  assert.equal(full.queuePressure().unresolved, 2_000, "SETUP: the queue is full")
  const before = bytes(w.dir)
  const outcome = attempt(() => control(full, id, { status: "cancelled", note: "stop it" }, "op-full"))
  assert.equal(outcome.error, null, "a control needs no queue slot and is never refused for a full queue")
  holds(w, full, id, before, outcome)
  assert.ok(full.queuePressure().unresolved <= 2_000, "and it never made the queue larger")
})

test("CONTROL (red before 2W1):the master's control at a full queue takes effect as well", async (t) => {
  const { w, a, id } = await assigned(t)
  const full = await w.reseed((doc) => fillQueue(doc, 2_000, a))
  const before = bytes(w.dir)
  const tool = masterTools(full).find((candidate) => candidate.name === "update_task")!
  const result = await tool.run({ task_id: id, status: "failed", note: "wrong approach" }, {
    agentId: MASTER_ID,
  } as never)
  assert.notEqual(result.is_error, true, String(result.content))
  holds(w, full, id, before, { error: null }, "failed")
})

// =========================================================================================================================
// 2. Receipts and replay: no accepted lost key
// =========================================================================================================================

const entry = (i: number, task: string, kind?: string) => ({
  key: i.toString(16).padStart(64, "0"),
  intent: i.toString(16).padStart(64, "1"),
  task_id: task,
  message: `Seeded ${i}.`,
  at: 1_700_000_000_000 + i,
  ...(kind ? { kind } : {}),
})

async function fullReceipts(t: TestContext) {
  const { w, a, id } = await assigned(t)
  control(w.runtime, id, { note: "makes it a schema 4 document" }, "op-note")
  w.runtime.flush()
  const full = await w.reseed((doc) => {
    doc.receipts = Array.from({ length: 2_000 }, (_, i) => entry(i, id))
    doc.assign_receipts = Array.from({ length: 2_000 }, (_, i) => entry(i + 5_000, id))
    doc.task_ops = Array.from({ length: 2_000 }, (_, i) => entry(i + 9_000, id, "update"))
  })
  return { w, a, id, full }
}

test("CONTROL (red before 2W1):with all three receipt collections full a keyed cancel still commits and its key is never lost across a restart", async (t) => {
  const { w, id, full } = await fullReceipts(t)
  const reply = control(full, id, { status: "cancelled", note: "stop" }, "op-last")
  full.flush() // this case is about the key, so a saving that is still lazy cannot hide it
  assert.equal(taskOf(w.dir, id).status, "cancelled", "SETUP: the control took effect")
  const saved = bytes(w.dir)
  copyCannotReplay(w, saved, id, { status: "cancelled", note: "stop" }, "op-last", reply)
  const again = await w.reopen()
  const replay = attempt(() => control(again, id, { status: "cancelled", note: "stop" }, "op-last"))
  assert.equal(replay.error, null, "the key is still known after a restart")
  assert.equal(replay.value, reply, "and answers with the original reply")
  again.flush()
  assert.equal(bytes(w.dir), saved, "doing nothing more")
  const other = attempt(() => control(again, id, { status: "cancelled", note: "different" }, "op-last"))
  assert.ok(keyConflict(other.error), `another intent under that key conflicts: ${String(other.error)}`)
})

test("CONTROL (red before 2W1):with all three receipt collections full an unkeyed master control commits, and a SECOND keyed cancel of another task also commits and replays on a reopened copy", async (t) => {
  const { w, id, full } = await fullReceipts(t)
  full.createTask("user", spec({ title: "second" }))
  full.flush()
  const second = taskId(w.dir, "second")
  const outcome = attempt(() => control(full, id, { status: "failed" }, undefined, MASTER_ID))
  assert.equal(outcome.error, null, "an unkeyed control needs no receipt")
  full.flush()
  assert.equal(taskOf(w.dir, id).status, "failed", "SETUP: the first control took effect")
  const keyed = attempt(() => control(full, second, { status: "cancelled", note: "second" }, "op-second"))
  assert.equal(keyed.error, null, `a second keyed cancel is a success, not a refusal: ${String(keyed.error)}`)
  assert.equal(taskOf(w.dir, second).status, "cancelled", "and it is saved when it returns")
  const saved = bytes(w.dir)
  copyCannotReplay(w, saved, second, { status: "cancelled", note: "second" }, "op-second", keyed.value)
  // A restart of the same project (a key is bound to its workspace, so a copy in another folder is a different workspace).
  const again = await w.reopen()
  const replay = attempt(() => control(again, second, { status: "cancelled", note: "second" }, "op-second"))
  assert.equal(replay.error, null, "its key replays after a restart")
  assert.equal(replay.value, keyed.value, "with the original reply")
  again.flush()
  assert.equal(bytes(w.dir), saved, "and does nothing more")
})

// =========================================================================================================================
// 3. The reader fence
// =========================================================================================================================

const FENCED = (doc: Doc) => (doc.schema_version as number) > 4

for (const [what, patch, operation, actor] of [
  ["a keyed operator cancel", { status: "cancelled" }, "op-fence", "user"],
  ["an unkeyed master fail", { status: "failed" }, undefined, MASTER_ID],
] as const) {
  test(`CONTROL (red before 2W1):${what} writes a reader fence that an earlier v4 reader must refuse, whether or not any receipt records it`, async (t) => {
    const { w, id } = await assigned(t)
    control(w.runtime, id, { note: "a schema 4 document" }, "op-note")
    w.runtime.flush()
    assert.equal(disk(w.dir).schema_version, 4, "SETUP: the project is a schema 4 project")
    control(w.runtime, id, patch, operation, actor)
    w.runtime.flush()
    assert.ok(FENCED(disk(w.dir)), `the saved version is ${disk(w.dir).schema_version}, a v4 reader would open it`)
  })
}

test("CONTROL (red before 2W1):the fence is written with the first control even when no receipt slot exists", async (t) => {
  const { w, id, full } = await fullReceipts(t)
  control(full, id, { status: "cancelled" }, "op-fence")
  full.flush()
  assert.ok(FENCED(disk(w.dir)), `the saved version is ${disk(w.dir).schema_version}`)
})

test("CONTROL: a project that never meets a control keeps its version and its older readers", async (t) => {
  const { w, id } = await assigned(t)
  assert.equal(disk(w.dir).schema_version, 3)
  control(w.runtime, id, { priority: "high" }, "op-priority")
  w.runtime.flush()
  assert.equal(disk(w.dir).schema_version, 4, "the non status writer still gives v4")
  assert.equal(FENCED(disk(w.dir)), false)
})

test("CONTROL: a file of an unsupported version (99) is refused and left untouched (this is the unsupported version only, not a control fence)", async (t) => {
  const { w } = await assigned(t)
  await w.runtime.close().catch(() => undefined)
  const doc = disk(w.dir)
  doc.schema_version = 99
  writeFileSync(statePath(w.dir), JSON.stringify(doc) + "\n")
  const prepared = bytes(w.dir)
  await assert.rejects(w.reopen(), Error, "an unsupported version is refused")
  assert.equal(bytes(w.dir), prepared, "and the file is exactly as it was")
})

// =========================================================================================================================
// 4. No room: every schema, with and without a ledger
// =========================================================================================================================

/** A project in v3 or v4, with or without an attempt ledger, squeezed so that `gap` bytes remain below its ordinary ceiling. */
async function tight(t: TestContext, version: 3 | 4, ledger: boolean, gap: number) {
  const { w, a, id } = await assigned(t)
  if (version === 4) control(w.runtime, id, { note: "makes it a schema 4 document" }, "op-note")
  let open = ""
  if (ledger) open = priv(w.runtime).reserveAttempt(attemptSpec())
  const headroom = ledger ? STOP_RESERVE + TERMINAL_GROWTH : 0
  squeeze(w.runtime, w.dir, headroom + gap)
  assert.equal(disk(w.dir).schema_version, version, `SETUP: exactly schema ${version}`)
  assert.equal(Boolean(disk(w.dir).ledger), ledger, "SETUP: the ledger is there or is not")
  return { w, a, id, open }
}

for (const version of [3, 4] as const) {
  for (const ledger of [false, true]) {
    test(`CONTROL (red before 2W1):v${version} ${ledger ? "with" : "without"} a ledger, 6,000 bytes of room and newer data that cannot be saved: a small cancel SUCCEEDS and is saved when it returns, replays on a reopened copy and leaves the newer data dirty`, async (t) => {
      const { w, id, open } = await tight(t, version, ledger, 6_000)
      noise(w.runtime, 120) // far more unsaved ordinary data than the state can take
      const savedNotes = (disk(w.dir).notifications as unknown[]).length
      const memoryNotes = ((w.runtime.snapshot() as Doc).notifications as unknown[]).length
      assert.ok(memoryNotes > savedNotes, "SETUP: newer ordinary data is unsaved")
      const before = bytes(w.dir)
      const result = attempt(() => control(w.runtime, id, { status: "cancelled", note: "stop" }, "op-tight"))
      assert.equal(
        result.error,
        null,
        `a small control with 6,000 bytes of room is not refused: ${String(result.error)}`,
      )
      const task = taskOf(w.dir, id)
      assert.equal(task.status, "cancelled", "it is saved when it returns")
      assert.deepEqual(
        (task.notes as Doc[] | undefined)?.map((entry) => entry.text),
        version === 4 ? ["makes it a schema 4 document", "stop"] : ["stop"],
        "with its note, after the one a schema 4 start was made with, in this order",
      )
      assert.notEqual(bytes(w.dir), before)
      assert.equal(
        priv(w.runtime).dirty,
        true,
        "the newer ordinary data that did not fit is never acknowledged as saved",
      )
      assert.equal((disk(w.dir).notifications as unknown[]).length, savedNotes, "none of it was written")
      assert.equal(
        ((w.runtime.snapshot() as Doc).notifications as unknown[]).length,
        memoryNotes,
        "and none was dropped",
      )
      // The key replays and does nothing more. (The project cannot be restarted in place while newer data is unsaved, and a copy in
      // another folder is another workspace for a key, so the replay is asked of the same runtime and the restart is asked to find
      // exactly the one control in the saved bytes.)
      const saved = bytes(w.dir)
      const replay = attempt(() => control(w.runtime, id, { status: "cancelled", note: "stop" }, "op-tight"))
      assert.equal(replay.error, null, "the replay is answered")
      assert.equal(replay.value, result.value, "with the original reply")
      assert.equal(bytes(w.dir), saved, "and nothing was added")
      copyCannotReplay(w, saved, id, { status: "cancelled", note: "stop" }, "op-tight", result.value)
      const copy = w.openCopy(saved)
      const restarted = (copy.runtime.snapshot() as Doc).tasks.find((candidate: Doc) => candidate.id === id) as Doc
      assert.equal(restarted.status, "cancelled", "a restart of the saved bytes finds the decision")
      assert.equal(restarted.control.kind, "cancelled")
      assert.equal(
        (restarted.history as Doc[]).filter((h) => /cancelled/.test(String(h.change))).length,
        1,
        "exactly once",
      )
      // The room for an independent stop and for ending an open attempt was not used.
      const stop = w.runtime.emergencyStop()
      if (ledger) {
        assert.equal(stop.durable, true, "the room for a stop was never used")
        priv(w.runtime).endAttempt(open, ended)
        assert.equal(disk(w.dir).ledger.records[0].state, "settled", "nor the room for ending the open attempt")
      } else {
        assert.equal(stop.durable, Boolean(disk(w.dir).runtime_stop), "a stop says truthfully whether it is on disk")
      }
    })
  }
}

test("CONTROL (red before 2W1):with a ledger and an open attempt a cancel stays inside the ceiling that keeps room for a stop and for ending the attempt", async (t) => {
  const { w, id, open } = await tight(t, 4, true, 3_000)
  const note = "\u0001".repeat(4_000) // 4,000 characters, about 24,000 bytes once escaped
  const before = bytes(w.dir)
  const tooBig = attempt(() => control(w.runtime, id, { status: "cancelled", note }, "op-big"))
  assert.ok(
    tooBig.error instanceof RuntimeError && (tooBig.error.code === "limit" || tooBig.error.code === "conflict"),
    `the whole patch is refused with a typed error that says what to retry, not ${String(tooBig.error)}`,
  )
  assert.equal(bytes(w.dir), before, "and nothing was written")
  assert.notEqual(snapshotTask(w.runtime, id).status, "cancelled")
  const alone = attempt(() => control(w.runtime, id, { status: "cancelled" }, "op-alone"))
  assert.equal(alone.error, null, "the status alone fits and is the retry")
  assert.equal(taskOf(w.dir, id).status, "cancelled", "and is saved when it returns")
  const stop = w.runtime.emergencyStop()
  assert.equal(stop.durable, true, "the room for a stop was never used")
  priv(w.runtime).endAttempt(open, ended)
  assert.equal(disk(w.dir).ledger.records[0].state, "settled", "nor the room for ending the open attempt")
})

for (const ledger of [false, true]) {
  test(`CONTROL (red before 2W1):${ledger ? "with" : "without"} a ledger and 40 bytes of room even the status alone is a typed limit refusal, the original bytes are preserved and an independent stop is not poisoned`, async (t) => {
    const { w, id, open } = await tight(t, 4, ledger, 40)
    const before = bytes(w.dir)
    const outcome = attempt(() => control(w.runtime, id, { status: "cancelled" }, "op-none"))
    assert.ok(
      outcome.error instanceof RuntimeError && outcome.error.code === "limit",
      `a typed limit refusal, not ${String(outcome.error)}`,
    )
    assert.equal(bytes(w.dir), before, "the original bytes are preserved")
    assert.notEqual(snapshotTask(w.runtime, id).status, "cancelled", "nothing was applied in memory")
    const stop = w.runtime.emergencyStop()
    if (ledger) {
      assert.equal(stop.durable, true, "the failed control did not use or poison the room for a stop")
      priv(w.runtime).endAttempt(open, ended)
      assert.equal(disk(w.dir).ledger.records[0].state, "settled", "nor the room for ending the attempt")
    } else {
      assert.equal(stop.durable, Boolean(disk(w.dir).runtime_stop), "a stop says truthfully whether it is on disk")
    }
  })
}

// =========================================================================================================================
// 5. Failure of the write itself
// =========================================================================================================================

test("CONTROL (red before 2W1):a definite write failure refuses the whole control and moves nothing, and the same key then commits exactly once", async (t) => {
  const { w, id } = await assigned(t)
  const before = bytes(w.dir)
  const heard = w.seen.length
  const restore = failNextWrite(w.runtime, "before")
  const outcome = attempt(() => control(w.runtime, id, { status: "cancelled", priority: "high", note: "x" }, "op-fail"))
  restore()
  assert.ok(outcome.error instanceof Error, "the failure is the answer, not a success")
  assert.equal(bytes(w.dir), before)
  assert.notEqual(snapshotTask(w.runtime, id).status, "cancelled", "nothing was applied in memory")
  assert.equal(snapshotTask(w.runtime, id).priority, "normal")
  assert.equal(
    w.seen.slice(heard).some((entry) => entry.type === "task_changed"),
    false,
    "nothing was announced",
  )
  const retry = attempt(() => control(w.runtime, id, { status: "cancelled", priority: "high", note: "x" }, "op-fail"))
  assert.equal(retry.error, null, "the same key is still free")
  assert.equal(taskOf(w.dir, id).status, "cancelled")
  assert.equal(
    (taskOf(w.dir, id).history as Doc[]).filter((h) => /cancelled/.test(String(h.change))).length,
    1,
    "exactly one control is on record",
  )
})

const controls = (dir: string, id: string) =>
  (taskOf(dir, id).history as Doc[]).filter((h) => /cancelled/.test(String(h.change))).length

test("CONTROL (red before 2W1):a CONFIRMED commit with a lost acknowledgement is saved with a warning, announced once, and a retry of the key answers it and adds nothing", async (t) => {
  const { w, id } = await assigned(t)
  const fault = loseAck(t, (document) => /"status":"cancelled"/.test(document))
  const heard = w.seen.length
  const first = attempt(() => control(w.runtime, id, { status: "cancelled", note: "stop" }, "op-lost"))
  assert.equal(fault.fired(), true, "the control reached the file while it ran, and its acknowledgement was lost")
  assert.equal(
    first.error,
    null,
    `the exact bytes are on disk, so it is a success with a warning, not ${String(first.error)}`,
  )
  assert.equal(taskOf(w.dir, id).status, "cancelled", "and it is saved when it returns")
  const events = w.seen.slice(heard)
  assert.equal(events.filter((entry) => entry.type === "task_changed").length, 1, "announced exactly once")
  assert.ok(
    events.some((entry) => entry.type === "notification" && /warning/.test(entry.text)),
    "with a warning that the acknowledgement was lost",
  )
  const saved = bytes(w.dir)
  copyCannotReplay(w, saved, id, { status: "cancelled", note: "stop" }, "op-lost", first.value)
  const again = await w.reopen()
  const retry = attempt(() => control(again, id, { status: "cancelled", note: "stop" }, "op-lost"))
  assert.equal(retry.error, null, "the retry of the key is answered after a restart")
  assert.equal(retry.value, first.value, "with the original reply")
  again.flush()
  assert.equal(bytes(w.dir), saved, "and adds nothing")
  assert.equal(controls(w.dir, id), 1, "exactly one durable control")
  assert.equal(((taskOf(w.dir, id).notes ?? []) as unknown[]).length, 1, "and the note was added once")
})

test("CONTROL (red before 2W1):a TRULY UNCONFIRMED outcome freezes the owner with a distinct truthful answer, effects nothing, and a restart finds exactly one control that the key replays", async (t) => {
  const { w, a, id } = await assigned(t)
  const fault = loseAck(t, (document) => /"status":"cancelled"/.test(document))
  blindReadback(w.runtime)
  let wakes = 0
  const wake = (w.runtime as unknown as { wake(m: unknown): void }).wake.bind(w.runtime)
  ;(w.runtime as unknown as { wake(m: unknown): void }).wake = (m) => {
    wakes++
    wake(m)
  }
  const heard = w.seen.length
  const first = attempt(() => control(w.runtime, id, { status: "cancelled", note: "stop" }, "op-unknown"))
  assert.equal(fault.fired(), true, "the control reached the file while it ran, and the readback proves nothing")
  assert.ok(first.error instanceof UnconfirmedWriteError, `a distinct unconfirmed answer, not ${String(first.error)}`)
  const sentence = (first.error as Error).message
  assert.match(sentence, /may or may not have been saved/, "which says so truthfully")
  assert.equal(
    w.seen.slice(heard).some((entry) => entry.type === "task_changed"),
    false,
    "nobody was told it was applied",
  )
  assert.equal(wakes, 0, "nothing woke")
  assert.notEqual(snapshotTask(w.runtime, id).status, "cancelled", "memory did not take it")
  // The owner is frozen: every later operation says the same thing and writes nothing.
  const frozen = bytes(w.dir)
  const same = (error: unknown) => error instanceof RuntimeError && error.message === sentence
  assert.throws(() => control(w.runtime, id, { status: "cancelled", note: "stop" }, "op-unknown"), same)
  assert.throws(() => w.runtime.flush(), same)
  assert.equal(bytes(w.dir), frozen, "the file is exactly as it was after the failure")
  await w.runtime.close().catch(() => undefined)
  // A restart finds exactly the one control that was replaced, and its key answers.
  const again = await w.reopen()
  assert.equal(controls(w.dir, id), 1, "exactly one saved control")
  const retry = attempt(() => control(again, id, { status: "cancelled", note: "stop" }, "op-unknown"))
  assert.equal(retry.error, null, `the key is answered after the restart, not ${String(retry.error)}`)
  again.flush()
  assert.equal(controls(w.dir, id), 1, "and nothing was added")
  assert.equal(((taskOf(w.dir, id).notes ?? []) as unknown[]).length, 1)
  void a
})

// =========================================================================================================================
// 6. A valid older store with a repeated message id, under the minimal write as well
// =========================================================================================================================

for (const [version, ledger] of [
  [3, false],
  [4, true],
] as const) {
  test(`CONTROL (red before 2W1):v${version} ${ledger ? "with" : "without"} a ledger, 6,000 bytes of room and a dispatch id shared with an unrelated queued row: a typed conflict, nothing written or applied`, async (t) => {
    const { w, id } = await assigned(t)
    w.runtime.chat("an unrelated queued input")
    if (version === 4) control(w.runtime, id, { note: "makes it a schema 4 document" }, "op-note")
    if (ledger) priv(w.runtime).reserveAttempt(attemptSpec())
    w.runtime.flush()
    const dispatch = taskOf(w.dir, id).assignment.dispatch as string
    const runtime = await w.reseed((doc) => {
      ;(doc.messages as Doc[]).find((m) => m.content === "an unrelated queued input")!.id = dispatch
    })
    squeeze(runtime, w.dir, (ledger ? STOP_RESERVE + TERMINAL_GROWTH : 0) + 6_000)
    noise(runtime, 120)
    assert.equal(
      (disk(w.dir).messages as Doc[]).filter((m) => m.id === dispatch && m.status === "queued").length,
      2,
      "SETUP: two queued rows share the dispatch id",
    )
    const before = bytes(w.dir)
    const outcome = attempt(() => control(runtime, id, { status: "cancelled", note: "stop" }, "op-amb"))
    assert.ok(outcome.error instanceof RuntimeError && outcome.error.code === "conflict", String(outcome.error))
    assert.equal(bytes(w.dir), before, "nothing was written, not even the necessary part")
    assert.equal(snapshotTask(runtime, id).status, "active", "and nothing was applied in memory")
    assert.equal(priv(runtime).dirty, true, "the newer data stays unsaved and is not acknowledged")
  })
}
