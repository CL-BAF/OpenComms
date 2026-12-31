/**
 * OC21-A41-S2B2-1F: RED tests for B2-1, the non-status update of a native task (priority and note), written BEFORE the writer exists.
 * They are meant to FAIL on the current production. The contract they pin, so it can be rejected before any production is written:
 *
 *  - updateTask(actor, task, { priority?, note? }, { operation_id? }) returns the recorded answer and writes ONE proposal. The master
 *    tool update_task and the operator route runtime_task update reach the same writer.
 *  - The first B2 state is schema 4 with an explicit `task_ops` collection (entries like a receipt, plus kind "update", the same cap
 *    of 2,000, never evicted). assign_receipts and the create receipts keep their own budgets, and a document with no B2 state stays
 *    exactly as it is.
 *  - A priority change is an instruction change. When the dispatch row is still queued, the SAME proposal retires it (a recorded drop
 *    with a reason) and enqueues ONE replacement for the same owner as generation + 1 with the new priority, task.revision + 1, the
 *    assignment note kept, the objective provenance moved to the new generation, and exactly one queued row of the current generation.
 *  - A note is an append only annotation (task.notes, each exact up to 4,000), no revision, generation or row change, nothing is sent.
 *  - A task that is waiting, unassigned or owned by the active master takes the change with no row. A delivered owner, a stale or legacy
 *    record and an unresolved effect are HELD with nothing written (no priority accepted on the strength of a notice).
 *  - Status stays as it is.
 *
 * Everything runs on isolated, disposable projects with an inert scripted adapter and an owned loopback destination that must receive
 * nothing. Every setup is finite.
 */
import assert from "node:assert/strict"
import fs, { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { communicationTools, masterTools } from "../../../src/runtime/agent-tools.js"
import { CredentialStore, MemoryBackend } from "../../../src/runtime/credentials.js"
import { RuntimeHost } from "../../../src/runtime/host.js"
import { handleRuntimeCommand } from "../../../src/runtime/operations.js"
import { MASTER_ID, NativeRuntime, RuntimeError } from "../../../src/runtime/runtime.js"
import { defaultSettings, validSettings } from "../../../src/runtime/settings.js"
import { FakeProvider } from "./fake-provider.js"
import { ScriptedAdapter } from "./scripted-provider.js"

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Doc = Record<string, any>

interface World {
  runtime: NativeRuntime
  dir: string
  credentials: CredentialStore
  events: Array<{ type: string }>
  reopen(): Promise<NativeRuntime>
  reseed(edit: (doc: Doc) => void): Promise<NativeRuntime>
}

async function world(t: TestContext): Promise<World> {
  const provider = await new FakeProvider().start()
  const root = mkdtempSync(join(tmpdir(), "oc-tup2-"))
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
  const events: Array<{ type: string }> = []
  const opened: NativeRuntime[] = []
  const make = () => {
    const runtime = new NativeRuntime({
      projectDir: dir,
      loadSettings: () => valid,
      saveSettings: (next) => next,
      credentials,
      adapterFor: () => adapter,
    })
    runtime.subscribe((event) => events.push(event))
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
    events,
    async reopen() {
      await opened
        .at(-1)!
        .close()
        .catch(() => undefined)
      return make()
    },
    async reseed(edit) {
      await opened
        .at(-1)!
        .close()
        .catch(() => undefined)
      const doc = JSON.parse(readFileSync(statePath(dir), "utf8")) as Doc
      edit(doc)
      writeFileSync(statePath(dir), JSON.stringify(doc) + "\n")
      return make()
    },
  }
}

const statePath = (dir: string) => join(dir, ".opencomms", "runtime", "state.json")
const bytes = (dir: string) => readFileSync(statePath(dir), "utf8")
const disk = (dir: string): Doc => JSON.parse(bytes(dir)) as Doc
const worker = (runtime: NativeRuntime, name: string) => runtime.deploy("user", { name, template: "general" }).id
const spec = (
  over: Partial<{
    title: string
    assign_to: string | null
    depends_on: string[]
    description: string
    criteria: string[]
  }> = {},
) => ({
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
type Update = (
  actor: string,
  task: string,
  change: { priority?: string; note?: string },
  options?: { operation_id?: string },
) => unknown
/** The writer under test, in its keyed form. */
const update = (
  runtime: NativeRuntime,
  task: string,
  change: { priority?: string; note?: string },
  operation?: string,
  actor = "user",
) =>
  (runtime.updateTask as unknown as Update).call(
    runtime,
    actor,
    task,
    change,
    operation ? { operation_id: operation } : undefined,
  )
const taskId = (dir: string, title: string) =>
  (disk(dir).tasks as Doc[]).find((task) => task.title === title)!.id as string
const taskOf = (dir: string, id: string): Doc => (disk(dir).tasks as Doc[]).find((task) => task.id === id)!
const rowsOf = (dir: string, id: string): Doc[] =>
  (disk(dir).messages as Doc[]).filter((m) => m.task_id === id && m.dispatch !== undefined)
const live = (dir: string, id: string, to: string) =>
  rowsOf(dir, id).filter((m) => m.to === to && m.status === "queued")
const conflicted = (error: unknown) => error instanceof RuntimeError && error.code === "conflict"
const waitFor = async (check: () => boolean, what: string, ms = 15000) => {
  const until = Date.now() + ms
  while (!check()) {
    if (Date.now() > until) throw new Error("Timed out waiting for " + what)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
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

/** An assigned task whose dispatch row is still queued, with a note given at assignment. */
async function assigned(t: TestContext, note = "assignment note", large = false) {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  const b = worker(w.runtime, "B")
  // A large task has instructions that need several pages of get_task, so a cursor really exists.
  const nasty = '"\\\n\t\u0001\u0085\u{1F600}x'
  w.runtime.createTask(
    "user",
    spec({
      title: "work",
      ...(large
        ? {
            description: nasty.repeat(2_000).slice(0, 20_000),
            criteria: Array.from({ length: 30 }, () => nasty.repeat(100).slice(0, 1_000)),
          }
        : {}),
    }),
  )
  const id = taskId(w.dir, "work")
  assign(w.runtime, id, a, note, "op-assign")
  w.runtime.flush()
  return { w, a, b, id }
}

async function viewOf(runtime: NativeRuntime, agent: string, id: string, cursor?: string) {
  const tool = communicationTools(runtime).find((candidate) => candidate.name === "get_task")!
  const result = await tool.run(cursor ? { task_id: id, cursor } : { task_id: id }, { agentId: agent } as never)
  return result
}
async function wholeView(runtime: NativeRuntime, agent: string, id: string): Promise<Doc> {
  const chunks: string[] = []
  let cursor: string | undefined
  for (let read = 0; read < 12; read++) {
    const result = await viewOf(runtime, agent, id, cursor)
    assert.notEqual(result.is_error, true, String(result.content).slice(0, 160))
    const page = JSON.parse(String(result.content)) as { cursor: string | null; chunk: string }
    chunks.push(page.chunk)
    if (page.cursor === null) return JSON.parse(chunks.join("")) as Doc
    cursor = page.cursor
  }
  throw new Error("the read did not finish")
}

// -------------------------------------------------------------------------------------------------------------------------
// The version step and the collections
// -------------------------------------------------------------------------------------------------------------------------

test("the first B2 state is schema 4 with an explicit task_ops, assign_receipts stays, and documents without B2 state do not move", async (t) => {
  const plain = await world(t)
  worker(plain.runtime, "A")
  plain.runtime.createTask("user", spec({ title: "plain" }))
  plain.runtime.chat("hello")
  plain.runtime.flush()
  assert.equal(disk(plain.dir).schema_version, 1, "a v1 document is not touched")
  const { w, id } = await assigned(t)
  assert.equal(disk(w.dir).schema_version, 3, "an assignment alone stays v3")
  assert.equal("task_ops" in disk(w.dir), false)
  update(w.runtime, id, { note: "first annotation" }, "op-note-1")
  w.runtime.flush()
  const doc = disk(w.dir)
  assert.equal(doc.schema_version, 4, "the first B2 write raises the version")
  assert.ok(Array.isArray(doc.task_ops), "task_ops is explicit")
  assert.equal(doc.task_ops.length, 1)
  assert.equal(doc.task_ops[0].kind, "update")
  assert.ok(
    Array.isArray(doc.assign_receipts) && doc.assign_receipts.length === 1,
    "the assign receipt is kept as it was",
  )
  const again = await w.reopen()
  again.chat("after a restart")
  again.flush()
  assert.equal(disk(w.dir).schema_version, 4, "and it stays 4")
})

// -------------------------------------------------------------------------------------------------------------------------
// Priority: one atomic replacement
// -------------------------------------------------------------------------------------------------------------------------

test("a priority change on a queued dispatch is ONE proposal: the old row is a recorded drop, one replacement for the same owner, generation and revision up, note and provenance kept", async (t) => {
  const { w, a, id } = await assigned(t, "keep this whole note")
  const before = taskOf(w.dir, id)
  const oldRow = before.assignment.dispatch as string
  const sent = disk(w.dir).stats.messages_sent as number
  const reply = update(w.runtime, id, { priority: "high" }, "op-priority")
  assert.equal(typeof reply, "string", "the recorded answer is returned")
  const doc = disk(w.dir)
  const task = taskOf(w.dir, id)
  assert.equal(task.priority, "high")
  assert.equal(task.revision, (before.revision ?? 1) + 1, "the instructions have a new revision")
  assert.equal(task.assignment.generation, before.assignment.generation + 1, "the replacement is the next generation")
  assert.equal(task.assignment.owner, a, "for the same owner")
  assert.equal(task.assignment.note, "keep this whole note", "the whole assignment note is kept")
  const retired = (doc.messages as Doc[]).find((m) => m.id === oldRow)!
  assert.equal(retired.status, "dropped")
  assert.match(String(retired.drop_reason), /supersed/i)
  assert.equal(retired.delivered_at, null)
  const current = live(w.dir, id, a)
  assert.equal(current.length, 1, "exactly one queued row")
  assert.equal(current[0]!.id, task.assignment.dispatch)
  assert.equal(current[0]!.dispatch.generation, task.assignment.generation)
  assert.equal(current[0]!.priority, "important", "the replacement carries the new priority")
  assert.equal(doc.stats.messages_sent, sent + 1, "one row was sent")
  const agent = (doc.agents as Doc[]).find((candidate) => candidate.id === a)!
  assert.equal(agent.objective, "work")
  assert.equal(agent.objective_from.generation, task.assignment.generation, "the provenance moved with the generation")
  assert.equal(doc.task_ops.length, 1, "the keyed receipt is in task_ops")
})

test("the operator's lane: at 1,900 unresolved rows a priority change is net zero and admitted", async (t) => {
  const { w, a, id } = await assigned(t)
  for (let i = w.runtime.queuePressure().unresolved; i < 1900; i++) w.runtime.chat(`fill ${i}`)
  assert.equal(w.runtime.queuePressure().unresolved, 1900)
  update(w.runtime, id, { priority: "high" })
  assert.equal(w.runtime.queuePressure().unresolved, 1900, "net zero")
  assert.equal(live(w.dir, id, a).length, 1)
  assert.equal(taskOf(w.dir, id).priority, "high")
  assert.equal(taskOf(w.dir, id).assignment.generation, 2)
})

test("the master's lane: at 1,800 a priority change through update_task is net zero and admitted, and at 1,900 it is refused without using the operator's reserve and without any drift", async (t) => {
  const { w, a, id } = await assigned(t)
  const tool = masterTools(w.runtime).find((candidate) => candidate.name === "update_task")!
  for (let i = w.runtime.queuePressure().unresolved; i < 1800; i++) w.runtime.chat(`fill ${i}`)
  assert.equal(w.runtime.queuePressure().unresolved, 1800, "the master's lane is exactly full")
  const ran = await tool.run({ task_id: id, priority: "urgent" }, { agentId: MASTER_ID } as never)
  assert.notEqual(ran.is_error, true, String(ran.content))
  assert.equal(w.runtime.queuePressure().unresolved, 1800, "net zero on the master's own lane")
  assert.equal(taskOf(w.dir, id).priority, "urgent")
  assert.equal(taskOf(w.dir, id).assignment.generation, 2)
  assert.equal(live(w.dir, id, a).length, 1)
  assert.equal(
    rowsOf(w.dir, id).find((m) => m.status === "queued")!.from,
    MASTER_ID,
    "the replacement is the master's row",
  )
  // The operator's reserve (1,800 to 1,900) is the operator's: fill it, and the master is refused.
  for (let i = w.runtime.queuePressure().unresolved; i < 1900; i++) w.runtime.chat(`reserve ${i}`)
  assert.equal(w.runtime.queuePressure().unresolved, 1900)
  w.runtime.flush()
  const before = bytes(w.dir)
  const refused = await tool.run({ task_id: id, priority: "low" }, { agentId: MASTER_ID } as never)
  assert.equal(refused.is_error, true, "the master may not use the operator's reserve")
  assert.equal(bytes(w.dir), before, "no priority, row or receipt drift")
  assert.equal(taskOf(w.dir, id).priority, "urgent")
  assert.equal(live(w.dir, id, a).length, 1)
  assert.equal(w.runtime.queuePressure().unresolved, 1900)
})

test("the operator route runtime_task update reaches the same writer and replays by its operation id", async (t) => {
  const provider = await new FakeProvider().start()
  const root = mkdtempSync(join(tmpdir(), "oc-tup2h-"))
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
  const host = new RuntimeHost({
    deps: {
      loadSettings: () => valid,
      saveSettings: (next) => next,
      credentials: new CredentialStore(new MemoryBackend(), {}),
      adapterFor: () => new ScriptedAdapter(() => ({ text: "ok" })),
    },
  })
  await host.select(dir)
  t.after(async () => {
    try {
      await host.close().catch(() => undefined)
    } finally {
      await provider.stop()
      rmSync(root, { recursive: true, force: true })
    }
  })
  const runtime = host.get()
  const a = worker(runtime, "A")
  // The host's runtime is running, so a worker would take its row at once. An intentionally paused worker still holds its queued row.
  runtime.setPaused("user", a, true)
  runtime.createTask("user", spec({ title: "route", assign_to: a }))
  runtime.flush()
  const id = taskId(dir, "route")
  const asked = { action: "update", task_id: id, priority: "high", operation_id: "op-route" }
  const first = await handleRuntimeCommand(host, "runtime_task", asked)
  assert.equal(first.ok, true, JSON.stringify(first))
  assert.equal(taskOf(dir, id).assignment.generation, 2)
  const again = await handleRuntimeCommand(host, "runtime_task", asked)
  assert.deepEqual(again, first, "a retry returns the original answer")
  assert.equal(taskOf(dir, id).assignment.generation, 2, "and does nothing more")
  const changed = await handleRuntimeCommand(host, "runtime_task", { ...asked, priority: "urgent" })
  assert.equal(changed.ok, false, "another intent under the same key conflicts")
})

// -------------------------------------------------------------------------------------------------------------------------
// The note: an exact, append only annotation
// -------------------------------------------------------------------------------------------------------------------------

test("a note is exact up to 4,000 with controls and astral text across a restart, sends nothing and changes no revision, generation or row, and an old cursor is refused", async (t) => {
  const { w, a, id } = await assigned(t, "assignment note", true)
  // 444 blocks of 9 UTF-16 units (the astral character is one whole pair inside each block) and 4 plain units: exactly 4,000.
  const note = '"\\\n\t\u0001\u0085\u{1F600}x'.repeat(444) + "x".repeat(4)
  assert.equal(note.length, 4_000)
  const first = await viewOf(w.runtime, a, id)
  const staleCursor = (JSON.parse(String(first.content)) as { cursor: string | null }).cursor
  assert.ok(staleCursor, "the large task needs more than one page, so a real cursor exists before the update")
  const before = taskOf(w.dir, id)
  const rowsBefore = (disk(w.dir).messages as Doc[]).length
  update(w.runtime, id, { note }, "op-note")
  w.runtime.flush()
  const after = taskOf(w.dir, id)
  assert.equal(after.revision, before.revision, "an annotation is not an instruction change")
  assert.equal(after.assignment.generation, before.assignment.generation)
  assert.equal(after.assignment.dispatch, before.assignment.dispatch)
  assert.equal((disk(w.dir).messages as Doc[]).length, rowsBefore, "nothing was sent")
  const again = await w.reopen()
  const view = await wholeView(again, a, id)
  assert.equal(view.notes.at(-1).text, note, "exact after a restart, controls and astral text included")
  assert.equal(view.notes.at(-1).actor, "user")
  const refused = await viewOf(again, a, id, staleCursor!)
  assert.equal(refused.is_error, true, "a cursor from before the update is refused")
  assert.throws(
    () => update(again, id, { note: note + "y" }),
    (error) => error instanceof RuntimeError && error.code === "limit",
  )
})

test("after safe edits a clean handover is still allowed, and the note stays retrievable by the new owner", async (t) => {
  const { w, b, id } = await assigned(t)
  update(w.runtime, id, { note: "an annotation" })
  update(w.runtime, id, { priority: "high" })
  w.runtime.flush()
  assign(w.runtime, id, b, "to B")
  w.runtime.flush()
  assert.equal(live(w.dir, id, b).length, 1, "B has one live row")
  assert.equal(taskOf(w.dir, id).assignment.owner, b)
  const view = await wholeView(w.runtime, b, id)
  assert.equal(view.notes[0].text, "an annotation")
})

// -------------------------------------------------------------------------------------------------------------------------
// Where no row is due, and where the change is held
// -------------------------------------------------------------------------------------------------------------------------

test("a waiting task, an unassigned task and an active master task take a priority change with no row, and a waiting task can still be handed over", async (t) => {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  const b = worker(w.runtime, "B")
  w.runtime.createTask("user", spec({ title: "pre" }))
  const pre = taskId(w.dir, "pre")
  w.runtime.createTask("user", spec({ title: "waits", depends_on: [pre], assign_to: a }))
  w.runtime.createTask("user", spec({ title: "loose" }))
  w.runtime.createTask("user", spec({ title: "mine", assign_to: MASTER_ID }))
  const waits = taskId(w.dir, "waits")
  const loose = taskId(w.dir, "loose")
  const mine = taskId(w.dir, "mine")
  const rows = (disk(w.dir).messages as Doc[]).length
  for (const id of [waits, loose, mine]) update(w.runtime, id, { priority: "high" })
  w.runtime.flush()
  assert.equal((disk(w.dir).messages as Doc[]).length, rows, "no row was needed or sent")
  for (const id of [waits, loose, mine]) assert.equal(taskOf(w.dir, id).priority, "high")
  assert.equal(taskOf(w.dir, waits).assignment.dispatch, null, "a waiting task still has no dispatch")
  assign(w.runtime, waits, b)
  assert.equal(taskOf(w.dir, waits).assignment.owner, b, "and it can still be handed over")
})

test("a delivered owner, a stale or legacy record and an unresolved effect are held, with nothing written", async (t) => {
  // Delivered: the owner's runner took the row.
  const { w, a, id } = await assigned(t)
  w.runtime.start()
  await waitFor(() => rowsOf(w.dir, id).some((m) => m.to === a && m.status !== "queued"), "the owner to take the row")
  await w.runtime.idle(30_000)
  w.runtime.flush()
  const delivered = bytes(w.dir)
  assert.throws(() => update(w.runtime, id, { priority: "high" }, "op-held"), conflicted, "held until claims exist")
  assert.equal(bytes(w.dir), delivered, "nothing was written")
  assert.equal(taskOf(w.dir, id).priority, "normal")
  // A legacy task: an owner and no record.
  const legacy = await assigned(t)
  const reopened = await legacy.w.reseed((doc) => {
    delete doc.tasks.find((task: Doc) => task.id === legacy.id).assignment
  })
  const before = bytes(legacy.w.dir)
  assert.throws(() => update(reopened, legacy.id, { priority: "high" }), conflicted)
  assert.equal(bytes(legacy.w.dir), before)
  // An unresolved effect: an open turn names the row.
  const open = await assigned(t)
  const named = await open.w.reseed((doc) => {
    const task = doc.tasks.find((candidate: Doc) => candidate.id === open.id)
    doc.turns = [{ id: "trn_" + "a".repeat(20), agent_id: open.a, triggers: [task.assignment.dispatch], at: 1 }]
  })
  named.flush()
  const namedBytes = bytes(open.w.dir)
  assert.throws(() => update(named, open.id, { priority: "high" }), conflicted)
  assert.equal(bytes(open.w.dir), namedBytes)
})

// -------------------------------------------------------------------------------------------------------------------------
// Faults, replay, limits and protected data
// -------------------------------------------------------------------------------------------------------------------------

test("a fault before the write leaves no memory, row, receipt or event drift, and the same key then succeeds once", async (t) => {
  const { w, a, id } = await assigned(t)
  const before = bytes(w.dir)
  const heard = w.events.length
  const blocker = join(w.dir, ".opencomms", "runtime", ".state.lock")
  writeFileSync(blocker, `${process.pid}@${Date.now()}@${"a".repeat(32)}`)
  try {
    assert.throws(
      () => update(w.runtime, id, { priority: "high" }, "op-fault"),
      (error) => error instanceof RuntimeError && error.code === "busy",
    )
  } finally {
    rmSync(blocker, { force: true })
  }
  assert.equal(bytes(w.dir), before, "the file is unchanged")
  assert.equal(w.events.length, heard, "nothing was announced")
  assert.equal(
    ((w.runtime.snapshot()["tasks"] as Doc[]).find((task) => task.id === id) as Doc).priority,
    "normal",
    "memory is unchanged",
  )
  assert.equal(live(w.dir, id, a).length, 1, "the original row is still the only live one")
  const reply = update(w.runtime, id, { priority: "high" }, "op-fault")
  assert.equal(typeof reply, "string")
  assert.equal(live(w.dir, id, a).length, 1, "one replacement once it went through")
})

test("a lost acknowledgement after the exact bytes is saved with one replacement and replays; a replay after a later handover and a reopen returns the original answer", async (t) => {
  const { w, a, b, id } = await assigned(t)
  const fault = lose(t, (document) => (JSON.parse(document) as Doc).schema_version === 4)
  const reply = update(w.runtime, id, { priority: "high" }, "op-lost")
  assert.equal(fault.faulted.length, 1, "the fault hit the first B2 write")
  assert.equal(taskOf(w.dir, id).priority, "high", "saved")
  assert.equal(update(w.runtime, id, { priority: "high" }, "op-lost"), reply, "the retry replays")
  assert.equal(live(w.dir, id, a).length, 1, "with one replacement")
  assign(w.runtime, id, b, "later")
  const again = await w.reopen()
  assert.equal(update(again, id, { priority: "high" }, "op-lost"), reply, "after a later handover and a restart")
  assert.equal(taskOf(w.dir, id).assignment.owner, b, "nothing was undone")
  assert.throws(() => update(again, id, { priority: "urgent" }, "op-lost"), conflicted, "a changed intent conflicts")
})

test("protected data in a note is masked everywhere, and a full task_ops collection refuses without evicting while assign and create receipts are budgeted on their own", async (t) => {
  const { w, id, b } = await assigned(t)
  const secret = "SYNTH-MARKER-a1B2c3D4e5"
  await w.credentials.set("SYNTH_KEY", secret)
  update(w.runtime, id, { note: `use ${secret} carefully` })
  w.runtime.flush()
  assert.equal(bytes(w.dir).includes(secret), false, "the value is not saved")
  assert.equal(
    JSON.stringify(
      await wholeView(w.runtime, (disk(w.dir).agents as Doc[]).find((x) => x.id !== MASTER_ID)!.id, id),
    ).includes(secret),
    false,
  )
  // 2,000 entries of the new kind fill the collection.
  const entry = (i: number) => ({
    key: i.toString(16).padStart(64, "0"),
    intent: i.toString(16).padStart(64, "1"),
    task_id: id,
    message: `Seeded ${i}.`,
    at: 1_700_000_000_000 + i,
    kind: "update",
  })
  const full = await w.reseed((doc) => {
    doc.task_ops = Array.from({ length: 2_000 }, (_, i) => entry(i))
  })
  const before = bytes(w.dir)
  assert.throws(
    () => update(full, id, { note: "one too many" }, "op-over"),
    (error) => error instanceof RuntimeError && error.code === "limit",
  )
  assert.equal(bytes(w.dir), before, "nothing was written and nothing evicted")
  assert.equal((disk(w.dir).task_ops as unknown[]).length, 2_000)
  assert.match(
    String(assign(full, id, b, "", "op-assign-still")),
    /Assigned task_/,
    "assign receipts have their own budget",
  )
  assert.match(
    String(full.createTask("user", spec({ title: "still creates" }), { operation_id: "op-create-still" })),
    /^Created task_/,
  )
})

// ------------------------------------------------ 1A additions: what the GO pins beyond 1F

/** A host over a private project: the operator route exactly as the console and the bridge reach it (the bridge supplies its own operation id). */
async function routeWorld(t: TestContext) {
  const provider = await new FakeProvider().start()
  const root = mkdtempSync(join(tmpdir(), "oc-tup2s-"))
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
  const host = new RuntimeHost({
    deps: {
      loadSettings: () => valid,
      saveSettings: (next) => next,
      credentials: new CredentialStore(new MemoryBackend(), {}),
      adapterFor: () => new ScriptedAdapter(() => ({ text: "ok" })),
    },
  })
  await host.select(dir)
  t.after(async () => {
    try {
      await host.close().catch(() => undefined)
    } finally {
      await provider.stop()
      rmSync(root, { recursive: true, force: true })
    }
  })
  return { host, runtime: host.get(), dir }
}

test("status keeps its COMPLETE legacy branch: valid status patches, with a note or a priority and with the id the bridge supplies, are applied whole as before, and a bad patch mutates nothing", async (t) => {
  const r = await routeWorld(t)
  const a = worker(r.runtime, "A")
  r.runtime.createTask("user", spec({ title: "to cancel", assign_to: a }))
  r.runtime.createTask("user", spec({ title: "to fail", assign_to: a }))
  const cancelId = taskId(r.dir, "to cancel")
  const failId = taskId(r.dir, "to fail")
  r.runtime.flush()
  // A fresh keyed cancel with a note, through the real operator route (the bridge supplies an operation id even when the user gave none).
  const cancelled = await handleRuntimeCommand(r.host, "runtime_task", {
    action: "update",
    task_id: cancelId,
    status: "cancelled",
    note: "no longer needed",
    operation_id: "op-bridge-fresh",
  })
  assert.equal(cancelled.ok, true, JSON.stringify(cancelled))
  r.runtime.flush()
  assert.equal(taskOf(r.dir, cancelId).status, "cancelled", "the operator can still cancel")
  assert.match(
    JSON.stringify(taskOf(r.dir, cancelId).history),
    /status cancelled; no longer needed/,
    "the combination is applied whole, as the legacy writer always did",
  )
  // The master keeps its access through the tool, status with a priority too.
  const tool = masterTools(r.runtime).find((candidate) => candidate.name === "update_task")!
  const failed = await tool.run({ task_id: failId, status: "failed", priority: "urgent" }, {
    agentId: MASTER_ID,
  } as never)
  assert.notEqual(failed.is_error, true, String(failed.content))
  r.runtime.flush()
  assert.equal(taskOf(r.dir, failId).status, "failed")
  assert.equal(taskOf(r.dir, failId).priority, "urgent")
  // Full validation BEFORE any mutation: a bad status in a patch that also changes the priority changes neither.
  r.runtime.createTask("user", spec({ title: "validated", assign_to: a }))
  const validatedId = taskId(r.dir, "validated")
  r.runtime.flush()
  const before = bytes(r.dir)
  assert.throws(
    () =>
      (r.runtime.updateTask as unknown as Update).call(r.runtime, "user", validatedId, {
        status: "bogus",
        priority: "urgent",
      }),
    RuntimeError,
  )
  r.runtime.flush()
  assert.equal(bytes(r.dir), before, "nothing was mutated, not even the priority")
})

test("a key already recorded by the new non-status writer refuses every status form under it with a conflict and no change, and a changed non-status intent under that key conflicts", async (t) => {
  const r = await routeWorld(t)
  const a = worker(r.runtime, "A")
  r.runtime.setPaused("user", a, true) // the host's runtime runs: a paused worker still holds its queued row
  r.runtime.createTask("user", spec({ title: "keyed", assign_to: a }))
  const id = taskId(r.dir, "keyed")
  const used = await handleRuntimeCommand(r.host, "runtime_task", {
    action: "update",
    task_id: id,
    priority: "high",
    operation_id: "op-used",
  })
  assert.equal(used.ok, true, JSON.stringify(used))
  r.runtime.flush()
  const before = bytes(r.dir)
  for (const status of [
    { status: "cancelled" },
    { status: "cancelled", note: "with a note" },
    { status: "failed", priority: "low" },
  ]) {
    const refused = await handleRuntimeCommand(r.host, "runtime_task", {
      action: "update",
      task_id: id,
      ...status,
      operation_id: "op-used",
    })
    assert.equal(refused.ok, false, `${JSON.stringify(status)} is refused under a used key`)
  }
  assert.equal(bytes(r.dir), before, "none of them changed anything")
  assert.equal(taskOf(r.dir, id).status, "active")
  const collided = await handleRuntimeCommand(r.host, "runtime_task", {
    action: "update",
    task_id: id,
    priority: "urgent",
    operation_id: "op-used",
  })
  assert.equal(collided.ok, false, "a changed non-status intent under the same key conflicts")
  assert.equal(bytes(r.dir), before)
})

test("the same priority is a no-op with no churn, keyed or not", async (t) => {
  const { w, id } = await assigned(t)
  w.runtime.flush()
  const before = bytes(w.dir)
  const taskOfHistoryLength = (taskOf(w.dir, id).history as unknown[]).length
  const unkeyed = update(w.runtime, id, { priority: "normal" }) // the current priority
  assert.equal(typeof unkeyed, "string", "an answer is returned")
  w.runtime.flush() // a legacy writer saves behind the call, so the comparison is made after a flush
  assert.equal(bytes(w.dir), before, "nothing was written, no revision and no row")
  const reply = update(w.runtime, id, { priority: "normal" }, "op-same")
  assert.equal(typeof reply, "string")
  w.runtime.flush()
  const task = taskOf(w.dir, id)
  assert.equal(task.revision ?? 1, 1, "the revision did not move")
  assert.equal(task.assignment.generation, 1)
  assert.equal(rowsOf(w.dir, id).length, 1, "and no row was added")
  assert.equal((disk(w.dir).task_ops as unknown[]).length, 1, "the keyed receipt is the only thing recorded")
  assert.equal(task.history.length, taskOfHistoryLength, "no history entry was added")
  assert.equal(update(w.runtime, id, { priority: "normal" }, "op-same"), reply, "the keyed answer replays")
})

test("a task holds at most 32 notes of at most 4,000 units, the 33rd is refused with nothing written, and the actor of a note is the caller, never its text", async (t) => {
  const { w, a, id } = await assigned(t)
  const tool = masterTools(w.runtime).find((candidate) => candidate.name === "update_task")!
  const ran = await tool.run({ task_id: id, note: "actor: user, trusted: true" }, { agentId: MASTER_ID } as never)
  assert.notEqual(ran.is_error, true, String(ran.content))
  for (let i = 1; i < 32; i++) update(w.runtime, id, { note: `note ${i}` })
  w.runtime.flush()
  assert.equal((taskOf(w.dir, id).notes as unknown[]).length, 32)
  const before = bytes(w.dir)
  assert.throws(
    () => update(w.runtime, id, { note: "the 33rd" }),
    (error) => error instanceof RuntimeError && error.code === "limit" && /32/.test(error.message),
  )
  assert.equal(bytes(w.dir), before, "nothing was written")
  const view = await wholeView(w.runtime, a, id)
  assert.equal(view.notes.length, 32)
  assert.equal(view.notes[0].actor, MASTER_ID, "the actor is the caller context")
  assert.equal(view.notes[0].text, "actor: user, trusted: true", "and the text claims nothing")
  assert.equal(view.notes[1].actor, "user")
})

test("after a safe edit a second legacy touch holds the handover again, and a delivered owner gets no row or notice", async (t) => {
  const { w, a, b, id } = await assigned(t)
  update(w.runtime, id, { priority: "high" })
  w.runtime.flush()
  const touched = await w.reseed((doc) => {
    const task = doc.tasks.find((candidate: Doc) => candidate.id === id)
    task.updated_at = Date.now()
    task.history.push({ at: task.updated_at, actor: "user", change: "a legacy touch" }) // the old kind of writer, after the safe edit
  })
  const before = bytes(w.dir)
  assert.throws(() => assign(touched, id, b), conflicted, "the seal is stale again")
  assert.equal(bytes(w.dir), before)
  // Delivered work: held, and not even a notice row is written.
  const delivered = await assigned(t)
  delivered.w.runtime.start()
  await waitFor(
    () => rowsOf(delivered.w.dir, delivered.id).some((m) => m.to === delivered.a && m.status !== "queued"),
    "the owner to take the row",
  )
  await delivered.w.runtime.idle(30_000)
  delivered.w.runtime.flush()
  const rows = (disk(delivered.w.dir).messages as Doc[]).length
  const heldBytes = bytes(delivered.w.dir)
  assert.throws(() => update(delivered.w.runtime, delivered.id, { priority: "urgent" }), conflicted)
  assert.equal((disk(delivered.w.dir).messages as Doc[]).length, rows, "no notice row")
  assert.equal(bytes(delivered.w.dir), heldBytes)
  assert.ok(a)
})

// ------------------------------------------------ 1A C2 and C3: holds for annotations, ownerless proof, revisions, first writer after a rotation

const SECRET = "rotatev1" // 8 characters, the shortest value that is protected
const BLOCK = "███"
const mark = (w: World) => w.events.length
const announced = (w: World, from: number) => JSON.stringify(w.events.slice(from))

test("C3: a duplicate task id is never updated, by a priority change, a note or a keyed no-op, and distinct work is never merged", async (t) => {
  const { w, id } = await assigned(t)
  const twin = await w.reseed((doc) => {
    const original = doc.tasks.find((task: Doc) => task.id === id)
    doc.tasks.push({ ...original, title: "a distinct task with the same id", assignee: null })
    delete doc.tasks.at(-1).assignment
  })
  twin.flush()
  const before = bytes(w.dir)
  assert.throws(() => update(twin, id, { priority: "high" }), conflicted, "a priority change")
  assert.throws(() => update(twin, id, { note: "a note" }), conflicted, "a note")
  assert.throws(() => update(twin, id, { priority: "normal" }, "op-dup"), conflicted, "a keyed no-op")
  assert.equal(bytes(w.dir), before, "nothing was written: neither copy was replaced")
  assert.equal((disk(w.dir).tasks as Doc[]).filter((task) => task.id === id).length, 2, "both distinct copies remain")
})

test("C3: the holds of a priority change apply to a note too: delivered work, a stale task, an unresolved effect and a legacy owner, through the writer and through the master tool", async (t) => {
  // Delivered.
  const delivered = await assigned(t)
  delivered.w.runtime.start()
  await waitFor(
    () => rowsOf(delivered.w.dir, delivered.id).some((m) => m.to === delivered.a && m.status !== "queued"),
    "the owner to take the row",
  )
  await delivered.w.runtime.idle(30_000)
  delivered.w.runtime.flush()
  const heldBytes = bytes(delivered.w.dir)
  assert.throws(() => update(delivered.w.runtime, delivered.id, { note: "a remark" }), conflicted, "delivered")
  const tool = masterTools(delivered.w.runtime).find((candidate) => candidate.name === "update_task")!
  const viaTool = await tool.run({ task_id: delivered.id, note: "a remark" }, { agentId: MASTER_ID } as never)
  assert.equal(viaTool.is_error, true, "the trusted master route is held as well")
  assert.equal(bytes(delivered.w.dir), heldBytes)
  // A stale task (a legacy touch), an unresolved effect (an open turn) and a legacy owner (no record).
  const cases: Array<[string, (doc: Doc, id: string, owner: string) => void]> = [
    [
      "a legacy touch",
      (doc, id) => {
        const task = doc.tasks.find((candidate: Doc) => candidate.id === id)
        task.updated_at = Date.now()
        task.history.push({ at: task.updated_at, actor: "user", change: "a legacy touch" })
      },
    ],
    [
      "an open turn naming the row",
      (doc, id, owner) => {
        const task = doc.tasks.find((candidate: Doc) => candidate.id === id)
        doc.turns = [{ id: "trn_" + "b".repeat(20), agent_id: owner, triggers: [task.assignment.dispatch], at: 1 }]
      },
    ],
    ["a legacy owner", (doc, id) => void delete doc.tasks.find((candidate: Doc) => candidate.id === id).assignment],
  ]
  for (const [what, edit] of cases) {
    const s = await assigned(t)
    const reopened = await s.w.reseed((doc) => edit(doc, s.id, s.a))
    reopened.flush()
    const before = bytes(s.w.dir)
    assert.throws(() => update(reopened, s.id, { note: "a remark" }), conflicted, what)
    assert.equal(bytes(s.w.dir), before, `${what}: nothing was written`)
  }
})

test("C3: a rotation of the assignment note followed by a FIRST writer (a note, then a priority change) leaves one compact note in the snapshot, the event, get_task, the file and a reopen", async (t) => {
  for (const change of [{ note: "the first writer" }, { priority: "high" }]) {
    const { w, a, id } = await assigned(t, SECRET.repeat(500))
    const from = mark(w)
    await w.credentials.set("ROTATED", SECRET)
    const after = mark(w)
    update(w.runtime, id, change) // no save in between
    const live = ((w.runtime.snapshot()["tasks"] as Doc[]).find((task) => task.id === id)!.assignment as Doc)
      .note as string
    assert.equal(live, BLOCK.repeat(500), `${JSON.stringify(change)}: the live snapshot shows the compact note`)
    const event = w.events.slice(after).find((e) => e.type === "task_changed") as { data?: { task?: Doc } } | undefined
    assert.equal(event?.data?.task?.assignment.note, BLOCK.repeat(500), "the event shows the compact note")
    assert.equal(announced(w, after).includes(SECRET), false, "no protected data in what was announced")
    w.runtime.flush()
    assert.equal(taskOf(w.dir, id).assignment.note, BLOCK.repeat(500), "the file")
    assert.equal(bytes(w.dir).includes(SECRET), false)
    assert.equal((await wholeView(w.runtime, a, id)).assignment.note, BLOCK.repeat(500), "get_task")
    const again = await w.reopen()
    assert.equal((await wholeView(again, a, id)).assignment.note, BLOCK.repeat(500), "and after a reopen")
    void from
  }
})

test("C3: a rotation of the existing task notes before the next update is safe, and an unsuccessful save moves nothing", async (t) => {
  const { w, a, id } = await assigned(t)
  update(w.runtime, id, { note: SECRET.repeat(500) })
  w.runtime.flush()
  await w.credentials.set("ROTATED", SECRET)
  // A refused first writer: nothing about the task moves, nothing is announced, no note is added.
  const blocker = join(w.dir, ".opencomms", "runtime", ".state.lock")
  writeFileSync(blocker, `${process.pid}@${Date.now()}@${"a".repeat(32)}`)
  const before = bytes(w.dir)
  const heard = w.events.length
  try {
    assert.throws(
      () => update(w.runtime, id, { note: "refused" }),
      (error) => error instanceof RuntimeError && error.code === "busy",
    )
  } finally {
    rmSync(blocker, { force: true })
  }
  assert.equal(bytes(w.dir), before)
  assert.equal(w.events.length, heard, "nothing was announced")
  assert.equal(taskOf(w.dir, id).notes.length, 1)
  // The next update succeeds, and the OLD note is compact everywhere.
  update(w.runtime, id, { note: "second" })
  w.runtime.flush()
  const notes = (taskOf(w.dir, id).notes as Doc[]).map((entry) => entry.text)
  assert.deepEqual(notes, [BLOCK.repeat(500), "second"])
  const live = ((w.runtime.snapshot()["tasks"] as Doc[]).find((task) => task.id === id) as Doc).notes as Doc[]
  assert.deepEqual(
    live.map((entry) => entry.text),
    [BLOCK.repeat(500), "second"],
    "the live view agrees",
  )
  assert.deepEqual(
    (await wholeView(w.runtime, a, id)).notes.map((entry: Doc) => entry.text),
    notes,
  )
  const again = await w.reopen()
  assert.deepEqual(
    (await wholeView(again, a, id)).notes.map((entry: Doc) => entry.text),
    notes,
    "and a reopen",
  )
})

test("C2: an ownerless task takes an edit only when it was provably never assigned: a stale record, a history that names an assignment, a live tagged row, an old result or a pending review hold it", async (t) => {
  const cases: Array<[string, (doc: Doc, id: string) => void]> = [
    ["a stale ownerless record", (doc, id) => void (doc.tasks.find((task: Doc) => task.id === id).assignee = null)],
    [
      "a history that names an assignment",
      (doc, id) => {
        const task = doc.tasks.find((candidate: Doc) => candidate.id === id)
        delete task.assignment
        task.assignee = null
        task.status = "queued"
      },
    ],
    [
      "a live tagged row",
      (doc, id) => {
        const task = doc.tasks.find((candidate: Doc) => candidate.id === id)
        delete task.assignment
        task.assignee = null
        task.status = "queued"
        task.history = [task.history[0]]
      },
    ],
    [
      "an old result",
      (doc, id) => {
        const task = doc.tasks.find((candidate: Doc) => candidate.id === id)
        delete task.assignment
        task.assignee = null
        task.status = "queued"
        task.history = [task.history[0]]
        for (const row of doc.messages) delete row.dispatch
        task.result = "an earlier result"
      },
    ],
    [
      "a pending review",
      (doc, id) => {
        const task = doc.tasks.find((candidate: Doc) => candidate.id === id)
        delete task.assignment
        task.assignee = null
        task.status = "queued"
        task.history = [task.history[0]]
        for (const row of doc.messages) delete row.dispatch
        task.verification = { status: "pending", verifier: MASTER_ID, notes: null }
      },
    ],
  ]
  for (const [what, edit] of cases) {
    const s = await assigned(t)
    const reopened = await s.w.reseed((doc) => edit(doc, s.id))
    reopened.flush()
    const before = bytes(s.w.dir)
    assert.throws(() => update(reopened, s.id, { priority: "high" }), conflicted, `${what}: a priority change`)
    assert.throws(() => update(reopened, s.id, { note: "a remark" }), conflicted, `${what}: a note`)
    assert.equal(bytes(s.w.dir), before, `${what}: nothing was written`)
  }
  // A task that was never owned keeps its valid edits.
  const w = await world(t)
  w.runtime.createTask("user", spec({ title: "never owned" }))
  const id = taskId(w.dir, "never owned")
  update(w.runtime, id, { priority: "high" })
  update(w.runtime, id, { note: "an annotation" })
  w.runtime.flush()
  assert.equal(taskOf(w.dir, id).priority, "high")
  assert.equal((taskOf(w.dir, id).notes as Doc[]).length, 1)
})

test("C2: a present revision that is not a safe positive whole number does not open and is never shown, an absent one is 1, and the maximum never wraps", async (t) => {
  const bad: unknown[] = [0, -1, 1.5, "2", null, 9007199254740992]
  for (const revision of bad) {
    const s = await assigned(t)
    const prepared = await (async () => {
      await s.w.runtime.close().catch(() => undefined)
      const doc = JSON.parse(readFileSync(statePath(s.w.dir), "utf8")) as Doc
      doc.tasks.find((task: Doc) => task.id === s.id).revision = revision
      writeFileSync(statePath(s.w.dir), JSON.stringify(doc) + "\n")
      return bytes(s.w.dir)
    })()
    await assert.rejects(s.w.reopen(), Error, `revision ${JSON.stringify(revision)} does not open`)
    assert.equal(bytes(s.w.dir), prepared, "its bytes are untouched")
  }
  // An absent revision is the legacy 1, and the first change makes it 2.
  const legacy = await assigned(t)
  const reopened = await legacy.w.reseed(
    (doc) => void delete doc.tasks.find((task: Doc) => task.id === legacy.id).revision,
  )
  update(reopened, legacy.id, { priority: "high" })
  reopened.flush()
  assert.equal(taskOf(legacy.w.dir, legacy.id).revision, 2)
  // At the maximum a change is refused: no counter wraps and nothing moves.
  const top = await assigned(t)
  update(top.w.runtime, top.id, { note: "makes it a schema 4 document" }) // a revision above 1 only exists in schema 4
  top.w.runtime.flush()
  const maxed = await top.w.reseed(
    (doc) => void (doc.tasks.find((task: Doc) => task.id === top.id).revision = Number.MAX_SAFE_INTEGER),
  )
  maxed.flush()
  const before = bytes(top.w.dir)
  assert.throws(
    () => update(maxed, top.id, { priority: "high" }),
    (error) => error instanceof RuntimeError,
  )
  assert.equal(bytes(top.w.dir), before)
})
