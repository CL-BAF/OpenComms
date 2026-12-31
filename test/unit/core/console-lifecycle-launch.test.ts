/**
 * A failed internal coordinator launch (OC21-A22-O). Only inert handles this file owns: fake child objects with scripted events and
 * a refused, thrown, delayed or ignored signal, an injected health answer for every fixture that reports listening (no loopback
 * probe ever leaves the process), and the real ensureServe called from the console's own launch seam. No real OpenCode, no live
 * PID, no provider, no OS action. Every wait is bounded and every fake is disposed, so no timer or handle survives a test.
 */
import assert from "node:assert/strict"
import type { ChildProcess } from "node:child_process"
import { EventEmitter } from "node:events"
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { test, type TestContext } from "node:test"
import { RuntimeClaim } from "../../../src/orchestrator/runtime.js"
import { ensureServe, serveClaimState } from "../../../src/orchestrator/runtimes/opencode.js"
import { openConsole, sandbox, sleep, until } from "./console-lifecycle-fixture.js"

type Mode = "obey" | "delay" | "refuse" | "throw" | "ignore" | "close-only" | "exit-only"

/** A child this file owns. `legacy` leaves exitCode and signalCode undefined, as older fakes do: that is not proof of an exit. */
class Fake extends EventEmitter {
  pid: number | undefined = 424242
  exitCode: number | null | undefined
  signalCode: string | null | undefined
  killed = false
  signals = 0
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  private timer: NodeJS.Timeout | undefined
  constructor(
    private readonly mode: Mode,
    private readonly delayMs = 40,
    legacy = false,
  ) {
    super()
    if (!legacy) {
      this.exitCode = null
      this.signalCode = null
    }
  }
  kill(): boolean {
    this.signals++
    if (this.mode === "throw") throw new Error("EPERM operation not permitted secret-token-value C:/private/path")
    if (this.mode === "refuse") return false
    this.killed = true
    if (this.mode === "obey") setImmediate(() => this.end(143))
    // An exit with the close withheld: the stdio streams are still open, as with a real child whose pipes linger.
    if (this.mode === "exit-only") setImmediate(() => this.exitOnly(143))
    if (this.mode === "delay") this.timer = setTimeout(() => this.end(143), this.delayMs)
    // A close with no exit field and no exit event: evidence only through the event itself.
    if (this.mode === "close-only") this.timer = setTimeout(() => this.emit("close", null, null), this.delayMs)
    return true
  }
  listening(port: number): void {
    this.stdout.write("opencode server listening on http://127.0.0.1:" + port + "\n")
  }
  private closed = false
  exitOnly(code: number | null): void {
    if (typeof this.exitCode === "number") return
    this.exitCode = code
    this.emit("exit", code, null)
  }
  closeNow(): void {
    if (this.closed) return
    this.closed = true
    this.emit("close", this.exitCode ?? null, null)
  }
  end(code: number | null): void {
    this.exitOnly(code)
    this.closeNow()
  }
  dispose(): void {
    if (this.timer) clearTimeout(this.timer)
    this.end(0)
    this.stdout.destroy()
    this.stderr.destroy()
  }
  counts() {
    return { exit: this.listenerCount("exit"), close: this.listenerCount("close"), error: this.listenerCount("error") }
  }
}

const asChild = (fake: Fake) => fake as unknown as ChildProcess
const healthy = (): Promise<Response> => Promise.resolve(Response.json({ healthy: true, version: "1.18.25" }))
const unhealthy = (): Promise<Response> => Promise.resolve(Response.json({ healthy: false, version: "1.18.25" }))

function launcher(box: ReturnType<typeof sandbox>, make: (n: number, port: number) => Fake) {
  const made: Fake[] = []
  const spawnFn = (_cmd: string, args: string[]) => {
    const port = Number(args[args.indexOf("--port") + 1])
    const fake = make(made.length, port)
    made.push(fake)
    return asChild(fake)
  }
  box.cleanup(() => made.forEach((fake) => fake.dispose()))
  return { made, spawnFn }
}

/** ensureServe with the health answer ALWAYS injected: no fixture can reach a loopback port. */
const launch = (
  project: string,
  spawnFn: (cmd: string, args: string[]) => ChildProcess,
  over: Record<string, unknown> = {},
) =>
  ensureServe({
    projectDir: project,
    preferredPort: 4931,
    spawnFn: spawnFn as never,
    readyTimeoutMs: 150,
    exitWaitMs: 150,
    healthFetch: healthy as never,
    ...over,
  })

/** A fake that reports listening at once. */
const ready =
  (mode: Mode, delay = 40) =>
  (_n: number, port: number) => {
    const fake = new Fake(mode, delay)
    setImmediate(() => fake.listening(port))
    return fake
  }

test("F2 fixture: an error with no pid and no close, with older exit fields, is NOT proof that nothing ran. The child is handed back, no second launch happens, and after its end is seen a retry really succeeds", async (t) => {
  const box = sandbox(t)
  const { made, spawnFn } = launcher(box, (n, port) => {
    const fake = new Fake(n === 0 ? "ignore" : "obey", 40, n === 0)
    if (n === 0) {
      fake.pid = undefined
      setImmediate(() => fake.emit("error", new Error("spawn failed")))
    } else setImmediate(() => fake.listening(port))
    return fake
  })
  const first = await launch(box.first, spawnFn)
  assert.equal(first.ok, false)
  assert.equal(first.retiring, asChild(made[0]!), "the unconfirmed child is handed back to its owner")
  assert.equal(made[0]!.signals, 1, "asked to end exactly once")
  const again = await launch(box.first, spawnFn)
  assert.equal(again.ok, false)
  assert.equal(made.length, 1, "no second launch while the first is unconfirmed")
  made[0]!.end(1) // the end is finally seen
  await sleep(40)
  const retried = await launch(box.first, spawnFn)
  assert.equal(made.length, 2)
  assert.equal(retried.ok, true, "a real retry with a valid injected V1 answer succeeds: " + retried.detail)
  assert.equal(retried.version, "1.18.25")
  assert.equal(retried.child, asChild(made[1]!))
  assert.equal(retried.retiring ?? null, null, "the success result carries no retiring handle")
})

test("a failing health answer is a separate failure: the child it launched is retired and seen to end, and the retry afterwards succeeds", async (t) => {
  const box = sandbox(t)
  const { made, spawnFn } = launcher(box, ready("obey"))
  const failed = await launch(box.first, spawnFn, { healthFetch: unhealthy })
  assert.equal(failed.ok, false)
  assert.match(failed.detail, /V1/)
  assert.equal(failed.retiring ?? null, null, "its end was seen")
  assert.equal(made[0]!.signals, 1)
  await sleep(40)
  const good = await launch(box.first, spawnFn)
  assert.equal(good.ok, true, good.detail)
  assert.equal(made.length, 2)
})

test("readiness failure with a prompt exit after the signal: the end is seen, nothing is handed back, and a retry launches", async (t) => {
  const box = sandbox(t)
  const { made, spawnFn } = launcher(box, () => new Fake("obey"))
  const failed = await launch(box.first, spawnFn) // never prints the listening line
  assert.equal(failed.ok, false)
  assert.equal(failed.retiring ?? null, null)
  assert.equal(made[0]!.signals, 1)
  assert.equal(failed.child, null)
  assert.equal(failed.authHeader, null)
  await sleep(30)
  await launch(box.first, spawnFn)
  assert.equal(made.length, 2, "the claim was released: the retry launched")
})

test("a delayed exit inside the wait is seen. One after the wait is handed back and its real end clears everything. A retry then succeeds", async (t) => {
  const inside = sandbox(t)
  const a = launcher(inside, ready("delay", 30))
  const quick = await launch(inside.first, a.spawnFn, { healthFetch: unhealthy, exitWaitMs: 500 })
  assert.equal(quick.retiring ?? null, null, "exit seen inside the wait")
  const outside = sandbox(t)
  const b = launcher(outside, ready("delay", 400))
  const started = Date.now()
  const slow = await launch(outside.first, b.spawnFn, { healthFetch: unhealthy, exitWaitMs: 60 })
  assert.ok(Date.now() - started < 1500, "the whole failure path stayed bounded")
  assert.equal(slow.retiring, asChild(b.made[0]!))
  assert.equal(b.made[0]!.signals, 1, "asked once, not again while waiting")
  await until(() => typeof b.made[0]!.exitCode === "number", "the real exit", 3000)
  await sleep(40)
  const retry = await launch(outside.first, b.spawnFn)
  assert.equal(b.made.length, 2, "after the real end a retry launches")
  assert.equal(retry.ok, true, retry.detail)
})

test("a refused, thrown or ignored request is never taken as an exit, leaks nothing, repeats nothing and allows no second launch. Listeners do not accumulate, even when the request throws", async (t) => {
  for (const mode of ["refuse", "throw", "ignore"] as const) {
    const box = sandbox(t)
    const { made, spawnFn } = launcher(box, () => new Fake(mode))
    const result = await launch(box.first, spawnFn)
    assert.equal(result.ok, false, mode)
    assert.equal(result.retiring, asChild(made[0]!), mode + ": still accounted for")
    assert.equal(made[0]!.signals, 1, mode + ": one request only")
    const after = made[0]!.counts()
    assert.deepEqual(after, { exit: 1, close: 1, error: 1 }, mode + ": only the launch's own three observers remain")
    const text = JSON.stringify({ ...result, retiring: undefined, child: undefined })
    for (const secret of ["secret-token-value", "C:/private/path", "EPERM", "ocserve-"])
      assert.equal(text.includes(secret), false, mode + ": no " + secret + " in the result")
    await launch(box.first, spawnFn)
    await launch(box.first, spawnFn)
    assert.equal(made.length, 1, mode + ": no second launch while the first is unconfirmed")
    assert.equal(made[0]!.signals, 1, mode + ": no repeated request by later launches")
    assert.deepEqual(made[0]!.counts(), after, mode + ": no listener was added by them")
  }
})

test("evidence is kept from the spawn: a close that arrives alone, a close that already happened, and an exit before a delayed close all count", async (t) => {
  // A close alone during cleanup, with no exit field and no exit event.
  const a = sandbox(t)
  const closeOnly = launcher(a, () => new Fake("close-only", 25, true))
  const began = Date.now()
  const one = await launch(a.first, closeOnly.spawnFn, { exitWaitMs: 2000 })
  assert.equal(one.retiring ?? null, null, "a close alone is the end")
  assert.ok(Date.now() - began < 1500, "seen as soon as it happened, not at the end of the wait")
  // A close that had ALREADY happened before cleanup began: no request is made and nothing waits for it again.
  const b = sandbox(t)
  const early = launcher(b, () => {
    const fake = new Fake("ignore", 40, true)
    setTimeout(() => fake.emit("close", null, null), 15)
    return fake
  })
  const began2 = Date.now()
  const two = await launch(b.first, early.spawnFn, { readyTimeoutMs: 400, exitWaitMs: 2000 })
  assert.equal(two.ok, false)
  assert.equal(two.retiring ?? null, null)
  assert.equal(early.made[0]!.signals, 0, "it had already ended: no request at all")
  assert.ok(Date.now() - began2 < 1500)
  // An exit first and the close a good while later: the exit is evidence, the claim is freed only by the close.
  const c = sandbox(t)
  const late = launcher(c, (n, port) => {
    const fake = new Fake(n === 0 ? "ignore" : "obey")
    if (n === 0) {
      fake.kill = () => {
        fake.signals++
        setImmediate(() => {
          fake.exitCode = 143
          fake.emit("exit", 143, null)
        })
        setTimeout(() => fake.emit("close", 143, null), 120)
        return true
      }
    }
    setImmediate(() => fake.listening(port))
    return fake
  })
  const three = await launch(c.first, late.spawnFn, { healthFetch: unhealthy, exitWaitMs: 1000 })
  assert.equal(three.retiring ?? null, null, "the exit before the close is evidence")
  // The release started at the exit and is proven before a new owner is granted, with the close still 100 ms away.
  assert.deepEqual(claimFiles(c.first), [], "the exit alone released the claim")
  const next = await launch(c.first, late.spawnFn)
  assert.equal(next.ok, true, next.detail)
  assert.equal(late.made.length, 2)
  await sleep(250) // the first launch's close arrives now and changes nothing
  assert.equal(claimFiles(c.first).length, 1, "the newer owner's record is still there")
  const after = await launch(c.first, late.spawnFn, { existing: asChild(late.made[1]!) })
  assert.equal(after.ok, true, after.detail)
  assert.equal(late.made.length, 2, "the newer owner still serves")
})

test("an owner-claim collision after the spawn retires the child the same way, with the end seen or handed back", async (t) => {
  for (const mode of ["obey", "ignore"] as const) {
    const box = sandbox(t)
    const { made, spawnFn } = launcher(box, () => {
      // Between the first claim and the one that names the child, another claim takes the record.
      const dir = join(box.first, ".opencomms", "runtime-owners")
      for (const file of readdirSync(dir))
        writeFileSync(
          join(dir, file),
          JSON.stringify({ version: 1, key: "x", pid: 1, child: null, nonce: "a".repeat(32) }),
        )
      return new Fake(mode)
    })
    const result = await launch(box.first, spawnFn)
    assert.equal(result.ok, false, mode)
    assert.equal(made.length, 1)
    assert.equal(made[0]!.signals, 1)
    if (mode === "obey") assert.equal(result.retiring ?? null, null)
    else assert.equal(result.retiring, asChild(made[0]!))
  }
})

test("an absent process: a synchronous spawn failure frees the slot, a real-style error then close does too", async (t) => {
  const box = sandbox(t)
  let calls = 0
  const throwing = () => {
    calls++
    throw new Error("ENOENT secret-token-value")
  }
  const gone = await launch(box.first, throwing as never)
  assert.equal(gone.ok, false)
  assert.equal(gone.retiring ?? null, null, "reliable evidence that no process was created")
  assert.equal(JSON.stringify(gone).includes("secret-token-value"), false)
  assert.equal(serveClaimState(box.first), "none", "and its claim was released")
  const other = sandbox(t)
  const { made, spawnFn } = launcher(other, (n, port) => {
    const fake = new Fake("obey")
    if (n === 0) {
      fake.pid = undefined
      setImmediate(() => {
        fake.exitCode = -4058
        fake.emit("error", new Error("ENOENT"))
        fake.emit("close", -4058, null)
      })
    } else setImmediate(() => fake.listening(port))
    return fake
  })
  const first = await launch(other.first, spawnFn)
  assert.equal(first.retiring ?? null, null, "error then close with an exit code is an observed end")
  await sleep(40)
  const next = await launch(other.first, spawnFn)
  assert.equal(made.length, 2)
  assert.equal(next.ok, true, next.detail)
  assert.equal(calls, 1)
})

test("stale events from an earlier launch do not disturb a later one, and another project is never touched", async (t) => {
  const one = sandbox(t)
  const two = sandbox(t)
  const live = launcher(one, () => new Fake("obey"))
  const other = launcher(two, () => new Fake("ignore"))
  await launch(one.first, live.spawnFn)
  const stuck = await launch(two.first, other.spawnFn)
  assert.equal(stuck.retiring, asChild(other.made[0]!))
  live.made[0]!.emit("close", 143, null)
  live.made[0]!.emit("exit", 143, null)
  await sleep(40)
  assert.equal(other.made[0]!.signals, 1, "project two's child was never signalled again")
  assert.equal(live.made[0]!.signals, 1)
  await launch(one.first, live.spawnFn)
  assert.equal(live.made.length, 2, "project one is free to launch again")
  await launch(two.first, other.spawnFn)
  assert.equal(other.made.length, 1, "project two stays refused")
})

test("the exit wait is validated and capped: with controlled time it is exactly the cap, and no listener or timer is left", async (t) => {
  const box = sandbox(t)
  const bad = launcher(box, () => new Fake("obey"))
  for (const value of [0, -1, Number.NaN]) {
    const refused = await launch(box.first, bad.spawnFn, { exitWaitMs: value })
    assert.equal(refused.ok, false)
    assert.match(refused.detail, /exit wait/)
  }
  assert.equal(bad.made.length, 0, "nothing was launched for an invalid wait")

  const other = sandbox(t)
  const { made, spawnFn } = launcher(other, () => new Fake("ignore"))
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve))
  let settled: Awaited<ReturnType<typeof launch>> | null = null
  const running = launch(other.first, spawnFn, { readyTimeoutMs: 100, exitWaitMs: 1e9 }).then((r) => (settled = r))
  for (let i = 0; i < 5; i++) await flush()
  t.mock.timers.tick(100) // the readiness deadline: the child never reported listening
  for (let i = 0; i < 5; i++) await flush()
  assert.equal(made[0]!.signals, 1, "asked once when readiness failed")
  t.mock.timers.tick(9_999) // one millisecond short of the 10 s cap
  for (let i = 0; i < 5; i++) await flush()
  assert.equal(settled, null, "a 1e9 wait did not outlast the cap, and was not cut short either")
  t.mock.timers.tick(1)
  await running
  t.mock.timers.reset()
  assert.equal((settled as Awaited<ReturnType<typeof launch>> | null)?.retiring, asChild(made[0]!))
  assert.deepEqual(made[0]!.counts(), { exit: 1, close: 1, error: 1 }, "no listener was left behind")
})

// ---------------------------------------------------------------------------------------------------------------------------
// The console that called it, through ITS launch seam to the real ensureServe: truthful drain and shutdown on uncertainty.

/** The console's own seam, running the REAL ensureServe with this file's fake children and health answer. */
function seam(spawnFn: (cmd: string, args: string[]) => ChildProcess) {
  return (opts: Parameters<typeof ensureServe>[0]) =>
    ensureServe({
      ...opts,
      spawnFn: spawnFn as never,
      readyTimeoutMs: 150,
      exitWaitMs: 80,
      healthFetch: healthy as never,
    })
}

test("through the console seam: a stuck failed launch keeps the console responsible. No new launch, no project switch, no clean stop until an end is seen, and a repeated stop does not repeat the request", async (t) => {
  const box = sandbox(t)
  const { made, spawnFn } = launcher(box, () => new Fake("ignore", 40, true))
  let start!: () => Promise<{ ok: boolean; message: string }>
  const c = await openConsole(t, box, {
    settleMs: 300,
    stepMs: 250,
    serve: seam(spawnFn),
    serveStarter: (s) => (start = s),
  })
  const failed = await start()
  assert.equal(failed.ok, false)
  assert.equal(JSON.stringify(failed).includes("424242"), false, "the response never carries the handle or a PID")
  assert.equal(made[0]!.signals, 1, "the launch asked once")
  const second = await start()
  assert.match(second.message, /not been confirmed ended/)
  assert.equal(made.length, 1, "no accidental second launch")
  const id = await c.identity()
  const switched = await c.post("/api/workspace", { path: box.second }, { "X-OpenComms-Project": id.epoch })
  assert.notEqual(switched.status, 200, "no project switch while its end is uncertain")
  assert.equal((await c.get("/api/workspace")).body.data.current_project, box.first)
  for (let i = 1; i <= 3; i++) {
    const stop = await c.stop({}, "stuck-" + i)
    assert.equal(stop.status, 409, JSON.stringify(stop.body))
    assert.equal(stop.body.data.steps.find((s: { name: string }) => s.name === "serve_child").state, "timeout")
  }
  assert.equal(made[0]!.signals, 2, "the launch asked once and the first stop once more, and no later stop repeated it")
  assert.equal(c.stopped.length, 0)
  made[0]!.emit("close", null, null) // only a close, no exit event, no exit field
  await sleep(60)
  const drained = await c.stop({}, "stuck-done")
  assert.equal(drained.status, 200, JSON.stringify(drained.body))
  await until(() => c.stopped.length === 1, "close")
  assert.equal(c.stopped[0]!.clean, true)
})

test("through the console seam: a delayed exit and then a retry succeed before a stop, and that stop is clean", async (t) => {
  const box = sandbox(t)
  const { made, spawnFn } = launcher(box, (n, port) => {
    const fake = new Fake(n === 0 ? "delay" : "obey", 300)
    if (n > 0) setImmediate(() => fake.listening(port))
    return fake
  })
  let start!: () => Promise<{ ok: boolean; message: string }>
  const c = await openConsole(t, box, {
    settleMs: 300,
    stepMs: 250,
    serve: seam(spawnFn),
    serveStarter: (s) => (start = s),
  })
  assert.equal((await start()).ok, false) // fails, and its child is still ending after the wait
  assert.match((await start()).message, /not been confirmed ended/)
  await until(() => typeof made[0]!.exitCode === "number", "the delayed exit", 3000)
  await sleep(60)
  const retry = await start()
  assert.equal(retry.ok, true, retry.message)
  assert.equal(made.length, 2)
  const stopped = await c.stop({}, "after-retry")
  assert.equal(stopped.status, 200, JSON.stringify(stopped.body))
  await until(() => c.stopped.length === 1, "close")
  assert.equal(c.stopped[0]!.clean, true)
})

/** Replaces RuntimeClaim.release for one test: `plan` decides, per call, to fail, delay or run the real thing. */
function releasePlan(t: TestContext, plan: (call: number) => "real" | "fail" | { delay: number }) {
  const original = RuntimeClaim.prototype.release
  let calls = 0
  t.mock.method(RuntimeClaim.prototype, "release", async function (this: RuntimeClaim) {
    const step = plan(++calls)
    if (step === "fail") throw new Error("EBUSY the claim file is locked")
    if (typeof step === "object") await sleep(step.delay)
    return original.call(this)
  })
  return { calls: () => calls }
}

test("through the console seam: a release that fails is visible, blocks launch and switch and stop, and a later stop retries it safely", async (t) => {
  const box = sandbox(t)
  const { made, spawnFn } = launcher(box, (_n, port) => {
    const fake = new Fake("obey")
    setImmediate(() => fake.listening(port))
    return fake
  })
  // The close handler's release fails and so does the first stop's retry. Later calls run the real release.
  const plan = releasePlan(t, (call) => (call <= 2 ? "fail" : "real"))
  let start!: () => Promise<{ ok: boolean; message: string }>
  const c = await openConsole(t, box, {
    settleMs: 300,
    stepMs: 1500,
    serve: seam(spawnFn),
    serveStarter: (s) => (start = s),
  })
  assert.equal((await start()).ok, true)
  made[0]!.end(0) // the coordinator ends on its own: its close tries to release the claim, and that fails
  await until(() => serveClaimState(box.first) === "unconfirmed", "the failed release to be remembered")
  assert.match((await start()).message, /release has not been confirmed/, "no launch on top of it")
  assert.equal(made.length, 1)
  const id = await c.identity()
  assert.notEqual(
    (await c.post("/api/workspace", { path: box.second }, { "X-OpenComms-Project": id.epoch })).status,
    200,
  )
  assert.equal((await c.get("/api/workspace")).body.data.current_project, box.first, "no switching away")
  const first = await c.stop({}, "release-1")
  assert.equal(first.status, 409, JSON.stringify(first.body))
  const step = first.body.data.steps.find((s: { name: string }) => s.name === "serve_child")
  assert.deepEqual(step, { name: "serve_child", state: "failed", retry: "possible" }, "visible and retryable")
  assert.equal(serveClaimState(box.first), "unconfirmed")
  assert.equal(c.stopped.length, 0, "the console stays up")
  // The explicit retry: the next stop releases it for real.
  const second = await c.stop({}, "release-2")
  assert.equal(second.status, 200, JSON.stringify(second.body))
  assert.equal(serveClaimState(box.first), "none")
  assert.equal(plan.calls(), 3, "one release by the close, one retry by each stop")
  await until(() => c.stopped.length === 1, "close")
  assert.equal(c.stopped[0]!.clean, true)
})

test("through the console seam: a release still in flight is waited for, and only then is the stop clean", async (t) => {
  const box = sandbox(t)
  const { spawnFn } = launcher(box, (_n, port) => {
    const fake = new Fake("obey")
    setImmediate(() => fake.listening(port))
    return fake
  })
  releasePlan(t, () => ({ delay: 250 }))
  let start!: () => Promise<{ ok: boolean; message: string }>
  const c = await openConsole(t, box, {
    settleMs: 300,
    stepMs: 2000,
    serve: seam(spawnFn),
    serveStarter: (s) => (start = s),
  })
  assert.equal((await start()).ok, true)
  const stopped = await c.stop({}, "slow-release")
  assert.equal(stopped.status, 200, JSON.stringify(stopped.body))
  assert.equal(serveClaimState(box.first), "none", "the stop did not finish before the release did")
  await until(() => c.stopped.length === 1, "close")
  assert.equal(c.stopped[0]!.clean, true)
})

/** The files of the project's runtime ownership directory: the claim record this launch holds is one of them. */
const claimFiles = (project: string): string[] => {
  const dir = join(project, ".opencomms", "runtime-owners")
  return existsSync(dir) ? readdirSync(dir).map((name) => join(dir, name)) : []
}

test("R2 through the console seam: an exit seen with the close withheld and the release in flight. No switch, no new launch, and the stop waits until the claim file is really gone", async (t) => {
  const box = sandbox(t)
  const { made, spawnFn } = launcher(box, (_n, port) => {
    const fake = new Fake("exit-only")
    setImmediate(() => fake.listening(port))
    return fake
  })
  const plan = releasePlan(t, (call) => (call === 1 ? { delay: 400 } : "real"))
  let start!: () => Promise<{ ok: boolean; message: string }>
  const c = await openConsole(t, box, {
    settleMs: 300,
    stepMs: 3000,
    serve: seam(spawnFn),
    serveStarter: (s) => (start = s),
  })
  assert.equal((await start()).ok, true)
  assert.equal(claimFiles(box.first).length, 1, "this launch holds its claim")
  made[0]!.exitOnly(0) // the coordinator ends on its own. Its close has not arrived and does not until the end of the test
  assert.equal(serveClaimState(box.first), "releasing", "the release is visible from the exit on, not from the close")
  const refused = await start()
  assert.equal(refused.ok, false)
  assert.match(
    refused.message,
    /release has not been confirmed/,
    "no new owner while the first one's release is unproven",
  )
  assert.equal(made.length, 1, "nothing was launched")
  const id = await c.identity()
  assert.notEqual(
    (await c.post("/api/workspace", { path: box.second }, { "X-OpenComms-Project": id.epoch })).status,
    200,
    "no project switch with the claim file still held",
  )
  assert.equal((await c.get("/api/workspace")).body.data.current_project, box.first)
  const stop = await c.stop({}, "r2-exit-only")
  assert.equal(stop.status, 200, JSON.stringify(stop.body))
  assert.deepEqual(claimFiles(box.first), [], "the stop reported ok only after the claim file was gone")
  assert.equal(serveClaimState(box.first), "none")
  assert.equal(plan.calls(), 1, "released once, from the exit")
  await until(() => c.stopped.length === 1, "close")
  assert.equal(c.stopped[0]!.clean, true)
  made[0]!.closeNow() // the late close of the first launch: nothing to do
  await sleep(40)
  assert.equal(plan.calls(), 1)
})

test("R2 through ensureServe: the release starts at the exit, a launch waits for it, and a late close of the older launch never releases or disturbs the newer owner", async (t) => {
  const box = sandbox(t)
  const { made, spawnFn } = launcher(box, () => {
    const fake = new Fake("exit-only")
    setImmediate(() => fake.listening(4931))
    return fake
  })
  const plan = releasePlan(t, (call) => (call === 1 ? { delay: 300 } : "real"))
  const one = await launch(box.first, spawnFn)
  assert.equal(one.ok, true, one.detail)
  made[0]!.exitOnly(0)
  assert.equal(serveClaimState(box.first), "releasing")
  const began = Date.now()
  const two = await launch(box.first, spawnFn) // waits for the release in flight, then is the new owner
  assert.ok(Date.now() - began >= 200, "it waited for the first release")
  assert.equal(two.ok, true, two.detail)
  assert.equal(made.length, 2)
  assert.equal(plan.calls(), 1)
  const files = claimFiles(box.first)
  assert.equal(files.length, 1)
  const record = readFileSync(files[0]!, "utf8")
  made[0]!.closeNow() // a late close of the FIRST launch
  await sleep(60)
  assert.equal(plan.calls(), 1, "a late close made no release call")
  assert.equal(readFileSync(files[0]!, "utf8"), record, "the newer owner's record is untouched")
  assert.equal(serveClaimState(box.first), "none")
  const three = await launch(box.first, spawnFn, { existing: asChild(made[1]!) })
  assert.equal(three.ok, true, "the newer owner still serves: " + three.detail)
  assert.equal(made.length, 2, "and was reused, not replaced")
})

test("R2 through the console seam: an unreadable, malformed or missing record is unknown ownership. It is preserved, needs operator review, is never called another owner, and is not retried", async (t) => {
  for (const damage of ["malformed", "missing"] as const) {
    const box = sandbox(t)
    const { made, spawnFn } = launcher(box, (_n, port) => {
      const fake = new Fake("obey")
      setImmediate(() => fake.listening(port))
      return fake
    })
    const plan = releasePlan(t, () => "real")
    let start!: () => Promise<{ ok: boolean; message: string }>
    const c = await openConsole(t, box, {
      settleMs: 300,
      stepMs: 1500,
      serve: seam(spawnFn),
      serveStarter: (s) => (start = s),
    })
    assert.equal((await start()).ok, true, damage)
    const [file] = claimFiles(box.first)
    if (damage === "malformed") writeFileSync(file!, "{ not json")
    else rmSync(file!)
    const kept = existsSync(file!) ? readFileSync(file!, "utf8") : null
    made[0]!.end(0)
    await until(() => serveClaimState(box.first) === "review", damage + ": the unknown ownership to be recognised")
    const refused = await start()
    assert.match(refused.message, /could not be confirmed as this console's/, damage)
    assert.equal(
      /another (claim|owner)|different owner|belongs to/i.test(refused.message),
      false,
      damage + ": no owner is claimed",
    )
    assert.equal(made.length, 1, damage + ": nothing was launched")
    const id = await c.identity()
    assert.notEqual(
      (await c.post("/api/workspace", { path: box.second }, { "X-OpenComms-Project": id.epoch })).status,
      200,
      damage,
    )
    for (const operation of ["review-1", "review-2"]) {
      const stop = await c.stop({}, damage + operation)
      assert.equal(stop.status, 409, JSON.stringify(stop.body))
      assert.deepEqual(
        stop.body.data.steps.find((s: { name: string }) => s.name === "serve_child"),
        { name: "serve_child", state: "failed", retry: "not_possible" },
      )
      assert.equal(stop.body.data.retry, "not_possible")
      assert.equal(JSON.stringify(stop.body).includes(kept ?? "\u0000none"), false)
    }
    assert.equal(plan.calls(), 1, damage + ": an unknown record is never retried")
    assert.equal(
      existsSync(file!) ? readFileSync(file!, "utf8") : null,
      kept,
      damage + ": the record was preserved exactly",
    )
    const result = await c.handle.shutdown()
    assert.equal(result.clean, false, damage + ": not clean while the record is unreviewed")
  }
})

test("an owner signal while a failed launch's child is unconfirmed is not clean, and ends within its bound", async (t) => {
  const box = sandbox(t)
  const { spawnFn } = launcher(box, () => new Fake("refuse"))
  let start!: () => Promise<{ ok: boolean; message: string }>
  const c = await openConsole(t, box, { stepMs: 250, serve: seam(spawnFn), serveStarter: (s) => (start = s) })
  await start()
  const began = Date.now()
  const result = await c.handle.shutdown()
  assert.ok(Date.now() - began < 5000, "bounded")
  assert.equal(result.clean, false, "a request being refused is not an exit")
})
