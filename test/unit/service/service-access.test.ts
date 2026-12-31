/**
 * The service keeps proving that its folder is private while it serves (OC21-A06-E7: R01, G01).
 *
 * Everything is synthetic: disposable folders below the user's profile, an injected verifier and injected metadata and
 * clocks for every drift, deadline and expiry case, and the real helper only where a test says so (Windows). No ACL, mode
 * or other permission is ever edited, no real service or credential is touched, and each folder is removed afterwards.
 */
import assert from "node:assert/strict"
import childProcess from "node:child_process"
import { randomBytes } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { homedir } from "node:os"
import { join } from "node:path"
import { monitorEventLoopDelay, performance } from "node:perf_hooks"
import { test, type TestContext } from "node:test"
import { ServiceClient } from "../../../src/service/client.js"
import { ServiceServer } from "../../../src/service/server.js"
import {
  CREDENTIAL_FILE,
  DISCOVERY_FILE,
  LOCK_FILE,
  STATE_FILE,
  InspectionUnavailable,
  inspectWindows,
  inspectWindowsAsync,
  matchesPublishedCredential,
  prepareAccessCheck,
  readCredential,
  retainedSubject,
  writeCredential,
  type AclReport,
  type StatFacts,
} from "../../../src/service/state.js"
import { AccessEvidence, type HelperRun } from "../../../src/service/access-evidence.js"

const USER = "S-1-5-21-111-222-333-1001"
const EVERYONE = "S-1-1-0"
const NAMES = [STATE_FILE, LOCK_FILE, DISCOVERY_FILE, CREDENTIAL_FILE]
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(check: () => boolean, what: string, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`)
    await sleep(5)
  }
}

/** A fresh folder directly below the user's profile, removed after the test. */
function root(t: TestContext): string {
  const dir = join(homedir(), "OC21-A06-E7-" + randomBytes(6).toString("hex"))
  mkdirSync(dir, { mode: 0o700 })
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const serviceDir = (base: string) => join(base, "service")

/** A report that says every path is private to the user. */
const privateReport = (
  paths: string[],
  change: (entries: AclReport["entries"]) => void = () => undefined,
): AclReport => {
  const entries = paths.map((path) => ({
    path,
    reparse: false,
    owner: USER,
    rules: [{ sid: USER, type: "Allow" }],
  }))
  change(entries)
  return { user: USER, entries }
}

interface Probe {
  calls: number
  concurrent: number
  maxConcurrent: number
  starts: number[]
  signals: AbortSignal[]
}

/** A verifier whose behaviour per call is chosen by the test. Never launches anything. */
const verifier = (
  behave: (call: number, paths: string[], signal: AbortSignal) => HelperRun | Promise<AclReport> | AclReport,
) => {
  const probe: Probe = { calls: 0, concurrent: 0, maxConcurrent: 0, starts: [], signals: [] }
  const inspect = (paths: string[], signal: AbortSignal) => {
    const call = ++probe.calls
    probe.starts.push(performance.now())
    probe.signals.push(signal)
    probe.concurrent++
    probe.maxConcurrent = Math.max(probe.maxConcurrent, probe.concurrent)
    const done = () => probe.concurrent--
    const made = behave(call, paths, signal)
    if (made instanceof Promise) return made.finally(done)
    if ("report" in made) {
      void made.report.then(done, done)
      return made as HelperRun
    }
    done()
    return Promise.resolve(made as AclReport)
  }
  return { probe, inspect }
}

const FAST = { intervalMs: 40, floorMs: 10, deadlineMs: 400, settleMs: 100 }

async function serve(
  t: TestContext,
  access: NonNullable<ConstructorParameters<typeof ServiceServer>[0]["access"]>,
  extra: Partial<ConstructorParameters<typeof ServiceServer>[0]> = {},
) {
  const base = root(t)
  const server = new ServiceServer({
    dir: serviceDir(base),
    version: "test",
    leaseCheckMs: 15,
    ...extra,
    access: { platform: "win32", ...FAST, ...access },
  })
  const discovery = await server.start()
  t.after(() => server.stop().catch(() => undefined))
  return { base, dir: serviceDir(base), server, discovery }
}

const records = (dir: string) => (existsSync(dir) ? readdirSync(dir).sort() : [])
const stopped = (server: ServiceServer, ms = 4000) =>
  Promise.race([
    server.whenStopped(),
    sleep(ms).then(() => {
      throw new Error("the service did not stop")
    }),
  ])

// ---------------------------------------------------------------------------------------------------------------
// Normal running

test("nothing is inspected before a start, and a healthy service keeps its proof fresh, one inspection at a time", async (t) => {
  const { probe, inspect } = verifier((_, paths) => privateReport(paths))
  const base = root(t)
  const server = new ServiceServer({
    dir: serviceDir(base),
    version: "test",
    leaseCheckMs: 15,
    access: { platform: "win32", ...FAST, inspect },
  })
  assert.equal(probe.calls, 0, "constructing a service inspects nothing")
  assert.equal(existsSync(serviceDir(base)), false, "and creates nothing")
  await server.start()
  t.after(() => server.stop().catch(() => undefined))
  await until(() => probe.calls >= 4, "four periodic inspections")
  assert.equal(probe.maxConcurrent, 1, "single flight")
  assert.ok(server.accessFresh())
  const gaps = probe.starts.slice(1).map((at, i) => at - probe.starts[i]!)
  assert.ok(
    gaps.every((gap) => gap >= FAST.floorMs - 2),
    `starts are spaced by the floor: ${gaps.join(",")}`,
  )
  assert.ok((server.accessStats().ageMs ?? 1e9) < FAST.intervalMs * 3, "the proof is renewed, not just old")
  const client = await ServiceClient.connect({ dir: serviceDir(base) })
  assert.equal(((await client.call("service.status")) as { sessions: number }).sessions, 1)
  client.close()
})

test("a second start finds the election held, and the access checks change none of it", async (t) => {
  const { inspect } = verifier((_, paths) => privateReport(paths))
  const { dir } = await serve(t, { inspect })
  const second = new ServiceServer({ dir, version: "test", access: { platform: "win32", ...FAST, inspect } })
  await assert.rejects(second.start(), (error: { code?: string }) => error.code === "already_running")
  assert.ok(existsSync(join(dir, DISCOVERY_FILE)), "the running service's records are untouched")
})

test("unrelated churn in the folder never stops the service, and an active client keeps working", async (t) => {
  const { probe, inspect } = verifier((_, paths) => privateReport(paths))
  const { dir, server } = await serve(t, { inspect })
  const client = await ServiceClient.connect({ dir })
  for (let round = 0; round < 12; round++) {
    const other = join(dir, `unrelated-${round}.tmp`)
    writeFileSync(other, "x".repeat(round))
    await sleep(15)
    writeFileSync(other, "y")
    unlinkSync(other)
  }
  await until(() => probe.calls >= 4, "inspections during the churn")
  assert.equal(server.accessStopReason, null)
  assert.ok(server.accessFresh())
  assert.equal(((await client.call("service.status")) as { sessions: number }).sessions, 1)
  client.close()
})

// ---------------------------------------------------------------------------------------------------------------
// Lost protection and ambiguous evidence stop the service

const drifts: Array<[string, (entries: AclReport["entries"]) => void]> = [
  ["another account is allowed", (e) => e[0]!.rules.push({ sid: EVERYONE, type: "Allow" })],
  ["the folder has another owner", (e) => (e[0]!.owner = "S-1-5-21-9-9-9-500")],
  ["a record is a link", (e) => (e[2]!.reparse = true)],
  ["a rule is malformed", (e) => e[1]!.rules.push({ sid: "not-a-sid", type: "Allow" })],
  ["a rule is of an unknown kind", (e) => e[1]!.rules.push({ sid: USER, type: "Audit" })],
  ["a record has no readable permissions", (e) => (e[3]!.rules = [])],
  ["the answer is about a different path", (e) => (e[1]!.path = e[1]!.path + "-other")],
]

for (const [name, change] of drifts)
  test(`${name}: the service stops itself and leaves only its identity`, async (t) => {
    const { inspect } = verifier((call, paths) => privateReport(paths, call >= 2 ? change : undefined))
    const { dir, server } = await serve(t, { inspect })
    await stopped(server)
    assert.ok(server.accessStopReason, "a reason was kept")
    assert.deepEqual(records(dir), [STATE_FILE].sort(), "no discovery, credential or lock is left behind")
    await assert.rejects(ServiceClient.connect({ dir }), (error: { code?: string }) => error.code === "not_running")
  })

test("an answer with the wrong number of entries, or one that cannot be read, stops the service", async (t) => {
  for (const make of [
    (paths: string[]) => ({ user: USER, entries: privateReport(paths).entries.slice(1) }),
    () => Promise.reject(new Error("unreadable")),
  ]) {
    const { inspect } = verifier((_, paths) => make(paths) as never)
    const { server } = await serve(t, { inspect })
    await stopped(server)
    assert.ok(server.accessStopReason)
  }
})

// ---------------------------------------------------------------------------------------------------------------
// The inspection itself failing: bounded retry, then no proof left

test("a helper that fails to run is retried a bounded number of times, each start spaced by the floor, then recovers", async (t) => {
  const { probe, inspect } = verifier((call, paths) =>
    call >= 2 && call <= 3 ? Promise.reject(new InspectionUnavailable("failed")) : privateReport(paths),
  )
  const { server } = await serve(t, { inspect, capMs: 5000 })
  await until(() => probe.calls >= 6, "retries and a recovery")
  assert.equal(server.accessStopReason, null, "two failures in a row are within the budget")
  assert.ok(server.accessFresh())
  const gaps = probe.starts.slice(1).map((at, i) => at - probe.starts[i]!)
  assert.ok(gaps.every((gap) => gap >= FAST.floorMs - 2))
})

test("an inspection that never succeeds ends in no proof, and the service stops (no fallback)", async (t) => {
  const { probe, inspect } = verifier((call, paths) =>
    call === 1 ? privateReport(paths) : Promise.reject(new InspectionUnavailable("start")),
  )
  const { dir, server } = await serve(t, { inspect, capMs: 1500, intervalMs: 200 })
  await stopped(server)
  assert.match(String(server.accessStopReason), /expired/)
  assert.ok(probe.calls <= 30, `bounded: ${probe.calls}`)
  assert.deepEqual(records(dir), [STATE_FILE])
})

test("an inspection that does not answer by the deadline is cut off, counted as no answer, and the proof then expires", async (t) => {
  const { probe, inspect } = verifier((call, paths, signal) =>
    call === 1
      ? privateReport(paths)
      : new Promise<AclReport>((_, reject) =>
          signal.addEventListener("abort", () => reject(new InspectionUnavailable("aborted"))),
        ),
  )
  const { server } = await serve(t, { inspect, capMs: 1500, deadlineMs: 80 })
  await stopped(server)
  assert.ok(
    probe.signals.slice(1).every((signal) => signal.aborted),
    "each hung inspection was told to stop",
  )
  assert.match(String(server.accessStopReason), /expired/)
})

/** Wait for `promise`, failing at `ms`; the timer is always released, so a settled wait never keeps the process alive. */
async function bounded<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out (${ms} ms) waiting for ${what}`)), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

test("a verifier that ignores its signal is still not waited for past the deadline", async (t) => {
  const { probe, inspect } = verifier((call, paths) =>
    call === 1 ? privateReport(paths) : new Promise<AclReport>(() => undefined),
  )
  // Keep startup and the first heartbeat outside the deadline measurement. Make the
  // first periodic inspection due, then age its successful proof in real time.
  let due = 0
  let phase: number | undefined
  const elapsed = () => due + (phase === undefined ? 0 : performance.now() - phase)
  const ready = performance.now()
  const { server } = await bounded(
    serve(t, { inspect, capMs: 1500, deadlineMs: 60, mono: elapsed, wall: elapsed }),
    30_000,
    "the service to be ready",
  )
  due = FAST.intervalMs * 2
  await until(() => probe.calls > 0, "the first periodic inspection", 30_000 - (performance.now() - ready))
  phase = probe.starts[0]!
  const readiness = phase - ready
  // A bounded wait for the teardown, longer than the bound under test so that its failure is the assertion's.
  await bounded(server.whenStopped(), 10_000, "the service to stop")
  const took = performance.now() - phase
  t.diagnostic(
    `first check after ${readiness.toFixed(0)} ms, teardown ${took.toFixed(0)} ms later, ${probe.calls} checks`,
  )
  assert.ok(took < 3000, `the phase took ${took.toFixed(0)} ms`)
  // Shutdown also aborts a pending check. A third start proves the deadline freed
  // the service to retry while the second verifier was still ignoring its signal.
  assert.ok(probe.calls >= 3, "the service retried after the verifier deadline")
  assert.ok(probe.signals[1]!.aborted, "cancellation was requested")
  assert.ok(
    probe.signals.slice(1).every((signal) => signal.aborted),
    "every stalled check received cancellation",
  )
  assert.ok(probe.concurrent >= 1, "and it never answered")
  assert.match(String(server.accessStopReason), /expired/, "the proof expired")
  assert.equal(server.accessFresh(), false, "and was not renewed")
})

// ---------------------------------------------------------------------------------------------------------------
// Stale results

test("an answer for objects that were replaced during the inspection is never used", async (t) => {
  let release: () => void = () => undefined
  const gate = new Promise<void>((resolve) => (release = resolve))
  const { inspect } = verifier(async (call, paths) => {
    if (call === 2) await gate
    return privateReport(paths)
  })
  const served = await serve(t, { inspect })
  await until(() => served.server.accessStats().inFlight, "an inspection in flight")
  // The discovery record is replaced by another object (same bytes) while the inspection is out.
  const path = join(served.dir, DISCOVERY_FILE)
  const bytes = readFileSync(path)
  unlinkSync(path)
  writeFileSync(path, bytes)
  release()
  await stopped(served.server)
  assert.ok(served.server.accessStopReason, "the objects changed, so the service ended itself")
  assert.ok(!served.server.accessFresh())
})

test("a late answer after the proof expired is not a renewal", async (t) => {
  const { inspect } = verifier(async (call, paths) => {
    if (call >= 2) await sleep(2000) // arrives after the evidence (cap 1.5 s) is already too old
    return privateReport(paths)
  })
  const { server } = await serve(t, { inspect, capMs: 1500, deadlineMs: 5000, intervalMs: 30 })
  await stopped(server)
  assert.match(String(server.accessStopReason), /expired/)
  assert.equal(server.accessFresh(), false)
})

test("an answer that arrives after the election was lost ends the service", async (t) => {
  let release: () => void = () => undefined
  const gate = new Promise<void>((resolve) => (release = resolve))
  const { inspect } = verifier(async (call, paths) => {
    if (call === 2) await gate
    return privateReport(paths)
  })
  const { dir, server } = await serve(t, { inspect })
  await until(() => server.accessStats().inFlight, "an inspection in flight")
  unlinkSync(join(dir, LOCK_FILE)) // the election record is gone while the inspection is out
  release()
  await stopped(server)
  assert.equal(server.accessFresh(), false)
})

test("a late answer after stop changes nothing, and the stop settles within its bound", async (t) => {
  let release: () => void = () => undefined
  const gate = new Promise<void>((resolve) => (release = resolve))
  const { probe, inspect } = verifier(async (call, paths, signal) => {
    if (call === 2) {
      signal.addEventListener("abort", () => undefined)
      await gate
    }
    return privateReport(paths)
  })
  const { server } = await serve(t, { inspect })
  await until(() => server.accessStats().inFlight, "an inspection in flight")
  const began = performance.now()
  const result = await server.stop()
  assert.ok(performance.now() - began < 2000, "stop did not wait for the hung inspection")
  assert.ok(probe.signals[1]!.aborted, "the inspection was told to stop")
  const calls = probe.calls
  release()
  await sleep(120)
  assert.equal(probe.calls, calls, "nothing new started after the stop")
  assert.equal(server.accessFresh(), false)
  assert.equal(result.unsettled, 0)
})

// ---------------------------------------------------------------------------------------------------------------
// A helper's actual end (D2)

test("a cancellation notice is not an end: a helper that has not ended is accounted for, nothing more is launched", async (t) => {
  let finish: () => void = () => undefined
  const never = new Promise<void>((resolve) => (finish = resolve))
  const { probe, inspect } = verifier((call, paths, signal) =>
    call === 1
      ? privateReport(paths)
      : {
          // The report fails the moment it is aborted, as an abort callback does, but the child has not closed.
          report: new Promise<AclReport>((_, reject) =>
            signal.addEventListener("abort", () => reject(new InspectionUnavailable("aborted"))),
          ),
          settled: never,
        },
  )
  const { server } = await serve(t, { inspect, capMs: 5000, deadlineMs: 50, settleMs: 80 })
  await stopped(server)
  const launched = probe.calls
  assert.equal(launched, 2, "no further launch after a helper failed to end")
  assert.match(String(server.accessStopReason), /did not end/)
  finish()
  await sleep(100)
  assert.equal(probe.calls, launched)
})

test("a helper that ends within the budget after cancellation allows the next bounded attempt", async (t) => {
  const { probe, inspect } = verifier((call, paths, signal) => {
    if (call !== 2) return privateReport(paths)
    let end: () => void = () => undefined
    const settled = new Promise<void>((resolve) => (end = resolve))
    signal.addEventListener("abort", () => setTimeout(end, 20))
    return {
      report: new Promise<AclReport>((_, reject) =>
        signal.addEventListener("abort", () => reject(new InspectionUnavailable("aborted"))),
      ),
      settled,
    }
  })
  const { server } = await serve(t, { inspect, capMs: 5000, deadlineMs: 50, settleMs: 200 })
  await until(() => probe.calls >= 4, "attempts after the cancelled one")
  assert.equal(server.accessStopReason, null)
})

test("stop with a helper that does not end reports it", async (t) => {
  const { inspect } = verifier((call, paths, signal) =>
    call === 1
      ? privateReport(paths)
      : {
          report: new Promise<AclReport>((_, reject) =>
            signal.addEventListener("abort", () => reject(new InspectionUnavailable("aborted"))),
          ),
          settled: new Promise<void>(() => undefined),
        },
  )
  const { server } = await serve(t, { inspect, settleMs: 60 })
  await until(() => server.accessStats().inFlight, "an inspection in flight")
  const result = await server.stop()
  assert.equal(result.helpers, 1)
})

// ---------------------------------------------------------------------------------------------------------------
// Immediate failures leave no stale single-flight state

test("a verifier that throws at once, or rejects at once, leaves no run behind and is bounded", async (t) => {
  const crashes: unknown[] = []
  const onCrash = (error: unknown) => crashes.push(error)
  process.on("uncaughtException", onCrash)
  process.on("unhandledRejection", onCrash)
  t.after(() => {
    process.off("uncaughtException", onCrash)
    process.off("unhandledRejection", onCrash)
  })
  // Rejects at once with an infrastructure failure: retried within budget, no run left in flight afterwards.
  const infra = verifier((call, paths) =>
    call === 1 ? privateReport(paths) : Promise.reject(new InspectionUnavailable("start")),
  )
  const one = await serve(t, { inspect: infra.inspect, capMs: 1500, intervalMs: 200 })
  await stopped(one.server)
  assert.equal(one.server.accessStats().inFlight, false)
  assert.ok(infra.probe.calls <= 30)
  // Throws synchronously: no verdict, so the service stops; nothing is left in flight and nothing escapes.
  const sync = verifier((call, paths) => {
    if (call >= 2) throw new Error("synchronous failure")
    return privateReport(paths)
  })
  const two = await serve(t, { inspect: sync.inspect })
  await stopped(two.server)
  assert.equal(two.server.accessStats().inFlight, false)
  assert.match(String(two.server.accessStopReason), /./)
  await sleep(50)
  assert.deepEqual(crashes, [])
})

test("a record that disappears before the inspection can be prepared is a refusal, not an error", async (t) => {
  const crashes: unknown[] = []
  const onCrash = (error: unknown) => crashes.push(error)
  process.on("uncaughtException", onCrash)
  t.after(() => process.off("uncaughtException", onCrash))
  const { inspect } = verifier((_, paths) => privateReport(paths))
  const { dir, server } = await serve(t, { inspect, intervalMs: 300 })
  unlinkSync(join(dir, CREDENTIAL_FILE))
  await stopped(server)
  assert.deepEqual(crashes, [])
})

// ---------------------------------------------------------------------------------------------------------------
// Readiness (D3)

test("readiness is refused when the first proof spans more than its window, and a clean restart works", async (t) => {
  for (const clock of ["monotonic", "wall"] as const) {
    const base = root(t)
    const dir = serviceDir(base)
    const { inspect } = verifier((_, paths) => privateReport(paths))
    let calls = 0
    const jump = () => (++calls === 1 ? 0 : 10 * 60_000) // the first reading is taken before the check; the next, after a long gap
    const spanning = new ServiceServer({
      dir,
      version: "test",
      leaseCheckMs: 15,
      access: {
        platform: "win32",
        ...FAST,
        inspect,
        ...(clock === "monotonic" ? { mono: () => performance.now() + jump() } : { wall: () => Date.now() + jump() }),
      },
    })
    await assert.rejects(spanning.start(), (error: { code?: string }) => error.code === "unavailable")
    assert.deepEqual(records(dir), [STATE_FILE], "no discovery, credential or lock is left, only the durable identity")
    await assert.rejects(ServiceClient.connect({ dir }), (error: { code?: string }) => error.code === "not_running")
    // Nothing was reported ready and nothing is still running: a clean restart on the same folder succeeds.
    const again = new ServiceServer({
      dir,
      version: "test",
      leaseCheckMs: 15,
      access: { platform: "win32", ...FAST, inspect },
    })
    const discovery = await again.start()
    t.after(() => again.stop().catch(() => undefined))
    assert.equal(again.accessFresh(), true)
    const client = await ServiceClient.connect({ dir })
    assert.equal(((await client.call("service.status")) as { incarnation: string }).incarnation, discovery.incarnation)
    client.close()
  }
})

test("a real start with a one millisecond window is refused before it reports ready", async (t) => {
  const base = root(t)
  const dir = serviceDir(base)
  // A real POSIX inspection can finish in less than a millisecond. Advance
  // the proof clock across the inspection without relying on machine speed.
  let clock = 0
  const server = new ServiceServer({ dir, version: "test", access: { capMs: 1, mono: () => (clock += 2) } })
  await assert.rejects(server.start(), (error: { code?: string }) => error.code === "unavailable")
  assert.ok(
    records(dir).every((name) => name === STATE_FILE),
    records(dir).join(","),
  )
  assert.equal(server.accessFresh(), false)
})

// ---------------------------------------------------------------------------------------------------------------
// Time: a clock set back, a sleep, a stalled loop

test("a clock set backwards never makes the proof younger, and a long sleep makes it expire", async (t) => {
  let skew = 0
  const { inspect } = verifier((_, paths) => privateReport(paths))
  const { server } = await serve(t, { inspect, capMs: 1500, intervalMs: 5000, wall: () => Date.now() + skew })
  assert.equal(server.accessFresh(), true)
  skew = -3_600_000 // the wall clock is set back an hour
  await sleep(1600) // the monotonic reading alone passes the window
  assert.equal(server.accessFresh(), false, "the larger of the two readings is the age")
  await stopped(server)
})

test("a sleep that spans an inspection discards its answer, and the proof is not renewed late", async (t) => {
  let skew = 0
  const { inspect } = verifier(async (call, paths) => {
    if (call >= 2) skew += 60 * 60_000 // the machine "slept" for an hour while the inspection was out
    return privateReport(paths)
  })
  const { server } = await serve(t, { inspect, capMs: 3000, wall: () => Date.now() + skew })
  await stopped(server)
  assert.match(String(server.accessStopReason), /expired/)
})

// ---------------------------------------------------------------------------------------------------------------
// POSIX metadata checks (controlled fixtures: no mode or owner is ever changed)

const facts =
  (overrides: Partial<Record<string, Partial<StatFacts> | null>> = {}) =>
  (path: string): StatFacts | null => {
    const name = path.split(/[\\/]/).pop()!
    const key = NAMES.includes(name) ? name : "folder"
    if (key in overrides && overrides[key] === null) return null
    const isFolder = key === "folder"
    return {
      uid: 1000,
      mode: isFolder ? 0o700 : 0o600,
      link: false,
      directory: isFolder,
      file: !isFolder,
      nlink: 1,
      ...(overrides[key] ?? {}),
    }
  }

test("on POSIX each tick re-checks owner, mode and links by metadata only, with no helper", async (t) => {
  const probe = verifier(() => {
    throw new Error("a POSIX service never runs an inspection")
  })
  const { server } = await serve(t, { platform: "posix", inspect: probe.inspect, uid: () => 1000, facts: facts() })
  await sleep(120)
  assert.equal(server.accessStopReason, null)
  assert.ok(server.accessFresh())
  assert.equal(probe.probe.calls, 0)
})

const posixDrift: Array<[string, Partial<Record<string, Partial<StatFacts> | null>>]> = [
  ["a group may read the folder", { folder: { mode: 0o750 } }],
  ["another user may read a record", { "credential.key": { mode: 0o644 } }],
  ["a record belongs to another user", { "state.json": { uid: 0 } }],
  ["the folder is a link", { folder: { link: true } }],
  ["a record has a second name", { "discovery.json": { nlink: 2 } }],
  ["a record is gone", { "discovery.json": null }],
]
for (const [name, drift] of posixDrift)
  test(`on POSIX, ${name}: the service stops`, async (t) => {
    let current = facts()
    const { server } = await serve(t, { platform: "posix", uid: () => 1000, facts: (path) => current(path) })
    await sleep(40)
    assert.equal(server.accessStopReason, null)
    current = facts(drift)
    await stopped(server)
    assert.ok(server.accessStopReason)
  })

test("metadata that cannot be read during a tick is a bounded refusal, not an uncaught error", async (t) => {
  const crashes: unknown[] = []
  const onCrash = (error: unknown) => crashes.push(error)
  process.on("uncaughtException", onCrash)
  t.after(() => process.off("uncaughtException", onCrash))
  let broken = false
  const { server } = await serve(t, {
    platform: "posix",
    uid: () => 1000,
    facts: (path) => {
      if (broken) throw Object.assign(new Error("EPERM"), { code: "EPERM" })
      return facts()(path)
    },
  })
  broken = true
  await stopped(server)
  assert.ok(server.accessStopReason)
  assert.deepEqual(crashes, [])
})

// ---------------------------------------------------------------------------------------------------------------
// Latency: measured, and reported with the tails kept separate

test("requests and the loop are not slowed by an inspection in flight (measured, tails reported separately)", async (t) => {
  const slow = verifier(async (_, paths) => {
    await sleep(600)
    return privateReport(paths)
  })
  const idle = verifier((_, paths) => privateReport(paths))
  const measure = async (access: NonNullable<ConstructorParameters<typeof ServiceServer>[0]["access"]>) => {
    const { dir, server } = await serve(t, { ...access, intervalMs: 20, floorMs: 5, deadlineMs: 2000, capMs: 60_000 })
    const client = await ServiceClient.connect({ dir })
    for (let i = 0; i < 50; i++) await client.call("service.status") // warm up
    const loop = monitorEventLoopDelay({ resolution: 5 })
    loop.enable()
    const samples: number[] = []
    let overlapped = 0
    for (let i = 0; i < 1000; i++) {
      if (server.accessStats().inFlight) overlapped++
      const at = performance.now()
      await client.call("service.status")
      samples.push(performance.now() - at)
    }
    loop.disable()
    client.close()
    await server.stop()
    samples.sort((a, b) => a - b)
    const at = (p: number) => samples[Math.min(samples.length - 1, Math.floor(samples.length * p))]!
    return {
      overlapped,
      p50: at(0.5),
      p95: at(0.95),
      p99: at(0.99),
      max: samples.at(-1)!,
      loopP99: loop.percentile(99) / 1e6,
      loopMax: loop.max / 1e6,
    }
  }
  const quiet = await measure({ inspect: idle.inspect, intervalMs: 3_600_000 })
  const busy = await measure({ inspect: slow.inspect })
  const show = (label: string, m: typeof quiet) =>
    t.diagnostic(
      `${label}: p50 ${m.p50.toFixed(2)} ms, p95 ${m.p95.toFixed(2)} ms, p99 ${m.p99.toFixed(2)} ms, max ${m.max.toFixed(2)} ms; loop p99 ${m.loopP99.toFixed(2)} ms, loop max ${m.loopMax.toFixed(2)} ms`,
    )
  show("no inspection in flight", quiet)
  show("inspection in flight", busy)
  assert.ok(busy.overlapped > 0, "requests really were measured with an inspection in flight")
  assert.ok(busy.p95 < 25, `p95 ${busy.p95}`)
  assert.ok(busy.loopP99 < 50, `loop p99 ${busy.loopP99}`)
  // Maxima are reported above, not asserted, and no cause is assumed for them.
})

// ---------------------------------------------------------------------------------------------------------------
// A folder's change time can move without changing any of its records.
// Vary its modification time explicitly so even a coarse filesystem sees each change.
function folderChecks(t: TestContext, inspect: ReturnType<typeof verifier>["inspect"]) {
  const dir = root(t)
  let now = 0
  let modified = 1_600_000_000
  const subject = () => retainedSubject(dir, [])
  const published = subject()
  const checks = new AccessEvidence(
    { dir, names: [], platform: "win32", inspect, mono: () => now, wall: () => now, random: () => 0.5 },
    { held: () => true, subject, published: () => published, stopping: () => false, loss: () => {} },
  )
  t.after(async () => {
    await checks.stop()
  })
  assert.ok(checks.confirm(checks.begin()))
  return {
    checks,
    move() {
      modified += 10
      utimesSync(dir, modified, modified)
      assert.equal(subject(), published)
    },
    async tick(at: number) {
      now = at
      checks.tick()
      await new Promise<void>((resolve) => setImmediate(resolve))
    },
  }
}

const refusedFolder = (paths: string[]) =>
  privateReport(paths, (entries) => entries[0]!.rules.push({ sid: EVERYONE, type: "Allow" }))

test("a Windows folder change advances the inspection and a quiet folder waits", async (t) => {
  const { probe, inspect } = verifier((call, paths) => (call === 1 ? privateReport(paths) : refusedFolder(paths)))
  const { checks, move, tick } = folderChecks(t, inspect)
  await tick(1_000)
  assert.equal(probe.calls, 0)
  move()
  await tick(2_000)
  assert.equal(probe.calls, 1)
  await tick(7_000)
  assert.equal(probe.calls, 1, "a quiet folder waits for the ordinary interval")
  move()
  await tick(8_000)
  assert.equal(probe.calls, 2)
  assert.match(String(checks.lostReason), /open to another account/)
})

test("a folder change during an inspection still needs a new answer", async (t) => {
  let finish: () => void
  const { probe, inspect } = verifier((call, paths) => {
    if (call > 1) return refusedFolder(paths)
    return new Promise<AclReport>((resolve) => {
      finish = () => resolve(privateReport(paths))
    })
  })
  const { checks, move, tick } = folderChecks(t, inspect)
  move()
  await tick(1_000)
  assert.ok(checks.inFlight)
  move()
  await tick(2_000)
  finish!()
  await until(() => !checks.inFlight, "first folder inspection")
  await tick(5_999)
  assert.equal(probe.calls, 1)
  await tick(6_000)
  assert.equal(probe.calls, 2)
  assert.equal(probe.maxConcurrent, 1)
  assert.match(String(checks.lostReason), /open to another account/)
})

test("folder activity cannot shorten a failed inspection's retry delay or renew its proof", async (t) => {
  let fail: () => void
  const { probe, inspect } = verifier((call) => {
    if (call > 1) return Promise.reject(new InspectionUnavailable("start"))
    return new Promise<AclReport>((_, reject) => {
      fail = () => reject(new InspectionUnavailable("start"))
    })
  })
  const { checks, move, tick } = folderChecks(t, inspect)
  move()
  await tick(1_000)
  assert.ok(checks.inFlight)
  move()
  await tick(7_000)
  fail!()
  await until(() => !checks.inFlight, "first helper failure")
  // Five seconds after the failure, followed by one more retry. Even
  // repeated changes must then wait for the ordinary minute to elapse.
  for (const [at, count] of [
    [7_001, 1],
    [11_999, 1],
    [12_000, 2],
    [16_999, 2],
    [17_000, 3],
    [76_999, 3],
    [77_000, 4],
  ] as const) {
    move()
    await tick(at)
    assert.equal(probe.calls, count, "inspection count at " + at)
    assert.equal(checks.age(), at)
  }
  move()
  await tick(120_001)
  assert.equal(probe.calls, 4)
  assert.equal(probe.maxConcurrent, 1)
  assert.match(String(checks.lostReason), /expired/)
})

test("the running service checks the full credential it published", (t) => {
  const folder = root(t)
  const incarnation = randomBytes(16).toString("hex")
  const secret = writeCredential(folder, incarnation)
  assert.ok(matchesPublishedCredential(folder, incarnation, secret))
  const other = randomBytes(32).toString("base64url")
  assert.equal(matchesPublishedCredential(folder, incarnation, other), false)
  assert.equal(matchesPublishedCredential(folder, randomBytes(16).toString("hex"), secret), false)
  const path = join(folder, CREDENTIAL_FILE)
  writeFileSync(path, "truncated")
  assert.equal(matchesPublishedCredential(folder, incarnation, secret), false)
  writeFileSync(path, "x".repeat(513))
  assert.throws(() => matchesPublishedCredential(folder, incarnation, secret), { code: "malformed_state" })
  unlinkSync(path)
  assert.equal(matchesPublishedCredential(folder, incarnation, secret), false)
})

// The real helper (Windows)

test(
  "the service heartbeat never starts a synchronous Windows inspection, even after a folder change",
  { skip: process.platform !== "win32" },
  async (t) => {
    const { probe, inspect } = verifier((_, paths) => privateReport(paths))
    const { dir, server, discovery } = await serve(t, { inspect })
    const sync = t.mock.method(childProcess, "execFileSync")
    syncBuiltinESMExports()
    try {
      await until(() => probe.calls >= 2, "two periodic checks")
      // A separate file changes the directory's cache key, but none of the service's records.
      writeFileSync(join(dir, "unrelated"), "test")
      const starts = probe.calls
      await until(() => probe.calls >= starts + 2, "the next two periodic checks")
      assert.ok(server.accessFresh())
      assert.equal(sync.mock.callCount(), 0, "the service blocked on a synchronous helper")

      // A new client still has to prove access for itself, independently of the service.
      assert.equal(readCredential(dir).incarnation, discovery.incarnation)
      assert.ok(sync.mock.callCount() > 0, "the client skipped its own permission check")
    } finally {
      sync.mock.restore()
      syncBuiltinESMExports()
    }
  },
)

test(
  "the real asynchronous helper gives the same verdict as the synchronous one, and stops when told to",
  { skip: process.platform !== "win32" },
  async (t) => {
    const base = root(t)
    const dir = serviceDir(base)
    mkdirSync(dir, { mode: 0o700 })
    for (const name of NAMES) writeFileSync(join(dir, name), "{}")
    const plan = prepareAccessCheck(dir, NAMES)
    const sync = inspectWindows(plan.real)
    const began = performance.now()
    const { report, settled } = inspectWindowsAsync(plan.real, { timeoutMs: 15_000 })
    const async_ = await report
    await settled
    t.diagnostic(`one real inspection: ${(performance.now() - began).toFixed(0)} ms`)
    assert.deepEqual(async_, sync)
    // Told to stop before it starts: it never starts (accounted for separately), and its end is confirmed at once.
    const controller = new AbortController()
    controller.abort()
    const refused = inspectWindowsAsync(plan.real, { signal: controller.signal, timeoutMs: 15_000 })
    await assert.rejects(refused.report, (error: Error) => error instanceof InspectionUnavailable)
    await refused.settled
    // Told to stop while running: it ends, and only its actual closure settles it.
    const running = new AbortController()
    const live = inspectWindowsAsync(plan.real, { signal: running.signal, timeoutMs: 15_000 })
    setTimeout(() => running.abort(), 30)
    await assert.rejects(live.report)
    await Promise.race([live.settled, sleep(5000).then(() => assert.fail("the helper did not end"))])
  },
)

test(
  "a real service with the real helper keeps fresh proof, and stops promptly with one in flight",
  { skip: process.platform !== "win32" },
  async (t) => {
    const base = root(t)
    const server = new ServiceServer({
      dir: serviceDir(base),
      version: "test",
      leaseCheckMs: 50,
      access: { intervalMs: 100, floorMs: 50, deadlineMs: 15_000, capMs: 60_000 },
    })
    await server.start()
    t.after(() => server.stop().catch(() => undefined))
    await until(() => server.accessStats().completions >= 2, "two real inspections", 30_000)
    assert.equal(server.accessStopReason, null)
    assert.ok(server.accessFresh())
    await until(() => server.accessStats().inFlight, "one in flight", 10_000)
    const began = performance.now()
    const result = await server.stop()
    t.diagnostic(`stop with a real inspection in flight: ${(performance.now() - began).toFixed(0)} ms`)
    assert.equal(result.helpers, undefined, "the helper ended")
    assert.ok(performance.now() - began < 5000)
  },
)
