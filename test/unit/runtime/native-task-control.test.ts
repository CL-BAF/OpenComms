/**
 * OC21-A41-S2B2-2F (file 1 of 3): RED tests for the atomic cancel and fail of a native task, written BEFORE its writer exists.
 *
 * What a control is. An operator or the master sets a task to cancelled or failed (optionally with a priority and a full note in the
 * same patch). Authority is the committed state of that one task. The note to the worker is separate debt and is never authority.
 * Every case here is observable from outside: the return value, the saved file, a reopen, get_task, the operator snapshot, the events,
 * the queue rows and what a scripted runner is actually sent. Nothing asserts an internal name except the single `control` view
 * that the proposal pins and that is listed in `controlOf` below, so it can be changed in one place.
 *
 * HISTORY: these cases were written as RED against the legacy status branch (OC21-A41-S2B2-2F). The writer of 2W1 now exists, so each
 * case that was red and now passes is titled "CONTROL (red before 2W1)", and nothing was weakened, removed or skipped to get there.
 * A case that still needs the claim work keeps the name of what it needs in its title.
 *
 * Every title carries a tag. RED means it fails on the current legacy status branch. CONTROL means it passes today and must keep
 * passing. "RED needs A26-C" or "RED needs A41-K" means the case cannot be fully satisfied before that claim work exists. The tag is
 * the result of the run that is reported with the file, so it can be checked against it.
 *
 * Every world is a private project with an inert scripted adapter. The owned loopback destination must receive nothing.
 */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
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
import { ScriptedAdapter, type Script } from "./scripted-provider.js"
import { seedSteps } from "./task-report-fixture.js"

/** A saved document or a view, read loosely. */
type Doc = Record<string, any>

/** Text only a task's instructions carry: a worker that was sent the work has seen it. */
const MARKER = "MARKER-instructions-9f3a"

interface Seen {
  type: string
  text: string
  /** The saved file at the moment the event was heard. */
  file: string
}
interface World {
  runtime: NativeRuntime
  dir: string
  credentials: CredentialStore
  adapter: ScriptedAdapter
  seen: Seen[]
  reopen(): Promise<NativeRuntime>
  reseed(edit: (doc: Doc) => void): Promise<NativeRuntime>
}

const statePath = (dir: string) => join(dir, ".opencomms", "runtime", "state.json")
const bytes = (dir: string) => readFileSync(statePath(dir), "utf8")
const disk = (dir: string): Doc => JSON.parse(bytes(dir)) as Doc
const savedFile = (dir: string) => {
  try {
    return bytes(dir)
  } catch {
    return ""
  }
}

async function world(t: TestContext, script: Script = () => ({ text: "ok" })): Promise<World> {
  const provider = await new FakeProvider().start()
  const root = mkdtempSync(join(tmpdir(), "oc-ctl-"))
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
  const seen: Seen[] = []
  const opened: NativeRuntime[] = []
  const make = () => {
    const runtime = new NativeRuntime({
      projectDir: dir,
      loadSettings: () => valid,
      saveSettings: (next) => next,
      credentials,
      adapterFor: () => adapter,
    })
    runtime.subscribe((event) => seen.push({ type: event.type, text: JSON.stringify(event), file: savedFile(dir) }))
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
    credentials,
    adapter,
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
  }
}

const worker = (runtime: NativeRuntime, name: string) => runtime.deploy("user", { name, template: "general" }).id
const spec = (
  over: Partial<{ title: string; assign_to: string | null; depends_on: string[]; description: string }> = {},
) => ({
  title: "a task",
  description: `do it ${MARKER}`,
  criteria: ["it is done"],
  priority: "normal" as const,
  depends_on: [] as string[],
  assign_to: null as string | null,
  ...over,
})
type Patch = { status?: string; priority?: string; note?: string }
type Update = (actor: string, task: string, change: Patch, options?: { operation_id?: string }) => unknown
/** The writer under test, keyed or not. */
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
const rowsOf = (dir: string, id: string): Doc[] =>
  (disk(dir).messages as Doc[]).filter((m) => m.task_id === id && m.dispatch !== undefined)
const agentOf = (dir: string, id: string): Doc => (disk(dir).agents as Doc[]).find((agent) => agent.id === id)!
const conflicted = (error: unknown) => error instanceof RuntimeError && error.code === "conflict"
const keyConflict = (error: unknown) =>
  error instanceof RuntimeError && error.code === "conflict" && /operation id was already used/i.test(error.message)
const waitFor = async (check: () => boolean, what: string, ms = 15000) => {
  const until = Date.now() + ms
  while (!check()) {
    if (Date.now() > until) throw new Error("Timed out waiting for " + what)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}
function attempt<T>(call: () => T): { value: T | undefined; error: unknown } {
  try {
    return { value: call(), error: null }
  } catch (error) {
    return { value: undefined, error }
  }
}

async function viewOf(runtime: NativeRuntime, agent: string, id: string, cursor?: string) {
  const tool = communicationTools(runtime).find((candidate) => candidate.name === "get_task")!
  return tool.run(cursor ? { task_id: id, cursor } : { task_id: id }, { agentId: agent } as never)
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
/** The one proposed observable of a control (B2-2P): what get_task and the operator snapshot show on a controlled task. */
const controlOf = (view: Doc): { kind?: string; effects?: string } | undefined =>
  view["control"] as { kind?: string; effects?: string } | undefined
const snapshotTask = (runtime: NativeRuntime, id: string): Doc =>
  ((runtime.snapshot() as Doc)["tasks"] as Doc[]).find((task) => task.id === id)!

/** An owned task whose dispatch row is still queued: the worker is never started, so nothing takes the row. */
async function assigned(t: TestContext, over: Partial<{ title: string; note: string }> = {}) {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  const b = worker(w.runtime, "B")
  const title = over.title ?? "work"
  w.runtime.createTask("user", spec({ title }))
  const id = taskId(w.dir, title)
  assign(w.runtime, id, a, over.note ?? "assignment note", "op-assign")
  w.runtime.flush()
  return { w, a, b, id }
}

/** A project in one of the states a control can meet. `unconfirmed` is what an honest answer says about the effects. */
type Situation = "unassigned" | "waiting" | "master" | "undelivered" | "delivered" | "legacy" | "blocked"
const SITUATIONS: Array<[Situation, "none" | "unconfirmed"]> = [
  ["unassigned", "none"],
  ["waiting", "none"],
  ["undelivered", "none"],
  ["master", "unconfirmed"],
  ["delivered", "unconfirmed"],
  ["legacy", "unconfirmed"],
  ["blocked", "unconfirmed"],
]
async function situation(t: TestContext, kind: Situation) {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  worker(w.runtime, "B")
  if (kind === "unassigned") {
    w.runtime.createTask("user", spec({ title: "subject" }))
  } else if (kind === "waiting") {
    w.runtime.createTask("user", spec({ title: "pre" }))
    w.runtime.createTask("user", spec({ title: "subject", assign_to: a, depends_on: [taskId(w.dir, "pre")] }))
  } else if (kind === "master") {
    w.runtime.createTask("user", spec({ title: "subject", assign_to: MASTER_ID }))
  } else {
    w.runtime.createTask("user", spec({ title: "subject", assign_to: a }))
  }
  w.runtime.flush()
  const id = taskId(w.dir, "subject")
  let runtime = w.runtime
  if (kind === "delivered") {
    runtime.start()
    await waitFor(
      () => (disk(w.dir).messages as Doc[]).some((m) => m.task_id === id && m.status !== "queued"),
      "the take",
    )
    await runtime.idle(30_000)
    runtime.flush()
  } else if (kind === "legacy") {
    runtime = await w.reseed((doc) => void delete (doc.tasks as Doc[]).find((task) => task.id === id)!.assignment)
  } else if (kind === "blocked") {
    // HISTORICAL ARRANGEMENT (A26-C2F): the owner's blocked report, made before any pickup, is the state an older writer left. It is
    // seeded on the saved file (proven against the real old writer in native-task-report-legacy.test.ts) and reopened.
    runtime = await w.reseed((doc) =>
      seedSteps(doc, [{ kind: "report", agent: a, task: id, status: "blocked", summary: "stuck", evidence: "" }]),
    )
    runtime.flush()
  }
  return { w, runtime, a, id }
}

// =========================================================================================================================
// 1. One transaction
// =========================================================================================================================

test("CONTROL: the operator route and the master tool still cancel and fail, with the id the bridge supplies and with a note", async (t) => {
  const provider = await new FakeProvider().start()
  const root = mkdtempSync(join(tmpdir(), "oc-ctl-route-"))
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
  runtime.setPaused("user", a, true) // the host's runtime runs: a paused worker still holds its queued row
  runtime.createTask("user", spec({ title: "to cancel", assign_to: a }))
  runtime.createTask("user", spec({ title: "to fail", assign_to: a }))
  const cancelId = taskId(dir, "to cancel")
  const failId = taskId(dir, "to fail")
  const cancelled = await handleRuntimeCommand(host, "runtime_task", {
    action: "update",
    task_id: cancelId,
    status: "cancelled",
    note: "no longer needed",
    operation_id: "op-bridge-fresh",
  })
  assert.equal(cancelled.ok, true, JSON.stringify(cancelled))
  const tool = masterTools(runtime).find((candidate) => candidate.name === "update_task")!
  const failed = await tool.run({ task_id: failId, status: "failed", priority: "urgent" }, {
    agentId: MASTER_ID,
  } as never)
  assert.notEqual(failed.is_error, true, String(failed.content))
  runtime.flush()
  assert.equal(taskOf(dir, cancelId).status, "cancelled")
  assert.equal(taskOf(dir, failId).status, "failed")
})

test("CONTROL: an unknown priority or an unknown status refuses the whole patch and mutates nothing", async (t) => {
  const { w, id } = await assigned(t)
  const before = bytes(w.dir)
  assert.throws(() => control(w.runtime, id, { status: "cancelled", priority: "nonsense" }), RuntimeError)
  assert.throws(() => control(w.runtime, id, { status: "bogus", priority: "high" }), RuntimeError)
  w.runtime.flush()
  assert.equal(bytes(w.dir), before)
  assert.equal(taskOf(w.dir, id).status, "active")
})

test("CONTROL (red before 2W1):a complete cancel (status, priority and a 4,000 character note with escaped controls) is ONE transaction, durable when it returns and heard only after that", async (t) => {
  const { w, a, id } = await assigned(t)
  // 444 blocks of 9 UTF-16 units (an astral character is one whole pair in each) and 4 plain units: exactly 4,000.
  const note = '"\\\n\t\u0001\u0085\u{1F600}x'.repeat(444) + "x".repeat(4)
  assert.equal(note.length, 4_000)
  const oldRow = taskOf(w.dir, id).assignment.dispatch as string
  const heard = w.seen.length
  const reply = control(w.runtime, id, { status: "cancelled", priority: "high", note }, "op-cancel")
  assert.equal(typeof reply, "string")
  // No flush: the saved file is exactly what a crash right now would leave.
  const task = taskOf(w.dir, id)
  assert.equal(task.status, "cancelled", "the control is the latest durable state when it returns")
  assert.equal(task.priority, "high", "the priority of the same patch is in the same state")
  assert.deepEqual(
    (task.notes as Doc[] | undefined)?.map((entry) => entry.text),
    [note],
    "the whole note, exact, is in the same state",
  )
  const retired = (disk(w.dir).messages as Doc[]).find((m) => m.id === oldRow)!
  assert.equal(retired.status, "dropped", "the queued dispatch is retired in the same state")
  assert.equal(retired.delivered_at, null)
  const first = w.seen.slice(heard).find((entry) => entry.type === "task_changed")
  assert.ok(first, "the change was announced")
  assert.match(first.file, /"status":"cancelled"/, "and it was announced only after it was saved")
  void a
})

test("CONTROL (red before 2W1):an over long note refuses the WHOLE control and the task is neither cancelled nor changed", async (t) => {
  const { w, id } = await assigned(t)
  const before = bytes(w.dir)
  const long = "x".repeat(4_001)
  const outcome = attempt(() => control(w.runtime, id, { status: "cancelled", priority: "high", note: long }))
  assert.ok(
    outcome.error instanceof RuntimeError && outcome.error.code === "limit",
    "a typed limit refusal, never a cut note and never a success",
  )
  w.runtime.flush()
  assert.equal(bytes(w.dir), before)
  assert.equal(taskOf(w.dir, id).status, "active")
  assert.equal(taskOf(w.dir, id).priority, "normal")
})

test("CONTROL (red before 2W1):protected data in a control note never reaches the saved state, an event or any read", async (t) => {
  const { w, a, id } = await assigned(t)
  const secret = "SYNTH-MARKER-a1B2c3D4e5"
  await w.credentials.set("SYNTH_KEY", secret)
  const heard = w.seen.length
  control(w.runtime, id, { status: "failed", note: `the cause was ${secret} again` }, "op-secret")
  w.runtime.flush()
  const file = bytes(w.dir)
  assert.equal(file.includes(secret), false, "the value is not saved")
  assert.equal(
    (taskOf(w.dir, id).notes as Doc[] | undefined)?.length,
    1,
    "the note itself was kept, in its protected form",
  )
  assert.equal(JSON.stringify(w.seen.slice(heard).map((entry) => entry.text)).includes(secret), false, "nor announced")
  assert.equal(JSON.stringify(await wholeView(w.runtime, a, id)).includes(secret), false, "nor read")
})

// =========================================================================================================================
// 2. Replay and conflicts
// =========================================================================================================================

test("CONTROL (red before 2W1):a keyed control is recorded: a retry across a restart returns the original answer and does nothing more", async (t) => {
  const { w, id } = await assigned(t)
  const reply = control(w.runtime, id, { status: "cancelled", note: "once" }, "op-once")
  w.runtime.flush()
  const before = bytes(w.dir)
  const again = await w.reopen()
  const replay = attempt(() => control(again, id, { status: "cancelled", note: "once" }, "op-once"))
  assert.equal(replay.error, null, "a retry of a committed control is answered, not refused")
  assert.equal(replay.value, reply, "with the original answer")
  again.flush()
  assert.equal(bytes(w.dir), before, "and nothing was added: no second history entry, notice or note")
})

for (const other of [
  { status: "failed" },
  { status: "cancelled", note: "different" },
  { note: "a note" },
  { priority: "high" },
]) {
  test(`CONTROL (red before 2W1):another intent under a used control key conflicts: ${JSON.stringify(other)}`, async (t) => {
    const { w, id } = await assigned(t)
    control(w.runtime, id, { status: "cancelled" }, "op-used")
    w.runtime.flush()
    assert.equal(taskOf(w.dir, id).status, "cancelled", "SETUP: the control took effect")
    const before = bytes(w.dir)
    const outcome = attempt(() => control(w.runtime, id, other, "op-used"))
    assert.ok(keyConflict(outcome.error), `under a used key: ${String(outcome.error)}`)
    w.runtime.flush()
    assert.equal(bytes(w.dir), before)
  })
}

test("CONTROL: a key the non-status writer used refuses a control under it with a conflict and no change", async (t) => {
  const { w, id } = await assigned(t)
  control(w.runtime, id, { note: "an annotation" }, "op-used")
  w.runtime.flush()
  const before = bytes(w.dir)
  const outcome = attempt(() => control(w.runtime, id, { status: "cancelled" }, "op-used"))
  assert.ok(keyConflict(outcome.error), String(outcome.error))
  w.runtime.flush()
  assert.equal(bytes(w.dir), before)
  assert.equal(taskOf(w.dir, id).status, "active")
})

test("CONTROL (red before 2W1):an unkeyed repeat of a control is held and changes nothing", async (t) => {
  const { w, id } = await assigned(t)
  control(w.runtime, id, { status: "cancelled" })
  w.runtime.flush()
  const before = bytes(w.dir)
  const outcome = attempt(() => control(w.runtime, id, { status: "cancelled" }))
  assert.ok(conflicted(outcome.error), "a task that already carries a control is not controlled again")
  w.runtime.flush()
  assert.equal(bytes(w.dir), before, "no second history entry and no second notice")
})

test("CONTROL (red before 2W1):a task that carries one control takes no other: cancelled is not failed and failed is not cancelled", async (t) => {
  for (const [first, second] of [
    ["cancelled", "failed"],
    ["failed", "cancelled"],
  ] as const) {
    const { w, id } = await assigned(t)
    control(w.runtime, id, { status: first })
    w.runtime.flush()
    const before = bytes(w.dir)
    const outcome = attempt(() => control(w.runtime, id, { status: second }))
    assert.ok(conflicted(outcome.error), `${first} then ${second}`)
    w.runtime.flush()
    assert.equal(bytes(w.dir), before)
    assert.equal(taskOf(w.dir, id).status, first)
  }
})

// =========================================================================================================================
// 3. Who may control
// =========================================================================================================================

test("CONTROL: a worker has no control: the tool is not offered and the runtime refuses its status change with no effect", async (t) => {
  const { w, a, id } = await assigned(t)
  assert.equal(
    communicationTools(w.runtime).some((candidate) => candidate.name === "update_task"),
    false,
    "the worker toolset has no update_task",
  )
  const before = bytes(w.dir)
  for (const status of ["cancelled", "failed", "queued"]) {
    const outcome = attempt(() => control(w.runtime, id, { status }, undefined, a))
    assert.ok(
      outcome.error instanceof RuntimeError && outcome.error.code === "forbidden",
      `${status}: ${String(outcome.error)}`,
    )
  }
  w.runtime.flush()
  assert.equal(bytes(w.dir), before)
})

// =========================================================================================================================
// 4. What is retired and what is kept
// =========================================================================================================================

/** Two paused workers, one holding a queued dispatch of a task that is then cancelled. */
async function cancelledBeforeTake(t: TestContext) {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  const b = worker(w.runtime, "B")
  w.runtime.setPaused("user", a, true)
  w.runtime.setPaused("user", b, true)
  w.runtime.createTask("user", spec({ title: "work", assign_to: a }))
  const id = taskId(w.dir, "work")
  w.runtime.flush()
  const row = taskOf(w.dir, id).assignment.dispatch as string
  control(w.runtime, id, { status: "cancelled" }, "op-cancel")
  w.runtime.flush()
  assert.equal(taskOf(w.dir, id).status, "cancelled", "SETUP: the control took effect")
  return { w, a, b, id, row }
}
const sentToWorkers = (w: World) => w.adapter.requests.map((request) => JSON.stringify(request.messages)).join("\n")

test("CONTROL (red before 2W1):the queued dispatch is retired as a recorded drop with its reason", async (t) => {
  const { w, row } = await cancelledBeforeTake(t)
  const dispatch = (disk(w.dir).messages as Doc[]).find((m) => m.id === row)!
  assert.equal(dispatch.status, "dropped", "the queued dispatch is a recorded drop")
  assert.ok(String(dispatch.drop_reason ?? "").length > 0, "with its reason")
  assert.equal(dispatch.delivered_at, null)
})

test("CONTROL (red before 2W1):the old owner, resumed on a running runtime, is never sent the cancelled work", async (t) => {
  const { w, a } = await cancelledBeforeTake(t)
  w.runtime.setPaused("user", a, false)
  w.runtime.start()
  await w.runtime.idle(30_000)
  assert.equal(sentToWorkers(w).includes(MARKER), false, "the cancelled work reached the old owner")
})

test("CONTROL: a new worker cannot take cancelled work and is never sent it", async (t) => {
  const { w, b, id } = await cancelledBeforeTake(t)
  const before = bytes(w.dir)
  const outcome = attempt(() => assign(w.runtime, id, b, "again"))
  assert.ok(outcome.error instanceof RuntimeError, "the handover of cancelled work is refused")
  w.runtime.flush()
  assert.equal(bytes(w.dir), before, "the refused handover changed nothing")
  w.runtime.setPaused("user", b, false)
  w.runtime.start()
  await w.runtime.idle(30_000)
  assert.equal(sentToWorkers(w).includes(MARKER), false, "the cancelled work reached a new worker")
})

test("CONTROL (red before 2W1):the owner's objective is restored with the control, as a replaced owner's is", async (t) => {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  w.runtime.flush()
  const before = agentOf(w.dir, a).objective as unknown
  w.runtime.createTask("user", spec({ title: "work", assign_to: a }))
  const id = taskId(w.dir, "work")
  w.runtime.flush()
  assert.equal(agentOf(w.dir, a).objective, "work", "SETUP: the task is the owner's objective")
  control(w.runtime, id, { status: "cancelled" }, "op-cancel")
  w.runtime.flush()
  assert.deepEqual(agentOf(w.dir, a).objective, before, "the objective is what it was before the task")
  assert.equal(agentOf(w.dir, a).objective_from, undefined, "and the bookkeeping that named the task is gone")
})

test("CONTROL: a control keeps the history, the retired generation and the owner, and moves nothing else", async (t) => {
  const { w, a, b, id } = await assigned(t)
  w.runtime.createTask("user", spec({ title: "unrelated", assign_to: b }))
  w.runtime.createTask("user", spec({ title: "dependent", assign_to: b, depends_on: [id] }))
  w.runtime.flush()
  const unrelated = taskId(w.dir, "unrelated")
  const dependent = taskId(w.dir, "dependent")
  const snapshot = (task: string) =>
    JSON.stringify([taskOf(w.dir, task), rowsOf(w.dir, task), agentOf(w.dir, b).objective])
  const mine = [snapshot(unrelated), snapshot(dependent)]
  const history = taskOf(w.dir, id).history as unknown[]
  control(w.runtime, id, { status: "cancelled" }, "op-cancel")
  w.runtime.flush()
  const task = taskOf(w.dir, id)
  assert.equal(task.assignment?.owner, a, "the historical owner is kept")
  assert.equal(task.assignment?.generation, 1, "and the generation that was current")
  assert.deepEqual((task.history as unknown[]).slice(0, history.length), history, "earlier history is kept in order")
  assert.ok((task.history as unknown[]).length > history.length, "and the control is in it")
  assert.deepEqual([snapshot(unrelated), snapshot(dependent)], mine, "an unrelated task and a dependent are not moved")
  assert.notEqual(taskOf(w.dir, dependent).status, "active", "no dependent is released")
  assert.equal(rowsOf(w.dir, dependent).filter((m) => m.status === "queued").length, 0)
})

// =========================================================================================================================
// 5. Every state a control can meet, with honest effects
// =========================================================================================================================

for (const [kind, effects] of SITUATIONS) {
  test(`CONTROL (red before 2W1):a cancel of ${kind} work takes effect as authority and says its effects are ${effects}, never that anything was undone`, async (t) => {
    const { w, runtime, a, id } = await situation(t, kind)
    const reply = control(runtime, id, { status: "cancelled", note: "stop" }, "op-cancel")
    runtime.flush()
    assert.equal(taskOf(w.dir, id).status, "cancelled", "SETUP: the control took effect")
    assert.doesNotMatch(
      String(reply),
      /\b(undone|undid|reverted|rolled back|was stopped)\b/i,
      "no claim that anything was undone",
    )
    const view = await wholeView(runtime, MASTER_ID, id)
    assert.equal(controlOf(view)?.kind, "cancelled", "the control is in the task view")
    assert.equal(controlOf(view)?.effects, effects, "and its effects are stated honestly")
    if (kind !== "unassigned" && kind !== "master" && kind !== "legacy")
      assert.equal(view.assignment?.owner, a, "the historical owner is kept, apart from any permission to act")
    assert.equal(controlOf(snapshotTask(runtime, id) as Doc)?.kind, "cancelled", "the operator snapshot shows it too")
  })
}

test("CONTROL (red before 2W1):the owner reads the control from its own task view, so a worker learns it without a notice", async (t) => {
  const { w, a, id } = await assigned(t)
  control(w.runtime, id, { status: "failed", note: "wrong approach" }, "op-fail")
  w.runtime.flush()
  const view = await wholeView(w.runtime, a, id)
  assert.equal(controlOf(view)?.kind, "failed")
  assert.equal(view.status, "failed")
})

// =========================================================================================================================
// 6. After a control nothing stale can act, now or after a restart
// =========================================================================================================================

type Stale = [string, (runtime: NativeRuntime, a: string, b: string, id: string) => unknown, string?]
const STALE: Stale[] = [
  ["a report of progress", (r, a, _b, id) => r.reportTask(a, id, "in_progress", "late", "")],
  ["a report of completion with evidence", (r, a, _b, id) => r.reportTask(a, id, "completed", "done", "evidence")],
  ["a report of failure", (r, a, _b, id) => r.reportTask(a, id, "failed", "late", "")],
  ["a report of blocked", (r, a, _b, id) => r.reportTask(a, id, "blocked", "late", "")],
  ["a verification request", (r, _a, b, id) => r.requestVerification("user", id, b)],
  ["a verification report", (r, _a, b, id) => r.reportVerification(b, id, true, "fine")],
  ["a priority change", (r, _a, _b, id) => control(r, id, { priority: "urgent" })],
  ["a note", (r, _a, _b, id) => control(r, id, { note: "late remark" })],
  ["an assignment to another worker", (r, _a, b, id) => assign(r, id, b, "again")],
  ["another status", (r, _a, _b, id) => control(r, id, { status: "cancelled" })],
  [
    "a requeue (explicit recovery needs the claims of A26-C)",
    (r, _a, _b, id) => control(r, id, { status: "queued" }),
    "CONTROL (red before 2W1, explicit recovery still needs A26-C): ",
  ],
]
/**
 * The REASON each report and verification call is refused with after a control, so that a later refusal for another cause (no claim, no
 * open turn, an unpicked review) can never turn these negative controls green. A cancel is reached first by the status guard of the
 * report ("already cancelled"), a failure by the decision guard. Other calls keep their own checks.
 */
const reasonFor = (kind: "cancelled" | "failed", what: string): RegExp | null => {
  if (/^a report/.test(what))
    return kind === "cancelled" ? /already cancelled|cancelled by its operator/ : /failed by its operator/
  if (what === "a verification request") return /cannot be verified/
  if (what === "a verification report") return /nothing to verify/
  return null
}
/** The legacy guards already refuse these after a cancel, and only a cancel. Everything else is refused today for neither. */
const alreadyRefused = (kind: string, what: string) =>
  !/another status|requeue/.test(what) && (kind === "cancelled" || !/^a report/.test(what))
for (const kind of ["cancelled", "failed"] as const) {
  for (const [what, act, needs] of STALE) {
    const tag = needs ?? (alreadyRefused(kind, what) ? "CONTROL: " : "CONTROL (red before 2W1): ")
    test(`${tag}after a ${kind} control ${what} is refused with no change, also after a restart`, async (t) => {
      const { w, a, b, id } = await assigned(t)
      control(w.runtime, id, { status: kind === "cancelled" ? "cancelled" : "failed" }, "op-control")
      w.runtime.flush()
      assert.equal(taskOf(w.dir, id).status, kind, "SETUP: the control took effect")
      for (const phase of ["now", "after a restart"]) {
        const runtime = phase === "now" ? w.runtime : await w.reopen()
        runtime.flush()
        const before = bytes(w.dir)
        const outcome = attempt(() => act(runtime, a, b, id))
        assert.ok(outcome.error instanceof RuntimeError, `${what} ${phase} was not refused`)
        const reason = reasonFor(kind, what)
        if (reason) {
          assert.equal(outcome.error.code, "conflict", `${what} ${phase}: refused as a conflict`)
          assert.match(outcome.error.message, reason, `${what} ${phase}: refused for the decision itself`)
        }
        runtime.flush()
        assert.equal(bytes(w.dir), before, `${what} ${phase} changed something`)
        assert.equal(taskOf(w.dir, id).status, kind)
      }
    })
  }
}

test("CONTROL (red before 2W1):a pending verification is withdrawn by a control: the verifier's report is refused and the verdict is never recorded", async (t) => {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  const b = worker(w.runtime, "B")
  w.runtime.createTask("user", spec({ title: "work", assign_to: a }))
  const id = taskId(w.dir, "work")
  w.runtime.flush()
  // HISTORICAL ARRANGEMENT (A26-C2F): the completed report with evidence, made before any pickup, and the review request that followed
  // it are the state older writers left. Both are seeded on the saved file (proven against the real old writers in
  // native-task-report-legacy.test.ts) and reopened; the review is a notice to B and nothing else.
  const runtime = await w.reseed((doc) =>
    seedSteps(doc, [
      { kind: "report", agent: a, task: id, status: "completed", summary: "done", evidence: "evidence" },
      { kind: "review", task: id, verifier: b },
    ]),
  )
  runtime.flush()
  assert.equal(taskOf(w.dir, id).verification.status, "pending", "SETUP: a verification is pending")
  assert.equal(taskOf(w.dir, id).verification.verifier, b, "SETUP: and it is asked of B")
  control(runtime, id, { status: "cancelled" }, "op-cancel")
  runtime.flush()
  assert.equal(taskOf(w.dir, id).status, "cancelled", "SETUP: the control took effect")
  const before = bytes(w.dir)
  // Refused for the decision itself (the task was cancelled), never for an unrelated reason such as an unclaimed review.
  assert.throws(
    () => runtime.reportVerification(b, id, true, "passes"),
    (error) => error instanceof RuntimeError && error.code === "conflict" && /nothing to verify/.test(error.message),
  )
  runtime.flush()
  assert.equal(bytes(w.dir), before)
  assert.notEqual(taskOf(w.dir, id).verification.status, "passed", "a cancelled task is never verified as passed")
})

test("CONTROL (red before 2W1):a failed task is never completed by its owner's report, and completing it never releases a dependent", async (t) => {
  const { w, a, b, id } = await assigned(t)
  w.runtime.createTask("user", spec({ title: "dependent", assign_to: b, depends_on: [id] }))
  w.runtime.flush()
  const dependent = taskId(w.dir, "dependent")
  control(w.runtime, id, { status: "failed" }, "op-fail")
  w.runtime.flush()
  assert.equal(taskOf(w.dir, id).status, "failed", "SETUP: the control took effect")
  const outcome = attempt(() => w.runtime.reportTask(a, id, "completed", "done after all", "evidence"))
  assert.ok(outcome.error instanceof RuntimeError, "the revival of a failed task is refused")
  assert.equal(outcome.error.code, "conflict", "with a conflict")
  assert.match(outcome.error.message, /failed by its operator/, "for the decision itself, not for an unrelated reason")
  w.runtime.flush()
  assert.equal(taskOf(w.dir, id).status, "failed")
  assert.notEqual(taskOf(w.dir, dependent).status, "active", "no dependent was released")
})

// =========================================================================================================================
// 7. A valid older store with a repeated message id: a control retires nothing it cannot name
// =========================================================================================================================

const UNRELATED = "an unrelated queued input"

/**
 * A genuine v3 assignment (its dispatch row queued) and an independent queued input. When `twin` is set, ONLY the id of the
 * independent row is changed to the dispatch row's id, which a valid older store can hold. Both rows and the raw bytes are known.
 */
async function ambiguous(t: TestContext, twin: boolean) {
  const { w, a, id } = await assigned(t)
  w.runtime.chat(UNRELATED)
  w.runtime.flush()
  const dispatch = taskOf(w.dir, id).assignment.dispatch as string
  const runtime = twin
    ? await w.reseed((doc) => {
        const row = (doc.messages as Doc[]).find((m) => m.content === UNRELATED)!
        row.id = dispatch
      })
    : w.runtime
  runtime.flush()
  const rows = () => (disk(w.dir).messages as Doc[]).filter((m) => m.id === dispatch || m.content === UNRELATED)
  const state = { dispatch, rows: rows() }
  if (twin) assert.equal(rows().filter((m) => m.id === dispatch).length, 2, "SETUP: two rows share the dispatch id")
  assert.ok(
    rows().every((m) => m.status === "queued"),
    "SETUP: both rows are queued",
  )
  return { w, a, id, runtime, state, rows }
}

test("CONTROL (red before 2W1):a control whose dispatch id is shared with an unrelated queued row is a typed conflict before any commit, and nothing moves", async (t) => {
  const { w, a, id, runtime, state, rows } = await ambiguous(t, true)
  const before = bytes(w.dir)
  const objective = agentOf(w.dir, a).objective
  const permissions = JSON.stringify(runtime.permissions.view())
  const heard = w.seen.length
  const outcome = attempt(() => control(runtime, id, { status: "cancelled", note: "stop" }, "op-ambiguous"))
  assert.ok(
    outcome.error instanceof RuntimeError && outcome.error.code === "conflict",
    `a typed conflict, not ${String(outcome.error)}`,
  )
  runtime.flush()
  assert.equal(bytes(w.dir), before, "the file is exactly as it was")
  assert.deepEqual(rows(), state.rows, "both rows are still there, still queued, unchanged")
  assert.equal(agentOf(w.dir, a).objective, objective, "the objective did not move")
  assert.equal(JSON.stringify(runtime.permissions.view()), permissions, "nor the permissions")
  assert.equal(
    w.seen.slice(heard).some((entry) => entry.type === "task_changed"),
    false,
    "nothing was announced",
  )
  assert.equal(snapshotTask(runtime, id).status, "active", "and the task is as it was")
  assert.equal(snapshotTask(runtime, id).control, undefined, "with no control and no key recorded")
})

test("CONTROL: with two DISTINCT ids the same control retires only its own dispatch and leaves the unrelated queued input queued", async (t) => {
  const { w, runtime, id, state, rows } = await ambiguous(t, false)
  control(runtime, id, { status: "cancelled", note: "stop" }, "op-distinct")
  runtime.flush()
  const after = rows()
  const dispatch = after.find((m) => m.id === state.dispatch)!
  assert.equal(dispatch.status, "dropped", "the authorized row is retired")
  const unrelated = after.find((m) => m.content === UNRELATED)!
  assert.equal(unrelated.status, "queued", "the unrelated input is untouched")
  assert.deepEqual(
    unrelated,
    state.rows.find((m) => m.content === UNRELATED),
    "exactly as it was",
  )
  assert.equal(taskOf(w.dir, id).status, "cancelled")
})
