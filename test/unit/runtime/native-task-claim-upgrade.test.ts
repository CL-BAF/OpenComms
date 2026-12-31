/**
 * OC21-A26-C1 (document half): schema 6, the first claim.
 *
 * Schema 6 is written only at the first claim, from every earlier schema, with or without the attempt ledger, and never goes back. It
 * carries everything the earlier schemas do AND an explicit `requires` list naming exactly the features a reader must know:
 * ["task_claim"], and ["task_control", "task_claim"] when any task also holds a control. A reader that does not know a required
 * feature must refuse the file untouched. Reopen, every save (on the projected document) and the passive reader share ONE structural
 * check, so a document that activation refuses is never shown as readable, and the checks of schema 5 keep applying in 6.
 *
 * Every case starts from a genuine file made with APIs every older tree has, then a minimal complete v6 fixture is substituted by
 * hand (so the fixture needs no new production and also loads on a build that only knows schema 5). The first case of each group
 * asserts that the UNTAMPERED fixture opens, so a refusal can never be an accident of an unknown version. Disposable projects, an
 * inert adapter, an owned destination that must receive nothing. This file imports no module that a previous build lacks.
 */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { CredentialStore, MemoryBackend } from "../../../src/runtime/credentials.js"
import { inspectRuntime } from "../../../src/runtime/passive.js"
import { MASTER_ID, NativeRuntime } from "../../../src/runtime/runtime.js"
import { defaultSettings, validSettings } from "../../../src/runtime/settings.js"
import { FakeProvider } from "./fake-provider.js"
import { ScriptedAdapter } from "./scripted-provider.js"

/** A saved document or a view, read loosely. */
type Doc = Record<string, any>

const NOW = 1_800_000_000_000
const TURN = "trn_" + "d".repeat(20)
const statePath = (dir: string) => join(dir, ".opencomms", "runtime", "state.json")
const bytes = (dir: string) => readFileSync(statePath(dir), "utf8")
const disk = (dir: string): Doc => JSON.parse(bytes(dir)) as Doc
const list = (doc: Doc, key: string): Doc[] => (doc[key] ?? []) as Doc[]
const settle = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const waitFor = async (check: () => boolean, what: string, ms = 12_000) => {
  const until = Date.now() + ms
  while (!check()) {
    if (Date.now() > until) throw new Error("Timed out waiting for " + what)
    await settle(10)
  }
}
const within = async <T>(promise: Promise<T>, ms: number): Promise<T | undefined> => {
  let guard: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => {
        guard = setTimeout(() => resolve(undefined), ms)
      }),
    ])
  } finally {
    clearTimeout(guard)
  }
}

interface World {
  runtime: NativeRuntime
  dir: string
  /** The saved file as it was when each delivery was announced. */
  heard: Array<{ id: string; status: string; file: string }>
  reopen(): Promise<NativeRuntime>
  /** Closes the open runtime, writes the edited document and returns the bytes written and an opener that throws if it will not open. */
  prepare(edit: (doc: Doc) => void): Promise<{ written: string; open: () => NativeRuntime }>
  openCopy(saved: string): NativeRuntime
}

/** `inert`: a model call throws (nothing may run). Otherwise the worker answers "Done." so a real pickup can complete. */
async function world(t: TestContext, inert: boolean): Promise<World> {
  const provider = await new FakeProvider().start()
  const root = mkdtempSync(join(tmpdir(), "oc-claim-up-"))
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
    if (inert) throw new Error("a model call was made")
    return { text: "Done." }
  })
  const credentials = new CredentialStore(new MemoryBackend(), {})
  const opened: NativeRuntime[] = []
  const heard: Array<{ id: string; status: string; file: string }> = []
  const make = (projectDir = dir) => {
    const runtime = new NativeRuntime({
      projectDir,
      loadSettings: () => valid,
      saveSettings: (next) => next,
      credentials,
      adapterFor: () => adapter,
    })
    // The exact saved bytes at the moment each delivery is announced.
    runtime.subscribe((event) => {
      if (event.type !== "message_status") return
      try {
        heard.push({
          id: String(event.data["id"]),
          status: String(event.data["status"]),
          file: readFileSync(statePath(projectDir), "utf8"),
        })
      } catch {
        /* a file that cannot be read is simply not heard */
      }
    })
    opened.push(runtime)
    return runtime
  }
  const first = make()
  t.after(async () => {
    try {
      for (const runtime of [...opened].reverse())
        await within(
          runtime.close().catch(() => undefined),
          10_000,
        )
    } finally {
      await provider.stop()
      rmSync(root, { recursive: true, force: true })
    }
    assert.equal(provider.requests.length, 0, "the owned destination received a request")
  })
  const closeLast = () =>
    within(
      opened
        .at(-1)!
        .close()
        .catch(() => undefined),
      10_000,
    )
  return {
    runtime: first,
    dir,
    heard,
    async reopen() {
      await closeLast()
      return make()
    },
    async prepare(edit) {
      await closeLast()
      const doc = JSON.parse(readFileSync(statePath(dir), "utf8")) as Doc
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

const worker = (runtime: NativeRuntime, name: string) => runtime.deploy("user", { name, template: "general" }).id
const spec = (title: string, assign_to: string | null) => ({
  title,
  description: "do it",
  criteria: ["it is done"],
  priority: "normal" as const,
  depends_on: [] as string[],
  assign_to,
})
type Patch = { status?: string; priority?: string; note?: string }
const control = (runtime: NativeRuntime, task: string, patch: Patch, operation?: string) =>
  (runtime.updateTask as unknown as (a: string, t: string, c: Patch, o?: { operation_id: string }) => unknown).call(
    runtime,
    "user",
    task,
    patch,
    operation ? { operation_id: operation } : undefined,
  )
const taskId = (dir: string, title: string) => list(disk(dir), "tasks").find((task) => task["title"] === title)!["id"]
interface Seams {
  reserveAttempt(spec: Doc): string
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
// The first claim writes schema 6, from every earlier schema, with and without the ledger
// -------------------------------------------------------------------------------------------------------------------------

type Base = "v3" | "v4" | "v5" | "v3 with the attempt ledger"
async function project(t: TestContext, base: Base) {
  const w = await world(t, false)
  const a = worker(w.runtime, "A")
  w.runtime.setPaused("user", a, true)
  w.runtime.createTask("user", spec("subject", a))
  const id = taskId(w.dir, "subject") as string
  if (base === "v4") control(w.runtime, id, { note: "a schema 4 document" }, "op-note")
  if (base === "v5") {
    w.runtime.createTask("user", spec("other", null))
    control(w.runtime, taskId(w.dir, "other") as string, { status: "cancelled" }, "op-cancel")
  }
  if (base === "v3 with the attempt ledger") seams(w.runtime).reserveAttempt(attemptSpec())
  w.runtime.flush()
  const version = { v3: 3, v4: 4, v5: 5, "v3 with the attempt ledger": 3 }[base]
  assert.equal(disk(w.dir)["schema_version"], version, `SETUP: a genuine v${version} file`)
  assert.equal(disk(w.dir)["ledger_expected"], base === "v3 with the attempt ledger", "SETUP: the ledger statement")
  return { w, a, id }
}

for (const base of ["v3", "v4", "v5", "v3 with the attempt ledger"] as const) {
  test(`RED: the first claim of a ${base} project writes exactly schema 6 with the declarations kept and exactly the features it needs, and it never goes back`, async (t) => {
    const { w, a, id } = await project(t, base)
    const ledger = base === "v3 with the attempt ledger"
    const row = list(disk(w.dir), "tasks").find((task) => task["id"] === id)!["assignment"]["dispatch"] as string
    w.runtime.setPaused("user", a, false)
    w.runtime.start()
    await waitFor(
      () => list(disk(w.dir), "messages").find((m) => m["id"] === row)?.["status"] === "delivered",
      "the pickup",
    )
    const expected = base === "v5" ? ["task_control", "task_claim"] : ["task_claim"]
    // The bytes as they were when the delivery was announced: the claim moved the schema and nothing else about the ledger, which is
    // exactly what the project had before (the worker's model call has not reserved anything yet).
    const first = w.heard.find((entry) => entry.id === row && entry.status === "delivered")
    assert.ok(first, "the delivery was announced")
    const onDelivery = JSON.parse(first.file) as Doc
    assert.equal(onDelivery["schema_version"], 6, "exactly 6 at the delivery")
    assert.deepEqual(onDelivery["requires"], expected, "exactly the features the file uses, a control's feature kept")
    assert.equal(onDelivery["ledger_expected"], ledger, "the ledger declaration is unchanged by the claim")
    assert.equal(onDelivery["ledger"] !== undefined, ledger, "and so is whether the ledger is there")
    assert.ok(
      Array.isArray(onDelivery["assign_receipts"]) && Array.isArray(onDelivery["task_ops"]),
      "the collections are explicit",
    )
    assert.equal(list(onDelivery, "tasks").filter((task) => task["claim"] !== undefined).length, 1)
    // Independently: the model call's own reservation makes the ledger mandatory, and it stays so.
    await within(w.runtime.idle(10_000), 12_000)
    w.runtime.flush()
    const doc = disk(w.dir)
    assert.equal(doc["schema_version"], 6)
    assert.deepEqual(doc["requires"], expected)
    assert.equal(doc["ledger_expected"], true, "the reservation made the ledger mandatory")
    assert.notEqual(doc["ledger"], undefined, "and it is there")
    const again = await w.reopen()
    again.chat("after a restart")
    again.flush()
    assert.equal(disk(w.dir)["schema_version"], 6, "and it stays 6")
    assert.deepEqual(disk(w.dir)["requires"], expected)
    assert.equal(disk(w.dir)["ledger_expected"], true, "with its ledger, after a restart")
  })
}

// -------------------------------------------------------------------------------------------------------------------------
// A minimal complete v6, and every shape that must not open
// -------------------------------------------------------------------------------------------------------------------------

const subject = (doc: Doc): Doc => list(doc, "tasks").find((task) => task["title"] === "subject")!
const rowFor = (doc: Doc): Doc => list(doc, "messages").find((m) => m["id"] === subject(doc)["claim"]["dispatch"])!
const other = (doc: Doc): Doc => list(doc, "tasks").find((task) => task["title"] === "other")!

/** A second claimed task for `agent`, copied from the first, with its own row. */
function second(doc: Doc, agent: string): Doc {
  const first = subject(doc)
  const task = JSON.parse(JSON.stringify(first)) as Doc
  const row = JSON.parse(JSON.stringify(rowFor(doc))) as Doc
  task["id"] = "task_" + "c".repeat(20)
  task["title"] = "second"
  task["assignee"] = agent
  row["id"] = "msg_" + "c".repeat(20)
  row["to"] = agent
  row["task_id"] = task["id"]
  row["dispatch"] = { task: task["id"], generation: 1 }
  task["assignment"] = { ...first["assignment"], owner: agent, dispatch: row["id"] }
  task["claim"] = { ...first["claim"], actor: agent, dispatch: row["id"] }
  list(doc, "tasks").push(task)
  list(doc, "messages").push(row)
  return task
}

/** `controlled`: a second, unassigned task that an operator cancelled, so the file really holds a control (schema 5's rule). */
async function goodV6(t: TestContext, controlled = false) {
  const w = await world(t, true)
  const a = worker(w.runtime, "A")
  const b = worker(w.runtime, "B")
  w.runtime.createTask("user", spec("subject", a))
  if (controlled) w.runtime.createTask("user", spec("other", null))
  w.runtime.flush()
  const prepared = await w.prepare((doc) => {
    assert.equal(doc["schema_version"], 3, "the starting point is a genuine v3 file")
    doc["schema_version"] = 6
    doc["requires"] = controlled ? ["task_control", "task_claim"] : ["task_claim"]
    doc["task_ops"] = []
    const task = subject(doc)
    const row = list(doc, "messages").find((m) => m["id"] === task["assignment"]["dispatch"])!
    row["status"] = "delivered"
    row["created_at"] = NOW - 10
    row["delivered_at"] = NOW
    task["claim"] = {
      actor: a,
      generation: 1,
      revision: 1,
      dispatch: row["id"],
      turn: TURN,
      at: NOW,
    }
    if (controlled) {
      const done = other(doc)
      done["status"] = "cancelled"
      done["updated_at"] = NOW
      done["history"] = [...done["history"], { at: NOW, actor: "user", change: "cancelled" }]
      done["control"] = { kind: "cancelled", at: NOW, actor: "user", effects: "none", notice: "none" }
    }
  })
  return { w, a, b, good: prepared.written, prepared }
}

test("RED: a minimal complete v6 opens, is not rewritten, and the passive reader shows it without any claim detail", async (t) => {
  const { w, good, prepared } = await goodV6(t)
  const runtime = prepared.open()
  assert.equal((runtime.snapshot()["tasks"] as unknown[]).length, 1)
  assert.equal(bytes(w.dir), good, "opening rewrote nothing")
  await runtime.close().catch(() => undefined)
  const dir = join(w.dir, ".opencomms", "runtime")
  const listing = readdirSync(dir).sort().join(",")
  const view = inspectRuntime(w.dir)
  assert.ok(view.document, "the passive reader shows a valid v6")
  const shown = JSON.stringify(view)
  assert.equal(shown.includes(TURN), false, "the claiming turn is not part of what is shown")
  assert.equal(shown.includes("task_claim"), false, "and neither is the feature list")
  assert.equal(readdirSync(dir).sort().join(","), listing, "no lease or other file was made")
  assert.equal(bytes(w.dir), good, "and nothing was rewritten")
})

const HEXID = (c: string) => "msg_" + c.repeat(20)
const HEXTURN = (c: string) => "trn_" + c.repeat(20)
/** The claiming actor's agent is terminated: its record stays in the file. */
function terminate(doc: Doc): void {
  const agent = list(doc, "agents").find((candidate) => candidate["id"] === subject(doc)["assignee"])!
  agent["status"] = "terminated"
}
/** Every record that names the claiming actor names `actor` instead, so only the actor itself is wrong. */
function actAs(doc: Doc, actor: string): void {
  const task = subject(doc)
  task["assignee"] = actor
  task["assignment"]["owner"] = actor
  task["claim"]["actor"] = actor
  rowFor(doc)["to"] = actor
}
/**
 * The task at generation 2 (its claim and row too) beside an earlier generation 1 row, dropped with a reason and never delivered,
 * which is exactly what a replaced dispatch leaves. `patch` makes that earlier row wrong in one way.
 */
function withEarlier(doc: Doc, patch: Doc = {}): void {
  const task = subject(doc)
  const row = rowFor(doc)
  task["assignment"]["generation"] = 2
  task["claim"]["generation"] = 2
  row["dispatch"]["generation"] = 2
  const earlier = JSON.parse(JSON.stringify(row)) as Doc
  earlier["id"] = HEXID("9")
  earlier["status"] = "dropped"
  earlier["drop_reason"] = "superseded"
  earlier["delivered_at"] = null
  earlier["dispatch"] = { task: task["id"], generation: patch["generation"] === 2 ? 2 : 1 }
  for (const [key, value] of Object.entries(patch)) if (key !== "generation") earlier[key] = value
  list(doc, "messages").push(earlier)
}
/** An agent that is neither the claiming actor nor the master. */
const foreign = (doc: Doc): string =>
  list(doc, "agents").find((agent) => agent["id"] !== subject(doc)["assignee"] && agent["id"] !== MASTER_ID)!["id"]
const CLAIM_KEYS = ["actor", "generation", "revision", "dispatch", "turn", "at"] as const

const TAMPERED: Array<[string, (doc: Doc) => void]> = [
  ["requires missing", (doc) => void delete doc["requires"]],
  ["requires empty", (doc) => void (doc["requires"] = [])],
  ["requires not a list", (doc) => void (doc["requires"] = "task_claim")],
  ["requires with only the control feature", (doc) => void (doc["requires"] = ["task_control"])],
  [
    "requires naming the control feature with no control in the file",
    (doc) => void (doc["requires"] = ["task_control", "task_claim"]),
  ],
  ["requires with an unknown feature", (doc) => void (doc["requires"] = ["task_claim", "future_authority"])],
  ["requires with only an unknown feature", (doc) => void (doc["requires"] = ["future_authority"])],
  ["requires with a repeat", (doc) => void (doc["requires"] = ["task_claim", "task_claim"])],
  ["v6 without task_ops", (doc) => void delete doc["task_ops"]],
  ["v6 without the assign receipts", (doc) => void delete doc["assign_receipts"]],
  ["v6 without the ledger statement", (doc) => void delete doc["ledger_expected"]],
  ["a v6 file with no claim at all", (doc) => void delete subject(doc)["claim"]],
  ["a claim below schema 6 (v5)", (doc) => void ((doc["schema_version"] = 5), (doc["requires"] = ["task_control"]))],
  ["a claim below schema 6 (v4)", (doc) => void ((doc["schema_version"] = 4), delete doc["requires"])],
  [
    "a claim below schema 6 (v3)",
    (doc) => void ((doc["schema_version"] = 3), delete doc["requires"], delete doc["task_ops"]),
  ],
  ["a claim that is not a record", (doc) => void (subject(doc)["claim"] = "taken")],
  ["a claim that is a list", (doc) => void (subject(doc)["claim"] = [])],
  ["a claim with another key", (doc) => void (subject(doc)["claim"]["extra"] = true)],
  ...CLAIM_KEYS.map((key): [string, (doc: Doc) => void] => [
    `a claim without its ${key}`,
    (doc) => void delete subject(doc)["claim"][key],
  ]),
  ["an actor that is not an id", (doc) => void (subject(doc)["claim"]["actor"] = "not an id!")],
  ["a generation of zero", (doc) => void (subject(doc)["claim"]["generation"] = 0)],
  ["a fractional generation", (doc) => void (subject(doc)["claim"]["generation"] = 1.5)],
  ["a generation that is text", (doc) => void (subject(doc)["claim"]["generation"] = "1")],
  ["a revision of zero", (doc) => void (subject(doc)["claim"]["revision"] = 0)],
  ["a revision that is text", (doc) => void (subject(doc)["claim"]["revision"] = "1")],
  ["a time that is not a number", (doc) => void (subject(doc)["claim"]["at"] = "now")],
  ["a time that is null", (doc) => void (subject(doc)["claim"]["at"] = null)],
  ["a dispatch that is not an id", (doc) => void (subject(doc)["claim"]["dispatch"] = "no id here")],
  ["a turn that is not a turn id", (doc) => void (subject(doc)["claim"]["turn"] = "turn_1")],
  [
    "a claim whose dispatch row is missing",
    (doc) => void (doc["messages"] = list(doc, "messages").filter((m) => m !== rowFor(doc))),
  ],
  [
    "a claim whose dispatch row was never delivered",
    (doc) => {
      rowFor(doc)["status"] = "queued"
      rowFor(doc)["delivered_at"] = null
    },
  ],
  [
    "a claim whose dispatch row was dropped",
    (doc) => {
      rowFor(doc)["status"] = "dropped"
      rowFor(doc)["delivered_at"] = null
      rowFor(doc)["drop_reason"] = "dropped"
    },
  ],
  [
    "a dispatch row tagged for another task",
    (doc) => void (rowFor(doc)["dispatch"]["task"] = "task_" + "9".repeat(20)),
  ],
  ["a dispatch row tagged for another generation", (doc) => void (rowFor(doc)["dispatch"]["generation"] = 2)],
  ["a dispatch row for another recipient", (doc) => void (rowFor(doc)["to"] = "agt_someone_else")],
  ["a dispatch row that names another task id", (doc) => void (rowFor(doc)["task_id"] = "task_" + "9".repeat(20))],
  ["a claim time that is not the delivery time", (doc) => void (subject(doc)["claim"]["at"] = NOW + 1)],
  [
    "a claim naming another dispatch than the record",
    (doc) => void (subject(doc)["assignment"]["dispatch"] = HEXID("f")),
  ],
  [
    "a claim by another actor than the record's owner",
    (doc) => void (subject(doc)["assignment"]["owner"] = "agt_someone_else"),
  ],
  ["a claim of a newer generation than the record", (doc) => void (subject(doc)["claim"]["generation"] = 2)],
  ["a claim of a newer revision than the task", (doc) => void (subject(doc)["claim"]["revision"] = 2)],
  ["a claim on a task with no assignment record", (doc) => void delete subject(doc)["assignment"]],
  [
    "one dispatch claimed by two tasks",
    (doc) => {
      const task = second(doc, subject(doc)["assignee"])
      task["claim"]["dispatch"] = subject(doc)["claim"]["dispatch"]
    },
  ],
  [
    "two tasks with the same id",
    (doc) => void list(doc, "tasks").push(JSON.parse(JSON.stringify(subject(doc))) as Doc),
  ],
  [
    "one turn claimed by two different actors",
    (doc) =>
      void second(
        doc,
        list(doc, "agents").find((agent) => agent["id"] !== subject(doc)["assignee"] && agent["id"] !== MASTER_ID)![
          "id"
        ],
      ),
  ],
  [
    "an open turn with the claiming id that belongs to another agent",
    (doc) =>
      void (doc["turns"] = [
        {
          id: TURN,
          agent_id: list(doc, "agents").find(
            (agent) => agent["id"] !== subject(doc)["assignee"] && agent["id"] !== MASTER_ID,
          )!["id"],
          triggers: [subject(doc)["claim"]["dispatch"]],
          at: NOW,
        },
      ]),
  ],
  [
    "an open turn with the claiming id that does not name the claimed row",
    (doc) => void (doc["turns"] = [{ id: TURN, agent_id: subject(doc)["assignee"], triggers: [HEXID("f")], at: NOW }]),
  ],
  [
    "two open turns that reuse one id",
    (doc) => {
      const agents = list(doc, "agents").filter((agent) => agent["id"] !== MASTER_ID)
      doc["turns"] = agents.map((agent) => ({ id: TURN, agent_id: agent["id"], triggers: [], at: NOW }))
    },
  ],
  // The claim is of the task's CURRENT assignment and revision, exactly: an older one is no transfer and a newer one is no claim.
  ["a claim of an older generation than the record", (doc) => void (subject(doc)["assignment"]["generation"] = 2)],
  ["a claim of an older revision than the task (the reverse direction)", (doc) => void (subject(doc)["revision"] = 2)],
  [
    "a claim by an actor that is not the task's assignee",
    (doc) => void (subject(doc)["assignee"] = "agt_someone_else"),
  ],
  ["a dispatch id that a turn could not reopen", (doc) => void (subject(doc)["claim"]["dispatch"] = "msg_short")],
  // The delivery is what the acknowledgement proves (K1): ordered, never dropped, and the claim carries its own time.
  ["a delivered row with no delivery time", (doc) => void (rowFor(doc)["delivered_at"] = null)],
  [
    "an acknowledged row with no acknowledgement time",
    (doc) => void ((rowFor(doc)["status"] = "acknowledged"), (rowFor(doc)["acked_at"] = null)),
  ],
  [
    "an acknowledgement before the delivery",
    (doc) => void ((rowFor(doc)["status"] = "acknowledged"), (rowFor(doc)["acked_at"] = NOW - 1)),
  ],
  ["a delivered row that carries an acknowledgement time", (doc) => void (rowFor(doc)["acked_at"] = NOW + 1)],
  ["a dispatch row created after its delivery", (doc) => void (rowFor(doc)["created_at"] = NOW + 5)],
  ["a dispatch row that carries a drop reason", (doc) => void (rowFor(doc)["drop_reason"] = "dropped")],
  // No other open turn may name the claimed row, and the claim's own turn names it once.
  [
    "a foreign open turn that names the claimed row",
    (doc) =>
      void (doc["turns"] = [
        { id: HEXTURN("e"), agent_id: foreign(doc), triggers: [subject(doc)["claim"]["dispatch"]], at: NOW },
      ]),
  ],
  [
    "another open turn of the same actor that names the claimed row",
    (doc) =>
      void (doc["turns"] = [
        {
          id: HEXTURN("e"),
          agent_id: subject(doc)["assignee"],
          triggers: [subject(doc)["claim"]["dispatch"]],
          at: NOW,
        },
      ]),
  ],
  [
    "the claiming turn naming the claimed row twice",
    (doc) => {
      const dispatch = subject(doc)["claim"]["dispatch"]
      doc["turns"] = [{ id: TURN, agent_id: subject(doc)["assignee"], triggers: [dispatch, dispatch], at: NOW }]
    },
  ],
  // The actor is a real, retained, non-master agent, and the row came from the runtime or the master.
  ["a consistent claim by an actor that is not retained", (doc) => void actAs(doc, "agt_ghost")],
  ["a consistent claim by the master", (doc) => void actAs(doc, MASTER_ID)],
  ["a dispatch row whose sender alone is changed to another agent", (doc) => void (rowFor(doc)["from"] = foreign(doc))],
  [
    "a second live dispatch row of the claimed task",
    (doc) => {
      const copy = JSON.parse(JSON.stringify(rowFor(doc))) as Doc
      copy["id"] = HEXID("9")
      copy["status"] = "queued"
      copy["delivered_at"] = null
      list(doc, "messages").push(copy)
    },
  ],
  ["an earlier dispatch row that was delivered", (doc) => void withEarlier(doc, { delivered_at: NOW - 20 })],
  ["an earlier dispatch row with no recorded reason", (doc) => void withEarlier(doc, { drop_reason: undefined })],
  ["an earlier dispatch row of the same generation", (doc) => void withEarlier(doc, { generation: 2 })],
]

for (const [what, edit] of TAMPERED) {
  test(`RED: ${what}: the untampered fixture opens, the tampered one does not open, is never shown by the passive reader, and keeps its bytes and directory`, async (t) => {
    const { w, good } = await goodV6(t)
    assert.doesNotThrow(() => w.openCopy(good), "SETUP: the untampered v6 fixture opens")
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
// The checks of schema 5 keep applying in schema 6, and a claim next to a control is legitimate
// -------------------------------------------------------------------------------------------------------------------------

const POSITIVE: Array<[string, boolean, (doc: Doc) => void]> = [
  [
    "a second task claimed by the same actor in the same turn (a mixed pickup)",
    false,
    (doc) => void second(doc, subject(doc)["assignee"]),
  ],
  [
    "an open turn of the claiming actor that names the claimed row (a restart will record it as interrupted)",
    false,
    (doc) =>
      void (doc["turns"] = [
        { id: TURN, agent_id: subject(doc)["assignee"], triggers: [subject(doc)["claim"]["dispatch"]], at: NOW },
      ]),
  ],
  [
    "a claimed task that was cancelled afterwards, with effects unconfirmed and both features required",
    true,
    (doc) => {
      const task = subject(doc)
      task["status"] = "cancelled"
      task["control"] = {
        kind: "cancelled",
        at: NOW,
        actor: "user",
        effects: "unconfirmed",
        notice: "none",
        owner: task["assignee"],
        generation: 1,
      }
    },
  ],
  [
    "a current unrelated open turn of the same actor with other inputs",
    false,
    (doc) =>
      void (doc["turns"] = [{ id: HEXTURN("e"), agent_id: subject(doc)["assignee"], triggers: [HEXID("e")], at: NOW }]),
  ],
  [
    "an earlier generation whose dispatch was dropped with a reason and never delivered (a replaced dispatch)",
    false,
    (doc) => void withEarlier(doc),
  ],
  [
    "a claim by an actor whose agent was terminated (the record stays, as history)",
    false,
    (doc) => void terminate(doc),
  ],
  [
    "a claim whose dispatch row was acknowledged",
    false,
    (doc) => void ((rowFor(doc)["status"] = "acknowledged"), (rowFor(doc)["acked_at"] = NOW + 1)),
  ],
]
for (const [what, controlled, edit] of POSITIVE) {
  test(`RED: positive: ${what}: the file opens and is readable passively`, async (t) => {
    const { w, good } = await goodV6(t, controlled)
    assert.doesNotThrow(() => w.openCopy(good), "SETUP: the untampered fixture opens")
    const prepared = await w.prepare(edit)
    assert.doesNotThrow(() => prepared.open(), "the shape is legitimate and opens")
    await w.runtime.close().catch(() => undefined)
    assert.ok(inspectRuntime(w.dir).document, "and the passive reader shows it")
  })
}

const CONTROLLED_TAMPERED: Array<[string, (doc: Doc) => void]> = [
  [
    "a control and a claim with requires that lacks the control feature",
    (doc) => void (doc["requires"] = ["task_claim"]),
  ],
  ["a control whose kind is not its status", (doc) => void (other(doc)["status"] = "active")],
  [
    "a v5 file that holds a claim next to a control",
    (doc) => void ((doc["schema_version"] = 5), (doc["requires"] = ["task_control"])),
  ],
  [
    "a controlled task that still has a review that waits for a verdict (the schema 5 rule, in 6)",
    (doc) => void (other(doc)["verification"] = { status: "pending", verifier: "agt_checker", notes: null }),
  ],
  [
    "a control that says nothing was started although its dispatch was delivered (the schema 5 rule, in 6)",
    (doc) => {
      const task = subject(doc)
      task["status"] = "cancelled"
      task["control"] = {
        kind: "cancelled",
        at: NOW,
        actor: "user",
        effects: "none",
        notice: "none",
        owner: task["assignee"],
        generation: 1,
      }
    },
  ],
]
for (const [what, edit] of CONTROLLED_TAMPERED) {
  test(`RED: ${what}: the untampered fixture opens, the one contradiction does not, and the bytes are kept`, async (t) => {
    const { w, good } = await goodV6(t, true)
    assert.doesNotThrow(() => w.openCopy(good), "SETUP: the untampered fixture with a control and a claim opens")
    writeFileSync(statePath(w.dir), good)
    const prepared = await w.prepare(edit)
    assert.throws(() => prepared.open(), Error, "activation refuses it")
    const view = inspectRuntime(w.dir)
    assert.equal(view.document, undefined, "passive shows no document")
    assert.equal(bytes(w.dir), prepared.written, "untouched")
  })
}

// -------------------------------------------------------------------------------------------------------------------------
// A reader that only knows schema 5 must refuse schema 6 (opt in, like the earlier pairs)
// -------------------------------------------------------------------------------------------------------------------------

const PRIOR_V5 = process.env["OPENCOMMS_A26_PRIOR_V5_READER"] === "1"

test(
  "prior v5 reader refusal (opt in): a build that only knows schema 5 refuses schema 6 as unsupported and leaves the bytes untouched",
  { skip: !PRIOR_V5 },
  async (t) => {
    const { w, prepared } = await goodV6(t)
    assert.throws(
      () => prepared.open(),
      (error) => error instanceof Error && /unsupported/i.test(error.message),
    )
    assert.equal(bytes(w.dir), prepared.written, "the file is exactly as it was")
  },
)

test(
  "RED: the current reader opens the same minimal complete v6 fixture and does not rewrite it (default run)",
  { skip: PRIOR_V5 },
  async (t) => {
    const { w, prepared } = await goodV6(t)
    const runtime = prepared.open()
    assert.equal((runtime.snapshot()["tasks"] as unknown[]).length, 1)
    assert.equal(bytes(w.dir), prepared.written, "opening rewrote nothing")
  },
)

// -------------------------------------------------------------------------------------------------------------------------
// Carried through the necessary write
// -------------------------------------------------------------------------------------------------------------------------

test("RED: with a ledger, a claim and a stop at capacity the terminal write carries schema 6 whole and keeps the claim", async (t) => {
  const w = await world(t, false)
  const a = worker(w.runtime, "A")
  w.runtime.setPaused("user", a, true)
  w.runtime.createTask("user", spec("carried", a))
  const id = taskId(w.dir, "carried") as string
  seams(w.runtime).reserveAttempt(attemptSpec())
  w.runtime.flush()
  const row = list(disk(w.dir), "tasks").find((task) => task["id"] === id)!["assignment"]["dispatch"] as string
  w.runtime.setPaused("user", a, false)
  w.runtime.start()
  await waitFor(
    () => list(disk(w.dir), "messages").find((m) => m["id"] === row)?.["status"] === "delivered",
    "the pickup",
  )
  await within(w.runtime.idle(10_000), 12_000)
  w.runtime.flush()
  assert.equal(disk(w.dir)["schema_version"], 6, "SETUP-RED: the claim made the file schema 6")
  assert.equal(disk(w.dir)["ledger_expected"], true)
  const claim = list(disk(w.dir), "tasks").find((task) => task["id"] === id)!["claim"]
  seams(w.runtime).stateLimit = bytes(w.dir).length + 30_000
  for (let n = 0; n < 150; n++) seams(w.runtime).addNotification("info", `n${n}`, "x".repeat(900))
  w.runtime.persist()
  assert.throws(() => w.runtime.flush(), /too little room|over the|nearly full/i)
  const stop = w.runtime.emergencyStop()
  assert.equal(stop.durable, true)
  const doc = disk(w.dir)
  assert.equal(doc["schema_version"], 6, "the necessary write is still v6")
  assert.deepEqual(doc["requires"], ["task_claim"], "with its requirements")
  assert.deepEqual(list(doc, "tasks").find((task) => task["id"] === id)!["claim"], claim, "and the claim")
})
