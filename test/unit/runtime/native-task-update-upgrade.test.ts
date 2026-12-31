/**
 * OC21-A41-S2B2-1A: schema 4, the first B2 state (an update receipt, a note, or an instruction revision above 1).
 *
 * Schema 4 is written only at the first B2 state and never goes back. It carries the same two markers as schema 3 (whether the attempt
 * ledger exists, and the assign receipts, explicit even when empty) AND an explicit `task_ops` collection of the new kinds, each entry
 * a receipt with a kind. Reopen, every save (after projection) and the passive reader share ONE shape check, so a v4 that activation
 * refuses is never shown as readable. A reader that only knows schema 3 refuses a v4 file untouched (opt in pair).
 *
 * Isolated, disposable projects, an inert adapter that throws if a model is called, an owned loopback destination that must receive
 * nothing. No new lint suppression: the saved document is read through narrow local types.
 */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { emptyLedger, reserve, type ReserveSpec } from "../../../src/runtime/budget-ledger.js"
import { communicationTools } from "../../../src/runtime/agent-tools.js"
import { CredentialStore, MemoryBackend } from "../../../src/runtime/credentials.js"
import { inspectRuntime } from "../../../src/runtime/passive.js"
import { MASTER_ID, NativeRuntime } from "../../../src/runtime/runtime.js"
import { defaultSettings, validSettings } from "../../../src/runtime/settings.js"
import { FakeProvider } from "./fake-provider.js"
import { ScriptedAdapter } from "./scripted-provider.js"

type Json = Record<string, unknown>
interface Entry {
  key: string
  intent: string
  task_id: string
  message: string
  at: number
  kind?: string
}

interface World {
  runtime: NativeRuntime
  dir: string
  credentials: CredentialStore
  reopen(): Promise<NativeRuntime>
  /** Closes the open runtime, writes the edited document and returns the bytes written and an opener that throws if it will not open. */
  prepare(edit: (doc: Json) => void): Promise<{ written: string; open: () => NativeRuntime }>
  openCopy(saved: string): NativeRuntime
}

async function world(t: TestContext): Promise<World> {
  const provider = await new FakeProvider().start()
  const root = mkdtempSync(join(tmpdir(), "oc-tuu-"))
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
  const make = (projectDir = dir) => {
    const runtime = new NativeRuntime({
      projectDir,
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
  return {
    runtime: first,
    dir,
    credentials,
    async reopen() {
      await opened
        .at(-1)!
        .close()
        .catch(() => undefined)
      return make()
    },
    async prepare(edit) {
      await opened
        .at(-1)!
        .close()
        .catch(() => undefined)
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
type Update = (
  actor: string,
  task: string,
  change: { priority?: string; note?: string },
  options?: { operation_id?: string },
) => unknown
const update = (
  runtime: NativeRuntime,
  task: string,
  change: { priority?: string; note?: string },
  operation?: string,
) =>
  (runtime.updateTask as unknown as Update).call(
    runtime,
    "user",
    task,
    change,
    operation ? { operation_id: operation } : undefined,
  )
const taskId = (dir: string, title: string) =>
  list(disk(dir), "tasks").find((task) => task.title === title)!["id"] as string
const NOW = 1_800_000_000_000
const heldLedger = () =>
  reserve(
    emptyLedger(),
    {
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
    } satisfies ReserveSpec,
    NOW,
  ).ledger
const entry = (i: number, task: string, kind = "update"): Entry => ({
  key: i.toString(16).padStart(64, "0"),
  intent: i.toString(16).padStart(64, "1"),
  task_id: task,
  message: `Seeded ${i}.`,
  at: NOW + i,
  kind,
})

// -------------------------------------------------------------------------------------------------------------------------
// The first B2 state, and the shapes that must not open
// -------------------------------------------------------------------------------------------------------------------------

test("each first B2 state (an update receipt, a note, a revision above 1) writes schema 4 with an explicit task_ops, and it never goes back", async (t) => {
  const paths: Array<[string, (w: World, a: string, id: string) => void]> = [
    [
      "a keyed update that is a no-op still records its receipt",
      (w, _a, id) => void update(w.runtime, id, { priority: "normal" }, "op-noop"),
    ],
    ["a note", (w, _a, id) => void update(w.runtime, id, { note: "a note" })],
    ["a priority change", (w, _a, id) => void update(w.runtime, id, { priority: "high" })],
  ]
  for (const [what, run] of paths) {
    const w = await world(t)
    const a = worker(w.runtime, "A")
    w.runtime.createTask("user", spec({ title: "base", assign_to: a }))
    const id = taskId(w.dir, "base")
    w.runtime.flush()
    assert.equal(disk(w.dir)["schema_version"], 3, `${what}: still v3 before`)
    run(w, a, id)
    w.runtime.flush()
    const doc = disk(w.dir)
    assert.equal(doc["schema_version"], 4, what)
    assert.ok(Array.isArray(doc["task_ops"]), `${what}: task_ops is explicit`)
    assert.ok(
      Array.isArray(doc["assign_receipts"]) && typeof doc["ledger_expected"] === "boolean",
      `${what}: the v3 markers stay`,
    )
    const again = await w.reopen()
    again.chat("after a restart")
    again.flush()
    assert.equal(disk(w.dir)["schema_version"], 4, `${what}: and stays 4`)
  }
})

async function goodV4(t: TestContext) {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  w.runtime.createTask("user", spec({ title: "base", assign_to: a }))
  const id = taskId(w.dir, "base")
  update(w.runtime, id, { note: "kept" }, "op-base")
  w.runtime.flush()
  assert.equal(disk(w.dir)["schema_version"], 4, "the starting point is a genuine v4")
  return { w, a, id, good: bytes(w.dir) }
}

test("tampered v4 shapes do not open, are never shown by the passive reader, and leave their bytes and the directory untouched", async (t) => {
  const { w, id, good } = await goodV4(t)
  const cases: Array<[string, (doc: Json) => void]> = [
    ["v4 without task_ops", (doc) => void delete doc["task_ops"]],
    ["task_ops that is not a list", (doc) => void (doc["task_ops"] = {})],
    ["an entry without its kind", (doc) => void (doc["task_ops"] = [{ ...entry(1, id), kind: undefined }])],
    ["an entry of an unknown kind", (doc) => void (doc["task_ops"] = [entry(1, id, "mystery")])],
    ["an entry for an unknown task", (doc) => void (doc["task_ops"] = [entry(1, "task_unknown")])],
    ["a repeated key", (doc) => void (doc["task_ops"] = [entry(1, id), entry(1, id)])],
    ["2,001 entries", (doc) => void (doc["task_ops"] = Array.from({ length: 2001 }, (_, i) => entry(i, id)))],
    ["v4 without the assign receipts", (doc) => void delete doc["assign_receipts"]],
    ["v4 without the ledger statement", (doc) => void delete doc["ledger_expected"]],
    ["v3 carrying task_ops", (doc) => void ((doc["schema_version"] = 3), (doc["task_ops"] = []))],
    [
      "v2 carrying task_ops",
      (doc) => void ((doc["schema_version"] = 2), (doc["ledger"] = heldLedger()), delete doc["ledger_expected"]),
    ],
    [
      "v1 carrying task_ops",
      (doc) => void ((doc["schema_version"] = 1), delete doc["ledger_expected"], delete doc["assign_receipts"]),
    ],
    [
      "a task with 33 notes",
      (doc) =>
        void (list(doc, "tasks")[0]!["notes"] = Array.from({ length: 33 }, (_, i) => ({
          at: i,
          actor: "user",
          text: "n",
        }))),
    ],
    [
      "a note over 4,000 units",
      (doc) => void (list(doc, "tasks")[0]!["notes"] = [{ at: 1, actor: "user", text: "x".repeat(4001) }]),
    ],
    [
      "a note with another key",
      (doc) => void (list(doc, "tasks")[0]!["notes"] = [{ at: 1, actor: "user", text: "x", extra: true }]),
    ],
    [
      "a v3 document carrying a note",
      (doc) => {
        doc["schema_version"] = 3
        delete doc["task_ops"]
        list(doc, "tasks")[0]!["notes"] = [{ at: 1, actor: "user", text: "n" }]
      },
    ],
    [
      "a v3 document with an instruction revision above 1",
      (doc) => {
        doc["schema_version"] = 3
        delete doc["task_ops"]
        delete list(doc, "tasks")[0]!["notes"]
        list(doc, "tasks")[0]!["revision"] = 2
      },
    ],
    [
      "a v2 document with an instruction revision above 1",
      (doc) => {
        doc["schema_version"] = 2
        delete doc["task_ops"]
        delete doc["ledger_expected"]
        doc["ledger"] = heldLedger()
        delete list(doc, "tasks")[0]!["notes"]
        list(doc, "tasks")[0]!["revision"] = 2
      },
    ],
    ...[0, -1, 1.5, "2", null, 9007199254740992].map((revision): [string, (doc: Json) => void] => [
      `a revision of ${JSON.stringify(revision)}`,
      (doc) => void (list(doc, "tasks")[0]!["revision"] = revision),
    ]),
    ...["agt_someone", "runtime", ""].map((actor): [string, (doc: Json) => void] => [
      `a note by ${JSON.stringify(actor)}, which is not an author the runtime uses`,
      (doc) => void (list(doc, "tasks")[0]!["notes"] = [{ at: 1, actor, text: "n" }]),
    ]),
    [
      "a note whose text is not text",
      (doc) => void (list(doc, "tasks")[0]!["notes"] = [{ at: 1, actor: "user", text: 5 }]),
    ],
  ]
  const listing = () =>
    readdirSync(join(w.dir, ".opencomms", "runtime"))
      .sort()
      .join(",")
  for (const [what, edit] of cases) {
    writeFileSync(statePath(w.dir), good)
    const prepared = await w.prepare(edit)
    const before = listing()
    assert.throws(() => prepared.open(), Error, `${what}: activation refuses it`)
    const view = inspectRuntime(w.dir)
    assert.equal(view.document, undefined, `${what}: passive shows no document`)
    assert.equal(view.activation, "unreadable", `${what}: and says it is unreadable`)
    assert.equal(bytes(w.dir), prepared.written, `${what}: untouched`)
    assert.equal(listing(), before, `${what}: no new file`)
  }
  writeFileSync(statePath(w.dir), good)
  const reopened = await w.reopen()
  assert.equal((reopened.snapshot()["tasks"] as unknown[]).length, 1, "and the good document still opens")
})

test("the passive reader shows a valid v4 without any note, receipt, assignment or dispatch field, and writes nothing", async (t) => {
  const { w, good } = await goodV4(t)
  await w.runtime.close().catch(() => undefined)
  const dir = join(w.dir, ".opencomms", "runtime")
  const before = readdirSync(dir).sort().join(",")
  const view = inspectRuntime(w.dir)
  assert.ok(view.document, "a valid v4 is shown")
  const shown = JSON.stringify(view)
  // (The document's own memory notes list is named notes too, so the TASK notes are told apart by their text.)
  for (const key of ["task_ops", "assign_receipts", "assignment", "objective_from", "ledger_expected"])
    assert.equal(shown.includes(`"${key}"`), false, `${key} is not part of what is shown`)
  assert.equal(shown.includes("kept"), false, "no task note text is part of what is shown")
  assert.equal(readdirSync(dir).sort().join(","), before, "no lease or other file was made")
  assert.equal(bytes(w.dir), good)
})

// -------------------------------------------------------------------------------------------------------------------------
// Carried through every kind of write
// -------------------------------------------------------------------------------------------------------------------------

test("a ledger, a v4 task state, a stop at capacity and a restart: the terminal write carries v4 forward whole and nothing is lost", async (t) => {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  w.runtime.createTask("user", spec({ title: "carried", assign_to: a }))
  const id = taskId(w.dir, "carried")
  const seams = w.runtime as unknown as {
    reserveAttempt(spec: Json): string
    stateLimit: number
    addNotification(level: string, title: string, detail: string): void
  }
  seams.reserveAttempt({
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
  update(w.runtime, id, { note: "kept through the stop" }, "op-carried")
  w.runtime.flush()
  assert.equal(disk(w.dir)["schema_version"], 4)
  assert.equal(disk(w.dir)["ledger_expected"], true)
  seams.stateLimit = bytes(w.dir).length + 30_000
  const saved = list(disk(w.dir), "notifications").length
  for (let n = 0; n < 150; n++) seams.addNotification("info", `n${n}`, "x".repeat(900))
  w.runtime.persist()
  assert.throws(() => w.runtime.flush(), /too little room|over the|nearly full/i)
  const stop = w.runtime.emergencyStop()
  assert.equal(stop.durable, true)
  const doc = disk(w.dir)
  assert.equal(doc["schema_version"], 4, "the necessary write is still v4")
  assert.equal(doc["ledger_expected"], true)
  assert.equal(list(doc, "task_ops").length, 1, "the receipt is kept")
  assert.equal(list(doc, "assign_receipts").length, 0)
  assert.equal((list(doc, "tasks")[0]!["notes"] as Json[])[0]!["text"] as string, "kept through the stop")
  assert.equal(list(doc, "notifications").length, saved, "newer ordinary data was not written")
  assert.ok(doc["runtime_stop"], "the stop is on disk")
  const copy = w.openCopy(bytes(w.dir))
  assert.equal((copy.snapshot()["tasks"] as unknown[]).length, 1, "and the saved file reopens")
})

test("a note admitted at its bound that a value later makes longer is saved compact in v4, exact in the view and after a restart", async (t) => {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  w.runtime.createTask("user", spec({ title: "noted", assign_to: a }))
  const id = taskId(w.dir, "noted")
  const secret = "rotatev1"
  update(w.runtime, id, { note: secret.repeat(500) }, "op-grow")
  w.runtime.flush()
  await w.credentials.set("ROTATED", secret)
  w.runtime.chat("an ordinary write after the rotation") // must be saved, not refused
  w.runtime.flush()
  const note = (list(disk(w.dir), "tasks")[0]!["notes"] as Json[])[0]!["text"] as string
  assert.equal(note, "███".repeat(500), "the compact form, within its bound")
  assert.equal(bytes(w.dir).includes(secret), false)
  const again = await w.reopen()
  const tool = communicationTools(again).find((candidate) => candidate.name === "get_task")!
  const chunks: string[] = []
  let cursor: string | undefined
  for (let read = 0; read < 12; read++) {
    const result = await tool.run(cursor ? { task_id: id, cursor } : { task_id: id }, { agentId: a } as never)
    const page = JSON.parse(String(result.content)) as { cursor: string | null; chunk: string }
    chunks.push(page.chunk)
    if (page.cursor === null) break
    cursor = page.cursor
  }
  const view = JSON.parse(chunks.join("")) as { notes: Array<{ text: string }> }
  assert.equal(view.notes[0]!.text, "███".repeat(500), "the same note after a restart")
})

// -------------------------------------------------------------------------------------------------------------------------
// A reader that only knows schema 3 must refuse schema 4 (opt in, like the schema 3 pair)
// -------------------------------------------------------------------------------------------------------------------------

const PRIOR_V3 = process.env["OPENCOMMS_A41_PRIOR_V3_READER"] === "1"

/** A genuine saved v1 file made with APIs every older tree has, then the minimal complete v4 fixture substituted for it. */
async function minimalV4(t: TestContext) {
  const w = await world(t)
  const agent = worker(w.runtime, "A")
  w.runtime.createTask("user", spec({ title: "fixture" }))
  w.runtime.flush()
  const prepared = await w.prepare((doc) => {
    assert.equal(doc["schema_version"], 1, "the starting point is a genuine v1 file")
    doc["schema_version"] = 4
    doc["ledger_expected"] = false
    doc["assign_receipts"] = []
    doc["task_ops"] = []
    const task = list(doc, "tasks")[0]!
    task["assignee"] = agent
    task["status"] = "blocked"
    task["revision"] = 2
    task["assignment"] = { generation: 1, owner: agent, dispatch: null, note: "" }
    task["notes"] = [{ at: NOW, actor: "user", text: "a note" }]
  })
  return { w, prepared }
}

test(
  "prior v3 reader refusal (opt in): a build that only knows schema 3 refuses schema 4 as unsupported and leaves the bytes untouched",
  { skip: !PRIOR_V3 },
  async (t) => {
    const { w, prepared } = await minimalV4(t)
    assert.throws(
      () => prepared.open(),
      (error) => error instanceof Error && /unsupported/i.test(error.message),
    )
    assert.equal(bytes(w.dir), prepared.written, "the file is exactly as it was")
  },
)

test(
  "the current reader opens the same minimal complete v4 fixture and does not rewrite it (default run)",
  { skip: PRIOR_V3 },
  async (t) => {
    const { w, prepared } = await minimalV4(t)
    const runtime = prepared.open()
    assert.equal((runtime.snapshot()["tasks"] as unknown[]).length, 1)
    assert.equal(bytes(w.dir), prepared.written, "opening wrote nothing")
  },
)
