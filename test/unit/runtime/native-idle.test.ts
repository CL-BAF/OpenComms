/**
 * OC21-A41-TI: NativeRuntime.idle(timeoutMs) honours its timeout while a worker is still held.
 *
 * The deadline used to be read only before an unbounded wait on the runners, so a held worker made a short timeout wait for ever. A
 * timeout must reject at its deadline with the same honest message and touch nothing: not the held worker, not an approval, not the
 * queue, not the owner. It must leave no timer behind and add no waiter to a worker that stays busy, however often it times out.
 *
 * Every test has its own hard outer bound, a worker is held only by an intentional gate that is always released in teardown, and the
 * destination is an owned loopback endpoint that must receive nothing.
 */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { CredentialStore, MemoryBackend } from "../../../src/runtime/credentials.js"
import { NativeRuntime } from "../../../src/runtime/runtime.js"
import { defaultSettings, validSettings } from "../../../src/runtime/settings.js"
import { FakeProvider } from "./fake-provider.js"
import { isMaster, lastUser, ScriptedAdapter, type Reply } from "./scripted-provider.js"

const MESSAGE = "The runtime did not become idle in time."
const settle = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const waitFor = async (check: () => boolean, what: string, ms = 10_000) => {
  const until = Date.now() + ms
  while (!check()) {
    if (Date.now() > until) throw new Error("Timed out waiting for " + what)
    await settle(10)
  }
}

/**
 * How a promise ended, within a hard bound: it never leaves a test waiting. The guard timer is cleared as soon as the race is
 * decided, so the fixture can never leak a timer of its own.
 */
const verdict = (promise: Promise<unknown>, ms = 3_000): Promise<string> => {
  let guard: NodeJS.Timeout | undefined
  return Promise.race([
    promise.then(
      () => "resolved",
      (error: unknown) => `rejected: ${error instanceof Error ? error.message : String(error)}`,
    ),
    new Promise<string>((resolve) => {
      guard = setTimeout(() => resolve("HUNG"), ms)
    }),
  ]).finally(() => clearTimeout(guard))
}
/** A promise or the end of a bound, with its timer cleared either way. */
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

function gate(t: TestContext) {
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

/** Workers whose first model call is held by a gate named in their task text ("HOLD-A", "HOLD-B"). */
async function world(t: TestContext, gates: Record<string, ReturnType<typeof gate>>) {
  const provider = await new FakeProvider().start()
  const root = mkdtempSync(join(tmpdir(), "oc-idle-"))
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
  const adapter = new ScriptedAdapter(async (request): Promise<Reply> => {
    if (isMaster(request)) return { text: "Noted." }
    const name = /HOLD-[A-Z]/.exec(lastUser(request))?.[0]
    const held = name ? gates[name] : undefined
    if (held) await abortable(held.opened, request.signal)
    return { text: "Done." }
  })
  const runtime = new NativeRuntime({
    projectDir: dir,
    loadSettings: () => valid,
    saveSettings: (next) => next,
    credentials: new CredentialStore(new MemoryBackend(), {}),
    adapterFor: () => adapter,
  })
  t.after(async () => {
    try {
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
  const hold = (name: string, mark: string) => {
    const id = runtime.deploy("user", { name, template: "general" }).id
    runtime.createTask("user", {
      title: `work ${name}`,
      description: mark,
      criteria: [],
      priority: "normal",
      depends_on: [],
      assign_to: id,
    })
    return id
  }
  const workerCalls = () => adapter.requests.filter((request) => !isMaster(request)).length
  return { runtime, adapter, hold, workerCalls }
}
const status = (runtime: NativeRuntime, id: string) => runtime.agent(id)!.status
const timers = () => process.getActiveResourcesInfo().filter((name) => name === "Timeout").length

test("a short timeout REJECTS while the worker is still held, and touches nothing", { timeout: 30_000 }, async (t) => {
  const a = gate(t)
  const { runtime, hold, workerCalls } = await world(t, { "HOLD-A": a })
  const id = hold("A", "HOLD-A the first work")
  runtime.start()
  await waitFor(() => workerCalls() === 1, "the worker's held model call")
  const before = Date.now()
  const ended = await verdict(runtime.idle(150))
  assert.equal(ended, `rejected: ${MESSAGE}`, "a held worker makes a short timeout reject, with the honest message")
  assert.ok(Date.now() - before < 2_500, "and it does so at its deadline")
  assert.equal(status(runtime, id), "running", "the worker was not cancelled or changed")
  assert.equal(workerCalls(), 1, "no second request was made and no input was consumed")
  assert.equal(runtime.interruptionViews(id).length, 0, "nothing was interrupted")
  assert.equal(runtime.permissions.pendingRequests().length, 0)
  a.release()
  assert.equal(await verdict(runtime.idle(5_000)), "resolved", "once released the runtime becomes idle")
  assert.notEqual(status(runtime, id), "running")
})

test("an idle runtime resolves at once", { timeout: 30_000 }, async (t) => {
  const { runtime } = await world(t, {})
  runtime.deploy("user", { name: "A", template: "general" })
  assert.equal(await verdict(runtime.idle(10)), "resolved")
})

test("a worker that finishes inside the deadline resolves it", { timeout: 30_000 }, async (t) => {
  const a = gate(t)
  const { runtime, hold, workerCalls } = await world(t, { "HOLD-A": a })
  hold("A", "HOLD-A the work")
  runtime.start()
  await waitFor(() => workerCalls() === 1, "the held model call")
  setTimeout(() => a.release(), 150)
  assert.equal(await verdict(runtime.idle(8_000), 9_000), "resolved")
})

test("two held workers and two waiters keep separate deadlines", { timeout: 40_000 }, async (t) => {
  const a = gate(t)
  const b = gate(t)
  const { runtime, hold, workerCalls } = await world(t, { "HOLD-A": a, "HOLD-B": b })
  hold("A", "HOLD-A the first")
  hold("B", "HOLD-B the second")
  runtime.start()
  await waitFor(() => workerCalls() === 2, "both held model calls")
  const shortWaiter = runtime.idle(150)
  const longWaiter = runtime.idle(20_000)
  let longDone = false
  void longWaiter.then(
    () => (longDone = true),
    () => (longDone = true),
  )
  assert.equal(await verdict(shortWaiter), `rejected: ${MESSAGE}`, "the short waiter ends at its own deadline")
  a.release()
  await settle(600)
  assert.equal(longDone, false, "the long waiter is still waiting while the second worker is held")
  b.release()
  assert.equal(
    await verdict(longWaiter, 10_000),
    "resolved",
    "and the EXISTING long waiter itself resolves once both are released",
  )
})

test(
  "50 timeouts on one permanently busy worker leave no timer and no accumulated waiter",
  { timeout: 40_000 },
  async (t) => {
    const a = gate(t)
    const { runtime, hold, workerCalls } = await world(t, { "HOLD-A": a })
    const id = hold("A", "HOLD-A the work")
    runtime.start()
    await waitFor(() => workerCalls() === 1, "the held model call")
    // A subscription to the busy worker's end is what would accumulate: none may be made, so nothing is retained on it however often
    // a caller gives up. (The busy flag is only sampled while a caller is waiting, and nothing runs after the last one leaves.)
    const runner = (runtime as unknown as { runners: Map<string, { settled: () => Promise<void> }> }).runners.get(id)!
    const subscriptions = t.mock.method(runner, "settled")
    assert.equal(await verdict(runtime.idle(20)), `rejected: ${MESSAGE}`)
    const baseline = timers()
    for (let n = 0; n < 50; n++) assert.equal(await verdict(runtime.idle(10)), `rejected: ${MESSAGE}`)
    assert.equal(
      subscriptions.mock.callCount(),
      0,
      "no wait on the busy worker's end was made by 51 waiters that gave up",
    )
    assert.ok(timers() <= baseline, `${timers()} timers are active after 50 timeouts, ${baseline} before`)
  },
)
