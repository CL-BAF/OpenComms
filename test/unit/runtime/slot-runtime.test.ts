/**
 * Model-call slots at runtime level (OC21-A25). Private scripted fixtures only; every wait has a bounded timer. Local's
 * slot-cancellation.test.ts is the unchanged regression for the queue itself; this file adds the cases around it: capacity
 * adopted while claimants wait, cancellation at every position and moment, and the runtime's own behaviour (pause, stop,
 * urgent input, shutdown) for an agent that is waiting for a slot.
 */
import assert from "node:assert/strict"
import { getEventListeners } from "node:events"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { CredentialStore, MemoryBackend } from "../../../src/runtime/credentials.js"
import { ProviderError } from "../../../src/runtime/providers/types.js"
import { MASTER_ID, NativeRuntime } from "../../../src/runtime/runtime.js"
import { defaultSettings, validSettings } from "../../../src/runtime/settings.js"
import { isMaster, ScriptedAdapter, type Script } from "./scripted-provider.js"

const LIMIT = 1500

function project(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "oc-slot-runtime-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function settingsFor(capacity: number) {
  const s = defaultSettings()
  s.providers = [
    {
      id: "fake",
      kind: "openai-compatible",
      base_url: "http://127.0.0.1:9/v1",
      credential: { source: "none" },
      default_model: "scripted-model",
    },
  ]
  s.master.provider = "fake"
  s.master.model = "scripted-model"
  s.runtime.max_concurrent_turns = capacity
  return validSettings(s)
}

function open(dir: string, capacity: number, script: Script, failSave: { on: boolean } = { on: false }) {
  const adapter = new ScriptedAdapter(script)
  let held = settingsFor(capacity)
  const runtime = new NativeRuntime({
    projectDir: dir,
    loadSettings: () => held,
    saveSettings: (next) => {
      if (failSave.on) throw new Error("the settings could not be written")
      held = next
      return next
    },
    credentials: new CredentialStore(new MemoryBackend(), {}),
    adapterFor: () => adapter,
  })
  runtime.start()
  return { runtime, adapter }
}

interface Slots {
  acquireSlot(signal: AbortSignal): Promise<() => void>
  activeSlots: number
  slotQueue: unknown[]
}
const slots = (runtime: NativeRuntime) => runtime as unknown as Slots
const setCapacity = (runtime: NativeRuntime, capacity: number) =>
  runtime.changeSettings((fresh) => ({ ...fresh, runtime: { ...fresh.runtime, max_concurrent_turns: capacity } }))

const cancelled = (error: unknown) => error instanceof ProviderError && error.kind === "cancelled"
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
const settle = (ms = 120) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function timed<T>(promise: Promise<T>, what: string, ms = LIMIT): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Timed out waiting for " + what)), ms)
  })
  timeout.catch(() => undefined)
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}
async function waitFor(check: () => boolean, what: string, ms = 8000): Promise<void> {
  const until = Date.now() + ms
  while (!check()) {
    if (Date.now() > until) throw new Error("Timed out waiting for " + what)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/** A named claimant: its signal, its outcome, and the order in which claimants were granted. */
class Claims {
  readonly order: string[] = []
  readonly signals = new Map<string, AbortController>()
  readonly releases = new Map<string, () => void>()
  readonly failures = new Map<string, unknown>()
  constructor(private readonly runtime: NativeRuntime) {}
  claim(name: string): Promise<void> {
    const controller = new AbortController()
    this.signals.set(name, controller)
    return slots(this.runtime)
      .acquireSlot(controller.signal)
      .then(
        (release) => {
          this.order.push(name)
          this.releases.set(name, release)
        },
        (error: unknown) => {
          this.failures.set(name, error)
        },
      )
  }
  cancel(name: string): void {
    this.signals.get(name)!.abort()
  }
  release(name: string): void {
    this.releases.get(name)!()
  }
  listeners(name: string): number {
    return getEventListeners(this.signals.get(name)!.signal, "abort").length
  }
}

const idle = (runtime: NativeRuntime) => {
  const state = slots(runtime)
  assert.equal(state.activeSlots, 0, "no slot is counted")
  assert.equal(state.slotQueue.length, 0, "no claimant is queued")
}

// ---------------------------------------------------------------------------------------------------------------------------

test("U8: A held, B and C queued, B cancelled, A released: C gets the slot with no unrelated work", async (t) => {
  const { runtime } = open(project(t), 1, () => ({ text: "ok" }))
  const claims = new Claims(runtime)
  await claims.claim("A")
  const b = claims.claim("B")
  const c = claims.claim("C")
  await tick()
  claims.cancel("B")
  await timed(b, "B to settle")
  assert.ok(cancelled(claims.failures.get("B")))
  claims.release("A")
  await timed(c, "C to be granted without any unrelated work")
  assert.deepEqual(claims.order, ["A", "C"])
  assert.equal(slots(runtime).activeSlots, 1)
  claims.release("C")
  idle(runtime)
  await runtime.close()
})

test("cancellation before entry, at the head, in the middle and at the tail, repeated, keeps order and counts exact", async (t) => {
  const { runtime } = open(project(t), 1, () => ({ text: "ok" }))
  const claims = new Claims(runtime)
  // Before entry: refused even with a free slot, and nothing is queued or counted.
  const early = new AbortController()
  early.abort()
  await assert.rejects(slots(runtime).acquireSlot(early.signal), cancelled)
  idle(runtime)
  await claims.claim("A")
  const queued = ["B", "C", "D", "E", "F"].map((name) => claims.claim(name))
  await tick()
  assert.equal(slots(runtime).slotQueue.length, 5)
  claims.cancel("B") // head
  claims.cancel("D") // middle
  claims.cancel("F") // tail
  claims.cancel("D") // repeated
  claims.cancel("B")
  await tick()
  assert.equal(slots(runtime).slotQueue.length, 2, "exactly the two live claimants remain")
  for (const name of ["B", "D", "F"]) assert.equal(claims.listeners(name), 0, name + " leaked no listener")
  claims.release("A")
  await tick()
  assert.deepEqual(claims.order, ["A", "C"], "the next eligible claimant in order, nobody unrelated")
  claims.release("C")
  await tick()
  assert.deepEqual(claims.order, ["A", "C", "E"])
  claims.release("E")
  await Promise.all(queued)
  idle(runtime)
  assert.equal(claims.listeners("C"), 0)
  await runtime.close()
})

test("a release and a cancellation in the same tick, in either order, serve the next live claimant", async (t) => {
  for (const releaseFirst of [true, false]) {
    const { runtime } = open(project(t), 1, () => ({ text: "ok" }))
    const claims = new Claims(runtime)
    await claims.claim("A")
    const b = claims.claim("B")
    const c = claims.claim("C")
    await tick()
    if (releaseFirst) {
      claims.release("A") // B is handed the slot ...
      claims.cancel("B") // ... and is cancelled before it continues: it gives the slot straight back
    } else {
      claims.cancel("B")
      claims.release("A")
    }
    await timed(Promise.all([b, c]), "both to settle")
    assert.deepEqual(claims.order, ["A", "C"], "releaseFirst=" + releaseFirst)
    assert.ok(cancelled(claims.failures.get("B")))
    claims.release("C")
    idle(runtime)
    await runtime.close()
  }
})

test("multiple holders, newcomers behind waiters, repeated release and ordinary reuse", async (t) => {
  const { runtime } = open(project(t), 2, () => ({ text: "ok" }))
  const claims = new Claims(runtime)
  await claims.claim("A")
  await claims.claim("B")
  const rest = ["C", "D", "E"].map((name) => claims.claim(name))
  await tick()
  claims.cancel("D")
  claims.release("A")
  // A newcomer in the very tick of the release does not jump the queue.
  const newcomer = claims.claim("N")
  await tick()
  assert.deepEqual(claims.order, ["A", "B", "C"])
  claims.release("A") // repeated: nothing changes
  claims.release("A")
  assert.equal(slots(runtime).activeSlots, 2, "a repeated release does not free a second slot")
  claims.release("B")
  await tick()
  assert.deepEqual(claims.order, ["A", "B", "C", "E"], "waiters first, in order")
  claims.release("C")
  await tick()
  assert.deepEqual(claims.order, ["A", "B", "C", "E", "N"])
  claims.release("E")
  claims.release("N")
  await Promise.all([...rest, newcomer])
  idle(runtime)
  // Normal reuse after all that.
  for (let i = 0; i < 20; i++) {
    const release = await timed(slots(runtime).acquireSlot(new AbortController().signal), "a free slot")
    release()
  }
  idle(runtime)
  await runtime.close()
})

test("a capacity RAISE adopted while claimants wait is used at once, in order, with no unrelated work", async (t) => {
  const { runtime } = open(project(t), 1, () => ({ text: "ok" }))
  const claims = new Claims(runtime)
  await claims.claim("A")
  const rest = ["B", "C", "D"].map((name) => claims.claim(name))
  await tick()
  assert.deepEqual(claims.order, ["A"])
  setCapacity(runtime, 3)
  await timed(Promise.all(rest.slice(0, 2)), "the first two waiters to be granted by the raise")
  assert.deepEqual(claims.order, ["A", "B", "C"], "in order, up to the new capacity")
  assert.equal(slots(runtime).activeSlots, 3)
  assert.equal(slots(runtime).slotQueue.length, 1, "no excess grant")
  claims.release("A")
  await timed(rest[2]!, "D")
  assert.deepEqual(claims.order, ["A", "B", "C", "D"])
  for (const name of ["B", "C", "D"]) claims.release(name)
  idle(runtime)
  await runtime.close()
})

test("a capacity REDUCTION cancels no holder and grants nothing new until holders are below the new maximum", async (t) => {
  const { runtime } = open(project(t), 3, () => ({ text: "ok" }))
  const claims = new Claims(runtime)
  for (const name of ["A", "B", "C"]) await claims.claim(name)
  const waiting = claims.claim("D")
  const later = claims.claim("E")
  await tick()
  setCapacity(runtime, 1)
  await tick()
  for (const name of ["A", "B", "C"]) assert.equal(claims.failures.has(name), false, name + " was not cancelled")
  assert.equal(slots(runtime).activeSlots, 3, "the holders keep their slots")
  claims.release("A")
  claims.release("B")
  await settle()
  assert.deepEqual(claims.order, ["A", "B", "C"], "still above the new maximum: no new grant")
  const newcomer = claims.claim("N")
  await settle()
  assert.deepEqual(claims.order, ["A", "B", "C"], "and a newcomer waits too")
  claims.release("C")
  await timed(waiting, "D once holders are below the maximum")
  assert.deepEqual(claims.order, ["A", "B", "C", "D"])
  claims.release("D")
  await timed(later, "E")
  claims.release("E")
  await timed(newcomer, "N")
  claims.release("N")
  idle(runtime)
  await runtime.close()
})

test("a failed settings adoption changes nothing: capacity stays, nobody is woken or cancelled", async (t) => {
  const failure = { on: false }
  const { runtime } = open(project(t), 1, () => ({ text: "ok" }), failure)
  const claims = new Claims(runtime)
  await claims.claim("A")
  const b = claims.claim("B")
  await tick()
  failure.on = true
  assert.throws(() => setCapacity(runtime, 3), /could not be written/)
  assert.throws(() => setCapacity(runtime, 0)) // invalid: refused before adoption
  await settle()
  assert.deepEqual(claims.order, ["A"], "nobody was woken")
  assert.equal(slots(runtime).slotQueue.length, 1)
  assert.equal(claims.failures.size, 0, "nobody was cancelled")
  failure.on = false
  setCapacity(runtime, 2)
  await timed(b, "B after a successful adoption")
  claims.release("A")
  claims.release("B")
  idle(runtime)
  await runtime.close()
})

// ---------------------------------------------------------------------------------------------------------------------------
// Runtime level: a worker waits for the slot a held master request occupies.

function scenario(t: TestContext, over: { capacity?: number } = {}) {
  const dir = project(t)
  let release!: () => void
  const gate = new Promise<void>((resolve) => (release = resolve))
  const seen = { master: 0, worker: [] as string[] }
  const script: Script = async (request) => {
    if (isMaster(request)) {
      seen.master++
      if (seen.master === 1) await gate // the held request: deterministic, bounded by the test
      return { text: "master done" }
    }
    seen.worker.push(JSON.stringify(request.messages.map((m) => m.content)))
    return { text: "worker done" }
  }
  const made = open(dir, over.capacity ?? 1, script)
  const worker = made.runtime.deploy("user", { name: "W", template: "general" }).id
  return { ...made, dir, worker, release, seen }
}
type AgentRow = { id: string; status: string; status_detail: string | null }
const rows = (runtime: NativeRuntime) => runtime.snapshot()["agents"] as AgentRow[]
const row = (runtime: NativeRuntime, id: string) => rows(runtime).find((a) => a.id === id)!
const interruptions = (runtime: NativeRuntime, id: string) =>
  (
    runtime.snapshot()["agents"] as Array<{
      id: string
      interruptions?: Array<{ cause: string; effect: { provider: string } }>
    }>
  ).find((a) => a.id === id)?.interruptions ?? []

function giveWork(runtime: NativeRuntime, worker: string, title: string, priority: "normal" | "urgent" = "normal") {
  runtime.createTask("user", {
    title,
    description: title,
    criteria: [],
    priority,
    depends_on: [],
    assign_to: worker,
  })
}

async function holdMasterAndQueueWorker(t: TestContext) {
  const s = scenario(t)
  s.runtime.chat("hold the slot")
  await waitFor(() => s.adapter.requests.length >= 1, "the held master request")
  giveWork(s.runtime, s.worker, "first for the worker")
  await waitFor(() => slots(s.runtime).slotQueue.length === 1, "the worker to be waiting for the slot")
  assert.equal(s.adapter.requests.length, 1, "the worker's request has not left")
  return s
}

test("a pause while waiting keeps the worker paused, records a not-sent interruption and is no provider failure", async (t) => {
  const s = await holdMasterAndQueueWorker(t)
  s.runtime.setPaused("user", s.worker, true)
  await waitFor(() => slots(s.runtime).slotQueue.length === 0, "the waiting request to be withdrawn")
  await settle(200)
  assert.equal(row(s.runtime, s.worker).status, "paused", "paused, not blocked by a 'provider error'")
  assert.doesNotMatch(row(s.runtime, s.worker).status_detail ?? "", /Provider error|cancelled/)
  const records = interruptions(s.runtime, s.worker)
  assert.equal(records.length, 1, "the interruption is recorded")
  assert.equal(records[0]!.cause, "pause")
  assert.equal(records[0]!.effect.provider, "not_sent", "the request had not left")
  const health = JSON.stringify(s.runtime.snapshot()["providers"] ?? s.runtime.snapshot())
  assert.doesNotMatch(health, /"last_error":"[^"]*cancel/i, "no misreported provider health")
  s.release()
  await waitFor(() => row(s.runtime, MASTER_ID).status !== "running", "the master to finish")
  s.runtime.setPaused("user", s.worker, false) // a fast resume does not continue the interrupted effect
  await settle(300)
  assert.equal(s.adapter.requests.filter((r) => !isMaster(r)).length, 0, "no request was sent for the worker")
  await s.runtime.close()
  idle(s.runtime)
})

test("an emergency stop while waiting leaves no stale request after a fast resume", async (t) => {
  const s = await holdMasterAndQueueWorker(t)
  s.runtime.emergencyStop()
  await waitFor(() => slots(s.runtime).slotQueue.length === 0, "the waiting request to be withdrawn")
  s.release()
  await settle(300)
  assert.equal(row(s.runtime, s.worker).status, "paused")
  s.runtime.resumeProject?.()
  s.runtime.setPaused("user", s.worker, false)
  await settle(400)
  assert.equal(
    s.adapter.requests.filter((r) => !isMaster(r)).length,
    0,
    "nothing was sent for the worker after the stop and resume",
  )
  assert.equal(interruptions(s.runtime, s.worker)[0]?.effect.provider, "not_sent")
  await s.runtime.close()
  idle(s.runtime)
})

test("urgent input while waiting stays accounted for and is run in order, with no provider failure", async (t) => {
  const s = await holdMasterAndQueueWorker(t)
  giveWork(s.runtime, s.worker, "urgent second", "urgent")
  await settle(200)
  assert.notEqual(row(s.runtime, s.worker).status, "blocked", "not a provider failure")
  s.release()
  await waitFor(() => s.seen.worker.length >= 1, "the worker's request once the slot is free")
  await waitFor(() => rows(s.runtime).every((a) => a.status !== "running"), "everything to finish")
  const first = s.seen.worker[0]!
  assert.ok(
    first.includes("first for the worker") && first.includes("urgent second"),
    "both inputs reached the provider",
  )
  assert.ok(first.indexOf("first for the worker") < first.indexOf("urgent second"), "in the order they were accepted")
  assert.notEqual(row(s.runtime, s.worker).status, "blocked")
  const queued = (s.runtime.snapshot()["messages"] as Array<{ status: string; to: string }>).filter(
    (m) => m.to === s.worker && m.status === "queued",
  )
  assert.equal(queued.length, 0, "nothing was dropped or left behind")
  await s.runtime.close()
  idle(s.runtime)
})

test("owner shutdown with a claimant waiting leaves no waiter, no listener and no counted slot, and the waiter never sends", async (t) => {
  const s = await holdMasterAndQueueWorker(t)
  const controllers = (s.runtime as unknown as { runners: Map<string, { controller: AbortController | null }> }).runners
  const waitingSignal = controllers.get(s.worker)!.controller!.signal
  assert.equal(getEventListeners(waitingSignal, "abort").length >= 1, true)
  const closing = s.runtime.close()
  s.release() // the held request may end once the owner is closing
  await timed(closing, "the close", 8000)
  idle(s.runtime)
  assert.equal(getEventListeners(waitingSignal, "abort").length, 0, "no abort listener is left on the waiter")
  assert.equal(s.adapter.requests.filter((r) => !isMaster(r)).length, 0, "the waiting worker never sent a request")
})

test("a raise adopted while a worker waits lets it send without waiting for the master", async (t) => {
  const s = await holdMasterAndQueueWorker(t)
  setCapacity(s.runtime, 2)
  await waitFor(() => s.seen.worker.length >= 1, "the worker's request on the raised capacity, master still held")
  assert.equal(s.seen.master, 1)
  s.release()
  await waitFor(() => rows(s.runtime).every((a) => a.status !== "running"), "everything to finish")
  await s.runtime.close()
  idle(s.runtime)
})

// ---------------------------------------------------------------------------------------------------------------------------
// A stop and its lifting in the same tick, while the claimant waits and right after it was granted.

type Stopper = { name: string; stopAndResume: (runtime: NativeRuntime, worker: string) => void }
const stoppers: Stopper[] = [
  {
    name: "project stop then project resume",
    stopAndResume: (runtime) => {
      runtime.stopProject()
      runtime.resumeProject()
    },
  },
  {
    name: "emergency stop then operator resume",
    stopAndResume: (runtime, worker) => {
      runtime.emergencyStop()
      runtime.setPaused("user", worker, false)
      runtime.setPaused("user", MASTER_ID, false)
    },
  },
]

async function waitingBehindAnExternalHolder(t: TestContext) {
  const dir = project(t)
  const { runtime, adapter } = open(dir, 1, () => ({ text: "answer" }))
  runtime.setPaused("user", MASTER_ID, true) // the master takes no turn: only the worker claims the slot
  const worker = runtime.deploy("user", { name: "W", template: "general" }).id
  const hold = await slots(runtime).acquireSlot(new AbortController().signal)
  giveWork(runtime, worker, "accepted input")
  await waitFor(() => slots(runtime).slotQueue.length === 1, "the worker to be waiting")
  return { runtime, adapter, worker, hold }
}

const workerRequests = (adapter: ScriptedAdapter) => adapter.requests.filter((r) => !isMaster(r)).length

for (const stopper of stoppers) {
  for (const when of ["while it waits", "after the grant, before it continues"] as const) {
    test(`${stopper.name}, ${when}: the accepted input is not re-entered and the decision stays pending`, async (t) => {
      const s = await waitingBehindAnExternalHolder(t)
      if (when === "while it waits") {
        stopper.stopAndResume(s.runtime, s.worker)
        s.hold()
      } else {
        s.hold() // the slot is handed to the worker now ...
        stopper.stopAndResume(s.runtime, s.worker) // ... and the stop and its lifting come before it continues
      }
      await settle(500)
      assert.equal(workerRequests(s.adapter), 0, "no provider request was made for the worker")
      const records = interruptions(s.runtime, s.worker)
      assert.equal(records.length, 1, "the interruption was recorded")
      assert.equal(records[0]!.effect.provider, "not_sent")
      assert.equal(
        (s.runtime.snapshot()["agents"] as Array<{ id: string; interruptions?: Array<{ decision: unknown }> }>).find(
          (a) => a.id === s.worker,
        )!.interruptions![0]!.decision,
        null,
        "and it still waits for an operator",
      )
      idle(s.runtime)
      // Resuming does not continue it either: the decision hold keeps the agent from a new turn.
      s.runtime.setPaused("user", s.worker, false)
      await settle(300)
      assert.equal(workerRequests(s.adapter), 0)
      await s.runtime.close()
    })
  }
}

// ---------------------------------------------------------------------------------------------------------------------------
// An ordinary pause and its resume in the same instant (no stop, so no stop epoch moves).

for (const when of ["while it waits", "after the grant, before it continues"] as const) {
  test(`pause then resume in the same instant, ${when}: nothing is re-entered, one not-sent interruption waits for a decision, other agents are unaffected`, async (t) => {
    const s = await waitingBehindAnExternalHolder(t)
    if (when === "while it waits") {
      s.runtime.setPaused("user", s.worker, true)
      s.runtime.setPaused("user", s.worker, false)
      s.hold()
    } else {
      s.hold()
      s.runtime.setPaused("user", s.worker, true)
      s.runtime.setPaused("user", s.worker, false)
    }
    await settle(500)
    assert.equal(workerRequests(s.adapter), 0, "zero provider calls for that worker")
    const records = interruptions(s.runtime, s.worker)
    assert.equal(records.length, 1, "exactly one interruption")
    assert.equal(records[0]!.cause, "pause")
    assert.equal(records[0]!.effect.provider, "not_sent")
    const view = (
      s.runtime.snapshot()["agents"] as Array<{ id: string; interruptions?: Array<{ decision: unknown }> }>
    ).find((a) => a.id === s.worker)!
    assert.equal(view.interruptions![0]!.decision, null, "the decision is pending")
    assert.notEqual(row(s.runtime, s.worker).status, "blocked")
    idle(s.runtime)
    await s.runtime.close()
  })
}
