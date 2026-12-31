/**
 * Slot cancellation: a cancelled waiter must not consume the release (OC21-A25).
 *
 * acquireSlot() queues a request while activeSlots >= max_concurrent_turns.
 * When a waiter's signal is aborted, its resolve callback is invoked but stays
 * in the waiter queue. The next release then wakes the dead waiter, so the
 * real next waiter never receives the slot. These tests assert the required
 * behavior: cancelled waiters are ignored, the next waiter is woken, an
 * already-cancelled request never takes a slot, queued waiters beat a
 * same-tick arrival, and releasing twice never exceeds the capacity.
 */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { CredentialStore, MemoryBackend } from "../../../src/runtime/credentials.js"
import { ProviderError } from "../../../src/runtime/providers/types.js"
import { NativeRuntime } from "../../../src/runtime/runtime.js"
import { defaultSettings, validSettings } from "../../../src/runtime/settings.js"
import { ScriptedAdapter } from "./scripted-provider.js"

const TIMEOUT_MS = 500

/** Test-only structural view: the acquireSlot method the test actually uses. */
type SlotAcquirer = { acquireSlot(signal: AbortSignal): Promise<() => void> }

function acquireSlot(runtime: NativeRuntime, signal: AbortSignal): Promise<() => void> {
  return (runtime as unknown as SlotAcquirer).acquireSlot(signal)
}

function project(): string {
  return mkdtempSync(join(tmpdir(), "oc-slot-"))
}

function makeRuntime(dir: string, maxConcurrentTurns: number): NativeRuntime {
  const adapter = new ScriptedAdapter(() => ({ text: "ok" }))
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
  s.runtime.max_concurrent_turns = maxConcurrentTurns
  return new NativeRuntime({
    projectDir: dir,
    loadSettings: () => validSettings(s),
    saveSettings: (next) => next,
    credentials: new CredentialStore(new MemoryBackend(), {}),
    adapterFor: () => adapter,
  })
}

/** Settles like the promise, but rejects with a deadline error when it cannot settle in time. */
function timed<T>(promise: Promise<T>, what: string, ms = TIMEOUT_MS): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out waiting for ${what}`)), ms)
  })
  timeout.catch(() => {})
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

function cancelled(error: unknown): boolean {
  return error instanceof ProviderError && error.kind === "cancelled"
}

/** Per-test bookkeeping: signals, releases and the observed slot grants. */
interface Scenario {
  controllers: Map<string, AbortController>
  releases: Map<string, () => void>
  released: Set<string>
  releaseCalls: Map<string, number>
  order: string[]
  active: number
  highWater: number
}

function makeScenario(): Scenario {
  return {
    controllers: new Map(),
    releases: new Map(),
    released: new Set(),
    releaseCalls: new Map(),
    order: [],
    active: 0,
    highWater: 0,
  }
}

function acquire(runtime: NativeRuntime, s: Scenario, id: string, controller?: AbortController) {
  const c = controller ?? new AbortController()
  s.controllers.set(id, c)
  const promise = acquireSlot(runtime, c.signal).then((release) => {
    s.releases.set(id, release)
    s.order.push(id)
    s.active++
    s.highWater = Math.max(s.highWater, s.active)
  })
  promise.catch(() => {}) // the test asserts through timed(); nothing may go unhandled
  return promise
}

function release(s: Scenario, id: string) {
  const releaseFn = s.releases.get(id)
  if (!releaseFn) return
  s.releaseCalls.set(id, (s.releaseCalls.get(id) ?? 0) + 1)
  if (!s.released.has(id)) {
    s.released.add(id)
    s.active--
  }
  releaseFn()
}

function cleanup(t: TestContext, runtime: NativeRuntime, s: Scenario, dir: string) {
  t.after(async () => {
    for (const controller of s.controllers.values()) controller.abort()
    for (const id of s.releases.keys()) if (!s.released.has(id)) release(s, id)
    // Bounded settle so grants that resolve during teardown are visible to the second pass.
    await new Promise<void>((resolve) => setTimeout(resolve, 100))
    for (const id of s.releases.keys()) if (!s.released.has(id)) release(s, id)
    const closeError = await runtime.close().catch((error) => error)
    rmSync(dir, { recursive: true, force: true })
    if (closeError) throw closeError
  })
}

test("a cancelled waiter does not consume the release", async (t) => {
  const dir = project()
  const runtime = makeRuntime(dir, 1)
  const s = makeScenario()
  cleanup(t, runtime, s, dir)

  await timed(acquire(runtime, s, "A"), "A to receive the slot", TIMEOUT_MS)
  const b = acquire(runtime, s, "B")
  const c = acquire(runtime, s, "C")

  s.controllers.get("B")!.abort()
  await assert.rejects(timed(b, "B to settle"), cancelled, "B was rejected as cancelled")
  // The release must wake C, not the dead B.
  release(s, "A")
  await timed(c, "C to receive the slot", TIMEOUT_MS)
  assert.ok(s.releases.get("C"), "C holds the slot")
  release(s, "C")
})

test("abort and release in the same tick: the next waiter is still woken", async (t) => {
  const dir = project()
  const runtime = makeRuntime(dir, 1)
  const s = makeScenario()
  cleanup(t, runtime, s, dir)

  await timed(acquire(runtime, s, "A"), "A to receive the slot", TIMEOUT_MS)
  const b = acquire(runtime, s, "B")
  const c = acquire(runtime, s, "C")

  // The abort and the release happen in one tick, before B's wait can settle.
  s.controllers.get("B")!.abort()
  release(s, "A")
  await assert.rejects(timed(b, "B to settle"), cancelled, "B was rejected as cancelled")
  await timed(c, "C to receive the slot", TIMEOUT_MS)
  assert.ok(s.releases.get("C"), "C holds the slot")
  release(s, "C")
})

test("an already-aborted signal is rejected, and the slot remains free", async (t) => {
  const dir = project()
  const runtime = makeRuntime(dir, 1)
  const s = makeScenario()
  cleanup(t, runtime, s, dir)

  const aborted = new AbortController()
  aborted.abort()
  const a = acquire(runtime, s, "A", aborted)
  await assert.rejects(timed(a, "A to settle", TIMEOUT_MS), cancelled, "an already-cancelled request is rejected")
  assert.equal(s.active, 0, "no slot was taken for the cancelled request")
  // The free slot is still granted to a live request.
  const b = acquire(runtime, s, "B")
  await timed(b, "B to receive the slot", TIMEOUT_MS)
  assert.ok(s.releases.get("B"), "B holds the slot")
  release(s, "B")
})

test("a new arrival after release waits behind queued waiters", async (t) => {
  const dir = project()
  const runtime = makeRuntime(dir, 1)
  const s = makeScenario()
  cleanup(t, runtime, s, dir)

  await timed(acquire(runtime, s, "A"), "A to receive the slot", TIMEOUT_MS)
  const b = acquire(runtime, s, "B")
  const c = acquire(runtime, s, "C")

  // Release A, then add D in the same tick, before the waiting B resumes.
  release(s, "A")
  const d = acquire(runtime, s, "D")

  await timed(b, "B to receive the slot", TIMEOUT_MS)
  release(s, "B")
  await timed(c, "C to receive the slot", TIMEOUT_MS)
  release(s, "C")
  await timed(d, "D to receive the slot", TIMEOUT_MS)
  release(s, "D")

  assert.ok(s.order.indexOf("B") < s.order.indexOf("D"), "B is ahead of D")
  assert.ok(s.order.indexOf("C") < s.order.indexOf("D"), "C is ahead of D")
})

test("repeated release: calling the same release twice does not exceed the capacity", async (t) => {
  const dir = project()
  const runtime = makeRuntime(dir, 2)
  const s = makeScenario()
  cleanup(t, runtime, s, dir)

  // Two holders at the capacity, two waiters behind them.
  await timed(acquire(runtime, s, "A"), "A to receive the slot", TIMEOUT_MS)
  await timed(acquire(runtime, s, "B"), "B to receive the slot", TIMEOUT_MS)
  assert.equal(s.active, 2, "two holders at the capacity")
  const c = acquire(runtime, s, "C")
  const d = acquire(runtime, s, "D")

  // Releasing A twice must wake only C.
  release(s, "A")
  release(s, "A")
  assert.equal(s.releaseCalls.get("A"), 2, "the real release was invoked twice")
  await timed(c, "C to receive the slot", TIMEOUT_MS)
  assert.equal(s.active, 2, "the second release was a no-op and the capacity is unchanged")
  assert.ok(!s.order.includes("D"), "D is still waiting")
  await new Promise((resolve) => setTimeout(resolve, 150))
  assert.ok(!s.order.includes("D"), "D was not woken by the repeated release")
  release(s, "C")
  await timed(d, "D to receive the slot", TIMEOUT_MS)
  assert.ok(s.releases.get("B"), "B held throughout")
  assert.equal(s.active, 2, "D replaced C; the capacity was never exceeded")
  release(s, "D")
  release(s, "B")
  assert.equal(s.active, 0, "all slots released")
  assert.equal(s.highWater, 2, "the capacity was never exceeded")
  assert.deepEqual(s.order, ["A", "B", "C", "D"], "the observed grant sequence")
})
