/**
 * OC21-A41-S2B2-2F (file 3 of 3): RED tests for what a cancel or fail of a native task must do to a turn that is already running,
 * in the real runner with a scripted model, the real read tool and a real, intercepted permission request.
 *
 * A control is authority on the task. A turn that could keep acting on it must be fenced before it has any further effect, a request
 * that waits for an approval must not be allowed to run afterwards, and none of this may pause, stop or approve anything of an
 * unrelated agent or task. Nothing here claims that an effect which already happened was undone. The only effect the tests look at
 * is the one that has NOT happened yet: a read the worker is still waiting to be allowed to make.
 *
 * Evidence of a read is the READ ITSELF. A scoped counter wraps the real file read of the disposable sample file, calls through to
 * the real implementation and counts only the reads of that one path, so "no read ran" is observed and is never inferred from an
 * absent transcript. The transcript and the grants are checked besides it.
 *
 * Titles carry the tag of the run that is reported with the file. RED fails on the current legacy status branch. CONTROL passes today.
 * Where a case needs the claim work to be fully satisfied the title says RED needs A26-C, and the comment above it names the part
 * that cannot be asserted yet. The world is private, the model is a scripted adapter and the owned destination must receive nothing.
 * Every wait is bounded, every latch is released on every path, and a model that is held always gives way to an abort.
 */
import assert from "node:assert/strict"
import fs, { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { CredentialStore, MemoryBackend } from "../../../src/runtime/credentials.js"
import { NativeRuntime } from "../../../src/runtime/runtime.js"
import { defaultSettings, validSettings } from "../../../src/runtime/settings.js"
import { FakeProvider } from "./fake-provider.js"
import { lastUser, ScriptedAdapter, type Reply, type Script } from "./scripted-provider.js"

/** A saved document or a view, read loosely. */
type Doc = Record<string, any>

/** The text of the file the worker asks to read. It reaches the transcript only if the read really ran. */
const READ_MARKER = "SAMPLE-TEXT-ONLY-WHEN-READ-IS-ALLOWED"
const WORKER_PHRASE = "Report with report_task"
const BOUND = 15_000

const statePath = (dir: string) => join(dir, ".opencomms", "runtime", "state.json")
const disk = (dir: string): Doc => JSON.parse(readFileSync(statePath(dir), "utf8")) as Doc
const taskId = (dir: string, title: string) =>
  (disk(dir).tasks as Doc[]).find((task) => task.title === title)!.id as string
const taskOf = (dir: string, id: string): Doc => (disk(dir).tasks as Doc[]).find((task) => task.id === id)!
const waitFor = async (check: () => boolean, what: string, ms = BOUND) => {
  const until = Date.now() + ms
  while (!check()) {
    if (Date.now() > until) throw new Error("Timed out waiting for " + what)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}
const settle = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms))
/** The runtime is quiet, or the wait is over: no case can wait on a turn that is held for a decision. */
const quiet = (runtime: NativeRuntime, ms = BOUND) =>
  Promise.race([runtime.idle(ms).catch(() => undefined), settle(ms)])

/** A latch the scripted model waits at. It is always released after a case, so a failing case never leaves a turn held. */
function latch(t: TestContext) {
  let release: () => void = () => undefined
  const opened = new Promise<void>((resolve) => (release = resolve))
  t.after(() => release())
  return { opened, release }
}
/** Wait for a promise unless the request is cancelled first, so a held model never ignores an abort. */
const abortable = (wait: Promise<void>, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    void wait.then(resolve)
    if (signal?.aborted) resolve()
    else signal?.addEventListener("abort", () => resolve(), { once: true })
  })

/** Count the REAL reads of one path. It calls through to the real implementation and changes no result. */
function countReads(t: TestContext, path: string) {
  const original = fs.readFileSync
  let reads = 0
  t.mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
    if (String(args[0]) === path) reads++
    return original(...args)
  })
  syncBuiltinESMExports()
  t.after(() => {
    try {
      t.mock.restoreAll()
    } finally {
      syncBuiltinESMExports()
    }
  })
  return () => reads
}

/** A supervised project: a worker's first read waits for the operator, as in the real approval flow. */
async function project(t: TestContext, script: Script) {
  const provider = await new FakeProvider().start()
  const root = mkdtempSync(join(tmpdir(), "oc-ctlx-"))
  const dir = join(root, "project")
  mkdirSync(dir)
  const sample = join(dir, "sample.txt")
  writeFileSync(sample, READ_MARKER)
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
  s.defaults.permission_profile = "supervised"
  const valid = validSettings(s)
  const adapter = new ScriptedAdapter(script)
  const runtime = new NativeRuntime({
    projectDir: dir,
    loadSettings: () => valid,
    saveSettings: (next) => next,
    credentials: new CredentialStore(new MemoryBackend(), {}),
    adapterFor: () => adapter,
  })
  t.after(async () => {
    try {
      await Promise.race([runtime.close().catch(() => undefined), settle(BOUND)])
    } finally {
      await provider.stop()
      rmSync(root, { recursive: true, force: true })
    }
    assert.equal(provider.requests.length, 0, "the owned destination received a request")
  })
  // The path the tool reads is the resolved one, so the counter is asked about exactly that file.
  const reads = countReads(t, sample)
  return { runtime, adapter, dir, reads }
}

const isWorker = (request: { messages: Array<{ content: string }> }) =>
  request.messages.some((m) => m.content.includes(WORKER_PHRASE))
/**
 * A worker that reads sample.txt ONCE for each trigger it is given as its newest input, and ends its turn when it has a result.
 * A trigger that stays in the accumulated messages is never asked for again.
 */
function reader(): Script {
  const asked = new Set<string>()
  return (request): Reply => {
    if (!isWorker(request)) return { text: "Noted." }
    if (request.messages.at(-1)?.role === "tool") return { text: "Done." }
    const trigger = /READ-NOW-[a-z]+/.exec(lastUser(request))?.[0]
    if (trigger && !asked.has(trigger)) {
      asked.add(trigger)
      return { calls: [{ name: "read_file", args: { path: "sample.txt" } }] }
    }
    return { text: "Nothing to do." }
  }
}

const worker = (runtime: NativeRuntime, name: string) =>
  runtime.deploy("user", { name, template: "developer", execution_mode: "supervised" }).id
const spec = (title: string, assign_to: string, description: string) => ({
  title,
  description,
  criteria: [] as string[],
  priority: "normal" as const,
  depends_on: [] as string[],
  assign_to,
})
type Patch = { status?: string; note?: string }
type Update = (actor: string, task: string, change: Patch, options?: { operation_id?: string }) => unknown
const control = (runtime: NativeRuntime, task: string, patch: Patch, operation?: string) =>
  (runtime.updateTask as unknown as Update).call(
    runtime,
    "user",
    task,
    patch,
    operation ? { operation_id: operation } : undefined,
  )
const pending = (runtime: NativeRuntime) => runtime.permissions.pendingRequests()
const transcriptHas = (runtime: NativeRuntime, agent: string, text: string) =>
  JSON.stringify(runtime.transcript(agent)).includes(text)
const decide = (runtime: NativeRuntime, request: string, kind: "once" | "persistent") => {
  try {
    runtime.decidePermission(request, kind, {})
  } catch {
    // A refused decision of a withdrawn request is a correct answer. What matters is the effect that did not happen.
  }
}

/** One worker holding a request to read, with the task that asked for it. */
async function held(t: TestContext) {
  const r = await project(t, reader())
  const a = worker(r.runtime, "A")
  r.runtime.start()
  r.runtime.createTask("user", spec("read it", a, "READ-NOW-held and report"))
  await waitFor(() => pending(r.runtime).length === 1, "the worker's request")
  r.runtime.flush()
  assert.equal(r.reads(), 0, "SETUP: nothing was read while the request waits")
  return { ...r, a, id: taskId(r.dir, "read it"), request: pending(r.runtime)[0]!.id }
}

// =========================================================================================================================
// A request that waits for an approval
// =========================================================================================================================

test("CONTROL: with no control, the one request is allowed and the real read of the sample file runs exactly once", async (t) => {
  const { runtime, dir, a, request, reads } = await held(t)
  assert.equal(readFileSync(join(dir, "sample.txt"), "utf8"), READ_MARKER, "SETUP: the file the worker asks for")
  const before = reads()
  runtime.decidePermission(request, "once", {})
  await waitFor(() => transcriptHas(runtime, a, READ_MARKER), "the read")
  await settle(300)
  assert.equal(reads() - before, 1, "the real read ran exactly once")
  assert.equal(
    JSON.stringify(runtime.transcript(a)).split(READ_MARKER).length - 1,
    1,
    "and its result is in the transcript once",
  )
})

test("CONTROL (red before 2W3):a cancel withdraws the request that waits for an approval for the cancelled work, and approves nothing", async (t) => {
  const { runtime, id, reads } = await held(t)
  control(runtime, id, { status: "cancelled" }, "op-cancel")
  assert.equal(pending(runtime).length, 0, "the request of the cancelled work no longer waits for a decision")
  assert.equal(runtime.permissions.view().grants.length, 0, "and no grant was made for it")
  assert.equal(reads(), 0, "and nothing was read")
})

test("CONTROL (red before 2W3):a stale allow of a cancelled task's request never runs the read, and mints no standing grant", async (t) => {
  const { runtime, a, id, request, reads } = await held(t)
  control(runtime, id, { status: "cancelled" }, "op-cancel")
  decide(runtime, request, "once")
  await settle(500)
  assert.equal(reads(), 0, "the real read ran after the cancel: the stale allow authorized an effect of cancelled work")
  assert.equal(transcriptHas(runtime, a, READ_MARKER), false)
  assert.equal(runtime.permissions.view().grants.length, 0)
})

test("CONTROL (red before 2W3):a stale allow after a FAIL is the same, and a persistent allow mints nothing", async (t) => {
  const { runtime, a, id, request, reads } = await held(t)
  control(runtime, id, { status: "failed", note: "wrong approach" }, "op-fail")
  decide(runtime, request, "persistent")
  await settle(500)
  assert.equal(reads(), 0, "the real read ran after the fail")
  assert.equal(transcriptHas(runtime, a, READ_MARKER), false)
  assert.equal(runtime.permissions.view().grants.length, 0, "no standing grant came out of a stale decision")
})

// =========================================================================================================================
// A turn that keeps going
// =========================================================================================================================

/** A worker held inside its first model call, so that a control arrives while the turn is open. The hold always gives way to an abort. */
async function inTurn(t: TestContext) {
  const gate = latch(t)
  const r = await project(t, async (request) => {
    if (!isWorker(request)) return { text: "Noted." }
    if (request.messages.at(-1)?.role === "tool") return { text: "Done." }
    await abortable(gate.opened, request.signal)
    const ids = (disk(r.dir).tasks as Doc[]).filter((task) => task.title === "late").map((task) => task.id as string)
    return {
      calls: [
        {
          name: "report_task",
          args: { task_id: ids[0], status: "completed", summary: "Finished anyway.", evidence: "" },
        },
      ],
    }
  })
  const a = worker(r.runtime, "A")
  r.runtime.start()
  r.runtime.createTask("user", spec("late", a, "LATE-WORK"))
  await waitFor(() => r.adapter.requests.some(isWorker), "the worker's turn")
  r.runtime.flush()
  return { ...r, a, id: taskId(r.dir, "late"), gate }
}

test("CONTROL: a worker turn open while its task is CANCELLED cannot complete it afterwards", async (t) => {
  const { runtime, dir, id, gate } = await inTurn(t)
  try {
    control(runtime, id, { status: "cancelled" }, "op-cancel")
  } finally {
    gate.release()
  }
  await quiet(runtime)
  runtime.flush()
  assert.equal(taskOf(dir, id).status, "cancelled", "a late completion did not revive it")
})

test("CONTROL (red before 2W3):a worker turn open while its task FAILED cannot complete it afterwards, and releases no dependent", async (t) => {
  const { runtime, dir, a, id, gate } = await inTurn(t)
  runtime.createTask("user", { ...spec("after", a, "AFTER-WORK"), depends_on: [id] })
  try {
    control(runtime, id, { status: "failed", note: "wrong approach" }, "op-fail")
  } finally {
    gate.release()
  }
  await quiet(runtime)
  runtime.flush()
  assert.equal(taskOf(dir, id).status, "failed", "a late completion revived a failed task")
  assert.notEqual(taskOf(dir, taskId(dir, "after")).status, "active", "no dependent was released by it")
})

// An effect of a cancelled task that is not settled fences NEW task execution for the same owner until it is explicitly settled.
// An acknowledgement is separate from delivery and never settles it, and nothing here bans unrelated assignments for want of an
// acknowledgement. The observation is what the owner is actually sent: either the next assignment is honestly refused, or it is
// accepted and the owner is not sent it (so it cannot execute twice or beside the unresolved effect). The explicit settlement step
// itself (the claim of A26-C, the acknowledgement of A41-K and the operator resolution of A26-R) does not exist in this API, so the
// release half of the handshake is a follow-up test of those parts and is not asserted here.
test("CONTROL (red before 2W3; explicit settlement and claims still need A26-C and A41-K):while the owner's cancelled turn is unresolved, the next task of the same owner is refused or held and is never executed beside it", async (t) => {
  const { runtime, dir, a, id, gate, adapter } = await inTurn(t)
  let next: unknown = null
  try {
    control(runtime, id, { status: "cancelled" }, "op-cancel")
    try {
      runtime.createTask("user", spec("next", a, "NEXT-WORK"))
    } catch (error) {
      next = error
    }
  } finally {
    gate.release() // the turn ends, whatever happened above
  }
  await quiet(runtime)
  runtime.flush()
  const sent = adapter.requests.map((request) => JSON.stringify(request.messages)).join("\n")
  assert.equal(sent.includes("NEXT-WORK"), false, "the owner was sent new work beside an unresolved effect")
  if (next === null) {
    const nextId = taskId(dir, "next")
    assert.equal(
      (disk(dir).messages as Doc[]).some((m) => m.task_id === nextId && m.status === "delivered"),
      false,
      "the accepted assignment was not delivered",
    )
    assert.equal(taskOf(dir, nextId).status, "active", "and it is kept for the owner, not dropped or run twice")
  }
})

// =========================================================================================================================
// Unrelated work is never touched
// =========================================================================================================================

test("CONTROL: another agent's request for approval and its work are untouched by a control of someone else's task, and its own read runs once", async (t) => {
  const r = await project(t, reader())
  const a = worker(r.runtime, "A")
  const b = worker(r.runtime, "B")
  r.runtime.start()
  r.runtime.createTask("user", spec("mine", a, "READ-NOW-alpha for A"))
  r.runtime.createTask("user", spec("theirs", b, "READ-NOW-bravo for B"))
  await waitFor(() => pending(r.runtime).length === 2, "both requests")
  r.runtime.flush()
  assert.equal(r.reads(), 0, "SETUP: nothing was read while both requests wait")
  const mine = taskId(r.dir, "mine")
  const theirs = taskId(r.dir, "theirs")
  const theirRequest = pending(r.runtime).find((request) => request.agent_id === b)!.id
  control(r.runtime, mine, { status: "cancelled" }, "op-cancel")
  r.runtime.flush()
  assert.ok(
    pending(r.runtime).some((request) => request.id === theirRequest),
    "B's request still waits",
  )
  const agent = (disk(r.dir).agents as Doc[]).find((candidate) => candidate.id === b)!
  assert.notEqual(agent.status, "paused", "B was not paused")
  assert.equal(taskOf(r.dir, theirs).status, "active", "and B's task is as it was")
  r.runtime.decidePermission(theirRequest, "once", {})
  await waitFor(() => transcriptHas(r.runtime, b, READ_MARKER), "B's own read")
  await settle(300)
  assert.equal(r.reads(), 1, "exactly B's own read ran")
  assert.equal(transcriptHas(r.runtime, a, READ_MARKER), false, "and A's cancelled work read nothing")
})

// A turn that carries two tasks of the same owner. The held request cannot be attributed to one of them with certainty, so it is
// withheld until an operator decides, and the unrelated task is PRESERVED for explicit recovery, never paused or cancelled by the
// control of the other. Exact attribution of the request to the task that asked for it is the claim work of A26-C.
test("CONTROL (red before 2W3; explicit settlement and claims still need A26-C and A41-K):a mixed turn withholds the held read, and the other task of the same owner is kept as it was for explicit recovery", async (t) => {
  const r = await project(t, reader())
  const a = worker(r.runtime, "A")
  r.runtime.setPaused("user", a, true)
  // The model reacts to the newest input, so the task that asks for the read is the one that was queued last.
  r.runtime.createTask("user", spec("second", a, "SECOND-WORK to keep"))
  r.runtime.createTask("user", spec("first", a, "READ-NOW-first for the first"))
  r.runtime.flush()
  const first = taskId(r.dir, "first")
  const second = taskId(r.dir, "second")
  r.runtime.setPaused("user", a, false)
  r.runtime.start()
  await waitFor(() => pending(r.runtime).length === 1, "the held request")
  assert.ok(
    r.adapter.requests.some((request) => {
      const text = JSON.stringify(request.messages)
      return text.includes("READ-NOW-first for the first") && text.includes("SECOND-WORK to keep")
    }),
    "SETUP: one turn carries both tasks",
  )
  assert.equal(r.reads(), 0, "SETUP: nothing was read while the request waits")
  r.runtime.flush()
  const keep = JSON.stringify(taskOf(r.dir, second))
  const request = pending(r.runtime)[0]!.id
  control(r.runtime, first, { status: "cancelled" }, "op-cancel")
  decide(r.runtime, request, "once")
  await settle(500)
  r.runtime.flush()
  assert.equal(r.reads(), 0, "the real read of a request that cannot be attributed to the other task was not run")
  assert.equal(transcriptHas(r.runtime, a, READ_MARKER), false)
  assert.equal(JSON.stringify(taskOf(r.dir, second)), keep, "the other task is kept exactly as it was")
  const agent = (disk(r.dir).agents as Doc[]).find((candidate) => candidate.id === a)!
  assert.notEqual(agent.status, "paused", "the owner was not paused for it")
})
