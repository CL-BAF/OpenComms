/**
 * OC21-A41-S2B1-V: the schema 3 fence for durable task assignment.
 *
 * A document is written as schema 3 as soon as it holds authoritative new task state (an assignment record, a dispatch identity, an
 * objective provenance or an assign receipt), and never goes back. Readers that only know schema 1 and 2 refuse it instead of
 * saving over it, because they would drop the assignment receipts and could dispatch the same work again. A document with none of
 * that state keeps its original schema and its original rules. Schema 3 says unambiguously whether the attempt ledger exists
 * (ledger_expected) and always carries its assign receipt collection, even when empty.
 *
 * Everything runs on isolated, disposable projects with an inert scripted adapter and an owned loopback destination that must
 * receive nothing. Every setup is finite. One named test at the end is opt in (OPENCOMMS_A41_PRIOR_READER=1): it uses only APIs
 * that older trees have, so the same compiled bytes can be run against an older tree to show that its reader refuses schema 3.
 */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import fs from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { emptyLedger, reserve, type ReserveSpec } from "../../../src/runtime/budget-ledger.js"
import { CredentialStore, MemoryBackend } from "../../../src/runtime/credentials.js"
import { inspectRuntime, passiveView } from "../../../src/runtime/passive.js"
import { MASTER_ID, NativeRuntime, RuntimeError, UnconfirmedWriteError } from "../../../src/runtime/runtime.js"
import { defaultSettings, validSettings } from "../../../src/runtime/settings.js"
import { FakeProvider } from "./fake-provider.js"
import { ScriptedAdapter } from "./scripted-provider.js"

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Doc = Record<string, any>

interface World {
  runtime: NativeRuntime
  dir: string
  credentials: CredentialStore
  reopen(): Promise<NativeRuntime>
  /** Opens a NEW disposable project that starts from exactly these saved bytes, so a close that could not finish cannot be mistaken for a reopen. */
  openCopy(saved: string): NativeRuntime
  /** Closes the open runtime, applies ONE bounded edit to the saved document and opens a new runtime on it. */
  reseed(edit: (doc: Doc) => void): Promise<NativeRuntime>
  /** Closes the open runtime, writes the edited document and returns what opening it does: the bytes written, and the opener. */
  prepare(edit: (doc: Doc) => void): Promise<{ written: string; open: () => NativeRuntime }>
}

async function world(t: TestContext): Promise<World> {
  const provider = await new FakeProvider().start()
  const root = mkdtempSync(join(tmpdir(), "oc-tu-"))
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
  const adapter = new ScriptedAdapter(() => {
    throw new Error("a model call was made")
  })
  const credentials = new CredentialStore(new MemoryBackend(), {})
  const opened: NativeRuntime[] = []
  const make = () => {
    const runtime = new NativeRuntime({
      projectDir: dir,
      loadSettings: () => valid,
      saveSettings: (next) => next,
      credentials,
      adapterFor: () => adapter,
    })
    opened.push(runtime)
    return runtime
  }
  const first = make()
  t.after(async () => {
    try {
      for (const runtime of [...opened].reverse()) await runtime.close().catch(() => undefined)
    } finally {
      await provider.stop()
      rmSync(root, { recursive: true, force: true })
    }
    assert.equal(provider.requests.length, 0, "the owned destination received a request")
  })
  const rewrite = async (edit: (doc: Doc) => void) => {
    await opened
      .at(-1)!
      .close()
      .catch(() => undefined)
    const doc = JSON.parse(readFileSync(statePath(dir), "utf8")) as Doc
    edit(doc)
    const written = JSON.stringify(doc) + "\n"
    writeFileSync(statePath(dir), written)
    return written
  }
  return {
    runtime: first,
    dir,
    credentials,
    openCopy(saved) {
      const copy = join(root, `copy-${opened.length}`)
      mkdirSync(join(copy, ".opencomms", "runtime"), { recursive: true })
      writeFileSync(statePath(copy), saved)
      const runtime = new NativeRuntime({
        projectDir: copy,
        loadSettings: () => valid,
        saveSettings: (next) => next,
        credentials,
        adapterFor: () => adapter,
      })
      opened.push(runtime)
      return runtime
    },
    async reopen() {
      await opened
        .at(-1)!
        .close()
        .catch(() => undefined)
      return make()
    },
    async reseed(edit) {
      await rewrite(edit)
      return make()
    },
    async prepare(edit) {
      const written = await rewrite(edit)
      return { written, open: make }
    },
  }
}

const statePath = (dir: string) => join(dir, ".opencomms", "runtime", "state.json")
const bytes = (dir: string) => readFileSync(statePath(dir), "utf8")
const disk = (dir: string): Doc => JSON.parse(bytes(dir)) as Doc
const worker = (runtime: NativeRuntime, name: string) => runtime.deploy("user", { name, template: "general" }).id
const spec = (over: Partial<{ title: string; assign_to: string | null; depends_on: string[] }> = {}) => ({
  title: "a task",
  description: "do it",
  criteria: ["it is done"],
  priority: "normal" as const,
  depends_on: [] as string[],
  assign_to: null as string | null,
  ...over,
})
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
  (disk(dir).tasks as Array<Doc>).find((task) => task.title === title)!.id as string
const conflicted = (error: unknown) => error instanceof RuntimeError && error.code === "conflict"
const workRows = (dir: string, task: string, to: string) =>
  (disk(dir).messages as Doc[]).filter(
    (m) => m.to === to && m.task_id === task && new RegExp(`^Task ${task}: `).test(m.content),
  )

const NOW = 1_800_000_000_000
/** A real held attempt in a real ledger, made with the ledger's own code. */
const heldLedger = () => {
  const spec: ReserveSpec = {
    id: "att_" + "1".padStart(32, "0"),
    agent_id: MASTER_ID,
    turn_id: "trn_" + "a".repeat(20),
    purpose: "step",
    retry: 0,
    provider: "fake",
    model: "scripted-model",
    destination: "d".repeat(16),
    price: null,
    exposure: { input_tokens: 300, output_tokens: 150, cost: null },
  }
  return reserve(emptyLedger(), spec, NOW).ledger
}

/** Inert fault injection at the replacement of the state file, for the first write whose bytes satisfy `match`. */
function lose(t: TestContext, match: (document: string) => boolean) {
  const original = fs.renameSync
  let left = 1
  const faulted: string[] = []
  t.mock.method(fs, "renameSync", (from: string, to: string) => {
    if (!String(to).endsWith("state.json") || left <= 0 || !match(readFileSync(String(from), "utf8")))
      return original(from, to)
    left--
    original(from, to)
    faulted.push(readFileSync(String(to), "utf8"))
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
  return { faulted }
}

// -------------------------------------------------------------------------------------------------------------------------
// What stays as it was
// -------------------------------------------------------------------------------------------------------------------------

test("genuine v1 history stays v1 through ordinary writes, a keyed create and a restart, with no new field", async (t) => {
  const w = await world(t)
  worker(w.runtime, "A")
  w.runtime.createTask("user", spec({ title: "plain" }), { operation_id: "op-plain" })
  w.runtime.chat("hello")
  w.runtime.flush()
  let doc = disk(w.dir)
  assert.equal(doc.schema_version, 1)
  for (const key of ["ledger_expected", "assign_receipts", "ledger"]) assert.equal(key in doc, false, key)
  assert.equal(doc.receipts.length, 1)
  const again = await w.reopen()
  again.createTask("user", spec({ title: "second" }))
  again.chat("more")
  again.flush()
  doc = disk(w.dir)
  assert.equal(doc.schema_version, 1, "nothing was upgraded without a reason")
  assert.equal("ledger_expected" in doc, false)
})

test("a genuine v2 with a held ledger stays v2 until its first assignment, which carries the ledger into v3 unchanged", async (t) => {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  w.runtime.flush()
  const held = await w.reseed((doc) => {
    doc.schema_version = 2
    doc.ledger = heldLedger()
  })
  held.chat("an ordinary write")
  held.flush()
  let doc = disk(w.dir)
  assert.equal(doc.schema_version, 2, "an ordinary write keeps schema 2")
  assert.equal("ledger_expected" in doc, false)
  const attempt = doc.ledger.records[0].id as string
  held.createTask("user", spec({ title: "first assignment", assign_to: a }))
  held.flush()
  doc = disk(w.dir)
  assert.equal(doc.schema_version, 3)
  assert.equal(doc.ledger_expected, true, "the ledger is stated, not implied")
  assert.deepEqual(doc.assign_receipts, [], "the collection is present although empty")
  assert.equal(doc.ledger.records[0].id, attempt, "the held attempt was carried over")
  assert.ok(["reserved", "unknown"].includes(doc.ledger.records[0].state), "and it is still unresolved")
  const again = await w.reopen()
  again.flush()
  assert.equal(disk(w.dir).ledger.records[0].id, attempt, "it reopens with the hold")
})

// -------------------------------------------------------------------------------------------------------------------------
// The first authoritative write raises the version
// -------------------------------------------------------------------------------------------------------------------------

test("every first materializing path writes schema 3 with a stated ledger and an assign receipt collection, and reopens", async (t) => {
  const paths: Array<[string, (w: World, a: string) => void]> = [
    ["an assigned create", (w, a) => void w.runtime.createTask("user", spec({ title: "x", assign_to: a }))],
    [
      "an assign with a note",
      (w, a) => {
        w.runtime.createTask("user", spec({ title: "x" }))
        w.runtime.flush()
        assert.equal(disk(w.dir).schema_version, 1, "before the assign it is still v1")
        assign(w.runtime, taskId(w.dir, "x"), a, "a note")
      },
    ],
    [
      "a keyed assign",
      (w, a) => {
        w.runtime.createTask("user", spec({ title: "x" }))
        assign(w.runtime, taskId(w.dir, "x"), a, "", "op-first")
      },
    ],
    [
      "an assignment that only waits (no dispatch)",
      (w, a) => {
        w.runtime.createTask("user", spec({ title: "pre" }))
        w.runtime.createTask("user", spec({ title: "x", depends_on: [taskId(w.dir, "pre")], assign_to: a }))
      },
    ],
  ]
  for (const [what, run] of paths) {
    const w = await world(t)
    const a = worker(w.runtime, "A")
    run(w, a)
    w.runtime.flush()
    const doc = disk(w.dir)
    assert.equal(doc.schema_version, 3, what)
    assert.equal(doc.ledger_expected, false, `${what}: no ledger, said so`)
    assert.equal("ledger" in doc, false, what)
    assert.ok(Array.isArray(doc.assign_receipts), `${what}: the collection is explicit`)
    const again = await w.reopen()
    again.chat("after a restart")
    again.flush()
    assert.equal(disk(w.dir).schema_version, 3, `${what}: it stays 3 after a restart and an ordinary write`)
  }
})

test("a failed first write does not advance the version, a lost acknowledgement is saved as v3 and replays", async (t) => {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  w.runtime.createTask("user", spec({ title: "first" }))
  w.runtime.flush()
  const before = bytes(w.dir)
  const blocker = join(w.dir, ".opencomms", "runtime", ".state.lock")
  writeFileSync(blocker, `${process.pid}@${Date.now()}@${"a".repeat(32)}`)
  try {
    assert.throws(
      () => assign(w.runtime, taskId(w.dir, "first"), a, "", "op-busy"),
      (error) => error instanceof RuntimeError && error.code === "busy",
    )
  } finally {
    rmSync(blocker, { force: true })
  }
  assert.equal(bytes(w.dir), before, "the prior bytes are intact")
  assert.equal(disk(w.dir).schema_version, 1, "and the version did not move")
  const fault = lose(t, (document) => (JSON.parse(document) as Doc).schema_version === 3)
  const reply = assign(w.runtime, taskId(w.dir, "first"), a, "", "op-busy")
  assert.equal(fault.faulted.length, 1, "the fault hit the first v3 write")
  assert.equal(disk(w.dir).schema_version, 3, "saved as v3 although the acknowledgement was lost")
  assert.equal(assign(w.runtime, taskId(w.dir, "first"), a, "", "op-busy"), reply, "the keyed retry replays")
  assert.equal(workRows(w.dir, taskId(w.dir, "first"), a).length, 1, "with one dispatch")
  await w.reopen()
})

test("an unproven acknowledgement fails closed as unconfirmed and leaves the version where it was found", async (t) => {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  w.runtime.createTask("user", spec({ title: "unknown" }))
  w.runtime.flush()
  const original = fs.renameSync
  t.mock.method(fs, "renameSync", (from: string, to: string) => {
    if (
      !String(to).endsWith("state.json") ||
      (JSON.parse(readFileSync(String(from), "utf8")) as Doc).schema_version !== 3
    )
      return original(from, to)
    original(from, to)
    writeFileSync(String(to), '{"another":"writer"}\n')
    throw new Error("the acknowledgement was lost")
  })
  syncBuiltinESMExports()
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })
  assert.throws(
    () => assign(w.runtime, taskId(w.dir, "unknown"), a, "", "op-unknown"),
    (error) => error instanceof UnconfirmedWriteError,
  )
  assert.equal(
    (w.runtime.snapshot()["tasks"] as Array<{ assignee: string | null }>).find((task) => task.assignee === a),
    undefined,
    "memory did not take the assignment",
  )
})

test("the version never goes back, also when every assignment fact is gone, and nothing is upgraded just to be viewed", async (t) => {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  w.runtime.createTask("user", spec({ title: "gone", assign_to: a }))
  w.runtime.flush()
  const stripped = await w.reseed((doc) => {
    for (const task of doc.tasks) delete task.assignment
    for (const row of doc.messages) delete row.dispatch
    for (const agent of doc.agents) delete agent.objective_from
    doc.assign_receipts = []
  })
  stripped.chat("after the facts were trimmed")
  stripped.flush()
  assert.equal(disk(w.dir).schema_version, 3, "history can be trimmed, the floor cannot")
  // An unreleased development snapshot: new task state, no fence. It is readable, viewing writes nothing, and its next write is v3.
  const dev = await w.reseed((doc) => {
    doc.schema_version = 1
    delete doc.ledger_expected
    delete doc.assign_receipts
    doc.tasks[0].assignment = { generation: 1, owner: a, dispatch: null, note: "" }
  })
  const seen = bytes(w.dir)
  dev.snapshot()
  assert.equal(bytes(w.dir), seen, "viewing writes nothing")
  assert.equal(disk(w.dir).schema_version, 1)
  dev.chat("the first write")
  dev.flush()
  assert.equal(disk(w.dir).schema_version, 3, "raised at the first write")
})

// -------------------------------------------------------------------------------------------------------------------------
// Ambiguous and unsupported formats do not open
// -------------------------------------------------------------------------------------------------------------------------

test("unsupported versions, a v3 marker in an older schema, a missing or contradictory ledger statement and a lost receipt collection do not open, and their bytes are untouched", async (t) => {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  w.runtime.createTask("user", spec({ title: "base", assign_to: a }))
  w.runtime.flush()
  const cases: Array<[string, (doc: Doc) => void]> = [
    ["schema 4", (doc) => void (doc.schema_version = 4)],
    ["schema 0", (doc) => void (doc.schema_version = 0)],
    ["schema as text", (doc) => void (doc.schema_version = "3")],
    ["v3 without the ledger statement", (doc) => void delete doc.ledger_expected],
    ["v3 with a ledger statement that is not a boolean", (doc) => void (doc.ledger_expected = "yes")],
    ["v3 expecting a ledger that is missing", (doc) => void (doc.ledger_expected = true)],
    ["v3 holding a ledger it says it does not have", (doc) => void (doc.ledger = heldLedger())],
    ["v3 without its assign receipt collection", (doc) => void delete doc.assign_receipts],
    ["v3 whose assign receipts are not a list", (doc) => void (doc.assign_receipts = {})],
    [
      "v3 with an over full assign receipt collection",
      (doc) => {
        doc.assign_receipts = Array.from({ length: 2001 }, (_, i) => ({
          key: i.toString(16).padStart(64, "0"),
          intent: i.toString(16).padStart(64, "0"),
          task_id: doc.tasks[0].id,
          message: "m",
          at: 1,
        }))
      },
    ],
    [
      "v3 expecting a ledger over agents with a repeated identity",
      (doc) => {
        doc.ledger_expected = true
        doc.ledger = heldLedger()
        doc.agents.push({ ...doc.agents[0] })
      },
    ],
    [
      "v3 whose ledger names an agent that is not saved",
      (doc) => {
        doc.ledger_expected = true
        doc.ledger = heldLedger()
        doc.agents = doc.agents.filter((agent: Doc) => agent.id !== MASTER_ID)
      },
    ],
    ["v1 carrying the v3 ledger statement", (doc) => void ((doc.schema_version = 1), (doc.ledger_expected = false))],
    [
      "v2 carrying the v3 ledger statement",
      (doc) => void ((doc.schema_version = 2), (doc.ledger = heldLedger()), (doc.ledger_expected = true)),
    ],
  ]
  const good = bytes(w.dir)
  assert.equal(JSON.parse(good).schema_version, 3, "the starting document is a genuine v3")
  for (const [what, edit] of cases) {
    writeFileSync(statePath(w.dir), good) // every case starts from the same good document
    const prepared = await w.prepare(edit)
    assert.throws(() => prepared.open(), Error, `${what} must not open`)
    assert.equal(bytes(w.dir), prepared.written, `${what}: the bytes were not touched by the attempt`)
  }
  writeFileSync(statePath(w.dir), good)
  assert.ok(await w.reopen(), "and the good document still opens")
})

// -------------------------------------------------------------------------------------------------------------------------
// The assignment record against the queue: a safe hold, never a second dispatch
// -------------------------------------------------------------------------------------------------------------------------

test("contradictory ownership history is a safe hold: nothing is dispatched twice and nothing is written", async (t) => {
  const cases: Array<[string, (doc: Doc, task: Doc, row: Doc, owner: string) => void]> = [
    [
      "no dispatch recorded but a live tagged row of this generation exists",
      (_d, task) => void (task.assignment.dispatch = null),
    ],
    [
      "a live row of an earlier generation exists next to the current one",
      (doc, task, row) =>
        void doc.messages.push({ ...row, id: "msg_" + "e".repeat(20), dispatch: { task: task.id, generation: 7 } }),
    ],
    [
      "the recorded row is missing (legally trimmed)",
      (doc, _t, row) => void (doc.messages = doc.messages.filter((m: Doc) => m.id !== row.id)),
    ],
    [
      "a delivered row with no delivery time",
      (_d, _t, row) => void ((row.status = "delivered"), (row.delivered_at = null)),
    ],
    ["a queued row that has a delivery time", (_d, _t, row) => void (row.delivered_at = 1)],
    [
      "an acknowledged row with no delivery time",
      (_d, _t, row) => void ((row.status = "acknowledged"), (row.acked_at = 5), (row.delivered_at = null)),
    ],
    [
      "a delivered row that has an acknowledgement time",
      (_d, _t, row) => void ((row.status = "delivered"), (row.delivered_at = 1), (row.acked_at = 5)),
    ],
  ]
  for (const [what, edit] of cases) {
    const w = await world(t)
    const a = worker(w.runtime, "A")
    const b = worker(w.runtime, "B")
    w.runtime.createTask("user", spec({ title: "held", assign_to: a }))
    const id = taskId(w.dir, "held")
    w.runtime.flush()
    const reopened = await w.reseed((doc) => {
      const task = doc.tasks.find((candidate: Doc) => candidate.id === id)
      const row = doc.messages.find((m: Doc) => m.id === task.assignment.dispatch)
      edit(doc, task, row, a)
    })
    const before = bytes(w.dir)
    assert.throws(() => assign(reopened, id, a, ""), conflicted, `${what}: the same owner is held`)
    assert.throws(() => assign(reopened, id, b, ""), conflicted, `${what}: a handover is held`)
    assert.equal(bytes(w.dir), before, `${what}: nothing was written`)
    assert.equal(workRows(w.dir, id, b).length, 0, `${what}: the other owner got no work`)
  }
})

test("a consistent request is answered without any loss: a dropped earlier generation is not live, an acknowledged row stays acknowledged, and a clock that moved changes nothing", async (t) => {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  const b = worker(w.runtime, "B")
  w.runtime.createTask("user", spec({ title: "settled", assign_to: a }))
  const id = taskId(w.dir, "settled")
  assign(w.runtime, id, b) // the earlier dispatch to A is now a recorded drop of generation 1, the current one is generation 2
  w.runtime.flush()
  assert.match(
    String(assign(w.runtime, id, b)),
    /already assigned/,
    "a dropped earlier generation is not mistaken for a live one",
  )
  // The current row was taken and acknowledged, and the clocks of the task and the row disagree (a clock adjustment).
  const reopened = await w.reseed((doc) => {
    const task = doc.tasks.find((candidate: Doc) => candidate.id === id)
    const row = doc.messages.find((m: Doc) => m.id === task.assignment.dispatch)
    row.status = "acknowledged"
    row.delivered_at = 10
    row.acked_at = 20
    row.created_at = 1
    task.created_at = 9_000_000_000_000
  })
  const before = bytes(w.dir)
  assert.match(String(assign(reopened, id, b)), /already assigned/)
  assert.match(String(assign(reopened, id, b, "", "op-keep")), /already assigned/, "a keyed request too")
  const row = (disk(w.dir).messages as Doc[]).find((m) => m.dispatch?.generation === 2)!
  assert.equal(row.status, "acknowledged", "the acknowledgement is still there")
  assert.equal(row.acked_at, 20)
  assert.notEqual(bytes(w.dir), "", "the file is readable")
  assert.equal(before.includes('"acknowledged"'), true)
  assert.equal(workRows(w.dir, id, b).length, 1, "and still one dispatch")
})

// -------------------------------------------------------------------------------------------------------------------------
// Every save must read back through the same codecs
// -------------------------------------------------------------------------------------------------------------------------

test("a value that becomes protected and would make a near 4,000 character note longer is still saved safely: the structure is retained, no value is named or saved, the stop is durable and the agents are paused after an actual restart", async (t) => {
  // (VD: this case used to expect a refusal and a stop that was not durable. The compact projection of a bounded field makes the
  // write genuinely safe, so it now requires that. The genuinely impossible save is proved in native-task-projection.test.ts.)
  const w = await world(t)
  const a = worker(w.runtime, "A")
  w.runtime.createTask("user", spec({ title: "noted" }))
  const id = taskId(w.dir, "noted")
  const secret = "rotatev1" // 8 characters, the shortest value that is protected, masked to a 10 character placeholder
  const note = secret.repeat(500) // exactly 4,000 characters while the value is not yet protected
  assert.equal(note.length, 4_000)
  assign(w.runtime, id, a, note, "op-rotation")
  w.runtime.flush()
  await w.credentials.set("ROTATED", secret) // from now on the ordinary projection of the saved note would be 5,000 characters
  w.runtime.chat("a later ordinary write") // is saved, and is not refused
  w.runtime.flush()
  const saved = disk(w.dir)
  assert.equal(saved.schema_version, 3, "the floor is kept")
  const task = (saved.tasks as Doc[]).find((candidate) => candidate.id === id)!
  assert.ok(task.assignment.dispatch, "the dispatch identity is retained")
  assert.equal(task.assignment.note.length <= 4_000, true, "the note fits its bound")
  assert.equal((saved.assign_receipts as unknown[]).length, 1, "the receipt is retained")
  assert.equal(bytes(w.dir).includes(secret), false, "no value is saved")
  // The stop is durable, and the agents are paused after an ACTUAL restart (a clean close and a new owner).
  const stop = w.runtime.emergencyStop()
  assert.ok(stop.paused.length > 0, "the agents are paused")
  assert.equal(stop.durable, true, "and the stop is durable")
  const again = await w.reopen()
  assert.equal(
    (again.snapshot()["agents"] as Array<{ id: string; status: string }>).find((agent) => agent.id === a)!.status,
    "paused",
    "paused after the restart",
  )
  assert.equal(
    (again.snapshot()["tasks"] as Array<{ assignee: string | null }>).filter((candidate) => candidate.assignee === a)
      .length,
    1,
    "the saved state opens and still holds the assignment",
  )
})

// -------------------------------------------------------------------------------------------------------------------------
// The passive reader
// -------------------------------------------------------------------------------------------------------------------------

test("the passive reader supports schema 3 conservatively: no writes, no assignment facts, and a corrupt v3 is unreadable, never complete", async (t) => {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  w.runtime.createTask("user", spec({ title: "seen", assign_to: a }))
  w.runtime.flush()
  await w.runtime.close()
  const listing = () =>
    readdirSync(join(w.dir, ".opencomms", "runtime"))
      .sort()
      .join(",")
  const before = { bytes: bytes(w.dir), listing: listing() }
  const view = inspectRuntime(w.dir)
  assert.equal(view.activation, "inactive")
  assert.ok(view.document, "a valid v3 is shown")
  assert.equal((view.document!.tasks as Doc[]).length, 1)
  const shown = JSON.stringify(view)
  for (const key of ["assignment", "dispatch", "objective_from", "assign_receipts", "ledger_expected"])
    assert.equal(shown.includes(`"${key}"`), false, `${key} is not part of what is shown`)
  assert.deepEqual({ bytes: bytes(w.dir), listing: listing() }, before, "nothing was written, no lease file appeared")
  for (const [what, edit] of [
    ["a missing ledger statement", (doc: Doc) => void delete doc.ledger_expected],
    ["a missing receipt collection", (doc: Doc) => void delete doc.assign_receipts],
    ["a ledger the statement denies", (doc: Doc) => void (doc.ledger = heldLedger())],
    ["a ledger that is expected and missing", (doc: Doc) => void (doc.ledger_expected = true)],
    ["an unsupported version", (doc: Doc) => void (doc.schema_version = 4)],
  ] as Array<[string, (doc: Doc) => void]>) {
    const doc = JSON.parse(before.bytes) as Doc
    edit(doc)
    writeFileSync(statePath(w.dir), JSON.stringify(doc) + "\n")
    const corrupt = inspectRuntime(w.dir)
    const ledgerState = (corrupt.document as unknown as Doc | undefined)?.ledger?.state
    assert.equal(
      corrupt.activation === "unreadable" || ledgerState === "unreadable",
      true,
      `${what} is never shown as complete`,
    )
  }
  writeFileSync(statePath(w.dir), before.bytes)
  // A genuine held v3 ledger is read through the same strict codec.
  const held = JSON.parse(before.bytes) as Doc
  held.ledger_expected = true
  held.ledger = heldLedger()
  writeFileSync(statePath(w.dir), JSON.stringify(held) + "\n")
  const ledgerView = inspectRuntime(w.dir)
  assert.equal((ledgerView.document as unknown as Doc).ledger.state, "ok")
})

// -------------------------------------------------------------------------------------------------------------------------
// Both orders with the attempt ledger, and the terminal write under saturation (V-C2)
// -------------------------------------------------------------------------------------------------------------------------

/**
 * Supplement, labelled as such: the private seams the attempt ledger tests already use to make a REAL reservation, to end it, to
 * let a process "die" (give the lease back without closing) and to lower the size limit of a running runtime to what it holds now
 * plus some room. Everything these tests assert is read from the saved file and from a real reopen.
 */
interface Priv {
  reserveAttempt(spec: Record<string, unknown>): string
  endAttempt(id: string, outcome: Record<string, unknown>): void
  lease: { release(): void }
  stateLimit: number
  dirty: boolean
  addNotification(level: string, title: string, detail: string): void
}
const priv = (runtime: NativeRuntime) => runtime as unknown as Priv
const attempt = () => ({
  agent_id: MASTER_ID,
  turn_id: null,
  purpose: "step",
  retry: 0,
  provider: "fake",
  model: "scripted-model",
  destination: "d".repeat(32),
  price: { input_per_mtok: 1, output_per_mtok: 5 },
  exposure: { input_tokens: 300, output_tokens: 150, cost: 0.00105 },
})
const ended = {
  kind: "settled",
  counted: { input_tokens: 300, output_tokens: 150, cost: 0.00105 },
  basis: "measured",
}
/** Everything a v3 file must carry for one assigned task with a keyed receipt: nothing may be erased by any write. */
const carried = (doc: Doc, task: string) => {
  const stored = (doc.tasks as Doc[]).find((candidate) => candidate.id === task)!
  const row = (doc.messages as Doc[]).find((m) => m.id === stored.assignment?.dispatch)
  return {
    assignment: stored.assignment !== undefined,
    dispatch: row?.dispatch?.task === task,
    provenance: (doc.agents as Doc[]).some((agent) => agent.objective_from?.task === task),
    receipts: Array.isArray(doc.assign_receipts) ? doc.assign_receipts.length : -1,
    floor: doc.schema_version,
  }
}

test("order one: assigned v3 first, then the first real reservation turns ledger_expected from false to true, and a restart makes it unknown exactly once with nothing sent twice", async (t) => {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  w.runtime.createTask("user", spec({ title: "assigned first" }))
  const id = taskId(w.dir, "assigned first")
  assign(w.runtime, id, a, "a note", "op-first")
  w.runtime.flush()
  let doc = disk(w.dir)
  assert.equal(doc.schema_version, 3)
  assert.equal(doc.ledger_expected, false)
  assert.equal("ledger" in doc, false)
  const attemptId = priv(w.runtime).reserveAttempt(attempt())
  doc = disk(w.dir)
  assert.equal(doc.schema_version, 3, "the floor stays")
  assert.equal(doc.ledger_expected, true, "false became true by the first reservation")
  assert.equal(doc.ledger.records[0].id, attemptId)
  assert.deepEqual(carried(doc, id), { assignment: true, dispatch: true, provenance: true, receipts: 1, floor: 3 })
  // The process dies: no end and no close. A new process finds the attempt unknown, and writes that once.
  priv(w.runtime).lease.release()
  const restarted = await w.reopen()
  restarted.flush()
  doc = disk(w.dir)
  assert.equal(doc.ledger.records[0].state, "unknown")
  assert.equal(doc.ledger.records[0].unknown_cause, "restart")
  assert.deepEqual(carried(doc, id), { assignment: true, dispatch: true, provenance: true, receipts: 1, floor: 3 })
  await restarted.close()
  const exact = bytes(w.dir)
  const third = await w.reopen()
  await third.close()
  assert.equal(bytes(w.dir), exact, "a second restart changes nothing")
  assert.equal(workRows(w.dir, id, a).length, 1, "and the work was dispatched once")
  assert.match(
    String(assign(await w.reopen(), id, a, "a note", "op-first")),
    /Assigned task_/,
    "the keyed answer replays",
  )
})

test("order two: a ledger first, then v3 with an assignment and a committed receipt, then a genuine partial terminal save at capacity keeps everything and reopens", async (t) => {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  w.runtime.createTask("user", spec({ title: "ledger first" }))
  const id = taskId(w.dir, "ledger first")
  const attemptId = priv(w.runtime).reserveAttempt(attempt())
  assert.equal(disk(w.dir).schema_version, 2, "the ledger alone is schema 2")
  assign(w.runtime, id, a, "kept", "op-second")
  w.runtime.flush()
  let doc = disk(w.dir)
  assert.equal(doc.schema_version, 3)
  assert.equal(doc.ledger_expected, true)
  assert.equal(doc.ledger.records[0].id, attemptId, "the ledger came along")
  assert.deepEqual(carried(doc, id), { assignment: true, dispatch: true, provenance: true, receipts: 1, floor: 3 })
  // Capacity: only room for the end of the open attempt plus a little. Ordinary data that is newer stays in memory.
  w.runtime.flush()
  priv(w.runtime).stateLimit = bytes(w.dir).length + 30_000
  const unsaved = (w.runtime.snapshot()["notifications"] as unknown[]).length
  for (let n = 0; n < 150; n++) priv(w.runtime).addNotification("info", `n${n}`, "x".repeat(900))
  w.runtime.persist()
  assert.throws(
    () => w.runtime.flush(),
    /too little room|over the|nearly full/i,
    "an ordinary save went past the ceiling",
  )
  const grown = bytes(w.dir).length
  priv(w.runtime).endAttempt(attemptId, ended) // the necessary change only, written on top of the last saved state
  doc = disk(w.dir)
  assert.equal(doc.schema_version, 3, "the partial save is still v3")
  assert.equal(doc.ledger_expected, true)
  assert.equal(doc.ledger.records[0].state, "settled", "the end of the attempt is on disk")
  assert.deepEqual(carried(doc, id), { assignment: true, dispatch: true, provenance: true, receipts: 1, floor: 3 })
  assert.equal(doc.notifications.length, unsaved, "the newer ordinary data was not written")
  assert.ok(bytes(w.dir).length - grown <= 2_048, "an ending is bounded")
  // The stop at capacity: durable, still v3, nothing erased, nothing newer written.
  const stop = w.runtime.emergencyStop()
  assert.equal(stop.durable, true, "the stop was made durable under saturation")
  doc = disk(w.dir)
  assert.ok(doc.runtime_stop, "the stop is on disk")
  assert.deepEqual(carried(doc, id), { assignment: true, dispatch: true, provenance: true, receipts: 1, floor: 3 })
  assert.equal(doc.notifications.length, unsaved)
  assert.equal(priv(w.runtime).dirty, true, "the unsaved ordinary data is not acknowledged as saved")
  // The prior owner cannot close (it has unsaved data), so the saved file is opened as a copy through the real runtime.
  const copy = w.openCopy(bytes(w.dir))
  assert.equal(
    (copy.snapshot()["tasks"] as Array<{ assignee: string | null }>).filter((task) => task.assignee === a).length,
    1,
  )
  assert.equal(workRows(w.dir, id, a).length, 1, "one dispatch, no repeated work")
  // (The copy is another project with its own binding, so a keyed replay is proved in place in order one. Here the receipt and the
  // stop are proved to have been written whole and to have been read back.)
  assert.equal(carried(disk(w.dir), id).receipts, 1, "the committed receipt is still on disk")
  assert.throws(
    () => assign(copy, id, deploy2(copy), ""),
    (error) => error instanceof RuntimeError && error.code === "busy",
    "the stop record that was saved is in force after the reopen",
  )
})

const deploy2 = (runtime: NativeRuntime) =>
  (runtime.snapshot()["agents"] as Array<{ id: string }>).find((agent) => agent.id !== MASTER_ID)!.id

// -------------------------------------------------------------------------------------------------------------------------
// V-R1: one validation for activation, every write and the passive reader
// -------------------------------------------------------------------------------------------------------------------------

test("a structurally corrupt v3 is refused by activation AND never shown as readable or complete by the passive reader, with and without a held ledger, and nothing is written", async (t) => {
  const previous = process.env["OPENCOMMS_CONFIG_DIR"]
  const config = mkdtempSync(join(tmpdir(), "oc-tuc-"))
  process.env["OPENCOMMS_CONFIG_DIR"] = config
  t.after(() => {
    if (previous === undefined) delete process.env["OPENCOMMS_CONFIG_DIR"]
    else process.env["OPENCOMMS_CONFIG_DIR"] = previous
    rmSync(config, { recursive: true, force: true })
  })
  const w = await world(t)
  const a = worker(w.runtime, "A")
  w.runtime.createTask("user", spec({ title: "base", assign_to: a }))
  w.runtime.flush()
  const good = bytes(w.dir)
  const receipt = (key: string, task: string) => ({
    key,
    intent: "b".repeat(64),
    task_id: task,
    message: "m",
    at: 1,
  })
  const corruptions: Array<[string, (doc: Doc) => void]> = [
    ["a corrupt assignment record", (doc) => void (doc.tasks[0].assignment.generation = 0)],
    ["an assignment record with another key", (doc) => void (doc.tasks[0].assignment.extra = true)],
    [
      "a malformed dispatch identity",
      (doc) => void (doc.messages.find((m: Doc) => m.dispatch !== undefined).dispatch = { task: 5, generation: 1 }),
    ],
    [
      "an invalid objective provenance",
      (doc) => void (doc.agents.find((x: Doc) => x.objective_from).objective_from = { task: "x" }),
    ],
    [
      "an over full assign receipt collection",
      (doc) =>
        void (doc.assign_receipts = Array.from({ length: 2001 }, (_, i) =>
          receipt(i.toString(16).padStart(64, "0"), doc.tasks[0].id),
        )),
    ],
    [
      "a duplicate assign receipt key",
      (doc) =>
        void (doc.assign_receipts = [
          receipt("a".repeat(64), doc.tasks[0].id),
          receipt("a".repeat(64), doc.tasks[0].id),
        ]),
    ],
    [
      "an assign receipt for an unknown task",
      (doc) => void (doc.assign_receipts = [receipt("a".repeat(64), "task_unknown")]),
    ],
    ["a create receipt for an unknown task", (doc) => void (doc.receipts = [receipt("c".repeat(64), "task_unknown")])],
    [
      "a repeated worker identity",
      (doc) => void doc.agents.push({ ...doc.agents.find((x: Doc) => x.id !== MASTER_ID) }),
    ],
  ]
  const listing = () =>
    readdirSync(join(w.dir, ".opencomms", "runtime"))
      .sort()
      .join(",")
  for (const withLedger of [false, true]) {
    for (const [what, corrupt] of corruptions) {
      const label = `${what} (${withLedger ? "held ledger" : "no ledger"})`
      writeFileSync(statePath(w.dir), good)
      const prepared = await w.prepare((doc) => {
        if (withLedger) {
          doc.ledger_expected = true
          doc.ledger = heldLedger()
        }
        corrupt(doc)
      })
      const before = listing()
      assert.throws(() => prepared.open(), Error, `${label}: activation refuses it`)
      const inspection = inspectRuntime(w.dir)
      assert.equal(inspection.activation, "unreadable", `${label}: the passive reader does not call it readable`)
      assert.equal(inspection.document, undefined, `${label}: and shows no document`)
      assert.notEqual(
        passiveView(w.dir, inspection, false)["stored_state"],
        "complete",
        `${label}: never a complete stored state`,
      )
      assert.equal(bytes(w.dir), prepared.written, `${label}: the disk is untouched`)
      assert.equal(listing(), before, `${label}: no lease or other file was made`)
    }
  }
})

test("a historical inconsistency is a hold, not structural damage: the passive reader still shows a valid v3, and a v1 keeps accepting a repeated worker identity", async (t) => {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  w.runtime.createTask("user", spec({ title: "history", assign_to: a }))
  w.runtime.flush()
  const owned = await w.prepare((doc) => {
    // The record and the queue disagree (a safe hold at assign time), yet every field is well formed.
    doc.tasks[0].assignment.dispatch = null
  })
  assert.ok(inspectRuntime(w.dir).document, "a well formed v3 with contradictory ownership is still readable")
  assert.ok(owned.open(), "and it still opens (the hold is applied when a task is assigned)")
})

// ------------------------------------------------ the retired generation and the delivery times, exactly

test("an earlier generation counts as retired only when it is exactly that: older, dropped, with a reason and no delivery or acknowledgement time", async (t) => {
  const cases: Array<[string, (doc: Doc, task: Doc, current: Doc, retired: Doc) => void]> = [
    [
      "a second row of the current generation",
      (doc, _task, current) =>
        void doc.messages.push({ ...current, id: "msg_" + "d".repeat(20), status: "dropped", drop_reason: "x" }),
    ],
    [
      "a dropped row of a future generation",
      (doc, task, current) =>
        void doc.messages.push({
          ...current,
          id: "msg_" + "d".repeat(20),
          status: "dropped",
          drop_reason: "x",
          dispatch: { task: task.id, generation: 9 },
        }),
    ],
    ["an earlier drop with no recorded reason", (_d, _t, _c, retired) => void delete retired.drop_reason],
    ["an earlier drop with an empty reason", (_d, _t, _c, retired) => void (retired.drop_reason = "")],
    ["an earlier drop that carries a delivery time", (_d, _t, _c, retired) => void (retired.delivered_at = 5)],
    ["an earlier drop that carries an acknowledgement time", (_d, _t, _c, retired) => void (retired.acked_at = 5)],
    ["an earlier drop for another task id", (_d, _t, _c, retired) => void (retired.task_id = "task_other")],
    [
      "a delivered current row with a text time",
      (_d, _t, current) => void ((current.status = "delivered"), (current.delivered_at = "5")),
    ],
    [
      "an acknowledged current row with a text acknowledgement time",
      (_d, _t, current) =>
        void ((current.status = "acknowledged"), (current.delivered_at = 5), (current.acked_at = "x")),
    ],
    [
      "a delivered current row with a missing time",
      (_d, _t, current) => void ((current.status = "delivered"), delete current.delivered_at),
    ],
  ]
  for (const [what, edit] of cases) {
    const w = await world(t)
    const a = worker(w.runtime, "A")
    const b = worker(w.runtime, "B")
    const c = worker(w.runtime, "C")
    w.runtime.createTask("user", spec({ title: "gen", assign_to: a }))
    const id = taskId(w.dir, "gen")
    assign(w.runtime, id, b) // generation 2 is current, the dispatch to A is a retired generation 1 drop
    w.runtime.flush()
    const reopened = await w.reseed((doc) => {
      const task = doc.tasks.find((candidate: Doc) => candidate.id === id)
      const current = doc.messages.find((m: Doc) => m.id === task.assignment.dispatch)
      const retired = doc.messages.find((m: Doc) => m.dispatch?.generation === 1 && m.to === a)
      edit(doc, task, current, retired)
    })
    const before = bytes(w.dir)
    assert.throws(() => assign(reopened, id, b, ""), conflicted, `${what}: the same owner is held`)
    assert.throws(() => assign(reopened, id, c, ""), conflicted, `${what}: a transfer is held`)
    assert.equal(bytes(w.dir), before, `${what}: nothing was written`)
    assert.equal(workRows(w.dir, id, c).length, 0, `${what}: the third owner got no work`)
  }
})

test("the positive case stays: a genuinely retired earlier generation does not hold a consistent request, a replay or a later transfer", async (t) => {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  const b = worker(w.runtime, "B")
  const c = worker(w.runtime, "C")
  w.runtime.createTask("user", spec({ title: "clean" }))
  const id = taskId(w.dir, "clean")
  assign(w.runtime, id, a, "", "op-one")
  assign(w.runtime, id, b, "", "op-two")
  w.runtime.flush()
  const before = bytes(w.dir)
  assert.match(String(assign(w.runtime, id, b, "")), /already assigned/, "a confirmed no-op")
  assert.match(String(assign(w.runtime, id, a, "", "op-one")), /Assigned task_/, "a replay of the first answer")
  assert.equal(bytes(w.dir), before, "neither wrote anything")
  assign(w.runtime, id, c)
  assert.equal(workRows(w.dir, id, c).length, 1)
  assert.equal(
    workRows(w.dir, id, b).filter((m) => m.status !== "dropped").length,
    0,
    "the retired generations are not live work",
  )
})

// -------------------------------------------------------------------------------------------------------------------------
// An older reader must refuse schema 3 (opt in, and independent of everything above)
// -------------------------------------------------------------------------------------------------------------------------

const PRIOR = process.env["OPENCOMMS_A41_PRIOR_READER"] === "1"

/** A genuine saved v1 project made with APIs every older tree has, then the minimal complete v3 fixture substituted for it. */
async function minimalV3(t: TestContext) {
  const provider = await new FakeProvider().start()
  const root = mkdtempSync(join(tmpdir(), "oc-tup-"))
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
  const open = () =>
    new NativeRuntime({
      projectDir: dir,
      loadSettings: () => valid,
      saveSettings: (next) => next,
      credentials: new CredentialStore(new MemoryBackend(), {}),
      adapterFor: () => new ScriptedAdapter(() => ({ text: "ok" })),
    })
  const opened: NativeRuntime[] = []
  t.after(async () => {
    try {
      for (const runtime of opened.reverse()) await runtime.close().catch(() => undefined)
    } finally {
      await provider.stop()
      rmSync(root, { recursive: true, force: true })
    }
  })
  const first = open()
  const agent = first.deploy("user", { name: "A", template: "general" }).id
  first.createTask("user", spec({ title: "fixture" }))
  first.flush()
  await first.close()
  const doc = JSON.parse(readFileSync(statePath(dir), "utf8")) as Doc
  assert.equal(doc.schema_version, 1, "the starting point is a genuine v1 file")
  doc.schema_version = 3
  doc.ledger_expected = false
  doc.assign_receipts = []
  doc.tasks[0].assignee = agent
  doc.tasks[0].status = "blocked"
  doc.tasks[0].assignment = { generation: 1, owner: agent, dispatch: null, note: "" }
  const written = JSON.stringify(doc) + "\n"
  writeFileSync(statePath(dir), written)
  return { dir, written, open: () => (opened.push(open()), opened.at(-1)!) }
}

test(
  "prior reader refusal (opt in): an older build refuses schema 3 as unsupported and leaves the bytes untouched",
  { skip: !PRIOR },
  async (t) => {
    const fixture = await minimalV3(t)
    assert.throws(
      () => fixture.open(),
      (error) => error instanceof Error && /unsupported/i.test(error.message),
    )
    assert.equal(readFileSync(statePath(fixture.dir), "utf8"), fixture.written, "the file is exactly as it was")
  },
)

test(
  "the current reader opens the same minimal complete v3 fixture and does not rewrite it (default run)",
  { skip: PRIOR },
  async (t) => {
    const fixture = await minimalV3(t)
    const runtime = fixture.open()
    assert.equal((runtime.snapshot()["tasks"] as unknown[]).length, 1)
    assert.equal(readFileSync(statePath(fixture.dir), "utf8"), fixture.written, "opening wrote nothing")
  },
)
