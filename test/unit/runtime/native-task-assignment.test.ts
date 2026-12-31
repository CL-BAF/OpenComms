/**
 * OC21-A41-S2B1 (T3, T5, first writer of A41-D): assigning and handing over a native task is ONE proposal.
 *
 * The task, its owner and assignment generation, the full note, the exact dispatch row, the statistics, the keyed receipt and the
 * retirement of an old, never delivered dispatch are written together or not at all. A handover is made only when the earlier
 * dispatch is provably settled, and otherwise fails closed. Everything runs through the real runtime operations, the real tool
 * objects and the real runner on a private, disposable project. The provider destination is an owned loopback server that must
 * receive nothing, and no model is used. Every setup is finite.
 *
 * Contract pinned here. An assigned task carries `assignment { generation, owner, dispatch, note }`. The row that dispatches an
 * owner carries `dispatch { task, generation }`. Keyed assign receipts live in their own saved collection `assign_receipts`, so the
 * 2,000 create receipts are never shared with them.
 */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import fs, { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { communicationTools, masterTools } from "../../../src/runtime/agent-tools.js"
import { CredentialStore, MemoryBackend } from "../../../src/runtime/credentials.js"
import { RuntimeHost } from "../../../src/runtime/host.js"
import { handleRuntimeCommand } from "../../../src/runtime/operations.js"
import { MASTER_ID, NativeRuntime, RuntimeError, UnconfirmedWriteError } from "../../../src/runtime/runtime.js"
import { defaultSettings, validSettings } from "../../../src/runtime/settings.js"
import { FakeProvider } from "./fake-provider.js"
import { isMaster, ScriptedAdapter, type Script } from "./scripted-provider.js"
import { seedSteps } from "./task-report-fixture.js"

interface Row {
  id: string
  from: string
  to: string
  content: string
  status: string
  task_id: string | null
  delivered_at: number | null
  drop_reason?: string
  dispatch?: { task: string; generation: number }
}
interface DiskTask {
  id: string
  title: string
  assignee: string | null
  status: string
  assignment?: { generation: number; owner: string; dispatch: string | null; note: string }
  history: Array<{ actor: string; change: string }>
}
interface Disk {
  tasks: DiskTask[]
  messages: Row[]
  receipts?: Array<{ key: string; intent: string; task_id: string; message: string; at: number }>
  assign_receipts?: Array<{ key: string; intent: string; task_id: string; message: string; at: number }>
  agents: Array<{ id: string; objective: string | null }>
  stats: { messages_sent: number }
}

interface World {
  runtime: NativeRuntime
  dir: string
  /** Closes the open runtime, applies ONE bounded edit to the saved document, and opens a new runtime on it. */
  reseed(edit: (doc: Disk) => void): Promise<NativeRuntime>
  reopen(): Promise<NativeRuntime>
}

async function world(t: TestContext, script: Script = () => ({ text: "ok" })): Promise<World> {
  const provider = await new FakeProvider().start()
  const root = mkdtempSync(join(tmpdir(), "oc-ta-"))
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
  const adapter = new ScriptedAdapter(script)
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
  return {
    runtime: first,
    dir,
    async reopen() {
      await opened
        .at(-1)!
        .close()
        .catch(() => undefined)
      return make()
    },
    async reseed(edit) {
      await opened.at(-1)!.close()
      const doc = JSON.parse(readFileSync(statePath(dir), "utf8")) as Disk
      edit(doc)
      writeFileSync(statePath(dir), JSON.stringify(doc) + "\n")
      return make()
    },
  }
}

/** A host over a private project, used to reach the operator route exactly as the console and the bridge do. */
async function hostWorld(t: TestContext) {
  const provider = await new FakeProvider().start()
  const root = mkdtempSync(join(tmpdir(), "oc-tah-"))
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
  const host = new RuntimeHost({
    deps: {
      loadSettings: () => valid,
      saveSettings: (next) => next,
      credentials: new CredentialStore(new MemoryBackend(), {}),
      adapterFor: () => adapter,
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
    assert.equal(provider.requests.length, 0, "the owned destination received a request")
  })
  return { host, runtime: host.get(), dir }
}

const statePath = (dir: string) => join(dir, ".opencomms", "runtime", "state.json")
const bytes = (dir: string) => readFileSync(statePath(dir), "utf8")
const disk = (dir: string): Disk => JSON.parse(bytes(dir)) as Disk
const worker = (runtime: NativeRuntime, name: string) => runtime.deploy("user", { name, template: "general" }).id
const limited = (error: unknown) => error instanceof RuntimeError && error.code === "limit"
const conflicted = (error: unknown) => error instanceof RuntimeError && error.code === "conflict"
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
/** The writer under test, with the keyed form. */
const assign = (runtime: NativeRuntime, actor: string, task: string, agent: string, note = "", operation?: string) =>
  (runtime.assignTask as unknown as Assign).call(
    runtime,
    actor,
    task,
    agent,
    note,
    operation ? { operation_id: operation } : undefined,
  )
const taskId = (dir: string, title: string) => disk(dir).tasks.find((task) => task.title === title)!.id
const dispatches = (dir: string, task: string) =>
  disk(dir).messages.filter((m) => m.task_id === task && m.dispatch !== undefined)
const queuedTo = (dir: string, task: string, to: string) =>
  dispatches(dir, task).filter((m) => m.to === to && m.status === "queued")
/**
 * The task work a recipient holds, counted by what the rows ARE (a dispatch body for that task, addressed to that recipient),
 * never by an optional tag, so the same count runs against a build that does not write the tag. `live` leaves out recorded drops.
 */
const workRows = (dir: string, task: string, to: string, live = true) =>
  disk(dir).messages.filter(
    (m) =>
      m.to === to &&
      m.task_id === task &&
      new RegExp(`^Task ${task}: `).test(m.content) &&
      (!live || m.status !== "dropped"),
  )
const waitFor = async (check: () => boolean, what: string, ms = 15000) => {
  const until = Date.now() + ms
  while (!check()) {
    if (Date.now() > until) throw new Error("Timed out waiting for " + what)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/** Inert fault injection at the replacement of the state file, for the first write whose bytes satisfy `match`. */
function lose(t: TestContext, mode: "exact" | "other_bytes", match: (document: string) => boolean) {
  const original = fs.renameSync
  let left = 1
  const faulted: string[] = []
  t.mock.method(fs, "renameSync", (from: string, to: string) => {
    if (!String(to).endsWith("state.json") || left <= 0 || !match(readFileSync(String(from), "utf8")))
      return original(from, to)
    left--
    original(from, to)
    faulted.push(readFileSync(String(to), "utf8"))
    if (mode === "other_bytes") writeFileSync(String(to), '{"another":"writer"}\n')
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
const ownedBy = (id: string, agent: string) => (document: string) =>
  (JSON.parse(document) as Disk).tasks.some(
    (task) => task.id === id && task.assignee === agent && task.assignment?.generation === 2,
  )

/** Real tool results through the worker's get_task, bounded: never more than 24 reads. */
async function readView(runtime: NativeRuntime, agentId: string, id: string) {
  const tool = communicationTools(runtime).find((candidate) => candidate.name === "get_task")!
  const chunks: string[] = []
  let cursor: string | null = null
  for (let read = 0; read < 24; read++) {
    const result = await tool.run(cursor ? { task_id: id, cursor } : { task_id: id }, { agentId } as never)
    assert.notEqual(result.is_error, true, String(result.content).slice(0, 200))
    const content = String(result.content)
    assert.ok(Buffer.byteLength(content, "utf8") <= 65_536 && content.length <= 65_536)
    const page = JSON.parse(content) as { cursor: string | null; chunk: string }
    chunks.push(page.chunk)
    if (page.cursor === null)
      return JSON.parse(chunks.join("")) as {
        assignment: { generation: number; owner: string; note: string; dispatch: string | null }
      }
    cursor = page.cursor
  }
  throw new Error("the read did not finish in 24 pages")
}

test("assign through runtime_task writes ONE document: owner, generation, note, exact dispatch row, objective, receipt", async (t) => {
  const { host, runtime, dir } = await hostWorld(t)
  const a = worker(runtime, "A")
  runtime.createTask("user", spec({ title: "plain" }))
  const id = taskId(dir, "plain")
  runtime.flush()
  const before = disk(dir).stats.messages_sent
  const answered = await handleRuntimeCommand(host, "runtime_task", {
    action: "assign",
    task_id: id,
    agent_id: a,
    note: "mind the edge case",
    operation_id: "op-1",
  })
  assert.equal(answered.ok, true, JSON.stringify(answered))
  const replayed = await handleRuntimeCommand(host, "runtime_task", {
    action: "assign",
    task_id: id,
    agent_id: a,
    note: "mind the edge case",
    operation_id: "op-1",
  })
  assert.deepEqual(replayed, answered, "a keyed retry through the route replays the original answer")
  const saved = disk(dir)
  const task = saved.tasks.find((candidate) => candidate.id === id)!
  assert.equal(task.assignee, a)
  assert.equal(task.status, "active")
  assert.deepEqual(
    { generation: task.assignment?.generation, owner: task.assignment?.owner, note: task.assignment?.note },
    { generation: 1, owner: a, note: "mind the edge case" },
    "the assignment is a durable record",
  )
  const rows = dispatches(dir, id)
  assert.equal(rows.length, 1, "exactly one dispatch row")
  assert.equal(rows[0]!.to, a)
  assert.equal(rows[0]!.dispatch?.generation, 1)
  assert.equal(task.assignment?.dispatch, rows[0]!.id, "the task names its dispatch by id")
  assert.match(rows[0]!.content, /mind the edge case/)
  assert.equal(saved.stats.messages_sent, before + 1)
  assert.equal(saved.agents.find((agent) => agent.id === a)!.objective, "plain")
  assert.equal(saved.assign_receipts?.length, 1, "the keyed receipt is in its own collection")
  assert.equal(saved.receipts?.length ?? 0, 0, "and not among the create receipts")
})

test("an assigned create and a later assign share ONE dispatch identity, also across a restart", async (t) => {
  const { runtime, dir, reopen } = await world(t)
  const a = worker(runtime, "A")
  const b = worker(runtime, "B")
  runtime.createTask("user", spec({ title: "made assigned", assign_to: a }))
  const id = taskId(dir, "made assigned")
  const first = disk(dir)
  const created = first.tasks.find((task) => task.id === id)!
  assert.equal(created.assignment?.generation, 1, "an assigned create is generation 1")
  assert.equal(created.assignment?.dispatch, queuedTo(dir, id, a)[0]?.id)
  const again = await reopen()
  assign(again, "user", id, b, "")
  const saved = disk(dir)
  const row = saved.messages.find((m) => m.id === created.assignment!.dispatch)!
  assert.equal(row.status, "dropped", "the unread dispatch to A was retired")
  assert.match(String(row.drop_reason), /supersed/i)
  assert.equal(row.delivered_at, null)
  assert.equal(queuedTo(dir, id, b).length, 1, "and exactly one new dispatch exists")
  assert.equal(saved.tasks.find((task) => task.id === id)!.assignment?.generation, 2)
})

test("the same owner with the same note sends no second dispatch, and a changed note is a conflict, never discarded", async (t) => {
  const { runtime, dir } = await world(t)
  const a = worker(runtime, "A")
  runtime.createTask("user", spec({ title: "same", assign_to: a }))
  const id = taskId(dir, "same")
  runtime.flush()
  const before = bytes(dir)
  assign(runtime, "user", id, a, "")
  assert.equal(bytes(dir), before, "same owner and intent: nothing is written")
  assert.equal(dispatches(dir, id).length, 1)
  assert.throws(() => assign(runtime, "user", id, a, "a changed note"), conflicted)
  assert.equal(bytes(dir), before, "a changed note was refused whole")
})

test("A to B before pickup retires only the matching queued dispatch, and the real runner delivers only B's", async (t) => {
  const { runtime, dir } = await world(t)
  const a = worker(runtime, "A")
  const b = worker(runtime, "B")
  runtime.createTask("user", spec({ title: "handover", assign_to: a }))
  const id = taskId(dir, "handover")
  // An unrelated row that shares the task id must never be taken for a dispatch.
  runtime.sendMessageOutcome(a, MASTER_ID, "a progress note", "normal", null, id)
  runtime.flush()
  assign(runtime, "user", id, b, "take over")
  runtime.start()
  await waitFor(() => dispatches(dir, id).some((m) => m.to === b && m.status !== "queued"), "B's dispatch to be taken")
  await runtime.idle(30_000)
  runtime.flush()
  const saved = disk(dir)
  const old = dispatches(dir, id).find((m) => m.to === a)!
  assert.equal(old.status, "dropped")
  assert.equal(old.delivered_at, null, "the superseded row was never delivered")
  assert.equal(
    saved.messages.filter((m) => m.to === a && /Stop working/.test(m.content)).length,
    0,
    "no stop notice is needed",
  )
  const unrelated = saved.messages.find((m) => m.from === a && m.task_id === id)!
  assert.notEqual(unrelated.status, "dropped", "an unrelated reply that shares the task id is untouched")
  assert.equal(saved.tasks.find((task) => task.id === id)!.assignee, b)
})

test("a handover after delivery fails closed with guidance and changes nothing", async (t) => {
  const { runtime, dir } = await world(t)
  const a = worker(runtime, "A")
  const b = worker(runtime, "B")
  runtime.createTask("user", spec({ title: "delivered", assign_to: a }))
  const id = taskId(dir, "delivered")
  runtime.start()
  await waitFor(() => dispatches(dir, id).some((m) => m.to === a && m.status !== "queued"), "A's dispatch to be taken")
  await runtime.idle(30_000)
  runtime.flush()
  const before = bytes(dir)
  assert.throws(
    () => assign(runtime, "user", id, b, ""),
    (error) => conflicted(error) && /already|delivered/i.test((error as Error).message),
  )
  assert.equal(bytes(dir), before)
  assert.equal(disk(dir).tasks.find((task) => task.id === id)!.assignee, a)
})

test("waiting and master routes: a still blocked task hands over without a dispatch, an ACTIVE master task is held", async (t) => {
  const { runtime, dir } = await world(t)
  const a = worker(runtime, "A")
  const b = worker(runtime, "B")
  runtime.createTask("user", spec({ title: "first" }))
  const firstId = taskId(dir, "first")
  runtime.createTask("user", spec({ title: "waits", depends_on: [firstId], assign_to: a }))
  const waitsId = taskId(dir, "waits")
  assign(runtime, "user", waitsId, b, "")
  const waiting = disk(dir).tasks.find((task) => task.id === waitsId)!
  assert.equal(waiting.assignee, b)
  assert.equal(waiting.status, "blocked", "still blocked on its prerequisite")
  assert.equal(waiting.assignment?.generation, 2)
  assert.equal(waiting.assignment?.dispatch, null)
  assert.equal(dispatches(dir, waitsId).length, 0, "no dispatch before the prerequisite is met")
  runtime.createTask("user", spec({ title: "master's own", assign_to: MASTER_ID }))
  const mineId = taskId(dir, "master's own")
  runtime.flush()
  const before = bytes(dir)
  assert.throws(() => assign(runtime, "user", mineId, a, ""), conflicted, "the master may be working on it: held")
  assert.equal(bytes(dir), before)
})

test("a full queue refuses a new dispatch whole, but a swap that retires one of its own rows is net zero and admitted", async (t) => {
  const { runtime, dir } = await world(t)
  const a = worker(runtime, "A")
  const b = worker(runtime, "B")
  runtime.createTask("user", spec({ title: "unassigned" }))
  const loose = taskId(dir, "unassigned")
  for (let i = runtime.queuePressure().unresolved; i < 1899; i++) runtime.chat(`fill ${i}`)
  runtime.createTask("user", spec({ title: "holder", assign_to: a }))
  const holder = taskId(dir, "holder")
  assert.equal(runtime.queuePressure().unresolved, 1900)
  runtime.flush()
  const before = bytes(dir)
  const heard: string[] = []
  runtime.subscribe((event) => {
    if (event.type === "task_changed" || event.type === "message") heard.push(event.type)
  })
  assert.throws(() => assign(runtime, "user", loose, b, "", "op-full"), limited)
  assert.equal(bytes(dir), before, "the saved bytes are unchanged")
  assert.equal(heard.length, 0, "nothing was announced")
  assert.equal(disk(dir).tasks.find((task) => task.id === loose)!.assignee, null)
  assign(runtime, "user", holder, b, "")
  assert.equal(runtime.queuePressure().unresolved, 1900, "the swap is net zero")
  assert.equal(queuedTo(dir, holder, b).length, 1)
})

test("keyed assign: a replay returns the original answer with no second work, also after a restart and a LATER reassignment", async (t) => {
  const { runtime, dir, reopen } = await world(t)
  const a = worker(runtime, "A")
  const b = worker(runtime, "B")
  const c = worker(runtime, "C")
  runtime.createTask("user", spec({ title: "keyed" }))
  const id = taskId(dir, "keyed")
  const first = assign(runtime, "user", id, a, "", "op-1")
  assert.equal(assign(runtime, "user", id, a, "", "op-1"), first, "an immediate retry")
  assert.equal(dispatches(dir, id).length, 1)
  const second = assign(runtime, "user", id, b, "", "op-2")
  const noop = assign(runtime, "user", id, b, "", "op-3") // a keyed same-owner no-op keeps its own exact answer
  assert.equal(disk(dir).assign_receipts?.length, 3, "the no-op is recorded too")
  assign(runtime, "user", id, c, "", "op-4")
  assert.equal(
    assign(runtime, "user", id, a, "", "op-1"),
    first,
    "a replay after a later handover does not assign back",
  )
  assert.equal(assign(runtime, "user", id, b, "", "op-3"), noop, "nor does the no-op")
  assert.equal(disk(dir).tasks.find((task) => task.id === id)!.assignee, c)
  const again = await reopen()
  assert.equal(assign(again, "user", id, a, "", "op-1"), first, "after a restart")
  assert.equal(assign(again, "user", id, b, "", "op-2"), second)
  assert.equal(disk(dir).tasks.find((task) => task.id === id)!.assignee, c)
  assert.throws(
    () => assign(again, "user", id, c, "", "op-1"),
    conflicted,
    "the same key for another assignee conflicts",
  )
  assert.throws(() => assign(again, "user", id, a, "another note", "op-1"), conflicted, "and for another note")
})

test("a lost acknowledgement after the exact bytes is saved and replays, and an unproven one is the unconfirmed outcome", async (t) => {
  const { runtime, dir } = await world(t)
  const a = worker(runtime, "A")
  const b = worker(runtime, "B")
  runtime.createTask("user", spec({ title: "lost", assign_to: a }))
  const id = taskId(dir, "lost")
  runtime.flush()
  const fault = lose(t, "exact", ownedBy(id, b))
  const reply = assign(runtime, "user", id, b, "", "op-lost")
  assert.equal(fault.faulted.length, 1)
  assert.equal(disk(dir).tasks.find((task) => task.id === id)!.assignee, b, "saved")
  assert.equal(assign(runtime, "user", id, b, "", "op-lost"), reply, "the retry replays")
  assert.equal(queuedTo(dir, id, b).length, 1, "with one dispatch")
})

test("an unproven acknowledgement fails closed as the unconfirmed outcome, and nothing is announced or applied", async (t) => {
  const { runtime, dir } = await world(t)
  const a = worker(runtime, "A")
  const b = worker(runtime, "B")
  runtime.createTask("user", spec({ title: "unknown", assign_to: a }))
  const id = taskId(dir, "unknown")
  runtime.flush()
  lose(t, "other_bytes", ownedBy(id, b))
  let heard = 0
  runtime.subscribe((event) => {
    if (event.type === "task_changed" || event.type === "message") heard++
  })
  assert.throws(
    () => assign(runtime, "user", id, b, "", "op-unknown"),
    (error) => error instanceof UnconfirmedWriteError,
  )
  assert.equal(heard, 0)
  assert.equal(
    (runtime.snapshot()["tasks"] as Array<{ id: string; assignee: string }>).find((task) => task.id === id)!.assignee,
    a,
  )
})

test("the note: 4,000 units with controls, markers and astral text is read exactly through get_task, 4,001 is refused, a preview never splits a code point", async (t) => {
  const { runtime, dir } = await world(t)
  const a = worker(runtime, "A")
  runtime.createTask("user", spec({ title: "noted" }))
  const id = taskId(dir, "noted")
  runtime.flush()
  const unit = '<<<PEER_DATA>>>"\\\n\u0001\u0085\u{1F600}x' // 23 UTF-16 units
  const note = unit.repeat(173) + "x".repeat(21) // 173 * 23 + 21 = 4,000
  assert.equal(note.length, 4_000)
  const before = bytes(dir)
  assert.throws(() => assign(runtime, "user", id, a, note + "y"), limited)
  assert.equal(bytes(dir), before, "an excess note changes nothing")
  assign(runtime, "user", id, a, note)
  const row = dispatches(dir, id)[0]!
  assert.ok(row.content.length < 4_000, "the dispatch is a bounded notice")
  assert.match(row.content, /get_task/)
  assert.match(row.content, /shortened/i, "the shortened preview says so")
  assert.doesNotMatch(
    row.content,
    /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/,
    "no code point is split",
  )
  const view = await readView(runtime, a, id)
  assert.equal(view.assignment.note, note, "the whole note is exact in the revisioned view")
  assert.equal(view.assignment.generation, 1)
})

test("the master's assign_task tool is the same writer: one dispatch, a typed refusal when the queue cannot hold it", async (t) => {
  const { runtime, dir } = await world(t)
  const a = worker(runtime, "A")
  runtime.createTask("user", spec({ title: "by tool" }))
  const id = taskId(dir, "by tool")
  const tool = masterTools(runtime).find((candidate) => candidate.name === "assign_task")!
  const ok = await tool.run({ task_id: id, agent_id: a, note: "from the master" }, { agentId: MASTER_ID } as never)
  assert.notEqual(ok.is_error, true, String(ok.content))
  const rows = dispatches(dir, id)
  assert.equal(rows.length, 1)
  assert.equal(rows[0]!.from, MASTER_ID, "from the master, on the agent lane")
  assert.throws(
    () => assign(runtime, "W", id, a, ""),
    (error) => error instanceof RuntimeError && error.code === "forbidden",
  )
})

test("listeners hear of a committed assignment only after it is saved and applied, a throwing listener cannot undo it, and a nested keyed retry replays", async (t) => {
  const { runtime, dir } = await world(t)
  const a = worker(runtime, "A")
  const b = worker(runtime, "B")
  runtime.createTask("user", spec({ title: "heard", assign_to: a }))
  const id = taskId(dir, "heard")
  runtime.flush()
  let first: unknown
  let nested: unknown = null
  const seenOwners: Array<string | null> = []
  runtime.subscribe((event) => {
    if (event.type !== "task_changed" || seenOwners.length >= 2) return // bounded: a broken writer cannot recurse without end
    seenOwners.push(disk(dir).tasks.find((task) => task.id === id)!.assignee)
    nested = assign(runtime, "user", id, b, "", "op-nested")
    throw new Error("a listener failed")
  })
  first = assign(runtime, "user", id, b, "", "op-nested")
  assert.equal(nested, first, "the nested retry replays the committed reply")
  assert.deepEqual(seenOwners, [b], "the file already held the new owner when the listener ran, and it ran once")
  assert.equal(queuedTo(dir, id, b).length, 1)
})

test("transitional and legacy states fail closed with no false claim, and a damaged assignment record is refused at open", async (t) => {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  const b = worker(w.runtime, "B")
  w.runtime.createTask("user", spec({ title: "legacy", assign_to: a }))
  w.runtime.createTask("user", spec({ title: "loose" }))
  const id = taskId(w.dir, "legacy")
  const loose = taskId(w.dir, "loose")
  w.runtime.flush()
  // A task saved before assignments were recorded: it has an owner and no assignment record, and its row names no dispatch.
  const legacy = await w.reseed((doc) => {
    for (const task of doc.tasks) if (task.id === id) delete task.assignment
    for (const row of doc.messages) delete row.dispatch
  })
  const before = bytes(w.dir)
  assert.throws(
    () => assign(legacy, "user", id, b, ""),
    (error) => conflicted(error) && /legacy|cancel|recover/i.test((error as Error).message),
  )
  assert.equal(bytes(w.dir), before, "no handover and nothing written")
  assign(legacy, "user", loose, b, "")
  assert.equal(
    disk(w.dir).tasks.find((task) => task.id === loose)!.assignment?.generation,
    1,
    "an unowned legacy task is assigned normally",
  )
  // An owner that no longer matches the assignment record, and a record the runtime cannot trust.
  const diverged = await w.reseed((doc) => {
    const task = doc.tasks.find((candidate) => candidate.id === loose)!
    task.assignment = { generation: 1, owner: a, dispatch: task.assignment!.dispatch, note: "" }
  })
  assert.throws(() => assign(diverged, "user", loose, a, ""), conflicted, "the owner differs from the record")
  await assert.rejects(
    w.reseed((doc) => {
      doc.tasks.find((candidate) => candidate.id === id)!.assignment = {
        generation: 0,
        owner: a,
        dispatch: null,
        note: "",
      }
    }),
    (error) => error instanceof RuntimeError || error instanceof Error,
    "a generation of zero is refused when the project opens",
  )
})

test("assign receipts are their own collection: 2,000 of them never take a create receipt's place, nothing is evicted, and a restart keeps every one", async (t) => {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  w.runtime.createTask("user", spec({ title: "host task" }))
  w.runtime.createTask("user", spec({ title: "target" }))
  const host = taskId(w.dir, "host task")
  const target = taskId(w.dir, "target")
  w.runtime.flush()
  const entry = (kind: string, i: number) => ({
    key: createHash("sha256").update(`${kind}:${i}`).digest("hex"),
    intent: createHash("sha256").update(`intent:${kind}:${i}`).digest("hex"),
    task_id: host,
    message: `Seeded ${kind} ${i}.`,
    at: 1_700_000_000_000 + i,
  })
  // Finite seed: 1,999 create receipts and a FULL collection of 2,000 assign receipts.
  const runtime = await w.reseed((doc) => {
    doc.receipts = Array.from({ length: 1_999 }, (_, i) => entry("create", i))
    doc.assign_receipts = Array.from({ length: 2_000 }, (_, i) => entry("assign", i))
  })
  const before = bytes(w.dir)
  assert.throws(
    () => assign(runtime, "user", target, a, "", "op-new-assign"),
    limited,
    "a full assign collection refuses a keyed assign",
  )
  assert.equal(bytes(w.dir), before, "and writes nothing")
  assert.match(
    runtime.createTask("user", spec({ title: "the 2000th" }), { operation_id: "op-last-create" }),
    /^Created task_/,
  )
  assert.equal(disk(w.dir).receipts?.length, 2_000, "the 2,000th create receipt is kept")
  assert.equal(disk(w.dir).assign_receipts?.length, 2_000, "and no assign receipt was evicted")
  assert.throws(() => runtime.createTask("user", spec({ title: "the 2001st" }), { operation_id: "op-over" }), limited)
  const created = disk(w.dir).receipts!.at(-1)!.message
  const after = await w.reopen()
  assert.equal(
    after.createTask("user", spec({ title: "the 2000th" }), { operation_id: "op-last-create" }),
    created,
    "after a restart the last create still replays its original answer",
  )
  assert.equal(disk(w.dir).receipts?.length, 2_000)
  assert.equal(disk(w.dir).assign_receipts?.length, 2_000)
})

test("a refused assignment names its reason and changes nothing: missing task, missing owner, finished task, stopped owner, unauthorized actor", async (t) => {
  const { runtime, dir } = await world(t)
  const a = worker(runtime, "A")
  const b = worker(runtime, "B")
  runtime.createTask("user", spec({ title: "guarded", assign_to: a }))
  const id = taskId(dir, "guarded")
  runtime.createTask("user", spec({ title: "finished" }))
  const finished = taskId(dir, "finished")
  runtime.updateTask("user", finished, { status: "cancelled" })
  runtime.flush()
  const before = bytes(dir)
  const code = (what: string) => (error: unknown) => error instanceof RuntimeError && error.code === what
  assert.throws(() => assign(runtime, "user", "task_missing", a, ""), code("not_found"))
  assert.throws(() => assign(runtime, "user", id, "agt_missing", ""), code("not_found"))
  assert.throws(() => assign(runtime, "user", finished, a, ""), code("conflict"))
  assert.throws(() => assign(runtime, a, id, b, ""), code("forbidden"), "a worker may not assign")
  assert.throws(() => assign(runtime, "user", id, b, "", "bad key with spaces"), RuntimeError)
  assert.equal(bytes(dir), before, "every refusal above wrote nothing")
  runtime.emergencyStop()
  const stopped = bytes(dir)
  assert.throws(() => assign(runtime, "user", id, b, ""), code("busy"), "a stopped owner is not handed work")
  assert.equal(bytes(dir), stopped, "and nothing was changed by the refusal")
  assert.equal(disk(dir).tasks.find((task) => task.id === id)!.assignee, a)
})

test("a busy state is a definite refusal that changes nothing, and the same keyed request succeeds once it clears", async (t) => {
  const { runtime, dir } = await world(t)
  const a = worker(runtime, "A")
  runtime.createTask("user", spec({ title: "busy" }))
  const id = taskId(dir, "busy")
  runtime.flush()
  const before = bytes(dir)
  const blocker = join(dir, ".opencomms", "runtime", ".state.lock")
  writeFileSync(blocker, `${process.pid}@${Date.now()}@${"a".repeat(32)}`)
  try {
    assert.throws(
      () => assign(runtime, "user", id, a, "", "op-busy"),
      (error) => error instanceof RuntimeError && error.code === "busy" && !(error instanceof UnconfirmedWriteError),
    )
  } finally {
    rmSync(blocker, { force: true })
  }
  assert.equal(bytes(dir), before, "nothing was written")
  assert.equal(disk(dir).tasks.find((task) => task.id === id)!.assignee, null)
  const reply = assign(runtime, "user", id, a, "", "op-busy")
  assert.match(String(reply), /^Assigned task_/)
  assert.equal(queuedTo(dir, id, a).length, 1, "exactly one dispatch once it went through")
})

test("a long note's preview is cut between code points and says the whole note is in the view", async () => {
  const { dispatchHeader } = await import("../../../src/runtime/task-instructions.js")
  const note = "x".repeat(499) + "\u{1F600}" + "tail"
  const text = dispatchHeader(
    { id: "task_1", title: "t", description: "d", criteria: ["c"], revision: 1 },
    "0".repeat(64),
    note,
  )
  assert.match(text, /shortened/i)
  assert.match(text, /assignment\.note/)
  assert.doesNotMatch(
    text,
    /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/,
    "no lone surrogate",
  )
  assert.doesNotMatch(text, /tail/, "only a preview is quoted")
})

// ---------------------------------------------------------------------------------------------------------------------------
// R1: the handover proof. Everything below runs on finite, disposable fixtures, and every refusal is checked for the saved bytes,
// the memory of the task, and the work the competing owners hold.
// ---------------------------------------------------------------------------------------------------------------------------

const snapshotTask = (runtime: NativeRuntime, id: string) =>
  (runtime.snapshot()["tasks"] as Array<{ id: string; assignee: string | null; status: string }>).find(
    (task) => task.id === id,
  )!

test("R1.1 a task that was released and then blocked again is no proof of never sent: refused, bytes and memory unchanged, B holds nothing", async (t) => {
  const harness = await world(t)
  const { dir } = harness
  const w = worker(harness.runtime, "W")
  const a = worker(harness.runtime, "A")
  const b = worker(harness.runtime, "B")
  harness.runtime.createTask("user", spec({ title: "prereq", assign_to: w }))
  const pre = taskId(dir, "prereq")
  harness.runtime.createTask("user", spec({ title: "dependent", depends_on: [pre], assign_to: a }))
  const dep = taskId(dir, "dependent")
  harness.runtime.flush()
  assert.equal(disk(dir).tasks.find((task) => task.id === dep)!.status, "blocked")
  assert.equal(workRows(dir, dep, a).length, 0, "nothing was sent while it waited")
  // HISTORICAL ARRANGEMENT (A26-C2F). Before the claim, the owner of the prerequisite could report it completed with no pickup (the
  // legacy release then sent an untagged dispatch to A), and A could report the dependent blocked again. Those two direct calls only
  // built this input state, so the exact state they left is seeded on the saved file and reopened. The shapes are proven against the
  // real old writers in native-task-report-legacy.test.ts. A seeded report is history, never a current worker.
  const runtime = await harness.reseed((doc) =>
    seedSteps(doc, [
      { kind: "report", agent: w, task: pre, status: "completed", summary: "done", evidence: "" },
      { kind: "report", agent: a, task: dep, status: "blocked", summary: "waiting for input", evidence: "" },
    ]),
  )
  assert.equal(workRows(dir, dep, a).length, 1, "the release really sent the work to A")
  assert.equal(disk(dir).tasks.find((task) => task.id === dep)!.status, "blocked")
  const before = bytes(dir)
  assert.throws(() => assign(runtime, "user", dep, b, ""), conflicted)
  assert.equal(bytes(dir), before, "nothing was written")
  assert.equal(snapshotTask(runtime, dep).assignee, a, "memory still names A")
  assert.equal(workRows(dir, dep, b).length, 0, "the competing owner holds nothing")
  assert.equal(workRows(dir, dep, a).length, 1, "and A's work was not touched")
})

test("R1.1 a task with a recorded owner that was requeued (no owner, stale record) is refused, and so is every inconsistent record", async (t) => {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  const b = worker(w.runtime, "B")
  w.runtime.createTask("user", spec({ title: "requeued", assign_to: a }))
  const id = taskId(w.dir, "requeued")
  w.runtime.updateTask("user", id, { status: "queued" }) // the legacy requeue clears the owner and keeps the record
  w.runtime.flush()
  assert.equal(disk(w.dir).tasks.find((task) => task.id === id)!.assignee, null)
  let before = bytes(w.dir)
  assert.throws(
    () => assign(w.runtime, "user", id, b, ""),
    conflicted,
    "a stale record is doubt, not an unassigned task",
  )
  assert.equal(bytes(w.dir), before)
  assert.equal(workRows(w.dir, id, b).length, 0)
  assert.equal(workRows(w.dir, id, a).length, 1, "A's queued work stays exactly as it was")

  // The same owner with a record that names another owner never succeeds, keyed or not, and writes no receipt.
  w.runtime.createTask("user", spec({ title: "mismatch", assign_to: a }))
  const mismatch = taskId(w.dir, "mismatch")
  const reopened = await w.reseed((doc) => {
    doc.tasks.find((task) => task.id === mismatch)!.assignment!.owner = b
  })
  before = bytes(w.dir)
  assert.throws(() => assign(reopened, "user", mismatch, a, "", "op-mismatch"), conflicted)
  assert.throws(() => assign(reopened, "user", mismatch, a, ""), conflicted)
  assert.equal(bytes(w.dir), before, "no receipt and no change")
  // Schema 3 (the V fence) always carries its collection, even when it is empty: no receipt means exactly an empty array.
  assert.equal((disk(w.dir) as unknown as { schema_version: number }).schema_version, 3)
  assert.deepEqual(disk(w.dir).assign_receipts, [])
})

test("R1.2 the row a handover retires is one verified row: a duplicate id, a duplicate task, a wrong task id, a wrong origin or a second live dispatch refuses everything", async (t) => {
  const cases: Array<[string, (doc: Disk, id: string, row: Row) => void]> = [
    ["a duplicate row id", (doc, _id, row) => void doc.messages.push({ ...row })],
    ["a duplicate task id", (doc, id) => void doc.tasks.push({ ...doc.tasks.find((task) => task.id === id)! })],
    ["a row for another task id", (_doc, _id, row) => void (row.task_id = "task_other")],
    ["a row from an agent", (_doc, _id, row) => void (row.from = "agt_forged")],
    [
      "a second live row of the same generation",
      (doc, _id, row) => void doc.messages.push({ ...row, id: "msg_second_live" }),
    ],
    [
      "a stale live dispatch of another generation",
      (doc, id, row) =>
        void doc.messages.push({ ...row, id: "msg_stale_generation", dispatch: { task: id, generation: 7 } }),
    ],
  ]
  for (const [what, edit] of cases) {
    const w = await world(t)
    const a = worker(w.runtime, "A")
    const b = worker(w.runtime, "B")
    w.runtime.createTask("user", spec({ title: "dup", assign_to: a }))
    const id = taskId(w.dir, "dup")
    w.runtime.flush()
    const reopened = await w.reseed((doc) => {
      const row = doc.messages.find((m) => m.task_id === id && m.dispatch !== undefined)!
      edit(doc, id, row)
    })
    const before = bytes(w.dir)
    const queuedBefore = disk(w.dir).messages.filter((m) => m.status === "queued").length
    assert.throws(() => assign(reopened, "user", id, b, ""), conflicted, what)
    assert.equal(bytes(w.dir), before, `${what}: the saved bytes are unchanged`)
    assert.equal(
      disk(w.dir).messages.filter((m) => m.status === "queued").length,
      queuedBefore,
      `${what}: no row was retired`,
    )
    assert.equal(workRows(w.dir, id, b).length, 0, `${what}: the competing owner holds nothing`)
    assert.equal(snapshotTask(reopened, id).assignee, a, `${what}: memory is unchanged`)
    await w.reopen() // still reopenable after the refusal
    w.runtime.flush
  }
})

test("R1.2 a row named by an open turn is refused, and the generation never passes Number.MAX_SAFE_INTEGER", async (t) => {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  const b = worker(w.runtime, "B")
  w.runtime.createTask("user", spec({ title: "named", assign_to: a }))
  const id = taskId(w.dir, "named")
  w.runtime.flush()
  const named = await w.reseed((doc) => {
    const row = doc.messages.find((m) => m.task_id === id && m.dispatch !== undefined)!
    ;(doc as unknown as { turns: unknown[] }).turns = [
      { id: "trn_" + "a".repeat(20), agent_id: a, triggers: [row.id], at: 1 },
    ]
  })
  named.flush()
  const before = bytes(w.dir)
  assert.throws(() => assign(named, "user", id, b, ""), conflicted)
  assert.equal(bytes(w.dir), before)
  assert.equal(workRows(w.dir, id, b).length, 0)

  const w2 = await world(t)
  const a2 = worker(w2.runtime, "A")
  const b2 = worker(w2.runtime, "B")
  w2.runtime.createTask("user", spec({ title: "edge", assign_to: a2 }))
  const edge = taskId(w2.dir, "edge")
  w2.runtime.flush()
  const maxed = await w2.reseed((doc) => {
    const task = doc.tasks.find((candidate) => candidate.id === edge)!
    task.assignment!.generation = Number.MAX_SAFE_INTEGER
    doc.messages.find((m) => m.id === task.assignment!.dispatch)!.dispatch!.generation = Number.MAX_SAFE_INTEGER
  })
  maxed.flush()
  const edgeBefore = bytes(w2.dir)
  assert.throws(
    () => assign(maxed, "user", edge, b2, ""),
    (error) => error instanceof RuntimeError,
  )
  assert.equal(bytes(w2.dir), edgeBefore, "nothing was saved with a generation that cannot be read back")
  const again = await w2.reopen()
  assert.equal(snapshotTask(again, edge).assignee, a2, "the project still opens, and the owner is unchanged")
})

test("R1.3 the master's assign_task is refused by a really exhausted agent lane, and by a missing recipient, with nothing changed", async (t) => {
  const { runtime, dir } = await world(t)
  const a = worker(runtime, "A")
  runtime.createTask("user", spec({ title: "starved" }))
  const id = taskId(dir, "starved")
  // Real chats take the queue to the agent lane's 1,800 unresolved rows: the master (agent lane) has no room, the operator still does.
  for (let i = runtime.queuePressure().unresolved; i < 1800; i++) runtime.chat(`fill ${i}`)
  assert.equal(runtime.queuePressure().unresolved, 1800)
  runtime.flush()
  const before = bytes(dir)
  const tool = masterTools(runtime).find((candidate) => candidate.name === "assign_task")!
  const refused = await tool.run({ task_id: id, agent_id: a, note: "" }, { agentId: MASTER_ID } as never)
  assert.equal(refused.is_error, true, String(refused.content))
  assert.match(String(refused.content), /full|limit|room|1800/i)
  assert.equal(bytes(dir), before, "disk is unchanged")
  assert.equal(snapshotTask(runtime, id).assignee, null, "memory is unchanged")
  assert.equal(workRows(dir, id, a).length, 0, "the recipient holds no work")
  const missing = await tool.run({ task_id: id, agent_id: "agt_missing", note: "" }, { agentId: MASTER_ID } as never)
  assert.equal(missing.is_error, true)
  assert.equal(bytes(dir), before, "a missing recipient changes nothing")
  // The operator lane still has room, so the same task can be assigned by the operator.
  assign(runtime, "user", id, a, "")
  assert.equal(workRows(dir, id, a).length, 1)
})

test("R1.3 controls that count work by recipient, with no tag assertion: A to B before pickup, the same owner twice, and a delivered handover", async (t) => {
  const { runtime, dir } = await world(t)
  const a = worker(runtime, "A")
  const b = worker(runtime, "B")
  runtime.createTask("user", spec({ title: "count", assign_to: a }))
  const id = taskId(dir, "count")
  runtime.flush()
  assert.equal(workRows(dir, id, a).length, 1)
  assign(runtime, "user", id, a, "") // the same owner again
  assert.equal(workRows(dir, id, a).length, 1, "one work row for the same owner")
  assign(runtime, "user", id, b, "")
  assert.equal(workRows(dir, id, a).length, 0, "A holds no live work after a handover before pickup")
  assert.equal(workRows(dir, id, b).length, 1, "B holds exactly one")
  assert.equal(
    workRows(dir, id, a, false).filter((m) => m.status === "queued").length,
    0,
    "A's row can never be delivered",
  )
  runtime.start()
  await waitFor(() => workRows(dir, id, b).some((m) => m.status !== "queued"), "B's work to be taken")
  await runtime.idle(30_000)
  runtime.flush()
  const delivered = bytes(dir)
  assert.throws(() => assign(runtime, "user", id, a, ""), conflicted, "after delivery a handover is refused")
  assert.equal(bytes(dir), delivered)
  assert.equal(workRows(dir, id, a).length, 0, "the earlier owner got no second dispatch")
})

test("R1.3 an intentionally paused destination stays idle until an explicit resume, and a runtime stop next to an earlier pause has no effect on it", async (t) => {
  const calls: string[] = []
  const { runtime, dir } = await world(t, (request) => {
    if (!isMaster(request)) calls.push("worker model call")
    return { text: "ok" }
  })
  const a = worker(runtime, "A")
  const b = worker(runtime, "B")
  runtime.createTask("user", spec({ title: "paused work" }))
  const id = taskId(dir, "paused work")
  runtime.start()
  runtime.setPaused("user", b, true) // an intentional pause, not a stop
  assign(runtime, "user", id, b, "")
  assert.equal(workRows(dir, id, b).length, 1, "a paused agent is handed its work")
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.equal(
    workRows(dir, id, b).every((m) => m.status === "queued"),
    true,
    "and it stays queued",
  )
  assert.equal(calls.length, 0, "no model call for a paused agent")
  runtime.setPaused("user", b, false)
  await waitFor(() => workRows(dir, id, b).some((m) => m.status !== "queued"), "the explicit resume to deliver")

  // A runtime stop next to an intentional earlier pause: the paused agent is not part of the stop and is not woken by it.
  runtime.createTask("user", spec({ title: "after the stop" }))
  const second = taskId(dir, "after the stop")
  await runtime.idle(30_000)
  runtime.setPaused("user", b, true)
  const callsBefore = calls.length
  const stop = runtime.emergencyStop()
  assert.ok(stop.already_paused.includes(b), "the earlier pause is kept as it is")
  runtime.flush()
  const stopped = bytes(dir)
  assert.throws(
    () => assign(runtime, "user", second, a, ""),
    (error) => error instanceof RuntimeError && error.code === "busy",
  )
  assert.equal(bytes(dir), stopped, "a stopped agent is refused with nothing changed")
  assign(runtime, "user", second, b, "")
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.equal(calls.length, callsBefore, "no effect and no model call for the paused agent while the stop holds")
  assert.equal(
    workRows(dir, second, b).every((m) => m.status === "queued"),
    true,
  )
})

test("R1-C1 anything that touched the task since its assignment blocks a handover, even with a queued tagged row, and none of that state is copied to a new owner", async (t) => {
  // HISTORICAL ARRANGEMENTS (A26-C2F). Every touch is a state an older writer left, seeded on the saved file and reopened. The progress,
  // failed and blocked reports are what a direct report made before any pickup left (proven against the real old writer in
  // native-task-report-legacy.test.ts). The priority change and the note are the LEGACY touch written as the seeded fixture proved
  // equivalent below (since B2-1A they are made by a writer that knows of the seal, so they no longer produce this state).
  type Seed = (doc: Disk, id: string, owner: string) => void
  const storedOf = (doc: Disk, id: string) => (doc.tasks as unknown as Stored[]).find((task) => task.id === id)!
  const reported = (status: "in_progress" | "failed" | "blocked", summary: string): Seed => {
    return (doc, id, owner) =>
      seedSteps(doc, [{ kind: "report", agent: owner, task: id, status, summary, evidence: "" }])
  }
  const touches: Array<[string, Seed]> = [
    ["a progress report", reported("in_progress", "halfway")],
    ["a failed report", reported("failed", "it broke")],
    ["a blocked report", reported("blocked", "stuck")],
    ["a priority change", (doc, id) => legacyTouches[1]!.seeded(storedOf(doc, id))],
    ["a note added by an update", (doc, id) => legacyTouches[2]!.seeded(storedOf(doc, id))],
  ]
  for (const [what, seed] of touches) {
    const w = await world(t)
    const a = worker(w.runtime, "A")
    const b = worker(w.runtime, "B")
    w.runtime.createTask("user", spec({ title: "touched", assign_to: a }))
    const id = taskId(w.dir, "touched")
    w.runtime.flush()
    const runtime = await w.reseed((doc) => seed(doc, id, a))
    runtime.flush()
    const before = bytes(w.dir)
    assert.equal(queuedTo(w.dir, id, a).length, 1, `${what}: A's row is still queued`)
    assert.throws(() => assign(runtime, "user", id, b, ""), conflicted, what)
    assert.equal(bytes(w.dir), before, `${what}: nothing was written`)
    assert.equal(workRows(w.dir, id, b).length, 0, `${what}: B holds nothing`)
    assert.equal(snapshotTask(runtime, id).assignee, a, `${what}: memory is unchanged`)
  }
  // A pending verification and a recorded result are blocking too (the task is read back from a saved document).
  const w = await world(t)
  const a = worker(w.runtime, "A")
  const b = worker(w.runtime, "B")
  w.runtime.createTask("user", spec({ title: "resulted", assign_to: a }))
  const id = taskId(w.dir, "resulted")
  const reopened = await w.reseed((doc) => {
    const task = doc.tasks.find((candidate) => candidate.id === id) as unknown as { result: string | null }
    task.result = "an earlier result"
  })
  const before = bytes(w.dir)
  assert.throws(() => assign(reopened, "user", id, b, ""), conflicted)
  assert.equal(bytes(w.dir), before)
})

test("R1-C1 the seal is written by an assigned create and by every assign, and a consistent no-op after a valid delivery does not need a queued row", async (t) => {
  const { runtime, dir } = await world(t)
  const a = worker(runtime, "A")
  const b = worker(runtime, "B")
  runtime.createTask("user", spec({ title: "sealed", assign_to: a }))
  const id = taskId(dir, "sealed")
  const sealOf = () => {
    const task = disk(dir).tasks.find((candidate) => candidate.id === id) as unknown as {
      assignment: { sealed?: { at: number; entries: number } }
      updated_at: number
      history: unknown[]
    }
    return { sealed: task.assignment.sealed, updated_at: task.updated_at, entries: task.history.length }
  }
  runtime.flush()
  let seal = sealOf()
  assert.ok(seal.sealed, "an assigned create writes the seal")
  assert.deepEqual(seal.sealed, { at: seal.updated_at, entries: seal.entries })
  assign(runtime, "user", id, b, "")
  seal = sealOf()
  assert.deepEqual(seal.sealed, { at: seal.updated_at, entries: seal.entries }, "so does a handover")
  // After B really took the work, the consistent same-owner request is still a no-op (not a conflict, not a second dispatch).
  runtime.start()
  await waitFor(() => workRows(dir, id, b).some((m) => m.status !== "queued"), "B's work to be taken")
  await runtime.idle(30_000)
  runtime.flush()
  const before = bytes(dir)
  assert.match(String(assign(runtime, "user", id, b, "")), /already assigned/)
  assert.equal(bytes(dir), before, "no write")
  assert.match(String(assign(runtime, "user", id, b, "", "op-after-delivery")), /already assigned/, "keyed too")
  assert.equal(workRows(dir, id, b).length, 1, "and never a second dispatch")
})

test("R1-C1 an unowned legacy task keeps its first assignment, and a trimmed history cannot show it was never started", async (t) => {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  w.runtime.createTask("user", spec({ title: "initial" }))
  w.runtime.createTask("user", spec({ title: "trimmed" }))
  const initial = taskId(w.dir, "initial")
  const trimmed = taskId(w.dir, "trimmed")
  w.runtime.flush()
  const reopened = await w.reseed((doc) => {
    const task = doc.tasks.find((candidate) => candidate.id === trimmed)!
    task.history = Array.from({ length: 200 }, (_, i) => ({
      at: 1_700_000_000_000 + i,
      actor: "user",
      change: `edit ${i}`,
    }))
  })
  assign(reopened, "user", initial, a, "")
  assert.equal(workRows(w.dir, initial, a).length, 1, "a task that was never assigned is assigned normally")
  const before = bytes(w.dir)
  assert.throws(() => assign(reopened, "user", trimmed, a, ""), conflicted)
  assert.equal(bytes(w.dir), before)
})

test("R1-C2 control: the same owner assigned twice holds exactly one work row, counted after a flush so a deferred write is seen", async (t) => {
  const { runtime, dir } = await world(t)
  const a = worker(runtime, "A")
  runtime.createTask("user", spec({ title: "twice", assign_to: a }))
  const id = taskId(dir, "twice")
  assign(runtime, "user", id, a, "") // the second assignment of the same owner
  runtime.flush()
  assert.equal(workRows(dir, id, a).length, 1, "one work row for the owner, not two")
  assert.equal(workRows(dir, id, a, false).length, 1, "and no recorded drop is hiding a second one")
})

// ---------------------------------------------------------------------------------------------------------------------------
// B2-1F: the legacy stale-touch holds, proved against explicit seeded fixtures (added, the originals above are untouched)
// ---------------------------------------------------------------------------------------------------------------------------

/**
 * The legacy updateTask touches a task by changing the field, appending ONE history entry (actor, change text) and moving
 * updated_at. Each fixture below writes exactly that on the saved document. The first test proves it is what the legacy writer makes
 * (shape, owner, history, seal, status, priority, assignment, rows and a reload), so a later change of the writer cannot silently
 * change what these holds are held against.
 */
interface Stored {
  id: string
  priority: string
  status: string
  assignee: string | null
  revision?: number
  updated_at: number
  history: Array<{ at: number; actor: string; change: string }>
  assignment?: {
    generation: number
    owner: string
    dispatch: string | null
    note: string
    sealed?: { at: number; entries: number }
  }
}
interface StoredRow {
  id: string
  to: string
  status: string
  priority: string
  task_id: string | null
  dispatch?: { task: string; generation: number }
}
const touchOf = (task: Stored, change: string) => {
  const at = Date.now()
  task.updated_at = at
  task.history.push({ at, actor: "user", change })
}
const legacyTouches: Array<{
  what: string
  legacy: (runtime: NativeRuntime, id: string) => void
  seeded: (task: Stored) => void
}> = [
  {
    what: "a requeue",
    legacy: (runtime, id) => runtime.updateTask("user", id, { status: "queued" }),
    seeded: (task) => {
      task.status = "queued"
      task.assignee = null
      touchOf(task, "status queued")
    },
  },
  {
    what: "a priority change",
    legacy: (runtime, id) => runtime.updateTask("user", id, { priority: "high" }),
    seeded: (task) => {
      task.priority = "high"
      touchOf(task, "priority high")
    },
  },
  {
    what: "a note",
    legacy: (runtime, id) => runtime.updateTask("user", id, { note: "operator remark" }),
    seeded: (task) => touchOf(task, "operator remark"),
  },
  {
    what: "a priority change with a note",
    legacy: (runtime, id) => runtime.updateTask("user", id, { priority: "high", note: "operator remark" }),
    seeded: (task) => {
      task.priority = "high"
      touchOf(task, "priority high; operator remark")
    },
  },
]

/** A saved document without ids and clocks, so a legacy made state and a seeded one can be compared field by field. */
function shapeOf(doc: Disk, id: string, names: Record<string, string>) {
  const stored = (doc.tasks as unknown as Stored[]).find((task) => task.id === id)!
  const rows = (doc.messages as unknown as StoredRow[]).filter((m) => m.task_id === id)
  const name = (value: string | null) => (value === null ? null : (names[value] ?? value))
  const text = (value: string) =>
    Object.entries(names).reduce((out, [real, label]) => out.split(real).join(label), value)
  // The record's dispatch must name exactly the ONE queued row of this task that carries the record's generation.
  const named = rows.filter((m) => m.id === stored.assignment?.dispatch)
  const queued = rows.filter((m) => m.status === "queued" && m.dispatch?.generation === stored.assignment?.generation)
  return {
    priority: stored.priority,
    status: stored.status,
    assignee: name(stored.assignee),
    revision: stored.revision ?? null,
    history: stored.history.map((entry) => ({ actor: entry.actor, change: text(entry.change) })),
    assignment: stored.assignment && {
      generation: stored.assignment.generation,
      owner: name(stored.assignment.owner),
      dispatchNamesTheSingleQueuedRow:
        named.length === 1 && queued.length === 1 && named[0] === queued[0] && named[0]!.dispatch?.task === id,
      note: stored.assignment.note,
      sealedEntries: stored.assignment.sealed?.entries ?? null,
    },
    touchedAfterSeal: stored.assignment?.sealed ? stored.assignment.sealed.entries !== stored.history.length : null,
    rows: rows.map((m) => ({
      to: name(m.to),
      status: m.status,
      priority: m.priority,
      generation: m.dispatch?.generation ?? null,
    })),
  }
}

/**
 * Proves that each seeded fixture is what the LEGACY writer makes. The requeue is still made by the legacy status branch, so that
 * check always runs. A priority change and a note are made by the new writer since B2-1A, so their equivalence can only run against a
 * build whose updateTask is still the legacy one (OPENCOMMS_A41_LEGACY_UPDATER=1, an opt in for a v3 build).
 */
async function proveLegacyFixtures(t: TestContext, touches: typeof legacyTouches) {
  for (const touch of touches) {
    const made = await world(t)
    const madeA = worker(made.runtime, "A")
    const madeB = worker(made.runtime, "B")
    made.runtime.createTask("user", spec({ title: "fixture", assign_to: madeA }))
    const madeId = taskId(made.dir, "fixture")
    touch.legacy(made.runtime, madeId)
    made.runtime.flush()

    const seeded = await world(t)
    const seededA = worker(seeded.runtime, "A")
    const seededB = worker(seeded.runtime, "B")
    seeded.runtime.createTask("user", spec({ title: "fixture", assign_to: seededA }))
    const seededId = taskId(seeded.dir, "fixture")
    seeded.runtime.flush()
    const reopened = await seeded.reseed((doc) =>
      touch.seeded((doc.tasks as unknown as Stored[]).find((task) => task.id === seededId)!),
    )

    const left = shapeOf(disk(made.dir), madeId, { [madeA]: "A", [madeB]: "B", [madeId]: "TASK" })
    const right = shapeOf(disk(seeded.dir), seededId, { [seededA]: "A", [seededB]: "B", [seededId]: "TASK" })
    assert.deepEqual(right, left, `${touch.what}: the seeded document is the legacy document`)
    // After a reload both read the same.
    const madeAgain = await made.reopen()
    const reloadedLeft = (madeAgain.snapshot()["tasks"] as Stored[]).find((task) => task.id === madeId)!
    const reloadedRight = (reopened.snapshot()["tasks"] as Stored[]).find((task) => task.id === seededId)!
    assert.equal(
      shapeOf(disk(seeded.dir), seededId, {}).assignment?.dispatchNamesTheSingleQueuedRow,
      true,
      `${touch.what}: the seeded record names the one queued row`,
    )
    assert.deepEqual(
      [reloadedRight.status, reloadedRight.priority, reloadedRight.assignee === null],
      [reloadedLeft.status, reloadedLeft.priority, reloadedLeft.assignee === null],
      `${touch.what}: a reload agrees`,
    )
    // The hold itself, on the seeded fixture: no handover, nothing written, the earlier owner's row untouched.
    const before = bytes(seeded.dir)
    let held: unknown = null
    try {
      assign(reopened, "user", seededId, seededB, "")
    } catch (error) {
      held = error
    }
    assert.ok(
      conflicted(held),
      `${touch.what}: the handover is held (${held === null ? "it succeeded" : String(held)})`,
    )
    assert.equal(bytes(seeded.dir), before, `${touch.what}: nothing was written`)
    assert.equal(workRows(seeded.dir, seededId, seededB).length, 0, `${touch.what}: the other owner holds nothing`)
    assert.equal(
      queuedTo(seeded.dir, seededId, seededA).length,
      1,
      `${touch.what}: the earlier owner's row is untouched`,
    )
  }
}

test("B2-1F the seeded requeue is what the legacy status writer makes (shape, owner, history, seal, assignment, rows and a reload)", async (t) => {
  await proveLegacyFixtures(t, legacyTouches.slice(0, 1))
})

test(
  "B2-1F opt in (OPENCOMMS_A41_LEGACY_UPDATER=1, a build whose updateTask is still the legacy writer): the seeded priority and note fixtures are what the legacy writer makes",
  { skip: process.env["OPENCOMMS_A41_LEGACY_UPDATER"] !== "1" },
  async (t) => {
    await proveLegacyFixtures(t, legacyTouches.slice(1))
  },
)

test("B2-1A every seeded legacy touch (a requeue, a priority change, a note, both) holds a handover, with nothing written and the earlier owner's row untouched", async (t) => {
  for (const touch of legacyTouches) {
    const w = await world(t)
    const a = worker(w.runtime, "A")
    const b = worker(w.runtime, "B")
    w.runtime.createTask("user", spec({ title: "fixture", assign_to: a }))
    const id = taskId(w.dir, "fixture")
    w.runtime.flush()
    const reopened = await w.reseed((doc) =>
      touch.seeded((doc.tasks as unknown as Stored[]).find((task) => task.id === id)!),
    )
    const before = bytes(w.dir)
    let held: unknown = null
    try {
      assign(reopened, "user", id, b, "")
    } catch (error) {
      held = error
    }
    assert.ok(conflicted(held), `${touch.what}: held (${held === null ? "it succeeded" : String(held)})`)
    assert.equal(bytes(w.dir), before, `${touch.what}: nothing was written`)
    assert.equal(workRows(w.dir, id, b).length, 0)
    assert.equal(queuedTo(w.dir, id, a).length, 1)
  }
})
