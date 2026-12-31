/**
 * OC21-A41-S2B2-2W3: the live fence. A committed control of a task must prevent any further effect of that work in a native turn that is
 * already running, whatever the timing, and must leave everything that is not that work exactly as it was.
 *
 * The cases here are the temporal gaps that the first runner file does not reach: an observer that tries to approve from inside the
 * announcement of the control, an allow decided just before the control while the runner is suspended, a model that ignores its abort
 * and answers with a tool call later, a refused control (it leaves the approval and the turn alone), a control whose outcome cannot be
 * confirmed (it grants nothing), a restart before anything is released (nothing new runs and a retry is refused), an urgent input
 * taken into an open turn, a task of the same owner that is not in the turn, and an owner whose cancelled work never reached it.
 *
 * Evidence of a read is the READ ITSELF: a scoped counter wraps the real file read of the disposable sample file, calls through to the
 * real implementation and counts only that path. The transcript, the grants and the pending requests are checked besides it.
 * Isolated scripted adapters, an owned destination that must receive nothing, hard bounds on every wait, and every latch released on
 * every path (and a model that is held always gives way to an abort unless a case says it ignores it).
 */
import assert from "node:assert/strict"
import fs, { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { CredentialStore, MemoryBackend } from "../../../src/runtime/credentials.js"
import { MASTER_ID, NativeRuntime, RuntimeError, UnconfirmedWriteError } from "../../../src/runtime/runtime.js"
import { defaultSettings, validSettings } from "../../../src/runtime/settings.js"
import { FakeProvider } from "./fake-provider.js"
import { isMaster, lastUser, ScriptedAdapter, type Reply, type Script } from "./scripted-provider.js"
import { closeAndSeed, type SeedStep } from "./task-report-fixture.js"

/** A saved document or a view, read loosely. */
type Doc = Record<string, any>

const READ_MARKER = "SAMPLE-TEXT-ONLY-WHEN-READ-IS-ALLOWED"
const BOUND = 15_000

const statePath = (dir: string) => join(dir, ".opencomms", "runtime", "state.json")
const disk = (dir: string): Doc => JSON.parse(readFileSync(statePath(dir), "utf8")) as Doc
const taskId = (dir: string, title: string) =>
  (disk(dir).tasks as Doc[]).find((task) => task.title === title)!.id as string
const taskOf = (dir: string, id: string): Doc => (disk(dir).tasks as Doc[]).find((task) => task.id === id)!
const agentOf = (dir: string, id: string): Doc => (disk(dir).agents as Doc[]).find((agent) => agent.id === id)!
const waitFor = async (check: () => boolean, what: string, ms = BOUND) => {
  const until = Date.now() + ms
  while (!check()) {
    if (Date.now() > until) throw new Error("Timed out waiting for " + what)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}
const settle = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms))

function latch(t: TestContext) {
  let release: () => void = () => undefined
  const opened = new Promise<void>((resolve) => (release = resolve))
  t.after(() => release())
  return { opened, release }
}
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

async function project(t: TestContext, script: Script) {
  const provider = await new FakeProvider().start()
  const root = mkdtempSync(join(tmpdir(), "oc-ctll-"))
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
  const opened: NativeRuntime[] = []
  const make = () => {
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
      for (const runtime of [...opened].reverse())
        await Promise.race([runtime.close().catch(() => undefined), settle(BOUND)])
    } finally {
      await provider.stop()
      rmSync(root, { recursive: true, force: true })
    }
    assert.equal(provider.requests.length, 0, "the owned destination received a request")
  })
  const reads = countReads(t, sample)
  return {
    runtime: first,
    adapter,
    dir,
    reads,
    /** A restart of the same project: the earlier runtime is closed first. */
    async reopen(steps: SeedStep[] = []) {
      await closeAndSeed(opened.at(-1)!, statePath(dir), steps)
      return make()
    },
  }
}

/** A worker is whoever is not the master: its work does not always carry the report phrase (a message, a review, a continuation). */
const isWorker = (request: Parameters<typeof isMaster>[0]) => !isMaster(request)
const lastIsTool = (request: { messages: Array<{ role: string }> }) => request.messages.at(-1)?.role === "tool"
const readCall = { calls: [{ name: "read_file", args: { path: "sample.txt" } }] }

/** Reads sample.txt ONCE for each trigger that is its newest input, and ends its turn with the result. */
function reader(): Script {
  const asked = new Set<string>()
  return (request): Reply => {
    if (!isWorker(request)) return { text: "Noted." }
    if (lastIsTool(request)) return { text: "Done." }
    const trigger = /READ-NOW-[a-z]+/.exec(lastUser(request))?.[0]
    if (trigger && !asked.has(trigger)) {
      asked.add(trigger)
      return readCall
    }
    return { text: "Nothing to do." }
  }
}

const worker = (runtime: NativeRuntime, name: string) =>
  runtime.deploy("user", { name, template: "developer", execution_mode: "supervised" }).id
const spec = (title: string, assign_to: string, description: string, priority: "normal" | "urgent" = "normal") => ({
  title,
  description,
  criteria: [] as string[],
  priority,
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
const interruptions = (runtime: NativeRuntime, agent: string) =>
  (runtime.interruptionViews(agent) as Array<{ id: string; decision: unknown }>).filter((r) => r.decision === null)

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
// Temporal gaps around the approval
// =========================================================================================================================

test("CONTROL (red before 2W3):an observer that tries to approve from inside the announcement of the control is too late: nothing is read and nothing is granted", async (t) => {
  const { runtime, id, request, reads } = await held(t)
  const tried: string[] = []
  const stop = runtime.subscribe((event) => {
    if (event.type === "task_changed" || event.type === "permission_decided") {
      tried.push(event.type)
      decide(runtime, request, "once")
    }
  })
  try {
    control(runtime, id, { status: "cancelled" }, "op-observer")
  } finally {
    stop()
  }
  await settle(500)
  assert.ok(tried.length > 0, "SETUP: the observer heard the control and tried")
  assert.equal(reads(), 0, "the observer's approval ran the real read of cancelled work")
  assert.equal(runtime.permissions.view().grants.length, 0)
})

test("CONTROL (red before 2W3):an allow decided just BEFORE the control, while the runner is suspended, does not run the read", async (t) => {
  const { runtime, a, id, request, reads } = await held(t)
  runtime.decidePermission(request, "once", {}) // granted: the runner resumes only after this tick
  control(runtime, id, { status: "failed", note: "wrong approach" }, "op-late")
  await settle(600)
  assert.equal(reads(), 0, "the approval that was granted a tick earlier still ran the real read")
  assert.equal(transcriptHas(runtime, a, READ_MARKER), false)
})

test("CONTROL (red before 2W3):a model that ignores its abort and answers later with a tool call is fenced: no request, no read", async (t) => {
  const gate = latch(t)
  const r = await project(t, async (request) => {
    if (!isWorker(request)) return { text: "Noted." }
    if (lastIsTool(request)) return { text: "Done." }
    await gate.opened // this model ignores an abort on purpose
    return readCall
  })
  const a = worker(r.runtime, "A")
  r.runtime.start()
  r.runtime.createTask("user", spec("work", a, "READ-NOW-late"))
  await waitFor(() => r.adapter.requests.some(isWorker), "the worker's model call")
  r.runtime.flush()
  const id = taskId(r.dir, "work")
  control(r.runtime, id, { status: "cancelled" }, "op-ignored")
  gate.release()
  await settle(700)
  assert.equal(pending(r.runtime).length, 0, "no request was made from the late answer")
  assert.equal(r.reads(), 0, "and nothing was read")
})

test("CONTROL (a refusal leaves everything alone): a refused control leaves the approval pending and the turn running, and the allow then reads once", async (t) => {
  const { runtime, a, id, request, reads } = await held(t)
  const refused = (() => {
    try {
      control(runtime, id, { status: "cancelled", note: "x".repeat(4_001) }, "op-too-long")
      return null
    } catch (error) {
      return error
    }
  })()
  assert.ok(refused instanceof RuntimeError && refused.code === "limit", `a typed refusal, not ${String(refused)}`)
  assert.deepEqual(
    pending(runtime).map((entry) => entry.id),
    [request],
    "the approval still waits, unchanged",
  )
  assert.equal((runtime.snapshot()["tasks"] as Doc[]).find((task) => task.id === id)!.status, "active")
  const before = reads()
  runtime.decidePermission(request, "once", {})
  await waitFor(() => transcriptHas(runtime, a, READ_MARKER), "the read")
  await settle(300)
  assert.equal(reads() - before, 1, "the turn went on and the real read ran exactly once")
})

/** Make the next write fail before the replacement: a definite refusal that is neither saved nor unconfirmed. */
function refuseNextWrite(runtime: NativeRuntime): () => void {
  const lease = (runtime as unknown as { lease: { fenced: (fn: () => void, retries?: number) => void } }).lease
  const original = lease.fenced.bind(lease)
  let armed = true
  lease.fenced = (fn, retries) => {
    if (!armed) return original(fn, retries)
    armed = false
    throw new Error("disk went away")
  }
  return () => {
    armed = false
    lease.fenced = original
  }
}

test("CONTROL (a real write refusal): a definite refusal of the write leaves the approval pending and unchanged, and it still authorizes its original read once", async (t) => {
  const { runtime, a, id, request, reads } = await held(t)
  const restore = refuseNextWrite(runtime)
  let refused: unknown = null
  try {
    control(runtime, id, { status: "cancelled" }, "op-io")
  } catch (error) {
    refused = error
  } finally {
    restore()
  }
  assert.ok(
    refused instanceof Error && !(refused instanceof UnconfirmedWriteError),
    `an I/O refusal, not ${String(refused)}`,
  )
  assert.deepEqual(
    pending(runtime).map((entry) => entry.id),
    [request],
    "the approval is unchanged",
  )
  assert.equal(interruptions(runtime, a).length, 0, "and no turn was interrupted")
  assert.equal((runtime.snapshot()["tasks"] as Doc[]).find((task) => task.id === id)!.status, "active")
  runtime.decidePermission(request, "once", {})
  await waitFor(() => transcriptHas(runtime, a, READ_MARKER), "the original read")
  await settle(300)
  assert.equal(reads(), 1, "the original sample read ran exactly once")
})

test("CONTROL (already held by the ownership fence): a control whose outcome cannot be confirmed grants nothing: even a late STANDING decision mints no grant and no rule through the real permission manager", async (t) => {
  const { runtime, id, request, reads } = await held(t)
  const rulesBefore = JSON.stringify(runtime.permissions.view().rules)
  const original = fs.renameSync
  let fired = false
  t.mock.method(fs, "renameSync", (from: string, to: string) => {
    if (!String(to).endsWith("state.json") || fired || !/"status":"cancelled"/.test(readFileSync(String(from), "utf8")))
      return original(from, to)
    fired = true
    original(from, to)
    throw new Error("the acknowledgement was lost")
  })
  syncBuiltinESMExports()
  ;(runtime as unknown as { confirmWrite: () => string }).confirmWrite = () => "unknown"
  assert.throws(() => control(runtime, id, { status: "cancelled" }, "op-unknown-standing"), UnconfirmedWriteError)
  assert.equal(fired, true, "SETUP: the replacement happened and the readback proves nothing")
  for (const kind of ["persistent", "session", "scope"] as const) {
    try {
      runtime.decidePermission(request, kind, {})
    } catch {
      // refused is the right answer
    }
  }
  await settle(600)
  assert.equal(reads(), 0, "no read ran")
  assert.equal(runtime.permissions.view().grants.length, 0, "no grant was minted")
  assert.equal(JSON.stringify(runtime.permissions.view().rules), rulesBefore, "and no persistent rule was added")
})

test("CONTROL (positive hold): a control whose outcome cannot be confirmed grants nothing: the pending approval cannot be used to read while the owner is frozen", async (t) => {
  const { runtime, id, request, reads } = await held(t)
  // The replacement happens and the readback proves nothing: neither saved nor refused, so nothing may act on it.
  const original = fs.renameSync
  let fired = false
  t.mock.method(fs, "renameSync", (from: string, to: string) => {
    if (!String(to).endsWith("state.json") || fired || !/"status":"cancelled"/.test(readFileSync(String(from), "utf8")))
      return original(from, to)
    fired = true
    original(from, to)
    throw new Error("the acknowledgement was lost")
  })
  syncBuiltinESMExports()
  ;(runtime as unknown as { confirmWrite: () => string }).confirmWrite = () => "unknown"
  let error: unknown = null
  try {
    control(runtime, id, { status: "cancelled" }, "op-unknown")
  } catch (caught) {
    error = caught
  }
  assert.equal(fired, true, "SETUP: the replacement happened and the readback proves nothing")
  assert.ok(error instanceof UnconfirmedWriteError, `a distinct unconfirmed answer, not ${String(error)}`)
  decide(runtime, request, "once")
  await settle(600)
  assert.equal(reads(), 0, "an unconfirmed decision never lets the pending approval run its read")
  assert.equal(runtime.permissions.view().grants.length, 0)
})

// =========================================================================================================================
// Restart, new work and retry
// =========================================================================================================================

test("CONTROL (red before 2W3):after a fenced turn and a restart nothing new runs for the owner until it is decided, and a retry of the controlled turn is refused", async (t) => {
  const { runtime, adapter, dir, a, id, reads } = await held(t)
  control(runtime, id, { status: "cancelled" }, "op-restart")
  await waitFor(() => interruptions(runtime, a).length === 1, "the fenced turn to be recorded as interrupted")
  runtime.createTask("user", spec("next", a, "READ-NOW-next NEXT-WORK"))
  runtime.flush()
  assert.equal(taskOf(dir, taskId(dir, "next")).status, "active", "SETUP: the next task is accepted and held")
  assert.equal(reads(), 0)
  await settle(300)
  const sentBefore = adapter.requests.map((request) => JSON.stringify(request.messages)).join("\n")
  assert.equal(sentBefore.includes("NEXT-WORK"), false, "nothing new ran beside the unresolved turn")
  // A restart of the same project changes nothing about that.
  await runtime.close().catch(() => undefined)
  const again = new NativeRuntime({
    projectDir: dir,
    loadSettings: () => runtime.currentSettings(),
    saveSettings: (next) => next,
    credentials: new CredentialStore(new MemoryBackend(), {}),
    adapterFor: () => adapter,
  })
  t.after(async () => void (await again.close().catch(() => undefined)))
  again.start()
  await settle(700)
  const sent = adapter.requests.map((request) => JSON.stringify(request.messages)).join("\n")
  assert.equal(sent.includes("NEXT-WORK"), false, "and after a restart nothing new ran either")
  assert.equal(again.permissions.pendingRequests().length, 0, "no request was made")
  assert.equal(reads(), 0)
  const open = interruptions(again, a)
  assert.ok(open.length >= 1, "the interrupted turn still waits for an explicit decision")
  assert.throws(
    () => again.recoverInterruption(a, open[0]!.id, "retry"),
    (error) => error instanceof RuntimeError && error.code === "conflict",
    "a retry would replay controlled work and is refused",
  )
})

// =========================================================================================================================
// What is NOT fenced
// =========================================================================================================================

test("CONTROL (unrelated work stays): a task of the same owner that is NOT in the open turn is cancelled and its row retired while the turn goes on", async (t) => {
  const { runtime, dir, a, request, reads } = await held(t)
  runtime.createTask("user", spec("other", a, "READ-NOW-other for later"))
  runtime.flush()
  const other = taskId(dir, "other")
  const row = taskOf(dir, other).assignment.dispatch as string
  assert.equal(
    (disk(dir).messages as Doc[]).find((m) => m.id === row)!.status,
    "queued",
    "SETUP: it waits behind the open turn",
  )
  control(runtime, other, { status: "cancelled" }, "op-other")
  runtime.flush()
  assert.equal((disk(dir).messages as Doc[]).find((m) => m.id === row)!.status, "dropped", "its row is retired")
  assert.deepEqual(
    pending(runtime).map((entry) => entry.id),
    [request],
    "the open turn's approval was not touched",
  )
  assert.notEqual(agentOf(dir, a).status, "paused")
  runtime.decidePermission(request, "once", {})
  await waitFor(() => reads() === 1, "the owner's own read")
  await settle(300)
  assert.equal(reads(), 1, "the owner's turn ran its own read exactly once")
})

test("CONTROL (never reached the owner): cancelling work that was never delivered wedges nothing, and the owner then runs other work", async (t) => {
  const r = await project(t, reader())
  const a = worker(r.runtime, "A")
  r.runtime.setPaused("user", a, true)
  r.runtime.createTask("user", spec("never", a, "READ-NOW-never for nobody"))
  r.runtime.flush()
  const never = taskId(r.dir, "never")
  control(r.runtime, never, { status: "cancelled" }, "op-never")
  r.runtime.flush()
  r.runtime.setPaused("user", a, false)
  r.runtime.start()
  r.runtime.createTask("user", spec("real", a, "READ-NOW-real for the owner"))
  await waitFor(() => pending(r.runtime).length === 1, "the owner's request for its real work")
  assert.equal(interruptions(r.runtime, a).length, 0, "nothing is waiting for a decision")
  r.runtime.decidePermission(pending(r.runtime)[0]!.id, "once", {})
  await waitFor(() => r.reads() === 1, "the read")
  await settle(300)
  assert.equal(r.reads(), 1, "exactly the real work's read ran")
  const sent = r.adapter.requests.map((request) => JSON.stringify(request.messages)).join("\n")
  assert.equal(sent.includes("for nobody"), false, "the cancelled work was never sent")
})

// =========================================================================================================================
// An urgent input taken into the open turn
// =========================================================================================================================

test("CONTROL (red before 2W3):an urgent task taken into an open turn is part of what the control fences, and the first task of the turn is kept for an explicit decision", async (t) => {
  const gate = latch(t)
  let calls = 0
  const r = await project(t, async (request) => {
    if (!isWorker(request)) return { text: "Noted." }
    calls++
    if (calls === 1) return readCall // the first task asks to read: the request waits
    if (calls === 2) {
      await abortable(gate.opened, request.signal) // the step that carries the urgent input is held
      return readCall // and, if it were let go, would read again
    }
    return { text: "Done." }
  })
  const a = worker(r.runtime, "A")
  r.runtime.start()
  r.runtime.createTask("user", spec("first", a, "FIRST-WORK READ-NOW-first"))
  await waitFor(() => pending(r.runtime).length === 1, "the first request")
  r.runtime.createTask("user", spec("urgent", a, "URGENT-WORK", "urgent"))
  r.runtime.flush()
  const first = taskId(r.dir, "first")
  const urgent = taskId(r.dir, "urgent")
  const keep = JSON.stringify(taskOf(r.dir, first))
  r.runtime.decidePermission(pending(r.runtime)[0]!.id, "once", {})
  await waitFor(() => calls >= 2, "the step that carries the urgent input")
  assert.ok(
    r.adapter.requests.some((request) => JSON.stringify(request.messages).includes("URGENT-WORK")),
    "SETUP: the urgent input was taken into the open turn",
  )
  assert.equal(r.reads(), 1, "SETUP: only the first request was read")
  control(r.runtime, urgent, { status: "cancelled" }, "op-urgent")
  gate.release()
  await settle(700)
  assert.equal(pending(r.runtime).length, 0, "no request was made from the held step")
  assert.equal(r.reads(), 1, "nothing more was read")
  r.runtime.flush()
  assert.equal(JSON.stringify(taskOf(r.dir, first)), keep, "the other task of the turn is kept exactly as it was")
  assert.ok(interruptions(r.runtime, a).length >= 1, "and the turn waits for an explicit decision")
  assert.notEqual(agentOf(r.dir, a).status, "paused", "the owner was not paused")
})

// =========================================================================================================================
// C2: what is work on a task, and what is only talk about it
// =========================================================================================================================

/** Reads once for each trigger it is given, and also once for a retry continuation (which names its interruption). */
function retrier(): Script {
  const asked = new Set<string>()
  return (request): Reply => {
    if (!isWorker(request)) return { text: "Noted." }
    if (lastIsTool(request)) return { text: "Done." }
    const user = lastUser(request)
    const key =
      /READ-NOW-[a-z]+/.exec(user)?.[0] ??
      (user.includes("An earlier turn of yours was interrupted")
        ? "RETRY-" + (/int_[0-9a-f]{20}/.exec(user)?.[0] ?? "")
        : undefined)
    if (key && !asked.has(key)) {
      asked.add(key)
      return readCall
    }
    return { text: "Nothing to do." }
  }
}

/** Prove the exact row is being handled, even when the same agent received unrelated notifications. */
function assertInTurn(dir: string, task: string, from: string, to: string, text: string): void {
  const saved = disk(dir)
  const rows = (saved.messages as Doc[]).filter(
    (m) => m.task_id === task && m.from === from && m.to === to && m.content.includes(text),
  )
  assert.equal(rows.length, 1)
  assert.equal(rows[0]!.status, "delivered")
  const turn = (saved.turns as Doc[]).find((entry) => entry.agent_id === to)
  assert.ok(turn?.triggers.includes(rows[0]!.id), "the open turn contains the exact delivered row")
}

test("CONTROL (red before 2W3):a worker's report about a cancelled task, delivered to the master, is not work of the master: its turn is not fenced or interrupted", async (t) => {
  const gate = latch(t)
  const r = await project(t, async (request) => {
    if (isWorker(request)) return { text: "Nothing to do." }
    await abortable(gate.opened, request.signal) // the master's turn is held while the control arrives
    return { text: "Noted." }
  })
  const a = worker(r.runtime, "A")
  r.runtime.setPaused("user", a, true)
  r.runtime.createTask("user", spec("subject", a, "SUBJECT-WORK"))
  r.runtime.flush()
  const id = taskId(r.dir, "subject")
  const runtime = await r.reopen([
    { kind: "report", agent: a, task: id, status: "in_progress", summary: "progress on it", evidence: "" },
  ])
  runtime.start()
  await waitFor(() => r.adapter.requests.some((request) => !isWorker(request)), "the master's turn")
  assertInTurn(r.dir, id, a, MASTER_ID, "progress on it")
  control(runtime, id, { status: "cancelled" }, "op-report")
  await settle(300)
  assert.equal(interruptions(runtime, MASTER_ID).length, 0, "the master's turn was not interrupted by a report")
  assert.notEqual(runtime.agent(MASTER_ID)!.status, "blocked", "and the master was not stopped")
  gate.release()
  await settle(500)
  assert.notEqual(runtime.agent(MASTER_ID)!.status, "blocked")
  assert.equal(interruptions(runtime, MASTER_ID).length, 0)
})

test("CONTROL (red before 2W3):a correlated direct message about a cancelled task is talk, not work: the receiver's request stays and its read runs", async (t) => {
  const r = await project(t, reader())
  const a = worker(r.runtime, "A")
  const b = worker(r.runtime, "B")
  r.runtime.setPaused("user", a, true)
  r.runtime.createTask("user", spec("subject", a, "SUBJECT-WORK"))
  r.runtime.flush()
  const id = taskId(r.dir, "subject")
  r.runtime.start()
  r.runtime.sendMessage(MASTER_ID, b, "READ-NOW-peer please look at the sample", "normal", null, id)
  await waitFor(() => pending(r.runtime).length === 1, "the peer's request")
  const request = pending(r.runtime)[0]!.id
  control(r.runtime, id, { status: "cancelled" }, "op-peer")
  await settle(300)
  assert.deepEqual(
    pending(r.runtime).map((entry) => entry.id),
    [request],
    "the peer's approval was not withdrawn",
  )
  assert.equal(interruptions(r.runtime, b).length, 0)
  r.runtime.decidePermission(request, "once", {})
  await waitFor(() => r.reads() === 1, "the peer's own read")
  await settle(300)
  assert.equal(r.reads(), 1, "the real read ran exactly once")
})

test("CONTROL (positive, already fenced): review work is work: a verifier's turn on a task that is then cancelled is fenced, its request withdrawn and nothing read", async (t) => {
  const r = await project(t, reader())
  const a = worker(r.runtime, "A")
  const b = worker(r.runtime, "B")
  r.runtime.setPaused("user", a, true)
  r.runtime.createTask("user", spec("subject", a, "READ-NOW-verify the result"))
  r.runtime.flush()
  const id = taskId(r.dir, "subject")
  const runtime = await r.reopen([
    { kind: "report", agent: a, task: id, status: "completed", summary: "done", evidence: "evidence" },
    { kind: "review", task: id, verifier: b },
  ])
  runtime.start()
  await waitFor(() => pending(runtime).length === 1, "the verifier's request")
  assertInTurn(r.dir, id, "runtime", b, "READ-NOW-verify")
  const [request] = pending(runtime)
  assert.equal(request!.agent_id, b)
  assert.equal(request!.tool, "read_file")
  assert.equal(request!.scope, "sample.txt")
  assert.equal(r.reads(), 0, "SETUP: nothing was read while it waits")
  control(runtime, id, { status: "cancelled" }, "op-review")
  await settle(500)
  assert.equal(pending(runtime).length, 0, "the verifier's request was withdrawn")
  assert.equal(r.reads(), 0, "and nothing was read")
  assert.ok(interruptions(runtime, b).length >= 1, "its turn waits for an explicit decision")
  runtime.flush()
  assert.notEqual(taskOf(r.dir, id).verification.status, "pending", "the review is withdrawn, never decided")
})

/** A turn of A on a task, interrupted by a stop, and the operator's id of that interruption. */
async function interrupted(t: TestContext, title: string) {
  const r = await project(t, retrier())
  const a = worker(r.runtime, "A")
  r.runtime.start()
  r.runtime.createTask("user", spec(title, a, `READ-NOW-${title} and report`))
  await waitFor(() => pending(r.runtime).length === 1, "the first request")
  r.runtime.flush()
  const id = taskId(r.dir, title)
  r.runtime.emergencyStop()
  await waitFor(() => interruptions(r.runtime, a).length === 1, "the interruption")
  return { ...r, a, id, interruption: interruptions(r.runtime, a)[0]!.id }
}

test("CONTROL (red before 2W3):a retry continuation that was already DELIVERED when the task is cancelled is fenced through the interruption it names", async (t) => {
  const { runtime, a, id, interruption, reads } = await interrupted(t, "held")
  runtime.resumeProject()
  runtime.setPaused("user", a, false)
  runtime.recoverInterruption(a, interruption, "retry")
  await waitFor(() => pending(runtime).length === 1, "the continuation's request")
  assert.equal(reads(), 0, "SETUP: nothing was read yet")
  control(runtime, id, { status: "cancelled" }, "op-delivered-retry")
  await settle(500)
  assert.equal(pending(runtime).length, 0, "the continuation's request was withdrawn")
  assert.equal(reads(), 0, "and nothing was read")
  assert.ok(interruptions(runtime, a).length >= 1, "the continuation turn waits for an explicit decision")
})

test("CONTROL (red before 2W3):a retry continuation that is still QUEUED, across a restart, is retired by the control and never dispatched", async (t) => {
  const { runtime, dir, a, id, interruption, reads, adapter, reopen } = await interrupted(t, "held")
  runtime.flush()
  const again = await reopen() // not started: the continuation will be queued and woken by nobody
  again.resumeProject()
  again.setPaused("user", a, false)
  again.recoverInterruption(a, interruption, "retry")
  again.flush()
  const row = (disk(dir).messages as Doc[]).find((m) => m.interruption_id === interruption)!
  assert.equal(row.status, "queued", "SETUP: the continuation is queued")
  control(again, id, { status: "cancelled" }, "op-queued-retry")
  again.flush()
  assert.equal(
    (disk(dir).messages as Doc[]).find((m) => m.id === row.id)!.status,
    "dropped",
    "the continuation of the cancelled work is retired",
  )
  again.start()
  await settle(700)
  assert.equal(again.permissions.pendingRequests().length, 0, "no request was made")
  assert.equal(reads(), 0)
  const sent = adapter.requests.map((request) => JSON.stringify(request.messages)).join("\n")
  assert.equal(sent.includes("An earlier turn of yours was interrupted"), false, "the continuation was never sent")
})

test("CONTROL (negative): an interruption of unrelated work is still retried normally while another task is cancelled", async (t) => {
  const r = await project(t, retrier())
  const a = worker(r.runtime, "A")
  const b = worker(r.runtime, "B")
  r.runtime.setPaused("user", b, true)
  r.runtime.createTask("user", spec("other", b, "OTHER-WORK"))
  r.runtime.flush()
  control(r.runtime, taskId(r.dir, "other"), { status: "cancelled" }, "op-other")
  r.runtime.start()
  r.runtime.createTask("user", spec("unrelated", a, "READ-NOW-unrelated and report"))
  await waitFor(() => pending(r.runtime).length === 1, "the first request")
  r.runtime.emergencyStop()
  await waitFor(() => interruptions(r.runtime, a).length === 1, "the interruption")
  const open = interruptions(r.runtime, a)[0]!.id
  r.runtime.resumeProject()
  r.runtime.setPaused("user", a, false)
  r.runtime.recoverInterruption(a, open, "retry") // not refused: it is not work on the cancelled task
  await waitFor(() => pending(r.runtime).length === 1, "the continuation's request")
  r.runtime.decidePermission(pending(r.runtime)[0]!.id, "once", {})
  await waitFor(() => r.reads() === 1, "the continuation's read")
  await settle(300)
  assert.equal(r.reads(), 1, "the unrelated work's continuation ran its own read once")
})

test("CONTROL (already true): declining the interrupted turn settles nothing: the control and its effects are unchanged and the cancelled work is never run again", async (t) => {
  const { runtime, dir, adapter, a, id, request } = await held(t)
  void request
  control(runtime, id, { status: "cancelled" }, "op-decline")
  await waitFor(() => interruptions(runtime, a).length === 1, "the fenced turn to be recorded")
  runtime.flush()
  const before = JSON.stringify(taskOf(dir, id).control)
  const calls = adapter.requests.length
  const open = interruptions(runtime, a)[0]!.id
  runtime.recoverInterruption(a, open, "decline")
  runtime.flush()
  await settle(500)
  assert.equal(JSON.stringify(taskOf(dir, id).control), before, "the control and its effects are exactly as they were")
  assert.equal(taskOf(dir, id).status, "cancelled")
  assert.equal(adapter.requests.length, calls, "nothing of the cancelled work was run again")
})

test("CONTROL (red before 2W3):a storage failure while a waiting request is cancelled is contained: the control still returns as committed and the owner is not left suspended", async (t) => {
  const { runtime, dir, a, id, reads } = await held(t)
  const permissions = runtime.permissions as unknown as { audit: (...args: unknown[]) => void }
  const original = permissions.audit.bind(permissions)
  permissions.audit = () => {
    throw new Error("the audit disk failed")
  }
  let reply: unknown
  let failure: unknown = null
  try {
    reply = control(runtime, id, { status: "cancelled" }, "op-audit")
  } catch (error) {
    failure = error
  } finally {
    permissions.audit = original
  }
  assert.equal(failure, null, `a committed control is never reported as failed: ${String(failure)}`)
  assert.equal(typeof reply, "string")
  await waitFor(() => interruptions(runtime, a).length === 1, "the owner's turn to end")
  runtime.flush()
  assert.equal(taskOf(dir, id).status, "cancelled")
  assert.equal(reads(), 0)
})

// =========================================================================================================================
// C2A: a continuation whose origin cannot be proven fails closed before any call
// =========================================================================================================================

const msgId = "msg_" + "c".repeat(20)
const intId = "int_" + "e".repeat(20)
const continuation = (to: string, interruption: string): Doc => ({
  id: msgId,
  from: "runtime",
  to,
  content: `An earlier turn of yours was interrupted (${interruption}, stop). An operator asked you to continue. Its effects may be partial or unknown.`,
  priority: "normal",
  created_at: Date.now() + 1,
  hops: 0,
  reply_to: null,
  task_id: null,
  requires_ack: false,
  status: "queued",
  delivered_at: null,
  acked_at: null,
  interruption_id: interruption,
})
const retryRecord = (agent: string, over: Doc = {}): Doc => ({
  id: intId,
  agent_id: agent,
  turn_id: "trn_" + "d".repeat(20),
  triggers: [],
  at: Date.now(),
  cause: "stop",
  effect: { provider: "not_sent", steps: 0, tools_resolved: 0, tools_not_started: 0, tools_unknown: 0 },
  decision: { choice: "retry", at: Date.now(), item: msgId },
  ...over,
})

/** A project that already holds a cancelled task, closed and saved, so an older store can be written by hand and reopened. */
async function controlled(t: TestContext) {
  const r = await project(t, retrier())
  const a = worker(r.runtime, "A")
  const b = worker(r.runtime, "B")
  r.runtime.createTask("user", { ...spec("done", a, "DONE-WORK"), assign_to: null as unknown as string })
  r.runtime.flush()
  control(r.runtime, taskId(r.dir, "done"), { status: "cancelled" }, "op-base")
  r.runtime.flush()
  await Promise.race([r.runtime.close().catch(() => undefined), settle(BOUND)])
  return { ...r, a, b }
}
async function written(r: Awaited<ReturnType<typeof controlled>>, edit: (doc: Doc) => void) {
  const doc = disk(r.dir)
  edit(doc)
  writeFileSync(statePath(r.dir), JSON.stringify(doc) + "\n")
  return r.reopen()
}

const UNPROVEN: Array<[string, (agent: string, other: string) => Doc | null]> = [
  ["its interruption record is missing (an older store, or one that history pressure removed)", () => null],
  ["its interruption record belongs to another agent", (_agent, other) => retryRecord(other)],
  [
    "its interruption record was declined, not retried",
    (agent) => retryRecord(agent, { decision: { choice: "decline", at: 1, item: null } }),
  ],
  [
    "its interruption record names another row as the retry it granted",
    (agent) => retryRecord(agent, { decision: { choice: "retry", at: 1, item: "msg_" + "9".repeat(20) } }),
  ],
  [
    "its interruption record names the continuation itself as the turn it continues (a cycle)",
    (agent) => retryRecord(agent, { triggers: [msgId] }),
  ],
  [
    "its interruption record names a row that is not retained",
    (agent) => retryRecord(agent, { triggers: ["msg_" + "8".repeat(20)] }),
  ],
]
for (const [what, record] of UNPROVEN) {
  test(`CONTROL (red before 2W3):${what}: after a restart the continuation is held before any call, with an honest reason, and is not retried implicitly`, async (t) => {
    const r = await controlled(t)
    const runtime = await written(r, (doc) => {
      ;(doc.messages as Doc[]).push(continuation(r.a, intId))
      const made = record(r.a, r.b)
      if (made) doc.interruptions = [made]
    })
    runtime.start()
    await settle(800)
    assert.equal(
      r.adapter.requests.filter(isWorker).length,
      0,
      "a model call was made for a continuation whose origin cannot be proven",
    )
    assert.equal(pending(runtime).length, 0)
    assert.equal(r.reads(), 0)
    assert.ok(interruptions(runtime, r.a).length >= 1, "the turn waits for an explicit decision")
    assert.match(
      String(runtime.agent(r.a)!.status_detail),
      /cannot be (shown|established|proven)|origin|continuation/i,
      "with a reason",
    )
    const open = interruptions(runtime, r.a)[0]!.id
    assert.throws(
      () => runtime.recoverInterruption(r.a, open, "retry"),
      (error) => error instanceof RuntimeError && error.code === "conflict",
      "and it cannot be retried implicitly",
    )
  })
}

test("CONTROL (valid): a same owner retry whose interruption resolves to unrelated work is not held and runs", async (t) => {
  const r = await controlled(t)
  const runtime = await written(r, (doc) => {
    ;(doc.messages as Doc[]).push(continuation(r.a, intId))
    doc.interruptions = [retryRecord(r.a)]
  })
  runtime.start()
  await waitFor(() => r.adapter.requests.some(isWorker), "the continuation's model call")
  await settle(300)
  assert.equal(interruptions(runtime, r.a).length, 0, "nothing is held")
  assert.notEqual(runtime.agent(r.a)!.status, "blocked")
})

// =========================================================================================================================
// C3: width is not depth, and an unproven continuation never runs, with or without a control
// =========================================================================================================================

/** Delivered inputs of an interrupted turn, in the order it took them. */
const delivered = (count: number, to: string, first = 1, over: Doc = {}): Doc[] =>
  Array.from({ length: count }, (_, i) => ({
    id: "msg_" + (first + i).toString(16).padStart(20, "0"),
    from: "user",
    to,
    content: `an independent input ${first + i}`,
    priority: "normal",
    created_at: Date.now() - 2_000 + i,
    hops: 0,
    reply_to: null,
    task_id: null,
    requires_ack: false,
    status: "delivered",
    delivered_at: Date.now() - 1_000,
    acked_at: null,
    ...over,
  }))

/** A project with no control at all, closed and saved, for a state that predates controls. */
async function plain(t: TestContext) {
  const r = await project(t, retrier())
  const a = worker(r.runtime, "A")
  const b = worker(r.runtime, "B")
  r.runtime.flush()
  await Promise.race([r.runtime.close().catch(() => undefined), settle(BOUND)])
  return { ...r, a, b }
}
async function wrote(r: { dir: string; reopen: () => Promise<NativeRuntime> }, edit: (doc: Doc) => void) {
  const doc = disk(r.dir)
  edit(doc)
  writeFileSync(statePath(r.dir), JSON.stringify(doc) + "\n")
  return r.reopen()
}

test("RED (C3, wide): a valid retry that continues a turn of 30 independent inputs is proven, so it is not held and runs, whatever else was cancelled", async (t) => {
  const r = await controlled(t)
  const inputs = delivered(30, r.a)
  const runtime = await wrote(r, (doc) => {
    ;(doc.messages as Doc[]).push(...inputs, continuation(r.a, intId))
    doc.interruptions = [retryRecord(r.a, { triggers: inputs.map((row) => row.id) })]
  })
  runtime.start()
  await waitFor(() => r.adapter.requests.some(isWorker), "the continuation's model call")
  await settle(300)
  assert.equal(interruptions(runtime, r.a).length, 0, "a wide valid turn is not held for its width")
})

test("RED (C3, wide): a controlled task that is the 21st origin of a wide record is found, and the hold names it", async (t) => {
  const r = await controlled(t)
  const done = taskId(r.dir, "done")
  const inputs = delivered(20, r.a)
  const origin = delivered(1, r.a, 21, { dispatch: { task: done, generation: 1 }, task_id: done, from: "runtime" })[0]!
  const runtime = await wrote(r, (doc) => {
    const task = (doc.tasks as Doc[]).find((candidate) => candidate.id === done)!
    task.control.effects = "unconfirmed" // work that was delivered is never claimed to have been unstarted
    ;(doc.messages as Doc[]).push(...inputs, origin, continuation(r.a, intId))
    doc.interruptions = [retryRecord(r.a, { triggers: [...inputs.map((row) => row.id), origin.id] })]
  })
  runtime.start()
  await settle(800)
  assert.equal(r.adapter.requests.filter(isWorker).length, 0, "no model call for work on a cancelled task")
  assert.ok(interruptions(runtime, r.a).length >= 1)
  assert.ok(String(runtime.agent(r.a)!.status_detail).includes(done), "the hold names the cancelled task it found")
})

const WIDE_UNPROVEN: Array<
  [string, (a: string, b: string, inputs: Doc[]) => { rows: Doc[]; triggers: string[] }, boolean]
> = [
  [
    "an origin whose recipient is another agent",
    (_a, b) => {
      const rows = delivered(2, b)
      return { rows, triggers: rows.map((row) => row.id) }
    },
    true,
  ],
  [
    "an origin that is listed twice in the record",
    (a) => {
      const rows = delivered(2, a)
      return { rows, triggers: [rows[0]!.id, rows[0]!.id, rows[1]!.id] }
    },
    true,
  ],
  [
    "an origin that was never delivered",
    (a) => {
      // (A row that is merely queued is taken into the very turn it is the origin of, so the origin is a recorded drop: never delivered.)
      const rows = delivered(2, a, 1, { status: "dropped", delivered_at: null, drop_reason: "never taken" })
      return { rows, triggers: rows.map((row) => row.id) }
    },
    true,
  ],
]
for (const [what, build, withControl] of WIDE_UNPROVEN) {
  test(`${what.includes("twice") ? "CONTROL (already held)" : "RED (C3)"}: ${what}: the continuation is held before any call`, async (t) => {
    const r = withControl ? await controlled(t) : await plain(t)
    const made = build(r.a, r.b, [])
    const runtime = await wrote(r, (doc) => {
      ;(doc.messages as Doc[]).push(...made.rows, continuation(r.a, intId))
      doc.interruptions = [retryRecord(r.a, { triggers: made.triggers })]
    })
    runtime.start()
    await settle(800)
    assert.equal(r.adapter.requests.filter(isWorker).length, 0, "a model call was made for an unproven continuation")
    assert.ok(interruptions(runtime, r.a).length >= 1, "and a hold waits for an explicit decision")
  })
}

test("RED (C3, no control): a continuation whose record is missing is held on a state that predates controls, with no control anywhere", async (t) => {
  const r = await plain(t)
  const runtime = await wrote(r, (doc) => {
    ;(doc.messages as Doc[]).push(continuation(r.a, intId))
  })
  runtime.start()
  await settle(800)
  assert.equal(
    r.adapter.requests.filter(isWorker).length,
    0,
    "a model call was made for a continuation of unknown origin",
  )
  assert.ok(interruptions(runtime, r.a).length >= 1)
})

test("CONTROL (positive, no control): a valid empty-origin retry on a state with no control still runs, and an ordinary message is unaffected", async (t) => {
  const r = await plain(t)
  const runtime = await wrote(r, (doc) => {
    ;(doc.messages as Doc[]).push(continuation(r.a, intId))
    doc.interruptions = [retryRecord(r.a)]
  })
  runtime.start()
  await waitFor(() => r.adapter.requests.some(isWorker), "the continuation's model call")
  await settle(300)
  assert.equal(interruptions(runtime, r.a).length, 0)
  runtime.sendMessage(MASTER_ID, r.b, "READ-NOW-plain an ordinary message", "normal", null, null)
  await waitFor(() => pending(runtime).some((request) => request.agent_id === r.b), "B's own request for its read")
  assert.ok(
    pending(runtime).some((request) => request.agent_id === r.a),
    "A's continuation has its own request, which stays independent",
  )
  const own = pending(runtime).find((request) => request.agent_id === r.b)!.id
  const before = r.reads()
  runtime.decidePermission(own, "once", {})
  await waitFor(() => r.reads() === before + 1, "B's counted sample read")
  await settle(300)
  assert.equal(r.reads(), before + 1, "exactly B's own read ran")
  assert.ok(
    pending(runtime).some((request) => request.agent_id === r.a),
    "and A's request was not touched by it",
  )
})

test("RED (C3A, duplicate): an origin id that two RETAINED rows share (not a repeated trigger) makes the continuation unproven: it is held before any call", async (t) => {
  const r = await controlled(t)
  const twin = delivered(1, r.a)[0]!
  const runtime = await wrote(r, (doc) => {
    ;(doc.messages as Doc[]).push(twin, { ...twin, content: "the same id, another row" }, continuation(r.a, intId))
    doc.interruptions = [retryRecord(r.a, { triggers: [twin.id] })]
  })
  runtime.start()
  await settle(800)
  assert.equal(r.adapter.requests.filter(isWorker).length, 0, "a model call was made on an ambiguous origin")
  assert.ok(interruptions(runtime, r.a).length >= 1, "and a hold waits for an explicit decision")
})

test("RED (C3A, high water): when more than 1,024 decided records are all named by queued continuations the stored list is cut to the cap, the undecided are kept and nothing throws", async (t) => {
  const r = await controlled(t)
  const runtime = await wrote(r, () => undefined)
  const seams = runtime as unknown as { interruptions: Doc[]; messages: Doc[]; pruneInterruptions(): void }
  const named: Doc[] = []
  const rows: Doc[] = []
  for (let i = 1; i <= 1_100; i++) {
    const id = "int_" + i.toString(16).padStart(20, "0")
    const row = { ...continuation(r.a, id), id: "msg_" + (i + 5_000).toString(16).padStart(20, "0") }
    rows.push(row)
    named.push(
      retryRecord(r.a, {
        id,
        turn_id: "trn_" + i.toString(16).padStart(20, "0"),
        decision: { choice: "retry", at: 1, item: row.id },
      }),
    )
  }
  const undecided = [1, 2, 3].map((i) =>
    retryRecord(r.b, {
      id: "int_" + (i + 9_000).toString(16).padStart(20, "0"),
      turn_id: "trn_" + (i + 9_000).toString(16).padStart(20, "0"),
      decision: null,
    }),
  )
  seams.messages.push(...rows)
  seams.interruptions.push(...named, ...undecided)
  assert.doesNotThrow(() => seams.pruneInterruptions())
  assert.ok(
    seams.interruptions.length <= 1_024,
    `${seams.interruptions.length} records would be stored, over the cap a reopen accepts`,
  )
  assert.equal(
    seams.interruptions.filter((record) => record.decision === null).length,
    3,
    "every undecided record is kept",
  )
})

test("RED (C3, retention): what a queued or open continuation names is kept against trimming, and what is stored never exceeds the cap a reopen accepts", async (t) => {
  const r = await controlled(t)
  const inputs = delivered(3, r.a)
  const others = Array.from({ length: 1_100 }, (_, i) =>
    retryRecord(r.b, {
      id: "int_" + (i + 1).toString(16).padStart(20, "0"),
      turn_id: "trn_" + (i + 1).toString(16).padStart(20, "0"),
      decision: { choice: "decline", at: 1, item: null },
    }),
  )
  const runtime = await wrote(r, (doc) => {
    ;(doc.messages as Doc[]).push(...inputs, continuation(r.a, intId))
    doc.interruptions = [retryRecord(r.a, { triggers: inputs.map((row) => row.id) })]
  })
  const seams = runtime as unknown as {
    interruptions: Doc[]
    pruneInterruptions(): void
    pinnedIds(): Set<string>
  }
  seams.interruptions.unshift(...others)
  seams.pruneInterruptions()
  assert.ok(
    seams.interruptions.some((record) => record.id === intId),
    "the record that a queued continuation names was not pruned",
  )
  assert.ok(
    seams.interruptions.length <= 1_024,
    `${seams.interruptions.length} records would be stored, over what a reopen accepts`,
  )
  for (const row of inputs)
    assert.ok(
      seams.pinnedIds().has(row.id as string),
      "the original inputs of that continuation are kept against trimming",
    )
})
