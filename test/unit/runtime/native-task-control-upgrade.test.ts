/**
 * OC21-A41-S2B2-2W1: schema 5, the first control (a cancel or a fail of a task).
 *
 * Schema 5 is written only at the first control, from any earlier schema, and never goes back. It carries everything schema 4 does (the
 * statement whether the attempt ledger exists, the assign receipts and the task operations, each explicit even when empty) AND an
 * explicit list of the features a reader must know to use the file safely: `requires: ["task_control"]`. A reader that does not know a
 * required feature must refuse the file untouched, so a control can never be silently ignored and then revived by an older writer.
 * Reopen, every save (on the projected document) and the passive reader share ONE structural check, so a document that activation
 * refuses is never shown as readable. A control is a record ON the task, and the keyed decision of a control lives on the task alone.
 *
 * Every case starts from a genuine file made with APIs every older tree has, then a minimal complete v5 fixture is substituted by
 * hand, so the shapes that must not open do not depend on the writer. The first case of each group asserts that the UNTAMPERED fixture
 * opens, so a refusal can never be an accident of an unknown version. Disposable projects, an inert adapter that throws if a model is
 * called, an owned destination that must receive nothing. No lint suppression: the saved document is read through narrow local types.
 */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { communicationTools } from "../../../src/runtime/agent-tools.js"
import { CredentialStore, MemoryBackend } from "../../../src/runtime/credentials.js"
import { inspectRuntime, passiveView } from "../../../src/runtime/passive.js"
import { MASTER_ID, NativeRuntime } from "../../../src/runtime/runtime.js"
import { defaultSettings, validSettings } from "../../../src/runtime/settings.js"
import { FakeProvider } from "./fake-provider.js"
import { ScriptedAdapter } from "./scripted-provider.js"

type Json = Record<string, unknown>

interface World {
  runtime: NativeRuntime
  dir: string
  events: string[]
  reopen(): Promise<NativeRuntime>
  /** Closes the open runtime, writes the edited document and returns the bytes written and an opener that throws if it will not open. */
  prepare(edit: (doc: Json) => void): Promise<{ written: string; open: () => NativeRuntime }>
  openCopy(saved: string): NativeRuntime
}

async function world(t: TestContext): Promise<World> {
  const provider = await new FakeProvider().start()
  const root = mkdtempSync(join(tmpdir(), "oc-tcu-"))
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
  const events: string[] = []
  const opened: NativeRuntime[] = []
  const make = (projectDir = dir) => {
    const runtime = new NativeRuntime({
      projectDir,
      loadSettings: () => valid,
      saveSettings: (next) => next,
      credentials,
      adapterFor: () => adapter,
    })
    runtime.subscribe((event) => events.push(JSON.stringify(event)))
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
  const closeLast = async () => {
    await opened
      .at(-1)!
      .close()
      .catch(() => undefined)
  }
  return {
    runtime: first,
    dir,
    events,
    async reopen() {
      await closeLast()
      return make()
    },
    async prepare(edit) {
      await closeLast()
      const doc = JSON.parse(readFileSync(statePath(dir), "utf8")) as Json
      edit(doc)
      const written = JSON.stringify(doc) + "\n"
      writeFileSync(statePath(dir), written)
      return { written, open: () => make() }
    },
    openCopy(saved) {
      const copy = join(root, `copy-${opened.length}`)
      mkdirSync(join(copy, ".opencomms", "runtime"), { recursive: true })
      writeFileSync(statePath(copy), saved)
      return make(copy)
    },
  }
}

const statePath = (dir: string) => join(dir, ".opencomms", "runtime", "state.json")
const bytes = (dir: string) => readFileSync(statePath(dir), "utf8")
const disk = (dir: string): Json => JSON.parse(bytes(dir)) as Json
const list = (doc: Json, key: string): Json[] => (doc[key] ?? []) as Json[]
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
const taskId = (dir: string, title: string) =>
  list(disk(dir), "tasks").find((task) => task.title === title)!["id"] as string
const NOW = 1_800_000_000_000
interface Seams {
  reserveAttempt(spec: Json): string
  stateLimit: number
  addNotification(level: string, title: string, detail: string): void
}
const seams = (runtime: NativeRuntime) => runtime as unknown as Seams
const attemptSpec = () => ({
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

// -------------------------------------------------------------------------------------------------------------------------
// The first control writes schema 5, from every earlier schema
// -------------------------------------------------------------------------------------------------------------------------

type Base = "v1" | "v2" | "v3" | "v4"
async function project(t: TestContext, base: Base) {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  w.runtime.createTask("user", spec({ title: "subject", ...(base === "v1" || base === "v2" ? {} : { assign_to: a }) }))
  const id = taskId(w.dir, "subject")
  if (base === "v2") seams(w.runtime).reserveAttempt(attemptSpec())
  if (base === "v4") control(w.runtime, id, { note: "a schema 4 document" }, "op-note")
  w.runtime.flush()
  const version = { v1: 1, v2: 2, v3: 3, v4: 4 }[base]
  assert.equal(disk(w.dir)["schema_version"], version, `SETUP: a genuine v${version} file`)
  return { w, a, id }
}

for (const base of ["v1", "v2", "v3", "v4"] as const) {
  test(`CONTROL (red before 2W1):the first control of a ${base} project writes exactly schema 5 with the declarations kept and an explicit requires list, and it never goes back`, async (t) => {
    const { w, id } = await project(t, base)
    const ledgerBefore = base === "v2"
    control(w.runtime, id, { status: "cancelled" }, "op-first")
    w.runtime.flush()
    const doc = disk(w.dir)
    assert.equal(doc["schema_version"], 5, "exactly 5")
    assert.deepEqual(doc["requires"], ["task_control"], "the feature a reader must know is declared")
    assert.equal(doc["ledger_expected"], ledgerBefore, "the ledger statement is kept")
    assert.ok(
      Array.isArray(doc["assign_receipts"]) && Array.isArray(doc["task_ops"]),
      "the receipt collections are explicit",
    )
    assert.equal(doc["ledger"] !== undefined, ledgerBefore, "and the ledger is there exactly when it was")
    const again = await w.reopen()
    again.chat("after a restart")
    again.flush()
    assert.equal(disk(w.dir)["schema_version"], 5, "and it stays 5")
    assert.deepEqual(disk(w.dir)["requires"], ["task_control"])
  })
}

test("CONTROL: a project that is never controlled does not move to schema 5", async (t) => {
  const { w, id } = await project(t, "v3")
  control(w.runtime, id, { priority: "high" }, "op-priority")
  control(w.runtime, id, { note: "a note" }, "op-note")
  w.runtime.chat("hello")
  w.runtime.flush()
  assert.equal(disk(w.dir)["schema_version"], 4)
  assert.equal("requires" in disk(w.dir), false)
})

// -------------------------------------------------------------------------------------------------------------------------
// A minimal complete v5, and every shape that must not open
// -------------------------------------------------------------------------------------------------------------------------

const HEX = (c: string) => c.repeat(64)
async function goodV5(t: TestContext) {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  w.runtime.flush()
  const objective = list(disk(w.dir), "agents").find((agent) => agent["id"] === a)!["objective"]
  w.runtime.createTask("user", spec({ title: "subject", assign_to: a }))
  w.runtime.flush()
  const prepared = await w.prepare((doc) => {
    assert.equal(doc["schema_version"], 3, "the starting point is a genuine v3 file")
    doc["schema_version"] = 5
    doc["requires"] = ["task_control"]
    doc["task_ops"] = []
    const task = list(doc, "tasks")[0]!
    task["status"] = "cancelled"
    task["updated_at"] = NOW
    task["history"] = [...(task["history"] as Json[]), { at: NOW, actor: "user", change: "cancelled" }]
    task["control"] = {
      kind: "cancelled",
      at: NOW,
      actor: "user",
      effects: "none",
      notice: "pending",
      owner: a,
      generation: 1,
      op: { key: HEX("a"), intent: HEX("b"), reply: "Task cancelled." },
    }
    for (const row of list(doc, "messages"))
      if (row["task_id"] === task["id"] && row["dispatch"] !== undefined) {
        row["status"] = "dropped"
        row["drop_reason"] = "The task was cancelled before this was taken."
      }
    const agent = list(doc, "agents").find((candidate) => candidate["id"] === a)!
    agent["objective"] = objective
    delete agent["objective_from"]
  })
  return { w, a, good: prepared.written, prepared }
}

test("CONTROL (red before 2W1):a minimal complete v5 opens, shows its control without the keyed decision, and the passive reader shows it without any private field", async (t) => {
  const { w, a, good, prepared } = await goodV5(t)
  const runtime = prepared.open()
  const task = (runtime.snapshot()["tasks"] as Json[])[0]!
  const shown = task["control"] as Json
  assert.equal(shown["kind"], "cancelled", "the operator snapshot shows the control")
  assert.equal(shown["effects"], "none")
  assert.equal("op" in shown, false, "and never the keyed decision")
  const tool = communicationTools(runtime).find((candidate) => candidate.name === "get_task")!
  const read = await tool.run({ task_id: task["id"] }, { agentId: a } as never)
  assert.notEqual(read.is_error, true, String(read.content).slice(0, 200))
  assert.doesNotMatch(String(read.content), /"op"|"intent"/, "the task view never shows the keyed decision")
  assert.match(String(read.content), /cancelled/)
  await runtime.close().catch(() => undefined)
  const dir = join(w.dir, ".opencomms", "runtime")
  const listing = readdirSync(dir).sort().join(",")
  const view = inspectRuntime(w.dir)
  assert.ok(view.document, "the passive reader shows a valid v5")
  const passive = JSON.stringify(view)
  for (const secret of [HEX("a"), HEX("b"), "Task cancelled.", `"intent"`, "task_ops", "assign_receipts"])
    assert.equal(passive.includes(secret), false, `${secret} is not part of what is shown`)
  assert.equal(readdirSync(dir).sort().join(","), listing, "no lease or other file was made")
  assert.equal(bytes(w.dir), good, "and nothing was rewritten")
})

const TAMPERED: Array<[string, (doc: Json) => void]> = [
  ["requires missing", (doc) => void delete doc["requires"]],
  ["requires empty", (doc) => void (doc["requires"] = [])],
  ["requires not a list", (doc) => void (doc["requires"] = "task_control")],
  ["requires with an unknown feature", (doc) => void (doc["requires"] = ["task_control", "future_authority"])],
  ["requires with only an unknown feature", (doc) => void (doc["requires"] = ["future_authority"])],
  ["requires with a repeat", (doc) => void (doc["requires"] = ["task_control", "task_control"])],
  ["v5 without task_ops", (doc) => void delete doc["task_ops"]],
  ["v5 without the assign receipts", (doc) => void delete doc["assign_receipts"]],
  ["v5 without the ledger statement", (doc) => void delete doc["ledger_expected"]],
  ["a control whose kind is not its status", (doc) => void (list(doc, "tasks")[0]!["status"] = "active")],
  [
    "a failed control on a cancelled task",
    (doc) => void ((list(doc, "tasks")[0]!["control"] as Json)["kind"] = "failed"),
  ],
  ["a control of an unknown kind", (doc) => void ((list(doc, "tasks")[0]!["control"] as Json)["kind"] = "paused")],
  ["unknown effects", (doc) => void ((list(doc, "tasks")[0]!["control"] as Json)["effects"] = "maybe")],
  ["an unknown notice state", (doc) => void ((list(doc, "tasks")[0]!["control"] as Json)["notice"] = "later")],
  [
    "an actor that is not the operator or the master",
    (doc) => void ((list(doc, "tasks")[0]!["control"] as Json)["actor"] = "agt_x"),
  ],
  ["a time that is not a number", (doc) => void ((list(doc, "tasks")[0]!["control"] as Json)["at"] = "now")],
  ["a negative generation", (doc) => void ((list(doc, "tasks")[0]!["control"] as Json)["generation"] = -1)],
  ["an owner that is not an id", (doc) => void ((list(doc, "tasks")[0]!["control"] as Json)["owner"] = "not an id!")],
  ["another key in the control", (doc) => void ((list(doc, "tasks")[0]!["control"] as Json)["extra"] = true)],
  [
    "a keyed decision with a short key",
    (doc) => void (((list(doc, "tasks")[0]!["control"] as Json)["op"] as Json)["key"] = "abc"),
  ],
  [
    "a keyed decision without its intent",
    (doc) => void delete ((list(doc, "tasks")[0]!["control"] as Json)["op"] as Json)["intent"],
  ],
  [
    "a keyed decision whose reply is not text",
    (doc) => void (((list(doc, "tasks")[0]!["control"] as Json)["op"] as Json)["reply"] = 5),
  ],
  [
    "a keyed decision with another key",
    (doc) => void (((list(doc, "tasks")[0]!["control"] as Json)["op"] as Json)["extra"] = 1),
  ],
  [
    "a keyed decision whose reply is over 600 units",
    (doc) => void (((list(doc, "tasks")[0]!["control"] as Json)["op"] as Json)["reply"] = "x".repeat(601)),
  ],
  [
    "two tasks with the same key",
    (doc) => {
      const first = list(doc, "tasks")[0]!
      const copy = JSON.parse(JSON.stringify(first)) as Json
      copy["id"] = "task_" + "c".repeat(20)
      copy["assignee"] = null
      delete copy["assignment"]
      // Only the repeated key differs from a legitimate record: this copy names no owner, as a task that never had one.
      delete (copy["control"] as Json)["owner"]
      delete (copy["control"] as Json)["generation"]
      ;(doc["tasks"] as Json[]).push(copy)
    },
  ],
  [
    "two tasks with the same id",
    (doc) => {
      const first = list(doc, "tasks")[0]!
      ;(doc["tasks"] as Json[]).push(JSON.parse(JSON.stringify(first)) as Json)
    },
  ],
  ["a control below schema 5 (v4)", (doc) => void ((doc["schema_version"] = 4), delete doc["requires"])],
  [
    "a control below schema 5 (v3)",
    (doc) => void ((doc["schema_version"] = 3), delete doc["requires"], delete doc["task_ops"]),
  ],
  [
    "a control below schema 5 (v2)",
    (doc) =>
      void ((doc["schema_version"] = 2),
      delete doc["requires"],
      delete doc["task_ops"],
      delete doc["ledger_expected"],
      delete doc["assign_receipts"]),
  ],
  [
    "a control below schema 5 (v1)",
    (doc) =>
      void ((doc["schema_version"] = 1),
      delete doc["requires"],
      delete doc["task_ops"],
      delete doc["ledger_expected"],
      delete doc["assign_receipts"]),
  ],
  [
    "a requires list left on a v4 document",
    (doc) => void ((doc["schema_version"] = 4), delete list(doc, "tasks")[0]!["control"]),
  ],
]

for (const [what, edit] of TAMPERED) {
  test(`CONTROL (red before 2W1):${what}: the untampered fixture opens, the tampered one does not open, is never shown by the passive reader, and keeps its bytes and directory`, async (t) => {
    const { w, good } = await goodV5(t)
    assert.doesNotThrow(() => w.openCopy(good), "SETUP: the untampered v5 fixture opens")
    writeFileSync(statePath(w.dir), good)
    const prepared = await w.prepare(edit)
    const listing = () =>
      readdirSync(join(w.dir, ".opencomms", "runtime"))
        .sort()
        .join(",")
    const before = listing()
    assert.throws(() => prepared.open(), Error, "activation refuses it")
    const view = inspectRuntime(w.dir)
    assert.equal(view.document, undefined, "passive shows no document")
    assert.equal(view.activation, "unreadable", "and says it is unreadable")
    assert.equal(bytes(w.dir), prepared.written, "untouched")
    assert.equal(listing(), before, "no new file")
  })
}

// -------------------------------------------------------------------------------------------------------------------------
// A reader that only knows schema 4 must refuse schema 5 (opt in, like the schema 3 and 4 pairs)
// -------------------------------------------------------------------------------------------------------------------------

// -------------------------------------------------------------------------------------------------------------------------
// C1: the shared check also compares a control with the record it names and with the queue
// -------------------------------------------------------------------------------------------------------------------------

const controlOf = (doc: Json): Json => list(doc, "tasks")[0]!["control"] as Json
const taskOf = (doc: Json): Json => list(doc, "tasks")[0]!
const dispatchRow = (doc: Json): Json =>
  list(doc, "messages").find((row) => row["task_id"] === taskOf(doc)["id"] && row["dispatch"] !== undefined)!
/** The legacy shapes that a control must leave readable: nothing here is a contradiction. */
const POSITIVE: Array<[string, (doc: Json) => void]> = [
  [
    "a delivered dispatch row of a task whose control says its effects are unconfirmed",
    (doc) => {
      const row = dispatchRow(doc)
      row["status"] = "delivered"
      row["delivered_at"] = NOW - 5
      delete row["drop_reason"]
      controlOf(doc)["effects"] = "unconfirmed"
    },
  ],
  [
    "a legacy cancelled task with no control beside a controlled one",
    (doc) => {
      const copy = JSON.parse(JSON.stringify(taskOf(doc))) as Json
      copy["id"] = "task_" + "d".repeat(20)
      copy["assignee"] = null
      delete copy["assignment"]
      delete copy["control"]
      ;(doc["tasks"] as Json[]).push(copy)
    },
  ],
  [
    "the worker's own report and a status notice of the runtime, still queued, for the controlled task",
    (doc) => {
      const row = dispatchRow(doc)
      const base = { content: "x", priority: "normal", created_at: NOW, hops: 0, reply_to: null, requires_ack: false }
      const rest = { delivered_at: null, acked_at: null, status: "queued", task_id: taskOf(doc)["id"] }
      ;(doc["messages"] as Json[]).push(
        { ...base, ...rest, id: "msg_" + "e".repeat(20), from: row["to"], to: MASTER_ID },
        { ...base, ...rest, id: "msg_" + "f".repeat(20), from: "runtime", to: row["to"] },
      )
    },
  ],
  [
    "a control of a task that never had an owner",
    (doc) => {
      const task = taskOf(doc)
      task["assignee"] = null
      delete task["assignment"]
      delete controlOf(doc)["owner"]
      delete controlOf(doc)["generation"]
    },
  ],
]
/** Exactly one contradiction each, beside a fixture that opens. */
const CONTRADICTIONS: Array<[string, (doc: Json) => void]> = [
  ["a control key that is also a task operation key", (doc) => void (doc["task_ops"] = [entryFor(doc, HEX("a"))])],
  ["a control naming another owner than its assignment record", (doc) => void (controlOf(doc)["owner"] = "agt_other")],
  ["a control naming another generation than its assignment record", (doc) => void (controlOf(doc)["generation"] = 2)],
  [
    "a control naming an owner and a generation for a task that has no assignment record",
    (doc) => void ((taskOf(doc)["assignee"] = null), delete taskOf(doc)["assignment"]),
  ],
  ["a v5 file with no control at all", (doc) => void delete taskOf(doc)["control"]],
  [
    "a controlled task that still has a queued dispatch row",
    (doc) => {
      const row = dispatchRow(doc)
      row["status"] = "queued"
      delete row["drop_reason"]
    },
  ],
  [
    "a controlled task that still has a pending verification",
    (doc) => void (taskOf(doc)["verification"] = { status: "pending", verifier: "agt_checker", notes: null }),
  ],
  [
    "effects none against a dispatch row that was delivered",
    (doc) => {
      const row = dispatchRow(doc)
      row["status"] = "delivered"
      row["delivered_at"] = NOW - 5
      delete row["drop_reason"]
    },
  ],
  [
    "effects none against a dispatch row that an open turn names",
    (doc) => {
      const row = dispatchRow(doc)
      doc["turns"] = [{ id: "trn_" + "b".repeat(20), agent_id: row["to"], triggers: [row["id"]], at: NOW - 5 }]
    },
  ],
]
function entryFor(doc: Json, key: string): Entry {
  return {
    key,
    intent: HEX("c"),
    task_id: taskOf(doc)["id"] as string,
    message: "Seeded.",
    at: NOW,
    kind: "update",
  }
}
interface Entry {
  key: string
  intent: string
  task_id: string
  message: string
  at: number
  kind: string
}

for (const [what, edit] of POSITIVE) {
  test(`C1 positive: ${what}: the file opens and is readable passively`, async (t) => {
    const { w, good } = await goodV5(t)
    assert.doesNotThrow(() => w.openCopy(good), "SETUP: the untampered v5 fixture opens")
    const prepared = await w.prepare(edit)
    assert.doesNotThrow(() => prepared.open(), "the shape is legitimate and opens")
    await w.runtime.close().catch(() => undefined)
    assert.ok(inspectRuntime(w.dir).document, "and the passive reader shows it")
  })
}

for (const [what, edit] of CONTRADICTIONS) {
  test(`C1: ${what}: the unchanged fixture opens, the one contradiction does not open, is never shown passively and keeps its bytes`, async (t) => {
    const { w, good } = await goodV5(t)
    assert.doesNotThrow(() => w.openCopy(good), "SETUP: the untampered v5 fixture opens")
    writeFileSync(statePath(w.dir), good)
    const prepared = await w.prepare(edit)
    assert.throws(() => prepared.open(), Error, "activation refuses it")
    const view = inspectRuntime(w.dir)
    assert.equal(view.document, undefined, "passive shows no document")
    assert.equal(view.activation, "unreadable", "and says it is unreadable")
    assert.equal(bytes(w.dir), prepared.written, "untouched")
  })
}

test("CONTROL (red before 2W1):a v5 that says its attempt ledger exists but holds none: activation refuses it, the passive reader keeps its explicit unreadable ledger diagnostic, and the bytes are untouched", async (t) => {
  const { w, good } = await goodV5(t)
  assert.doesNotThrow(() => w.openCopy(good), "SETUP: the untampered v5 fixture opens")
  writeFileSync(statePath(w.dir), good)
  const prepared = await w.prepare((doc) => void (doc["ledger_expected"] = true))
  assert.throws(() => prepared.open(), Error, "activation refuses it")
  const seen = passiveView(w.dir, inspectRuntime(w.dir), false) as unknown as Json
  assert.equal(((seen["budget"] as Json)["ledger"] as Json)["state"], "unreadable", "the diagnostic names the ledger")
  assert.equal(bytes(w.dir), prepared.written, "untouched")
})

const PRIOR_V4 = process.env["OPENCOMMS_A41_PRIOR_V4_READER"] === "1"

test(
  "prior v4 reader refusal (opt in): a build that only knows schema 4 refuses schema 5 as unsupported and leaves the bytes untouched",
  { skip: !PRIOR_V4 },
  async (t) => {
    const { w, prepared } = await goodV5(t)
    assert.throws(
      () => prepared.open(),
      (error) => error instanceof Error && /unsupported/i.test(error.message),
    )
    assert.equal(bytes(w.dir), prepared.written, "the file is exactly as it was")
  },
)

test(
  "CONTROL (red before 2W1): the current reader opens the same minimal complete v5 fixture and does not rewrite it (default run)",
  { skip: PRIOR_V4 },
  async (t) => {
    const { w, prepared } = await goodV5(t)
    const runtime = prepared.open()
    assert.equal((runtime.snapshot()["tasks"] as unknown[]).length, 1)
    assert.equal(bytes(w.dir), prepared.written, "opening rewrote nothing")
  },
)

// -------------------------------------------------------------------------------------------------------------------------
// Carried through every kind of write, and private everywhere
// -------------------------------------------------------------------------------------------------------------------------

test("CONTROL (red before 2W1):with a ledger, a control and a stop at capacity the terminal write carries schema 5 whole and nothing newer is exported", async (t) => {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  w.runtime.createTask("user", spec({ title: "carried", assign_to: a }))
  const id = taskId(w.dir, "carried")
  seams(w.runtime).reserveAttempt(attemptSpec())
  control(w.runtime, id, { status: "cancelled", note: "kept through the stop" }, "op-carried")
  w.runtime.flush()
  assert.equal(disk(w.dir)["schema_version"], 5)
  assert.equal(disk(w.dir)["ledger_expected"], true)
  seams(w.runtime).stateLimit = bytes(w.dir).length + 30_000
  const saved = list(disk(w.dir), "notifications").length
  for (let n = 0; n < 150; n++) seams(w.runtime).addNotification("info", `n${n}`, "x".repeat(900))
  w.runtime.persist()
  assert.throws(() => w.runtime.flush(), /too little room|over the|nearly full/i)
  const stop = w.runtime.emergencyStop()
  assert.equal(stop.durable, true)
  const doc = disk(w.dir)
  assert.equal(doc["schema_version"], 5, "the necessary write is still v5")
  assert.deepEqual(doc["requires"], ["task_control"], "with its requirements")
  assert.equal(doc["ledger_expected"], true)
  assert.ok(Array.isArray(doc["task_ops"]) && Array.isArray(doc["assign_receipts"]))
  const task = list(doc, "tasks")[0]!
  assert.equal((task["control"] as Json)["kind"], "cancelled", "the control is kept")
  assert.equal(((task["notes"] as Json[])[0] ?? {})["text"], "kept through the stop")
  assert.equal(list(doc, "notifications").length, saved, "newer ordinary data was not written")
  assert.ok(doc["runtime_stop"], "the stop is on disk")
  const copy = w.openCopy(bytes(w.dir))
  assert.equal((copy.snapshot()["tasks"] as unknown[]).length, 1, "and the saved file reopens")
})

test("CONTROL (red before 2W1):the keyed decision of a control is private: not in an event, the snapshot, get_task, list_tasks or the saved task operations", async (t) => {
  const { w, a, id } = await project(t, "v3")
  const heard = w.events.length
  control(w.runtime, id, { status: "failed", note: "a reason" }, "op-private")
  w.runtime.flush()
  const task = (w.runtime.snapshot()["tasks"] as Json[]).find((candidate) => candidate["id"] === id)!
  assert.equal((task["control"] as Json)["kind"], "failed", "SETUP: the control is shown")
  const shown = [
    JSON.stringify(w.events.slice(heard)),
    JSON.stringify(w.runtime.snapshot()),
    w.runtime.listTasks(),
    String(
      (
        await communicationTools(w.runtime)
          .find((candidate) => candidate.name === "get_task")!
          .run({ task_id: id }, { agentId: a } as never)
      ).content,
    ),
  ].join("\n")
  const saved = (list(disk(w.dir), "tasks").find((candidate) => candidate["id"] === id)!["control"] as Json)[
    "op"
  ] as Json
  assert.ok(saved && typeof saved["key"] === "string", "SETUP: the decision is saved on the task")
  for (const secret of [saved["key"] as string, saved["intent"] as string, saved["reply"] as string])
    assert.equal(shown.includes(secret), false, "a private part of the decision was shown")
  assert.equal(list(disk(w.dir), "task_ops").length, 0, "and it takes no place in the task operations")
  assert.equal(list(disk(w.dir), "receipts").length, 0, "nor in the create receipts")
})
