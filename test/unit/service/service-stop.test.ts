/**
 * A stop is reported by what the owner itself recorded, not by an acknowledgement or an absent process (OC21-A19-S).
 *
 * The CLI under test is the real `runService` entry, talking to a real private client over a real localhost socket. The
 * server it stops is a separately configured ServiceServer with an in-memory access verifier (no helper process, nothing
 * stuck), except in the foreground cases, which run the CLI's own server. Everything lives in disposable folders below the
 * user's profile; no real profile, credential or ACL is touched.
 */
import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { performance } from "node:perf_hooks"
import { test, type TestContext } from "node:test"
import { observeInstance, runService } from "../../../src/cli/service.js"
import { ServiceClient } from "../../../src/service/client.js"
import { EXIT_CODES, ServiceError } from "../../../src/service/protocol.js"
import { ServiceServer, type StopCause } from "../../../src/service/server.js"
import {
  LOCK_FILE,
  STATE_FILE,
  STOP_RESULT_FILE,
  STOP_RESULT_LIMIT,
  readStopResult,
  readStopResultPrivately,
  type AclReport,
} from "../../../src/service/state.js"

const USER = "S-1-5-21-111-222-333-1001"
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const report = (paths: string[]): AclReport => ({
  user: USER,
  entries: paths.map((path) => ({ path, reparse: false, owner: USER, rules: [{ sid: USER, type: "Allow" }] })),
})

async function until(check: () => boolean, what: string, ms = 8000): Promise<void> {
  const deadline = Date.now() + ms
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`)
    await sleep(5)
  }
}

interface World {
  base: string
  dir: string
  server: ServiceServer
}

/** A profile below the user's profile folder, made the configured one for this test, and a service running in it. */
async function world(
  t: TestContext,
  options: {
    inspect?: NonNullable<ConstructorParameters<typeof ServiceServer>[0]["access"]>["inspect"]
    drainMs?: number
    leaseCheckMs?: number
    capMs?: number
    settleMs?: number
    /** Added to both clocks the access proof reads: moving it ages the proof without waiting for real time. */
    skew?: { value: number }
    start?: boolean
  } = {},
): Promise<World> {
  const base = join(homedir(), "OC21-A19-S-" + randomBytes(6).toString("hex"))
  mkdirSync(base, { mode: 0o700 })
  const previous = process.env["OPENCOMMS_CONFIG_DIR"]
  process.env["OPENCOMMS_CONFIG_DIR"] = base
  const dir = join(base, "service")
  const server = new ServiceServer({
    dir,
    version: "test",
    leaseCheckMs: options.leaseCheckMs ?? 60_000,
    drainMs: options.drainMs ?? 200,
    access: {
      platform: "win32",
      intervalMs: 20,
      floorMs: 5,
      deadlineMs: 2000,
      settleMs: options.settleMs ?? 60,
      capMs: options.capMs ?? 60_000,
      ...(options.skew
        ? { mono: () => performance.now() + options.skew!.value, wall: () => Date.now() + options.skew!.value }
        : {}),
      inspect: options.inspect ?? ((paths) => Promise.resolve(report(paths))),
    },
  })
  t.after(async () => {
    await server.stop().catch(() => undefined)
    if (previous === undefined) delete process.env["OPENCOMMS_CONFIG_DIR"]
    else process.env["OPENCOMMS_CONFIG_DIR"] = previous
    rmSync(base, { recursive: true, force: true })
  })
  if (options.start !== false) await server.start()
  return { base, dir, server }
}

/** Run the real CLI entry and collect what it printed, parsed line by line. */
async function cli(args: string[]): Promise<{ code: number; lines: Array<Record<string, unknown>>; text: string }> {
  const stream = new PassThrough()
  let text = ""
  stream.on("data", (chunk: Buffer) => (text += chunk.toString()))
  const code = await runService([...args, "--json"], stream)
  const lines = text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
  return { code, lines, text }
}

const record = (w: World) => readStopResult(w.dir)
const names = (w: World) => (existsSync(w.dir) ? readdirSync(w.dir).sort() : [])

// ---------------------------------------------------------------------------------------------------------------
// The contract that does not change

test("incomplete_stop is additive: exit 23, every earlier code keeps its number, and the wire reply is unchanged", async (t) => {
  assert.equal(EXIT_CODES.incomplete_stop, 23)
  assert.equal(EXIT_CODES.secure_unavailable, 24) // added later, and likewise additive
  assert.equal(EXIT_CODES.principal_refused, 25)
  assert.deepEqual(
    Object.entries(EXIT_CODES)
      .filter(([code]) => !["incomplete_stop", "secure_unavailable", "principal_refused"].includes(code))
      .map(([, value]) => value),
    [10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22],
  )
  const w = await world(t)
  // An older caller: the same request, the same two-field acknowledgement, and passive status unchanged.
  const client = await ServiceClient.connect({ dir: w.dir })
  const status = (await client.call("service.status")) as Record<string, unknown>
  assert.ok(!("stop" in status) && !("cause" in status), "status says nothing about stopping")
  const info = client.info
  const reply = (await client.call("service.stop", {
    expected: { service_id: info.service_id, generation: info.generation, incarnation: info.incarnation },
  })) as Record<string, unknown>
  client.close()
  assert.deepEqual(Object.keys(reply).sort(), ["stopping", "unsettled"])
  assert.equal(reply["stopping"], true)
  await w.server.whenStopped()
})

// ---------------------------------------------------------------------------------------------------------------
// Agreement between the CLI and the owner

test("a clean stop: the CLI says stopped, exit 0, and agrees with the owner's own record and summary", async (t) => {
  const w = await world(t)
  const out = await cli(["stop"])
  assert.equal(out.code, 0, out.text)
  assert.equal(out.lines.length, 1)
  assert.deepEqual(
    {
      ok: out.lines[0]!["ok"],
      code: out.lines[0]!["code"],
      unsettled: out.lines[0]!["unsettled"],
      helpers: out.lines[0]!["helpers"],
    },
    { ok: true, code: "stopped", unsettled: 0, helpers: 0 },
  )
  const stored = record(w)
  assert.ok(stored && stored !== "damaged")
  assert.equal(stored.outcome, "complete")
  assert.equal(stored.incarnation, w.server.incarnation)
  assert.equal(w.server.stopCause, "requested")
  assert.deepEqual(w.server.stopSummary, {
    unsettled: 0,
    helpers: 0,
    cleanup_failed: false,
    protection_lost: false,
    helper_accounting_failed: false,
  })
  // The record is small, private in content and exactly typed.
  const bytes = readFileSync(join(w.dir, STOP_RESULT_FILE))
  assert.ok(bytes.length <= STOP_RESULT_LIMIT)
  assert.deepEqual(Object.keys(JSON.parse(bytes.toString())).sort(), [
    "generation",
    "helpers",
    "incarnation",
    "outcome",
    "schema_version",
    "service_id",
    "unsettled",
  ])
  assert.deepEqual(
    names(w).sort(),
    [STATE_FILE, STOP_RESULT_FILE].sort(),
    "only the identity and the one record remain",
  )
})

test("a stop with work still running past the drain is reported unsettled by the CLI, exit 23, matching the owner", async (t) => {
  const w = await world(t, { drainMs: 150 })
  w.server.begin() // a request that does not finish
  const out = await cli(["stop"])
  assert.equal(out.code, 23, out.text)
  assert.equal(out.lines[0]!["code"], "incomplete_stop")
  assert.equal(out.lines[0]!["outcome"], "unsettled")
  assert.equal(out.lines[0]!["unsettled"], 1)
  assert.equal(out.lines[0]!["owner"], "gone")
  assert.equal(w.server.stopSummary?.unsettled, 1)
  const stored = record(w)
  assert.ok(stored && stored !== "damaged" && stored.outcome === "unsettled" && stored.unsettled === 1)
})

test("a delayed close inside the drain is clean: the stop waits for it", async (t) => {
  const w = await world(t, { drainMs: 1500 })
  w.server.begin()
  setTimeout(() => w.server.end(), 200)
  const out = await cli(["stop"])
  assert.equal(out.code, 0, out.text)
  assert.equal(w.server.stopSummary?.unsettled, 0)
})

test("an inspection helper that did not end is reported by the CLI, not hidden behind stopped", async (t) => {
  let hold = false
  const w = await world(t, {
    leaseCheckMs: 20,
    inspect: (paths, signal) => {
      if (!hold) return Promise.resolve(report(paths))
      // The report fails when cancelled, as an abort notice does, but the helper itself never confirms that it ended.
      return {
        report: new Promise<AclReport>((_, reject) =>
          signal.addEventListener("abort", () => reject(new Error("aborted"))),
        ),
        settled: new Promise<void>(() => undefined),
      }
    },
  })
  hold = true
  await until(() => w.server.accessStats().inFlight, "an inspection in flight")
  const out = await cli(["stop"])
  assert.equal(out.code, 23, out.text)
  assert.equal(out.lines[0]!["code"], "incomplete_stop")
  assert.equal(out.lines[0]!["outcome"], "unsettled")
  assert.equal(out.lines[0]!["helpers"], 1)
  assert.equal(w.server.stopSummary?.helpers, 1)
  assert.ok(!out.text.includes(w.base), "no private path is shown")
})

test("protection is judged in the last fenced step: a state record replaced with identical bytes while the helper settles means no record", async (t) => {
  let hold = false
  let dir = ""
  const w = await world(t, {
    leaseCheckMs: 20,
    inspect: (paths, signal) => {
      if (!hold) return Promise.resolve(report(paths))
      let end: () => void = () => undefined
      const settled = new Promise<void>((resolve) => (end = resolve))
      signal.addEventListener("abort", () => {
        // Inside the cancellation: the very same bytes come back as a different object, then the helper confirms its end.
        const path = join(dir, STATE_FILE)
        const bytes = readFileSync(path)
        unlinkSync(path)
        writeFileSync(path, bytes, { mode: 0o600 })
        end()
      })
      return { report: new Promise<AclReport>(() => undefined), settled }
    },
  })
  dir = w.dir
  hold = true
  await until(() => w.server.accessStats().inFlight, "an inspection in flight")
  const out = await cli(["stop"])
  assert.equal(out.code, 23, out.text)
  assert.equal(out.lines[0]!["outcome"], "unknown", "no outcome is minted from protection that held earlier")
  assert.equal(existsSync(join(w.dir, STOP_RESULT_FILE)), false)
  assert.equal(w.server.stopCause, "requested")
  assert.equal(w.server.stopSummary?.protection_lost, true, "the owner itself does not call that clean either")
})

test("the proof expiring while the helper settles means no record, independent of how long startup took", async (t) => {
  let hold = false
  const skew = { value: 0 }
  const w = await world(t, {
    leaseCheckMs: 20,
    skew,
    inspect: (paths, signal) => {
      if (!hold) return Promise.resolve(report(paths))
      let end: () => void = () => undefined
      const settled = new Promise<void>((resolve) => (end = resolve))
      // While the stop waits for the helper, the proof's whole window passes (an event, not a timer), and then the helper
      // confirms that it ended.
      signal.addEventListener("abort", () => {
        skew.value += 3_600_000
        end()
      })
      return { report: new Promise<AclReport>(() => undefined), settled }
    },
  })
  hold = true
  await until(() => w.server.accessStats().inFlight, "an inspection in flight")
  const out = await cli(["stop"])
  assert.equal(out.code, 23, out.text)
  assert.equal(out.lines[0]!["outcome"], "unknown")
  assert.equal(existsSync(join(w.dir, STOP_RESULT_FILE)), false, "expired protection writes nothing")
  assert.equal(w.server.stopCause, "requested")
  assert.equal(w.server.stopSummary?.protection_lost, true, "and the owner itself does not call that clean")
})

test("a helper whose cancellation rejects BOTH its report and its confirmation is not an end, and is never zero", async (t) => {
  let hold = false
  const w = await world(t, {
    leaseCheckMs: 20,
    inspect: (paths, signal) => {
      if (!hold) return Promise.resolve(report(paths))
      const fail = (reject: (reason: Error) => void) =>
        signal.addEventListener("abort", () => reject(new Error("cancelled")))
      return {
        report: new Promise<AclReport>((_, reject) => fail(reject)),
        settled: new Promise<void>((_, reject) => fail(reject)),
      }
    },
  })
  hold = true
  await until(() => w.server.accessStats().inFlight, "an inspection in flight")
  const out = await cli(["stop"])
  assert.equal(out.code, 23, out.text)
  assert.equal(out.lines[0]!["outcome"], "unsettled")
  assert.equal(out.lines[0]!["helpers"], 1)
  assert.equal(w.server.stopSummary?.helpers, 1)
})

test("a helper stop that itself fails is indeterminate, never zero", async (t) => {
  const w = await world(t)
  ;(w.server as unknown as { access: { stop: () => Promise<number> } }).access.stop = () =>
    Promise.reject(new Error("the checks could not be ended"))
  const out = await cli(["stop"])
  assert.equal(out.code, 23, out.text)
  assert.equal(out.lines[0]!["outcome"], "unsettled")
  assert.equal(out.lines[0]!["helpers"], 1)
  assert.equal(w.server.stopSummary?.helpers, 1)
  assert.equal(w.server.stopSummary?.helper_accounting_failed, true, "the owner records that the count is only a floor")
})

test("an earlier stop record that is not a valid one is preserved, not replaced, and the outcome is then unknown", async (t) => {
  const w = await world(t)
  const path = join(w.dir, STOP_RESULT_FILE)
  writeFileSync(path, "{ evidence that must not be destroyed")
  const out = await cli(["stop"])
  assert.equal(out.code, 23, out.text)
  assert.equal(out.lines[0]!["outcome"], "unknown")
  assert.equal(readFileSync(path, "utf8"), "{ evidence that must not be destroyed")
})

test("a record that contradicts itself is damaged: preserved, never replaced, never printed as a result", async (t) => {
  const base = { schema_version: 1, service_id: "a".repeat(32), generation: 1, incarnation: "b".repeat(32) }
  const w = await world(t)
  const path = join(w.dir, STOP_RESULT_FILE)
  const cases: Array<[string, Record<string, unknown>, boolean]> = [
    ["complete with a helper", { ...base, outcome: "complete", unsettled: 0, helpers: 1 }, false],
    ["complete with unsettled work", { ...base, outcome: "complete", unsettled: 2, helpers: 0 }, false],
    ["unsettled with nothing unsettled", { ...base, outcome: "unsettled", unsettled: 0, helpers: 0 }, false],
    // Positive controls: every outcome with counts that agree with it is a record this writer can produce.
    ["complete with nothing", { ...base, outcome: "complete", unsettled: 0, helpers: 0 }, true],
    ["unsettled with a helper", { ...base, outcome: "unsettled", unsettled: 0, helpers: 1 }, true],
    ["unsettled with work", { ...base, outcome: "unsettled", unsettled: 3, helpers: 0 }, true],
    ["cleanup_failed with counts", { ...base, outcome: "cleanup_failed", unsettled: 1, helpers: 1 }, true],
    ["cleanup_failed clean counts", { ...base, outcome: "cleanup_failed", unsettled: 0, helpers: 0 }, true],
  ]
  for (const [name, value, valid] of cases) {
    writeFileSync(path, JSON.stringify(value))
    assert.equal(readStopResult(w.dir) !== "damaged", valid, name)
  }
  // On the actual stop: a contradictory earlier record is kept as evidence, and a contradictory record naming this very
  // instance is never read as its outcome (the owner is made unable to write, so the old bytes are all there is).
  const record = {
    ...base,
    service_id: w.server.identity.serviceId,
    generation: w.server.identity.generation,
    incarnation: w.server.incarnation,
  }
  const bad = JSON.stringify({ ...record, outcome: "complete", unsettled: 0, helpers: 1 })
  writeFileSync(path, bad)
  const out = await cli(["stop"])
  assert.equal(out.code, 23, out.text)
  assert.equal(out.lines[0]!["outcome"], "unknown")
  assert.notEqual(out.lines[0]!["ok"], true, "a contradictory result is never printed as a success")
  assert.equal(readFileSync(path, "utf8"), bad, "the contradictory record was preserved")
})

test("a record is relied on only where it is shown to be private: a second name for it is not trusted", async (t) => {
  const w = await world(t)
  ;(w.server as unknown as { protectionHolds: () => boolean }).protectionHolds = () => false // the owner writes nothing
  const good = {
    schema_version: 1,
    service_id: w.server.identity.serviceId,
    generation: w.server.identity.generation,
    incarnation: w.server.incarnation,
    outcome: "complete",
    unsettled: 0,
    helpers: 0,
  }
  const path = join(w.dir, STOP_RESULT_FILE)
  writeFileSync(path, JSON.stringify(good))
  linkSync(path, join(w.base, "another-name.json")) // another name for the same file: not an ordinary single-link record
  const out = await cli(["stop"])
  assert.equal(out.code, 23, out.text)
  assert.equal(out.lines[0]!["outcome"], "unknown", "a record that is not shown to be private is not relied on")
})

test("the observation of an instance needs a well-formed, verified respondent identity", async (t) => {
  await world(t, { start: false }) // only so the profile and its cleanup exist
  const ours = "a".repeat(32)
  const successor = "b".repeat(32)
  const held = { announced: () => ours, electionHeld: () => true }
  const observe = (probe: () => Promise<unknown>) => observeInstance(ours, 50, { ...held, probe: probe as never })
  const answered = (service: unknown, verified?: { incarnation: string }) => () =>
    Promise.resolve({ service, ...(verified ? { verified } : {}) })
  // The seven cases of the review.
  assert.equal(await observe(answered({})), "unknown", "no incarnation at all")
  assert.equal(await observe(answered({ incarnation: 0 })), "unknown", "not a string")
  assert.equal(await observe(answered({ incarnation: "a".repeat(31) })), "unknown", "31 characters")
  assert.equal(await observe(answered({ incarnation: ours })), "present", "the same instance")
  assert.equal(await observe(answered({ incarnation: successor })), "gone", "a successor answers")
  assert.equal(await observe(() => Promise.resolve(null)), "unknown", "nothing usable came back")
  assert.equal(
    await observe(() => Promise.reject(new ServiceError("unavailable", "no"))),
    "unknown",
    "the probe failed",
  )
  // The respondent's own statement must agree with what its connection proved to this client.
  assert.equal(await observe(answered({ incarnation: ours }, { incarnation: successor })), "unknown", "contradiction")
  assert.equal(await observe(answered({ incarnation: ours }, { incarnation: ours })), "present", "agreement")
  // Nothing answering is gone only when nothing still names it.
  const absent = () => Promise.reject(new ServiceError("not_running", "none"))
  assert.equal(
    await observeInstance(ours, 50, { probe: absent, announced: () => undefined, electionHeld: () => false }),
    "gone",
  )
  assert.equal(
    await observeInstance(ours, 50, { probe: absent, announced: () => ours, electionHeld: () => false }),
    "unknown",
  )
  assert.equal(
    await observeInstance(ours, 50, { probe: absent, announced: () => undefined, electionHeld: () => true }),
    "unknown",
  )
})

test("a stop record is used only if the privacy check positively covered it", async (t) => {
  const w = await world(t, { start: false })
  mkdirSync(w.dir, { recursive: true })
  const path = join(w.dir, STOP_RESULT_FILE)
  const good = {
    schema_version: 1,
    service_id: "a".repeat(32),
    generation: 1,
    incarnation: "b".repeat(32),
    outcome: "complete",
    unsettled: 0,
    helpers: 0,
  }
  // Absent stays absent, whatever the check says.
  assert.equal(
    readStopResultPrivately(w.dir, () => []),
    null,
  )
  writeFileSync(path, JSON.stringify(good))
  // Covered: used. Quietly left out of the checked set (a file that vanished and came back): not used.
  assert.ok(readStopResultPrivately(w.dir, () => [path]) !== "damaged")
  assert.equal(
    readStopResultPrivately(w.dir, () => []),
    "damaged",
  )
  assert.equal(
    readStopResultPrivately(w.dir, () => [join(w.dir, "another.json")]),
    "damaged",
  )
  // A check that refuses is not trusted either, and a damaged record stays damaged.
  assert.equal(
    readStopResultPrivately(w.dir, () => {
      throw new ServiceError("untrusted_path", "no")
    }),
    "damaged",
  )
  writeFileSync(path, "{ no")
  assert.equal(
    readStopResultPrivately(w.dir, () => [path]),
    "damaged",
  )
})

test("a lost reply and a status probe that settles nothing: the owner is unknown, not present, and the stop is not retried", async (t) => {
  const w = await world(t)
  const real = ServiceClient.prototype.call
  let stops = 0
  ServiceClient.prototype.call = async function (this: ServiceClient, op: string) {
    if (op === "service.stop") {
      stops++
      throw new ServiceError("timeout", "The reply was lost.")
    }
    throw new ServiceError("unavailable", "The probe could not settle anything.")
  }
  t.after(() => (ServiceClient.prototype.call = real))
  const out = await cli(["stop", "--timeout", "1000"])
  assert.equal(stops, 1, "no retry")
  assert.equal(out.code, 23, out.text)
  assert.equal(out.lines[0]!["outcome"], "unconfirmed")
  assert.equal(out.lines[0]!["owner"], "unknown")
  assert.equal(w.server.stopCause, null, "the service was never asked, and nothing else stopped it")
  // The positive controls are the two tests above and below: a proven same respondent is reported present, and a service
  // that is gone is reported gone.
})

test("a valid earlier record of another instance is replaced by this one's, as the single record", async (t) => {
  const first = await world(t)
  assert.equal((await cli(["stop"])).code, 0)
  const before = readFileSync(join(first.dir, STOP_RESULT_FILE), "utf8")
  const second = new ServiceServer({
    dir: first.dir,
    version: "test",
    leaseCheckMs: 60_000,
    drainMs: 200,
    access: { platform: "win32", intervalMs: 20, inspect: (paths) => Promise.resolve(report(paths)) },
  })
  await second.start()
  t.after(() => second.stop().catch(() => undefined))
  assert.equal((await cli(["stop"])).code, 0)
  const after = readFileSync(join(first.dir, STOP_RESULT_FILE), "utf8")
  assert.notEqual(after, before)
  assert.equal(JSON.parse(after).incarnation, second.incarnation)
  assert.equal(readdirSync(first.dir).filter((name) => name === STOP_RESULT_FILE).length, 1)
})

test("a failed cleanup step is reported as cleanup_failed, not as stopped", async (t) => {
  const w = await world(t)
  // A socket whose end fails: the stop still goes on, and its first failure is what the record and the CLI say.
  ;(w.server as unknown as { sockets: Set<unknown> }).sockets.add({
    destroy() {
      throw new Error("cannot close")
    },
  })
  const out = await cli(["stop"])
  assert.equal(out.code, 23, out.text)
  assert.equal(out.lines[0]!["outcome"], "cleanup_failed")
  assert.equal(w.server.stopSummary?.cleanup_failed, true)
  const stored = record(w)
  assert.ok(stored && stored !== "damaged" && stored.outcome === "cleanup_failed")
})

// ---------------------------------------------------------------------------------------------------------------
// What is not a clean stop

test("an owner that records nothing (an older service, or protection lost first) is never reported as stopped", async (t) => {
  const w = await world(t)
  ;(w.server as unknown as { protectionHolds: () => boolean }).protectionHolds = () => false
  const out = await cli(["stop"])
  assert.equal(out.code, 23, out.text)
  assert.equal(out.lines[0]!["outcome"], "unknown")
  assert.equal(out.lines[0]!["owner"], "gone")
  assert.equal(existsSync(join(w.dir, STOP_RESULT_FILE)), false, "nothing was written after protection was lost")
})

test("another instance's record is never claimed by a later stop, and a successor is never stopped", async (t) => {
  const first = await world(t)
  const firstOut = await cli(["stop"])
  assert.equal(firstOut.code, 0)
  const old = record(first)
  assert.ok(old && old !== "damaged")
  // A successor starts in the same profile; its stop records nothing, and the earlier instance's record is not read as its.
  const second = new ServiceServer({
    dir: first.dir,
    version: "test",
    leaseCheckMs: 60_000,
    drainMs: 200,
    access: { platform: "win32", intervalMs: 20, inspect: (paths) => Promise.resolve(report(paths)) },
  })
  await second.start()
  t.after(() => second.stop().catch(() => undefined))
  assert.notEqual(second.incarnation, first.server.incarnation)
  ;(second as unknown as { protectionHolds: () => boolean }).protectionHolds = () => false
  const out = await cli(["stop"])
  assert.equal(out.code, 23, out.text)
  assert.equal(out.lines[0]!["outcome"], "unknown", "the earlier record belongs to another incarnation")
  assert.equal(out.lines[0]!["incarnation"], second.incarnation)
})

test("a stop meant for another instance is refused as it always was, and nothing stops", async (t) => {
  const w = await world(t)
  const client = await ServiceClient.connect({ dir: w.dir })
  await assert.rejects(
    client.call("service.stop", {
      expected: { service_id: client.info.service_id, generation: client.info.generation, incarnation: "f".repeat(32) },
    }),
    (error: unknown) => error instanceof ServiceError && error.code === "stale_stop",
  )
  client.close()
  await sleep(100)
  assert.equal(w.server.stopCause, null, "a refused stop changes nothing")
  assert.equal(w.server.accessFresh(), true)
})

// ---------------------------------------------------------------------------------------------------------------
// A reply that does not arrive

test("a lost reply after the stop was accepted: no retry, the CLI says unconfirmed, and the stop still completes", async (t) => {
  const w = await world(t)
  const real = ServiceClient.prototype.call
  let calls = 0
  ServiceClient.prototype.call = async function (this: ServiceClient, op: string, args?: Record<string, unknown>) {
    if (op !== "service.stop") return real.call(this, op, args) // the CLI's own status probes are not the stop
    calls++
    await real.call(this, op, args).catch(() => undefined) // the service received it and answered; the answer is lost
    throw new ServiceError("timeout", "The reply was lost.")
  }
  t.after(() => (ServiceClient.prototype.call = real))
  const out = await cli(["stop"])
  assert.equal(calls, 1, "nothing was retried")
  assert.equal(out.code, 23, out.text)
  assert.equal(out.lines[0]!["outcome"], "unconfirmed")
  assert.equal(out.lines[0]!["owner"], "gone", "the same instance was watched, and only that one")
  await w.server.whenStopped()
  assert.equal(w.server.stopCause, "requested", "the accepted stop was carried out whatever happened to the reply")
})

test("a reply lost before the service saw the request: unconfirmed, owner present, nothing retried or stopped", async (t) => {
  const w = await world(t)
  const real = ServiceClient.prototype.call
  let calls = 0
  ServiceClient.prototype.call = async function (this: ServiceClient, op: string, args?: Record<string, unknown>) {
    if (op !== "service.stop") return real.call(this, op, args)
    calls++
    throw new ServiceError("unavailable", "The connection was lost.")
  }
  t.after(() => (ServiceClient.prototype.call = real))
  const out = await cli(["stop", "--timeout", "1000"])
  assert.equal(calls, 1)
  assert.equal(out.code, 23, out.text)
  assert.equal(out.lines[0]!["outcome"], "unconfirmed")
  assert.equal(out.lines[0]!["owner"], "present")
  assert.equal(w.server.stopCause, null)
  assert.equal(w.server.accessFresh(), true, "the service is still running")
})

test("a known acceptance whose reply never reaches the client: no retry, unconfirmed, and the stop is carried out", async (t) => {
  const w = await world(t)
  let accepted = 0
  const real = w.server.acceptStop.bind(w.server)
  // The service accepts the stop and, in the same breath, the connection is gone: the acknowledgement can never arrive.
  w.server.acceptStop = () => {
    accepted++
    real()
    for (const socket of (w.server as unknown as { sockets: Set<{ destroy(): void }> }).sockets) socket.destroy()
  }
  const out = await cli(["stop"])
  assert.equal(accepted, 1, "the service accepted exactly one stop, and nothing retried")
  assert.equal(w.server.stopCause, "requested", "acceptance is a fact on the service side")
  assert.equal(out.code, 23, out.text)
  assert.equal(out.lines[0]!["code"], "incomplete_stop")
  assert.equal(out.lines[0]!["outcome"], "unconfirmed")
  assert.equal(out.lines[0]!["incarnation"], w.server.incarnation)
  await w.server.whenStopped()
  assert.deepEqual(w.server.stopSummary, {
    unsettled: 0,
    helpers: 0,
    cleanup_failed: false,
    protection_lost: false,
    helper_accounting_failed: false,
  })
})

// ---------------------------------------------------------------------------------------------------------------
// Contention, signals, displacement

test("two stops at once and a signal: one cause, one outcome, one record, and the callers agree", async (t) => {
  const w = await world(t)
  const [a, b] = await Promise.all([cli(["stop"]), cli(["stop"])])
  const clean = [a, b].filter((out) => out.code === 0)
  assert.ok(clean.length >= 1, JSON.stringify([a.text, b.text]))
  for (const out of [a, b])
    if (out.code !== 0)
      assert.ok([10, 14, 19, 22, 23].includes(out.code), `an honest refusal, not a made-up success: ${out.text}`)
  assert.equal(w.server.stopCause, "requested")
  const stored = record(w)
  assert.ok(stored && stored !== "damaged" && stored.outcome === "complete")
  assert.equal(readdirSync(w.dir).filter((name) => name === STOP_RESULT_FILE).length, 1)
  // A later stop of the same instance reuses the one outcome.
  assert.deepEqual(await w.server.stop("signal"), await w.server.stop())
  assert.equal(w.server.stopCause, "requested", "the first cause stays")
})

test("a stop that began for another reason writes no record, and an accepted request cannot change the cause", async (t) => {
  const w = await world(t)
  const stopping = w.server.stop("signal")
  const out = await cli(["stop", "--timeout", "1500"])
  await stopping
  assert.equal(out.code !== 0, true, out.text)
  assert.equal(w.server.stopCause, "signal")
  assert.equal(existsSync(join(w.dir, STOP_RESULT_FILE)), false, "automatic and signalled stops leave no record")
})

test("an election lost or a retained record replaced stops the owner with its own cause and no record", async (t) => {
  const causes: StopCause[] = []
  for (const how of ["election", "records"] as const) {
    const w = await world(t, { leaseCheckMs: 20 })
    if (how === "election") unlinkSync(join(w.dir, LOCK_FILE))
    else {
      const path = join(w.dir, STATE_FILE)
      const bytes = readFileSync(path)
      unlinkSync(path)
      writeFileSync(path, bytes, { mode: 0o600 }) // the same bytes, a different object
    }
    await w.server.whenStopped()
    causes.push(w.server.stopCause!)
    assert.equal(existsSync(join(w.dir, STOP_RESULT_FILE)), false)
    const out = await cli(["stop", "--timeout", "1000"])
    assert.equal(out.code !== 0, true, "nothing is claimed about a service that is not there")
  }
  assert.deepEqual(causes, ["lost_election", "records_changed"])
})

test("the stop result is read strictly and bounded: damaged, oversize, extended and mistyped records are not trusted", async (t) => {
  const w = await world(t)
  const good = {
    schema_version: 1,
    service_id: "a".repeat(32),
    generation: 1,
    incarnation: "b".repeat(32),
    outcome: "complete",
    unsettled: 0,
    helpers: 0,
  }
  const path = join(w.dir, STOP_RESULT_FILE)
  const cases: Array<[string, string, "damaged" | "ok"]> = [
    ["valid", JSON.stringify(good), "ok"],
    ["extra field", JSON.stringify({ ...good, note: "x" }), "damaged"],
    ["unknown outcome", JSON.stringify({ ...good, outcome: "fine" }), "damaged"],
    ["negative count", JSON.stringify({ ...good, unsettled: -1 }), "damaged"],
    ["count out of bounds", JSON.stringify({ ...good, helpers: 9 }), "damaged"],
    ["short incarnation", JSON.stringify({ ...good, incarnation: "ab" }), "damaged"],
    ["not json", "{ no", "damaged"],
    ["oversize", "x".repeat(STOP_RESULT_LIMIT + 1), "damaged"],
  ]
  for (const [name, text, expected] of cases) {
    writeFileSync(path, text)
    const read = readStopResult(w.dir)
    assert.equal(read === "damaged" ? "damaged" : "ok", expected, name)
  }
})

// ---------------------------------------------------------------------------------------------------------------
// The foreground run

/** Start the CLI's own foreground service in this process and wait for its first line. */
async function foreground(t: TestContext) {
  const base = join(homedir(), "OC21-A19-S-" + randomBytes(6).toString("hex"))
  mkdirSync(base, { mode: 0o700 })
  const previous = process.env["OPENCOMMS_CONFIG_DIR"]
  process.env["OPENCOMMS_CONFIG_DIR"] = base
  const stream = new PassThrough()
  let text = ""
  stream.on("data", (chunk: Buffer) => (text += chunk.toString()))
  const finished = runService(["run", "--json"], stream)
  t.after(async () => {
    process.emit("SIGTERM")
    await Promise.race([finished, sleep(10_000)])
    if (previous === undefined) delete process.env["OPENCOMMS_CONFIG_DIR"]
    else process.env["OPENCOMMS_CONFIG_DIR"] = previous
    rmSync(base, { recursive: true, force: true })
  })
  await until(() => text.includes("\n"), "the running line", 30_000)
  const lines = () =>
    text
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>)
  return { base, dir: join(base, "service"), finished, lines, text: () => text }
}

test("foreground: the first line stays the running line, and a requested stop ends with exit 0 and nothing more", async (t) => {
  const f = await foreground(t)
  assert.equal(f.lines()[0]!["code"], "running")
  const out = await cli(["stop"])
  assert.equal(out.code, 0, out.text)
  assert.equal(await f.finished, 0)
  assert.equal(f.lines().length, 1, "no failure line after a clean, requested end")
})

test("foreground: a signal ends it cleanly with exit 0, and writes no stop record", async (t) => {
  const f = await foreground(t)
  process.emit("SIGINT")
  assert.equal(await f.finished, 0)
  assert.equal(f.lines().length, 1)
  assert.equal(existsSync(join(f.dir, STOP_RESULT_FILE)), false)
})

test("foreground: an unexpected exit after a same-byte state replacement is nonzero with a typed, safe reason", async (t) => {
  const f = await foreground(t)
  const path = join(f.dir, STATE_FILE)
  const bytes = readFileSync(path)
  unlinkSync(path)
  writeFileSync(path, bytes, { mode: 0o600 }) // identical bytes over the private state file, after readiness
  const code = await f.finished
  assert.equal(code, EXIT_CODES.unavailable)
  const lines = f.lines()
  assert.equal(lines.length, 2, "the first line is untouched and the loss is its own parseable line")
  assert.equal(lines[0]!["code"], "running")
  assert.equal(lines[1]!["ok"], false)
  assert.equal(lines[1]!["code"], "unavailable")
  assert.equal(lines[1]!["reason"], "records_changed")
  assert.ok(!f.text().includes(f.base), "no private path in the output")
})

test("foreground: a signal that arrives after the state record was replaced is not a clean end", async (t) => {
  const f = await foreground(t)
  const path = join(f.dir, STATE_FILE)
  const bytes = readFileSync(path)
  unlinkSync(path)
  writeFileSync(path, bytes, { mode: 0o600 }) // identical bytes, a new object, before the service's own watchdog has looked
  process.emit("SIGINT")
  const code = await f.finished
  assert.equal(code, EXIT_CODES.incomplete_stop)
  const last = f.lines().at(-1)!
  assert.equal(last["code"], "incomplete_stop")
  assert.equal(last["outcome"], "protection_lost")
  assert.equal(existsSync(join(f.dir, STOP_RESULT_FILE)), false)
})

test("foreground: a lost election is a nonzero exit with its reason", async (t) => {
  const f = await foreground(t)
  unlinkSync(join(f.dir, LOCK_FILE))
  const code = await f.finished
  assert.equal(code, EXIT_CODES.unavailable)
  assert.equal(f.lines().at(-1)!["reason"], "lost_election")
})
