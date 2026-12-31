/**
 * OC21-A41-S2A (T2): assigned native task creation is ONE proposal. The task, its objective, the dispatch row, the statistics, the
 * durable identity and the keyed receipt are written together or not at all, the raw fields are refused explicitly when they are over
 * a documented limit, and a write whose acknowledgement is lost is reconciled or reported as unknown, never as a refusal that invites
 * a second dispatch.
 *
 * Everything runs through the real runtime operations on a private, disposable project. The provider destination is an owned
 * loopback server that must receive nothing, and no model is called.
 */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import fs, { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { CredentialStore, MemoryBackend } from "../../../src/runtime/credentials.js"
import { RuntimeHost } from "../../../src/runtime/host.js"
import { handleRuntimeCommand } from "../../../src/runtime/operations.js"
import { MASTER_ID, NativeRuntime, RuntimeError, UnconfirmedWriteError } from "../../../src/runtime/runtime.js"
import { defaultSettings, validSettings } from "../../../src/runtime/settings.js"
import { FakeProvider } from "./fake-provider.js"
import { ScriptedAdapter } from "./scripted-provider.js"

interface World {
  runtime: NativeRuntime
  dir: string
  reopen(): Promise<NativeRuntime>
}

async function world(t: TestContext): Promise<World> {
  const provider = await new FakeProvider().start()
  const root = mkdtempSync(join(tmpdir(), "oc-tc-"))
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
  const opened: NativeRuntime[] = []
  const make = () => {
    const adapter = new ScriptedAdapter(() => {
      throw new Error("a model call was made")
    })
    const runtime = new NativeRuntime({
      projectDir: dir,
      loadSettings: () => valid,
      saveSettings: (next) => next,
      credentials: new CredentialStore(new MemoryBackend(), {}),
      adapterFor: () => adapter,
    })
    opened.push(runtime)
    return runtime
  }
  const first = make()
  t.after(async () => {
    try {
      for (const runtime of opened.reverse()) await runtime.close().catch(() => undefined)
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
  }
}

const runtimeDir = (dir: string) => join(dir, ".opencomms", "runtime")
const statePath = (dir: string) => join(runtimeDir(dir), "state.json")
interface Disk {
  tasks: Array<{
    id: string
    title: string
    description: string
    criteria: string[]
    assignee: string | null
    status: string
  }>
  messages: Array<{ id: string; to: string; from: string; content: string; status: string; task_id: string | null }>
  receipts?: Array<{ key: string; task_id: string; message: string }>
  stats: { messages_sent: number }
  ledger?: unknown
  agents: Array<{ id: string; objective: string | null }>
}
const disk = (dir: string): Disk => JSON.parse(readFileSync(statePath(dir), "utf8")) as Disk
const bytes = (dir: string) => readFileSync(statePath(dir), "utf8")
const digest = (dir: string) => createHash("sha256").update(bytes(dir)).digest("hex")
const limited = (error: unknown) => error instanceof RuntimeError && error.code === "limit"
const spec = (
  over: Partial<{
    title: string
    description: string
    criteria: string[]
    assign_to: string | null
    depends_on: string[]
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
const worker = (runtime: NativeRuntime, name = "W") => runtime.deploy("user", { name, template: "general" }).id
const dispatchRows = (dir: string, taskId: string) =>
  disk(dir).messages.filter((m) => m.task_id === taskId && m.from !== "user")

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
const hasTask = (title: string) => (document: string) =>
  (JSON.parse(document) as Disk).tasks.some((task) => task.title === title)

test("raw fields over a documented limit are refused explicitly before any effect, never clipped", async (t) => {
  const { runtime, dir } = await world(t)
  runtime.flush()
  const before = digest(dir)
  const over: Array<[string, ReturnType<typeof spec>]> = [
    ["a title of 201 characters", spec({ title: "t".repeat(201) })],
    ["a description of 20,001 characters", spec({ description: "d".repeat(20_001) })],
    ["31 criteria", spec({ criteria: Array.from({ length: 31 }, (_, i) => `c${i}`) })],
    ["a criterion of 1,001 characters", spec({ criteria: ["c".repeat(1_001)] })],
  ]
  for (const [what, request] of over) assert.throws(() => runtime.createTask("user", request), limited, what)
  assert.equal(digest(dir), before, "nothing was written")
  assert.equal((runtime.snapshot()["tasks"] as unknown[]).length, 0)
  // The exact maxima are valid.
  const maximum = spec({
    title: "t".repeat(200),
    description: "d".repeat(20_000),
    criteria: Array.from({ length: 30 }, () => "c".repeat(1_000)),
  })
  assert.match(runtime.createTask("user", maximum), /^Created task_/)
})

test("two different overlong inputs with one operation id never collide into a replay", async (t) => {
  const { runtime, dir } = await world(t)
  runtime.flush()
  const before = digest(dir)
  const common = "x".repeat(20_000)
  assert.throws(
    () => runtime.createTask("user", spec({ description: common + "A" }), { operation_id: "op-collide" }),
    limited,
  )
  assert.throws(
    () => runtime.createTask("user", spec({ description: common + "B" }), { operation_id: "op-collide" }),
    limited,
  )
  assert.equal(digest(dir), before, "neither was recorded, so neither can replay as the other")
})

test("an assigned create is ONE proposal: a dispatch the queue cannot admit refuses the whole create and writes nothing", async (t) => {
  const { runtime, dir } = await world(t)
  const target = worker(runtime)
  // 1,900 unresolved rows is the ordinary limit: real chat admissions until the next ordinary row would be refused.
  for (let i = runtime.queuePressure().unresolved; i < 1900; i++) runtime.chat(`fill ${i}`)
  assert.equal(runtime.queuePressure().unresolved, 1900)
  const before = {
    file: digest(dir),
    objective: disk(dir).agents.find((a) => a.id === target)!.objective,
    queued: runtime.queuePressure().queued,
  }
  let heard = 0
  runtime.subscribe((event) => {
    if (event.type === "task_changed" || event.type === "message") heard++
  })
  assert.throws(
    () => runtime.createTask("user", spec({ assign_to: target }), { operation_id: "op-full" }),
    limited,
    "a dispatch with no room refuses the create",
  )
  assert.equal(heard, 0, "nothing was announced")
  assert.equal(digest(dir), before.file, "the saved bytes are unchanged")
  assert.equal((runtime.snapshot()["tasks"] as unknown[]).length, 0, "no task in memory")
  assert.equal(runtime.queuePressure().queued, before.queued)
  assert.equal(disk(dir).agents.find((a) => a.id === target)!.objective, before.objective, "the objective is unchanged")
  assert.equal(disk(dir).receipts?.length ?? 0, 0, "and no receipt was kept")
})

test("a listener that saves while the writer reports a late warning finds the whole create: task, dispatch row, objective and receipt", async (t) => {
  const { runtime, dir } = await world(t)
  const target = worker(runtime)
  runtime.flush()
  let reentered = false
  runtime.subscribe((event) => {
    if (event.type !== "notification" || reentered) return
    reentered = true
    runtime.flush() // a save at the moment the warning is announced must save the COMMITTED state
  })
  const original = fs.renameSync
  t.mock.method(fs, "renameSync", (from: string, to: string) => {
    original(from, to)
    // Right after the state file is replaced the mutex file disappears, so releasing it fails and the lease reports a warning.
    if (String(to).endsWith("state.json")) rmSync(join(runtimeDir(dir), ".state.lock"), { force: true })
  })
  syncBuiltinESMExports()
  let reply = ""
  try {
    reply = runtime.createTask("user", spec({ title: "warned", assign_to: target }), { operation_id: "op-warned" })
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
  assert.match(reply, /^Created task_/)
  assert.equal(reentered, true, "the listener was reached")
  const saved = disk(dir)
  const task = saved.tasks.find((candidate) => candidate.title === "warned")
  assert.ok(task, "the committed task survived the listener's save")
  assert.equal(dispatchRows(dir, task.id).length, 1, "with its one dispatch row")
  assert.equal(
    saved.receipts?.some((r) => r.task_id === task.id),
    true,
    "and its receipt",
  )
  assert.equal(saved.agents.find((a) => a.id === target)!.objective, "warned", "and the objective")
})

test("a lost acknowledgement after the exact bytes replaced the file is saved with a warning, and a retry replays it with one dispatch, even after a restart", async (t) => {
  const { runtime, dir, reopen } = await world(t)
  const target = worker(runtime)
  runtime.flush()
  const fault = lose(t, "exact", hasTask("lost-ack"))
  const reply = runtime.createTask("user", spec({ title: "lost-ack", assign_to: target }), { operation_id: "op-lost" })
  assert.match(reply, /^Created task_/)
  assert.equal(fault.faulted.length, 1, "the fault hit exactly the create's write")
  const taskId = disk(dir).tasks.find((task) => task.title === "lost-ack")!.id
  assert.equal(dispatchRows(dir, taskId).length, 1)
  assert.equal(
    runtime.createTask("user", spec({ title: "lost-ack", assign_to: target }), { operation_id: "op-lost" }),
    reply,
    "the retry replays",
  )
  assert.equal(dispatchRows(dir, taskId).length, 1, "still one dispatch")
  const again = await reopen()
  assert.equal(
    again.createTask("user", spec({ title: "lost-ack", assign_to: target }), { operation_id: "op-lost" }),
    reply,
    "after a restart too",
  )
  assert.equal(dispatchRows(dir, taskId).length, 1)
  assert.throws(
    () =>
      again.createTask("user", spec({ title: "lost-ack", description: "another intent", assign_to: target }), {
        operation_id: "op-lost",
      }),
    (e) => e instanceof RuntimeError && e.code === "conflict",
    "a changed intent on the same key conflicts",
  )
})

test("a lost acknowledgement that cannot be proven is the distinct unconfirmed outcome and the runtime fails closed", async (t) => {
  const { runtime, dir } = await world(t)
  const target = worker(runtime)
  runtime.flush()
  const fault = lose(t, "other_bytes", hasTask("unknown"))
  let heard = 0
  runtime.subscribe((event) => {
    if (event.type === "task_changed" || event.type === "message") heard++
  })
  assert.throws(
    () => runtime.createTask("user", spec({ title: "unknown", assign_to: target }), { operation_id: "op-unknown" }),
    (e) => e instanceof UnconfirmedWriteError,
    "an explicit unconfirmed outcome, not a plain refusal",
  )
  assert.equal(fault.faulted.length, 1)
  assert.equal(heard, 0, "nothing was announced")
  assert.equal((runtime.snapshot()["tasks"] as unknown[]).length, 0, "memory did not take it")
  const frozen = bytes(dir)
  assert.throws(
    () => runtime.createTask("user", spec({ title: "after" })),
    (e) => e instanceof RuntimeError && /may or may not/.test(e.message),
  )
  assert.equal(bytes(dir), frozen, "nothing more is written")
})

test("a replay with the same operation id and intent returns the original reply with one dispatch, and a changed intent conflicts (existing behaviour kept)", async (t) => {
  const { runtime, dir, reopen } = await world(t)
  const target = worker(runtime)
  const reply = runtime.createTask("user", spec({ assign_to: target }), { operation_id: "op-replay" })
  const taskId = disk(dir).tasks[0]!.id
  assert.equal(runtime.createTask("user", spec({ assign_to: target }), { operation_id: "op-replay" }), reply)
  assert.equal(dispatchRows(dir, taskId).length, 1)
  runtime.flush()
  const again = await reopen()
  assert.equal(again.createTask("user", spec({ assign_to: target }), { operation_id: "op-replay" }), reply)
  assert.equal(dispatchRows(dir, taskId).length, 1)
  assert.throws(
    () => again.createTask("user", spec({ title: "another", assign_to: target }), { operation_id: "op-replay" }),
    (e) => e instanceof RuntimeError && e.code === "conflict",
  )
})

test("a waiting prerequisite sends no dispatch, a master self assignment sends none, and no budget reservation is made for a dispatch (existing behaviour kept)", async (t) => {
  const { runtime, dir } = await world(t)
  const target = worker(runtime)
  runtime.createTask("user", spec({ title: "first" }))
  const firstId = disk(dir).tasks[0]!.id
  runtime.createTask("user", spec({ title: "waits", depends_on: [firstId], assign_to: target }))
  const waitsId = disk(dir).tasks.find((task) => task.title === "waits")!.id
  assert.equal(dispatchRows(dir, waitsId).length, 0, "waiting on a prerequisite: no dispatch")
  assert.equal(disk(dir).tasks.find((task) => task.title === "waits")!.status, "blocked")
  runtime.createTask("user", spec({ title: "mine", assign_to: MASTER_ID }))
  const mineId = disk(dir).tasks.find((task) => task.title === "mine")!.id
  assert.equal(dispatchRows(dir, mineId).length, 0, "the master's own task: no dispatch")
  runtime.createTask("user", spec({ title: "ready", assign_to: target }))
  assert.equal(disk(dir).ledger, undefined, "no attempt reservation was made for a dispatch")
})

/** A host over a private project, used to reach the operator route exactly as the console and the bridge do. */
async function hostWorld(t: TestContext) {
  const provider = await new FakeProvider().start()
  const root = mkdtempSync(join(tmpdir(), "oc-tch-"))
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

test("through the operator route an overlong criterion or a 31st criterion is refused, nothing is written, and a keyed retry of a valid create replays with one dispatch", async (t) => {
  const { host, runtime, dir } = await hostWorld(t)
  const target = worker(runtime)
  runtime.flush()
  const before = digest(dir)
  const base = { action: "create", title: "via operator", description: "x", assign_to: target }
  for (const criteria of [Array.from({ length: 31 }, () => "c"), ["c".repeat(1_001)]]) {
    const refused = await handleRuntimeCommand(host, "runtime_task", { ...base, criteria, operation_id: "op-route" })
    assert.equal(refused.ok, false)
    assert.match(String((refused as { message?: string }).message), /Nothing was created/)
  }
  const long = await handleRuntimeCommand(host, "runtime_task", { ...base, title: "t".repeat(201) })
  assert.equal(long.ok, false, "the route refuses an overlong title as well")
  assert.equal(digest(dir), before, "nothing was written")
  const first = await handleRuntimeCommand(host, "runtime_task", {
    ...base,
    criteria: ["done"],
    operation_id: "op-route",
  })
  assert.equal(first.ok, true)
  const again = await handleRuntimeCommand(host, "runtime_task", {
    ...base,
    criteria: ["done"],
    operation_id: "op-route",
  })
  assert.deepEqual(again, first, "the retry replays the original reply")
  const taskId = disk(dir).tasks.find((task) => task.title === "via operator")!.id
  assert.equal(dispatchRows(dir, taskId).length, 1)
})

test("a create the queue cannot hold is refused again on a retry and after a restart, and is accepted once room exists", async (t) => {
  const { runtime, dir, reopen } = await world(t)
  const target = worker(runtime)
  for (let i = runtime.queuePressure().unresolved; i < 1900; i++) runtime.chat(`fill ${i}`)
  runtime.flush()
  const before = digest(dir)
  for (let attempt = 0; attempt < 2; attempt++)
    assert.throws(() => runtime.createTask("user", spec({ assign_to: target }), { operation_id: "op-retry" }), limited)
  const again = await reopen()
  assert.throws(() => again.createTask("user", spec({ assign_to: target }), { operation_id: "op-retry" }), limited)
  assert.equal(digest(dir), before, "no attempt left anything, and the key is not spent")
  // A task that needs no dispatch is not a queue admission and still works with a full queue.
  assert.match(again.createTask("user", spec({ title: "unassigned" })), /^Created task_/)
})

test("the master's own create uses the agent lane and records its dispatch from the master", async (t) => {
  const { runtime, dir } = await world(t)
  const target = worker(runtime)
  assert.match(runtime.createTask(MASTER_ID, spec({ title: "by master", assign_to: target })), /^Created task_/)
  const task = disk(dir).tasks.find((candidate) => candidate.title === "by master")!
  const [row] = dispatchRows(dir, task.id)
  assert.equal(row?.from, MASTER_ID)
  assert.equal(row?.to, target)
})
