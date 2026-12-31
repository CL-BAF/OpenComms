/**
 * Console stop, server side (OC21-A22-S). Every console here is an in-process, disposable one on an owned loopback port with an
 * owned configuration folder; nothing is a live console, a provider or a host. The drain steps are the REAL ones; the test seam
 * only wraps them (to delay or fail one) and never replaces what a step does.
 */
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { request } from "node:http"
import { test } from "node:test"
import { runRuntimeCommand } from "../../../src/cli/runtime-cli.js"
import { CredentialStore, MemoryBackend } from "../../../src/runtime/credentials.js"
import type { RuntimeHost } from "../../../src/runtime/host.js"
import { NativeRuntime, RuntimeError } from "../../../src/runtime/runtime.js"
import { defaultSettings } from "../../../src/runtime/settings.js"
import { StateStore } from "../../../src/core/store.js"
import { openConsole, sandbox, sleep, treeDigest, until, untilAsync } from "./console-lifecycle-fixture.js"

const STEPS = ["delivery", "managed_runtimes", "native_runtime", "serve_child"]

test("a console that registered no lifecycle advertises none and refuses the stop route", async (t) => {
  const box = sandbox(t)
  const c = await openConsole(t, box, null)
  const caps = (await c.get("/api/capabilities")).body.data
  assert.equal(caps.lifecycle, undefined, "an embedded or desktop console never claims it can be stopped")
  const refused = await c.stop()
  assert.equal(refused.status, 501)
  assert.equal(refused.body.code, "unsupported")
  assert.equal((await c.get("/api/workspace")).status, 200, "nothing was fenced")
})

test("the capability is additive, keeps the contract version and reports the phase", async (t) => {
  const box = sandbox(t)
  const c = await openConsole(t, box)
  const caps = (await c.get("/api/capabilities")).body.data
  assert.equal(caps.contract_version, 1)
  assert.deepEqual(caps.lifecycle, { stop: "supported", phase: "running" })
})

test("a stop is refused, with nothing fenced, unless it names exactly this console, project generation and operation", async (t) => {
  const box = sandbox(t)
  const c = await openConsole(t, box)
  const bad: Array<[string, Record<string, unknown>, number, string]> = [
    ["wrong confirmation", { confirm: "yes" }, 400, "invalid_input"],
    ["extra field", { extra: 1 }, 400, "invalid_input"],
    ["bad operation id", { operation_id: "has space" }, 400, "invalid_input"],
    ["other instance", { expected_instance: "00000000-0000-4000-8000-000000000000" }, 409, "instance_changed"],
    ["other generation", { expected_epoch: "stale" }, 409, "project_changed"],
    ["other project", { expected_project: box.second }, 409, "project_changed"],
  ]
  for (const [name, override, status, code] of bad) {
    const reply = await c.stop(override)
    assert.equal(reply.status, status, name)
    assert.equal(reply.body.code, code, name)
    assert.equal(reply.body.data, undefined, name + " carries no receipt")
  }
  // The header and the body must name ONE operation.
  const id = await c.identity()
  const mismatch = await c.post(
    "/api/console/stop",
    {
      confirm: "stop-console",
      expected_instance: id.instance,
      expected_epoch: id.epoch,
      expected_project: id.project,
      operation_id: "from-the-body",
    },
    { "X-OpenComms-Operation-Id": "from-the-header", "X-OpenComms-Project": id.epoch },
  )
  assert.equal(mismatch.status, 400)
  assert.equal((await c.get("/api/capabilities")).body.data.lifecycle.phase, "running", "no refusal fenced the console")
  assert.equal(c.stopped.length, 0)
})

test("a stop drains the real steps, replies with a complete receipt, and only then closes and ends the process", async (t) => {
  const box = sandbox(t)
  const before = treeDigest(box.first)
  const order: string[] = []
  const c = await openConsole(t, box, {
    step: async (name, run) => {
      order.push("step:" + name)
      await run()
    },
    onStopped: (result) => {
      order.push("stopped")
      c.stopped.push(result)
    },
  })
  const reply = await c.stop({}, "happy-path")
  assert.equal(reply.status, 200)
  assert.equal(reply.headers.get("x-opencomms-request-id"), "happy-path")
  const receipt = reply.body.data
  assert.equal(reply.body.ok, true)
  assert.equal(receipt.outcome, "drained")
  assert.equal(receipt.operation_id, "happy-path")
  assert.equal(receipt.teardown, "after_reply")
  assert.deepEqual(
    receipt.steps.map((s: { name: string; state: string }) => [s.name, s.state]),
    STEPS.map((name) => [name, "ok"]),
  )
  await until(() => c.stopped.length > 0, "the console to finish closing")
  assert.deepEqual(c.stopped, [{ clean: true, drained: true, record: "removed" }])
  assert.equal(order.at(-1), "stopped", "the owner is told only after every step and the close")
  assert.equal(existsSync(c.key.path), false, "the exact original record is gone")
  await assert.rejects(fetch(c.base + "/", { signal: AbortSignal.timeout(2000) }), "the listener is closed")
  assert.equal(treeDigest(box.first), before, "stopping an idle console writes nothing into the project")
})

test("a held request makes the stop unsettled: the console stays fenced and up, passive reads still work, and a later retry succeeds", async (t) => {
  const box = sandbox(t)
  const c = await openConsole(t, box)
  const id = await c.identity()
  const held = c.hold("/api/workspace", { path: box.second }, { "X-OpenComms-Project": id.epoch })
  await sleep(100)
  const first = await c.stop({}, "unsettled-1")
  assert.equal(first.status, 409)
  assert.equal(first.body.code, "unsettled")
  assert.equal(first.body.data.outcome, "unsettled")
  assert.equal(first.body.data.pending.mutations, 1, "the receipt names the real pending work")
  assert.equal(first.body.data.retry, "safe")
  assert.equal(first.body.data.teardown, "none")
  assert.ok(
    first.body.data.steps.every((s: { state: string }) => s.state === "idle"),
    "nothing was drained",
  )
  // Fenced, not closed: new work and event streams are refused, reads stay passive, no owner callback.
  const blocked = await c.post("/api/workspace", { path: box.second }, { "X-OpenComms-Project": id.epoch })
  assert.equal(blocked.status, 503)
  assert.equal(blocked.body.code, "stopping")
  assert.equal((await c.get("/api/workspace")).status, 200)
  assert.equal((await c.get("/api/capabilities")).body.data.lifecycle.phase, "stopping")
  assert.equal(c.stopped.length, 0)
  // The delayed body arrives AFTER the fence: it cannot start work or switch the project.
  held.release()
  const late = await held.reply
  assert.equal(late.status, 503)
  const after = await c.identity()
  assert.equal(after.epoch, id.epoch, "no switch happened after the decision")
  assert.equal((await c.get("/api/workspace")).body.data.current_project, box.first)
  // The deliberate retry now settles.
  const second = await c.stop({}, "unsettled-2")
  assert.equal(second.status, 200)
  assert.equal(second.body.data.outcome, "drained")
  await until(() => c.stopped.length === 1, "close")
})

test("a held switch to a REAL distinct project cannot switch after the stop decision", async (t) => {
  const box = sandbox(t)
  const c = await openConsole(t, box)
  const id = await c.identity()
  const held = c.hold("/api/workspace", { path: box.second }, { "X-OpenComms-Project": id.epoch })
  await sleep(100)
  assert.equal((await c.stop({}, "real-target")).body.data.outcome, "unsettled")
  held.release()
  assert.equal((await held.reply).status, 503)
  assert.equal(
    (await c.get("/api/workspace")).body.data.current_project,
    box.first,
    "the held switch to B never happened",
  )
  assert.equal((await c.identity()).epoch, id.epoch, "and the project generation did not move")
  assert.equal((await c.stop({}, "real-target-retry")).status, 200)
})

test("a stop whose body is held while the project really goes A to B to A is rejected as stale, and nothing is fenced", async (t) => {
  const box = sandbox(t)
  const c = await openConsole(t, box)
  const id = await c.identity()
  const operation = "stale-epoch"
  const heldStop = c.hold(
    "/api/console/stop",
    {
      confirm: "stop-console",
      expected_instance: id.instance,
      expected_epoch: id.epoch,
      expected_project: id.project,
      operation_id: operation,
    },
    { "X-OpenComms-Operation-Id": operation, "X-OpenComms-Project": id.epoch },
  )
  await sleep(100)
  // Both selections complete (a held stop is not a mutation, so it does not block them).
  const toB = await c.post("/api/workspace", { path: box.second }, { "X-OpenComms-Project": id.epoch })
  assert.equal(toB.status, 200, JSON.stringify(toB.body))
  assert.equal(toB.body.data.current_project, box.second)
  const toA = await c.post(
    "/api/workspace",
    { path: box.first },
    { "X-OpenComms-Project": toB.body.data.project_epoch },
  )
  assert.equal(toA.status, 200, JSON.stringify(toA.body))
  assert.equal(toA.body.data.current_project, box.first)
  assert.notEqual(toA.body.data.project_epoch, id.epoch, "the same path again is a new project generation")
  heldStop.release()
  const late = await heldStop.reply
  assert.equal(late.status, 409)
  assert.equal(JSON.parse(late.body).code, "project_changed")
  assert.equal(JSON.parse(late.body).data, undefined)
  const caps = (await c.get("/api/capabilities")).body.data
  assert.equal(caps.lifecycle.phase, "running", "a stale stop fenced nothing")
  assert.equal(c.stopped.length, 0)
  assert.equal((await c.stop({}, "fresh-after-race")).status, 200)
})

test("two stop callers share one drain and one close; the owner is told exactly once", async (t) => {
  const box = sandbox(t)
  const runs: string[] = []
  const c = await openConsole(t, box, {
    step: async (name, run) => {
      runs.push(name)
      await sleep(80)
      await run()
    },
  })
  const [a, b] = await Promise.all([c.stop({}, "caller-a"), c.stop({}, "caller-b")])
  assert.deepEqual([a.status, b.status], [200, 200])
  assert.equal(a.body.data.operation_id, "caller-a")
  assert.equal(b.body.data.operation_id, "caller-b", "each caller gets a receipt that names its own operation")
  for (const name of STEPS)
    assert.equal(runs.filter((r) => r === name).length, 1, name + " ran once, not once per caller")
  await until(() => c.stopped.length > 0, "close")
  await sleep(300)
  assert.equal(c.stopped.length, 1, "teardown and the owner callback happen exactly once")
})

test("a signal-style close and a stop never repeat a drain step", async (t) => {
  const box = sandbox(t)
  const runs: string[] = []
  const c = await openConsole(t, box, {
    step: async (name, run) => {
      runs.push(name)
      await sleep(60)
      await run()
    },
  })
  const stopping = c.stop({}, "with-signal")
  await sleep(20)
  await Promise.all([stopping, c.handle.close(), c.handle.close()])
  for (const name of STEPS) assert.equal(runs.filter((r) => r === name).length, 1, name)
})

test("a step that fails is reported, keeps the console fenced and up, and is run again only by an explicit retry", async (t) => {
  const box = sandbox(t)
  const calls = new Map<string, number>()
  const c = await openConsole(t, box, {
    step: async (name, run) => {
      calls.set(name, (calls.get(name) ?? 0) + 1)
      if (name === "managed_runtimes" && calls.get(name) === 1) throw new Error("secret-detail-" + "x".repeat(10))
      await run()
    },
  })
  const failed = await c.stop({}, "fail-1")
  assert.equal(failed.status, 409)
  assert.equal(failed.body.data.outcome, "drain_failed")
  const step = failed.body.data.steps.find((s: { name: string }) => s.name === "managed_runtimes")
  assert.deepEqual(step, { name: "managed_runtimes", state: "failed", retry: "possible" })
  assert.equal(failed.body.data.retry, "safe")
  assert.ok(!JSON.stringify(failed.body).includes("secret-detail"), "a step's own error text is never sent")
  assert.equal(c.stopped.length, 0)
  assert.equal((await c.post("/api/workspace", { path: box.second })).status, 503, "still fenced")
  // Steps that already succeeded are not repeated; the failed one is.
  const retried = await c.stop({}, "fail-2")
  assert.equal(retried.status, 200)
  assert.equal(calls.get("managed_runtimes"), 2)
  for (const name of ["delivery", "native_runtime", "serve_child"])
    assert.equal(calls.get(name), 1, name + " was not repeated")
  await until(() => c.stopped.length === 1, "close")
})

test("a step that is still running at its bound is never started twice; its late completion is honoured on the next stop", async (t) => {
  const box = sandbox(t)
  let starts = 0
  let finish!: () => void
  const gate = new Promise<void>((resolve) => (finish = resolve))
  const c = await openConsole(t, box, {
    stepMs: 150,
    step: async (name, run) => {
      if (name === "native_runtime") {
        starts++
        await gate
      }
      await run()
    },
  })
  const slow = await c.stop({}, "slow-1")
  assert.equal(slow.status, 409)
  assert.equal(slow.body.data.outcome, "drain_failed")
  assert.equal(slow.body.data.steps.find((s: { name: string }) => s.name === "native_runtime").state, "timeout")
  const again = await c.stop({}, "slow-2")
  assert.equal(again.body.data.steps.find((s: { name: string }) => s.name === "native_runtime").state, "timeout")
  assert.equal(starts, 1, "a timeout is not cancellation and the running step was not run concurrently")
  finish()
  await sleep(100)
  const done = await c.stop({}, "slow-3")
  assert.equal(done.status, 200, "the late completion is what the next receipt reports")
  assert.equal(starts, 1)
  await until(() => c.stopped.length === 1, "close")
})

test("INJECTED: a native-runtime close that failed in a way a retry cannot repair is never turned into a clean drain", async (t) => {
  const box = sandbox(t)
  let runs = 0
  const c = await openConsole(t, box, {
    step: async (name, run) => {
      if (name !== "native_runtime") return run()
      runs++
      await run()
      // The runtime marked itself closed and could not save (displaced with unsaved state): an unmarked RuntimeError.
      throw new RuntimeError("Unsaved changes were not written.", "busy")
    },
  })
  const first = await c.stop({}, "terminal-1")
  assert.equal(first.status, 409)
  const step = first.body.data.steps.find((s: { name: string }) => s.name === "native_runtime")
  assert.deepEqual(step, { name: "native_runtime", state: "failed", retry: "not_possible" })
  assert.equal(first.body.data.retry, "not_possible")
  const second = await c.stop({}, "terminal-2")
  assert.equal(second.status, 409, "a second stop does not hide the lost write")
  assert.equal(second.body.data.retry, "not_possible")
  assert.ok(runs >= 1)
  assert.equal((await c.stop({}, "terminal-3")).status, 409, "asking again never yields a clean drain")
  assert.equal(c.stopped.length, 0, "the console stays up and fenced")
})

test("INJECTED: a native-runtime failure typed retryable is run again by an explicit retry", async (t) => {
  const box = sandbox(t)
  let calls = 0
  const c = await openConsole(t, box, {
    step: async (name, run) => {
      if (name !== "native_runtime") return run()
      calls++
      if (calls === 1) throw new RuntimeError("busy. Try closing again.", "busy", { retryable: true })
      await run()
    },
  })
  const first = await c.stop({}, "retryable-1")
  assert.equal(first.body.data.retry, "safe")
  assert.deepEqual(
    first.body.data.steps.find((s: { name: string }) => s.name === "native_runtime"),
    {
      name: "native_runtime",
      state: "failed",
      retry: "possible",
    },
  )
  const second = await c.stop({}, "retryable-2")
  assert.equal(second.status, 200)
  assert.equal(calls, 2)
})

test("a known operation id replays its stored outcome for the same intent and conflicts for a different one", async (t) => {
  const box = sandbox(t)
  let runs = 0
  const c = await openConsole(t, box, {
    step: async (name, run) => {
      if (name === "delivery") {
        runs++
        if (runs === 1) throw new Error("first attempt fails")
      }
      await run()
    },
  })
  const first = await c.stop({}, "replayed")
  assert.equal(first.body.data.outcome, "drain_failed")
  const replay = await c.stop({}, "replayed")
  assert.equal(replay.status, 409, "the stored result is preserved, not recomputed")
  assert.equal(replay.body.data.outcome, "drain_failed")
  assert.equal(replay.body.data.replayed, true)
  assert.equal(runs, 1, "a replay never runs a step")
  const conflict = await c.stop({ expected_project: box.second }, "replayed")
  assert.equal(conflict.status, 409)
  assert.ok(["conflict", "project_changed"].includes(conflict.body.code))
  const fresh = await c.stop({}, "a-new-operation")
  assert.equal(fresh.status, 200)
})

test("the operation ledger is bounded: only the most recent settled operations are remembered", async (t) => {
  const box = sandbox(t)
  const c = await openConsole(t, box, {
    step: async (name) => {
      if (name === "delivery") throw new Error("always fails")
    },
  })
  for (let i = 0; i < 12; i++) assert.equal((await c.stop({}, "ledger-" + i)).status, 409)
  const recent = await c.stop({}, "ledger-11")
  assert.equal(recent.body.data.replayed, true, "a recent operation is still remembered")
  const old = await c.stop({}, "ledger-0")
  assert.equal(old.body.data.replayed, false, "the oldest settled operations were released, so memory stays bounded")
})

test("a different console instance or project generation is refused before any effect", async (t) => {
  const box = sandbox(t)
  const c = await openConsole(t, box)
  const caps = (await c.get("/api/capabilities")).body.data
  const stale = await c.stop({ expected_instance: caps.instance_id + "-old" }, "stale-instance")
  assert.equal(stale.status, 409)
  assert.equal(stale.body.code, "instance_changed")
  assert.equal((await c.get("/api/capabilities")).body.data.lifecycle.phase, "running")
})

test("a discovery record that was replaced is never removed, and the owner is told it could not be retired", async (t) => {
  const box = sandbox(t)
  const c = await openConsole(t, box)
  const original = readFileSync(c.key.path, "utf8")
  assert.ok(original.length > 0)
  // Replace the record in place with another file (different revision).
  writeFileSync(c.key.path, "another-console-key-" + "x".repeat(24) + "\n")
  const reply = await c.stop({}, "record-changed")
  assert.equal(reply.status, 200)
  await until(() => c.stopped.length === 1, "close")
  assert.equal(c.stopped[0]!.record, "changed")
  assert.equal(existsSync(c.key.path), true, "a record that is not the original is never removed")
  assert.notEqual(readFileSync(c.key.path, "utf8"), original)
})

test("a stop never resumes or rewrites a project whose coordination is really stopped", async (t) => {
  const box = sandbox(t)
  const c = await openConsole(t, box)
  const id = await c.identity()
  const stopped = await c.post("/api/emergency-stop", {}, { "X-OpenComms-Project": id.epoch })
  assert.equal(stopped.status, 200, JSON.stringify(stopped.body))
  assert.equal(new StateStore(box.first).load().coordination_stopped, true, "the project is verifiably stopped before")
  const runtimeBefore = (await c.get("/api/runtime")).body.data
  assert.ok(runtimeBefore.emergency_stopped === true || runtimeBefore.project_stop === true)
  const before = treeDigest(box.first)
  const reply = await c.stop({}, "stopped-project")
  assert.equal(reply.status, 200)
  await until(() => c.stopped.length === 1, "close")
  assert.equal(new StateStore(box.first).load().coordination_stopped, true, "still stopped after")
  assert.equal(treeDigest(box.first), before, "the project's stored state is byte-identical")
})

test("a browser event stream is refused once the console is stopping", async (t) => {
  const box = sandbox(t)
  const c = await openConsole(t, box)
  const id = await c.identity()
  const held = c.hold("/api/workspace", { path: box.first }, { "X-OpenComms-Project": id.epoch })
  await sleep(100)
  assert.equal((await c.stop({}, "sse")).body.data.outcome, "unsettled")
  const status = await new Promise<number>((resolve, reject) => {
    const req = request(
      c.base + "/api/events",
      { headers: { Authorization: "Bearer " + c.handle.token, Accept: "text/event-stream" } },
      (res) => {
        resolve(res.statusCode ?? 0)
        res.destroy()
      },
    )
    req.on("error", reject)
    req.end()
  })
  assert.equal(status, 503)
  held.release()
  await held.reply
})

// ------------------------------------------------------------------------------------------------------------------
// The operator's status path (the real `opencomms runtime status` / `start` code) and signal-style closes.
// ------------------------------------------------------------------------------------------------------------------

test("runtime status and start show the fence through the real CLI path, stay passive, never claim ready or activate", async (t) => {
  const box = sandbox(t)
  const c = await openConsole(t, box)
  const id = await c.identity()
  const before = (await c.get("/api/runtime")).body.data
  const held = c.hold("/api/workspace", { path: box.first }, { "X-OpenComms-Project": id.epoch })
  await sleep(100)
  const unsettled = await c.stop({}, "status-1")
  assert.equal(unsettled.body.data.outcome, "unsettled")
  const text = await runRuntimeCommand(["status"], box.first)
  assert.equal(text.code, 3)
  assert.match(text.output, /stopping/)
  assert.match(text.output, /Last stop: unsettled/)
  assert.match(text.output, /Still busy: mutations=1/)
  assert.match(text.output, /runtime stop to try again/)
  assert.doesNotMatch(text.output, /^Ready\./m)
  const json = JSON.parse((await runRuntimeCommand(["status", "--json"], box.first)).output)
  assert.equal(json.data.ready, false)
  assert.equal(json.data.console_stop.phase, "stopping")
  assert.equal(json.data.console_stop.last.outcome, "unsettled")
  assert.deepEqual(
    json.data.console_stop.steps.map((s: { name: string }) => s.name),
    STEPS,
  )
  // `start` against a fenced console never asks for activation and does not report success.
  const start = await runRuntimeCommand(["start", "--json"], box.first)
  assert.equal(start.code, 3)
  const started = JSON.parse(start.output)
  assert.equal(started.ready, false)
  assert.equal(started.activation_request, undefined, "no activation was requested")
  const after = (await c.get("/api/runtime")).body.data
  assert.equal(after.activation, before.activation, "status and start changed nothing")
  // The busy work settling later does not lift the fence or turn the status ready.
  held.release()
  await held.reply
  const later = JSON.parse((await runRuntimeCommand(["status", "--json"], box.first)).output)
  assert.equal(later.data.ready, false)
  assert.equal(later.data.console_stop.phase, "stopping")
  assert.equal(later.data.console_stop.pending.mutations, 0)
  assert.ok(!JSON.stringify(later).includes(c.handle.token), "no secret in the status")
})

test("a status read while a stop is still deciding says the outcome was not seen, and a terminal failure never suggests a retry", async (t) => {
  const box = sandbox(t)
  const c = await openConsole(t, box, {
    step: async (name, run) => {
      await run()
      if (name === "native_runtime") throw new RuntimeError("Unsaved changes were not written.", "busy")
    },
  })
  const id = await c.identity()
  const held = c.hold("/api/workspace", { path: box.first }, { "X-OpenComms-Project": id.epoch })
  await sleep(100)
  const deciding = c.stop({}, "not-seen")
  await sleep(60)
  const midway = await runRuntimeCommand(["status"], box.first)
  assert.match(midway.output, /outcome not seen/)
  assert.match(midway.output, /runtime status again/)
  await deciding
  held.release()
  await held.reply
  assert.equal((await c.stop({}, "terminal")).body.data.retry, "not_possible")
  const terminal = await runRuntimeCommand(["status"], box.first)
  assert.match(terminal.output, /Do not retry/)
  assert.doesNotMatch(terminal.output, /runtime stop to try again/)
  assert.equal(terminal.code, 3)
})

test("a signal-style shutdown during an admitted stop does not preempt its reply, and its result is never a false success", async (t) => {
  const box = sandbox(t)
  const c = await openConsole(t, box, {
    step: async (_name, run) => {
      await sleep(80)
      await run()
    },
  })
  const stop = c.stop({}, "with-shutdown")
  await sleep(30)
  const closed = c.handle.shutdown()
  const [reply, result] = await Promise.all([stop, closed])
  assert.equal(reply.status, 200, "the stop reply was delivered in full before the listener closed")
  assert.equal(reply.body.data.outcome, "drained")
  assert.deepEqual(result, { clean: true, record: "removed" })
})

test("a signal-style shutdown after a known failed drain, or with a replaced record, is not clean", async (t) => {
  const box = sandbox(t)
  const failing = await openConsole(t, box, {
    step: async (name, run) => {
      if (name === "serve_child") throw new Error("cannot stop the child")
      await run()
    },
  })
  assert.equal((await failing.stop({}, "known-failure")).body.data.outcome, "drain_failed")
  const result = await failing.handle.shutdown()
  assert.equal(result.clean, false, "main.ts exits non-zero for this")
  const second = sandbox(t)
  const replaced = await openConsole(t, second)
  writeFileSync(replaced.key.path, "another-console-key-" + "y".repeat(24) + "\n")
  const outcome = await replaced.handle.shutdown()
  assert.deepEqual(outcome, { clean: false, record: "changed" })
  assert.equal(existsSync(replaced.key.path), true)
})

test("a stopped console started embedded (no lifecycle) still closes through the unchanged close()", async (t) => {
  const box = sandbox(t)
  const c = await openConsole(t, box, null)
  await c.handle.close()
  await assert.rejects(fetch(c.base + "/", { signal: AbortSignal.timeout(2000) }))
  assert.equal(c.stopped.length, 0)
})

// ------------------------------------------------------------------------------------------------------------------
// REAL native runtime failures through the console (no injected error): a live runtime opened by an explicit activation, and a
// real contended close that a later explicit retry repairs.
// ------------------------------------------------------------------------------------------------------------------

test("REAL: a native runtime whose close is blocked by a live writer is reported retryable, and the explicit retry really closes it", async (t) => {
  const box = sandbox(t)
  const c = await openConsole(t, box, { stepMs: 4000 }) // a real contended close takes a moment to give up
  const id = await c.identity()
  const activated = await c.post(
    "/api/runtime/control",
    { action: "activate", operation_id: "activate-real" },
    { "X-OpenComms-Project": id.epoch, "X-OpenComms-Operation-Id": "activate-real" },
  )
  assert.equal(activated.status, 200, JSON.stringify(activated.body))
  const lock = join(box.first, ".opencomms", "runtime", "runtime.lock")
  assert.equal(existsSync(lock), true, "a runtime is really open and owns the project")
  // A live writer holds the runtime's state mutex, so the runtime cannot close.
  const blocker = join(box.first, ".opencomms", "runtime", ".state.lock")
  writeFileSync(blocker, `${process.pid}@${Date.now()}@${"a".repeat(32)}`)
  const failed = await c.stop({}, "real-close-1")
  assert.equal(failed.status, 409)
  assert.equal(failed.body.data.outcome, "drain_failed")
  const step = failed.body.data.steps.find((s: { name: string }) => s.name === "native_runtime")
  assert.deepEqual(
    step,
    { name: "native_runtime", state: "failed", retry: "possible" },
    "typed by the runtime, not by its text",
  )
  assert.equal(failed.body.data.retry, "safe")
  assert.equal(existsSync(lock), true, "the lock was not dropped by the failed close")
  assert.equal(c.stopped.length, 0)
  // The status path stays passive and honest while the runtime could not close.
  const status = await runRuntimeCommand(["status", "--json"], box.first)
  assert.equal(JSON.parse(status.output).data.ready, false)
  rmSync(blocker)
  const retried = await c.stop({}, "real-close-2")
  assert.equal(retried.status, 200, JSON.stringify(retried.body))
  assert.equal(existsSync(lock), false, "the explicit retry really released the project")
  await until(() => c.stopped.length === 1, "close")
  assert.equal(c.stopped[0]!.clean, true)
})

test("a terminal loss stays visible: later operations, the ledger horizon and the status never turn it into a retry", async (t) => {
  const box = sandbox(t)
  const c = await openConsole(t, box, {
    step: async (name, run) => {
      await run()
      if (name === "native_runtime") throw new RuntimeError("Unsaved changes were not written.", "busy")
    },
  })
  assert.equal((await c.stop({}, "loss-0")).body.data.retry, "not_possible")
  // Many later operations cycle the eight-entry settled horizon; none of them can say the loss is repairable.
  for (let i = 1; i <= 14; i++) {
    const later = await c.stop({}, "loss-" + i)
    assert.equal(later.body.data.retry, "not_possible", "operation " + i)
    assert.equal(later.body.data.steps.find((s: { name: string }) => s.name === "native_runtime").retry, "not_possible")
  }
  const status = JSON.parse((await runRuntimeCommand(["status", "--json"], box.first)).output)
  assert.equal(status.data.console_stop.last.retry, "not_possible")
  assert.ok(status.data.console_stop.steps.some((s: { retry?: string }) => s.retry === "not_possible"))
})

test("undecided stop operations are capped: more than eight at once are refused, never queued without bound", async (t) => {
  const box = sandbox(t)
  const c = await openConsole(t, box, { settleMs: 1500 })
  const id = await c.identity()
  const held = c.hold("/api/workspace", { path: box.second }, { "X-OpenComms-Project": id.epoch })
  await sleep(100)
  const calls = Array.from({ length: 12 }, (_, i) => c.stop({}, "burst-" + i))
  const replies = await Promise.all(calls)
  const refused = replies.filter((reply) => reply.body.code === "busy")
  const decided = replies.filter((reply) => reply.body.code === "unsettled")
  assert.equal(decided.length, 8, "eight undecided operations were retained")
  assert.equal(refused.length, 4, "the rest were refused, not queued")
  assert.ok(refused.every((reply) => reply.status === 503))
  held.release()
  await held.reply
})

// ------------------------------------------------------------------------------------------------------------------
// REAL switch-path retirements: a project switch retires the previous project's native runtime in the background. The outcome of
// that retirement is part of every later stop and status, never consumed or lost outside the stop steps. No provider, no service
// and no unowned port is involved: the unsaved change is a notification made directly on the console's own real runtime (through
// the test-only runtimeHost hook), held in memory by a real second writer that blocks the save.
// ------------------------------------------------------------------------------------------------------------------

const runtimeFolder = (dir: string) => join(dir, ".opencomms", "runtime")
const stateText = (dir: string) => {
  const file = join(runtimeFolder(dir), "state.json")
  return existsSync(file) ? readFileSync(file, "utf8") : null
}
/** The persisted notification titles: the exact field the unsaved change lands in. */
const titlesOf = (dir: string): string[] =>
  stateText(dir) === null
    ? []
    : (JSON.parse(stateText(dir)!) as { notifications: Array<{ title: string }> }).notifications.map((n) => n.title)
const dead = () => {
  const pid = spawnSync(process.execPath, ["-e", "0"]).pid
  assert.ok(pid)
  return pid
}

type Console = Awaited<ReturnType<typeof openConsole>>
async function realConsole(t: Parameters<typeof openConsole>[0], box: ReturnType<typeof sandbox>, over = {}) {
  let host!: RuntimeHost
  const c = await openConsole(t, box, { stepMs: 5000, settleMs: 3000, runtimeHost: (h) => (host = h), ...over })
  return { c, host }
}
/** Leaves the open runtime with an UNSAVED notification while a live writer holds its state mutex (so it cannot be written). */
function leaveUnsaved(host: RuntimeHost, dir: string, title: string) {
  const runtime = host.get() // the explicit activation of the selected project
  const blocker = join(runtimeFolder(dir), ".state.lock")
  writeFileSync(blocker, `${process.pid}@${Date.now()}@${"a".repeat(32)}`)
  runtime.notify("info", title, "unsaved on purpose")
  assert.ok(!titlesOf(dir).includes(title), "the change is not persisted: the writer blocks the save")
  return () => rmSync(blocker, { force: true })
}
/** A second real instance takes the project over after a crash-like stale lock: the first one is displaced. */
function displace(dir: string, unblock: () => void) {
  unblock() // back to back with the takeover, so the unsaved change is still unsaved when the project is taken over
  writeFileSync(join(runtimeFolder(dir), "runtime.lock"), JSON.stringify({ pid: dead(), nonce: "stale-owner", at: 1 }))
  return new NativeRuntime({
    projectDir: dir,
    loadSettings: () => defaultSettings(),
    saveSettings: (settings) => settings,
    credentials: new CredentialStore(new MemoryBackend(), {}),
  })
}
async function switchTo(c: Console, path: string) {
  const id = await c.identity()
  const reply = await c.post("/api/workspace", { path }, { "X-OpenComms-Project": id.epoch })
  assert.equal(reply.status, 200, JSON.stringify(reply.body))
}
const lossOf = async (c: Console) => (await c.get("/api/runtime")).body.data.runtime_loss

test("REAL: a terminal loss consumed by a project switch before the stop stays visible, B is still cleaned up, and the successor is untouched", async (t) => {
  const box = sandbox(t)
  const { c, host } = await realConsole(t, box)
  const unblockA = leaveUnsaved(host, box.first, "unsaved-a")
  const successor = displace(box.first, unblockA)
  box.cleanup(() => successor.close().catch(() => undefined))
  const successorBefore = stateText(box.first)
  await switchTo(c, box.second) // retires A in the background: A is displaced with unsaved state
  await untilAsync(async () => (await lossOf(c))?.unsaved_lost === 1, "the switch's terminal loss to be recorded")
  assert.ok(!titlesOf(box.first).includes("unsaved-a"), "the lost change never reached the successor's state")
  host.get() // an independent, healthy runtime for B
  const bLock = join(runtimeFolder(box.second), "runtime.lock")
  assert.equal(existsSync(bLock), true)
  const first = await c.stop({}, "after-switch-1")
  assert.equal(first.status, 409, JSON.stringify(first.body))
  assert.equal(first.body.data.outcome, "drain_failed")
  assert.deepEqual(
    first.body.data.steps.find((s: { name: string }) => s.name === "native_runtime"),
    { name: "native_runtime", state: "failed", retry: "not_possible" },
  )
  assert.equal(first.body.data.retry, "not_possible")
  assert.match(first.body.message, /do not retry/)
  assert.equal(existsSync(bLock), false, "B's healthy runtime was still closed and released")
  assert.equal(
    (await c.stop({}, "after-switch-2")).body.data.retry,
    "not_possible",
    "a second stop cannot make it clean",
  )
  assert.equal(c.stopped.length, 0, "the console stays up and fenced")
  assert.equal(stateText(box.first), successorBefore, "A never rewrote the successor")
  const status = await runRuntimeCommand(["status"], box.second)
  assert.match(status.output, /unsaved changes lost/)
  assert.match(status.output, /Do not retry/)
  assert.ok(!status.output.includes(box.first), "no other project's path or contents are shown")
  assert.ok(!status.output.includes("unsaved-a"))
  const json = JSON.parse((await runRuntimeCommand(["status", "--json"], box.second)).output)
  assert.deepEqual(json.data.runtime_loss, { unsaved_lost: 1, managed_shutdown_failed: 0, managed_unknown: 0 })
  const shutdown = await c.handle.shutdown()
  assert.equal(shutdown.clean, false, "a signal after a known loss is not a clean exit")
})

test("REAL: a transient failure at the switch stays retryable, and the stop repairs it once the writer is gone (A to B, then stop)", async (t) => {
  const box = sandbox(t)
  const { c, host } = await realConsole(t, box)
  assert.ok(!titlesOf(box.first).includes("unsaved-a"), "the field is absent before the change")
  const unblockA = leaveUnsaved(host, box.first, "unsaved-a")
  await switchTo(c, box.second) // A's close is blocked by the live writer: transient, A stays retiring in the host
  await sleep(1500)
  assert.equal(await lossOf(c), undefined, "a transient failure is not a loss")
  assert.ok(!titlesOf(box.first).includes("unsaved-a"), "and the change is still not persisted")
  const blocked = await c.stop({}, "transient-1")
  assert.equal(blocked.body.data.outcome, "drain_failed")
  assert.equal(blocked.body.data.retry, "safe", "retryable, and no loss is claimed")
  assert.equal(c.stopped.length, 0)
  unblockA()
  const repaired = await c.stop({}, "transient-2")
  assert.equal(repaired.status, 200, JSON.stringify(repaired.body))
  assert.equal(existsSync(join(runtimeFolder(box.first), "runtime.lock")), false, "A was really closed")
  assert.ok(titlesOf(box.first).includes("unsaved-a"), "and the retry really wrote the unsaved change")
  await until(() => c.stopped.length === 1, "close")
  assert.equal(c.stopped[0]!.clean, true)
})

test("REAL: a terminal loss at the stop is reported even while an earlier switch's transient failure is still pending (other ordering)", async (t) => {
  const box = sandbox(t)
  const { c, host } = await realConsole(t, box)
  const unblockA = leaveUnsaved(host, box.first, "unsaved-a")
  await switchTo(c, box.second) // A: transient failure, retained for retry
  await sleep(1500)
  const unblockB = leaveUnsaved(host, box.second, "unsaved-b")
  const successor = displace(box.second, unblockB) // B is displaced with unsaved state: terminal at the stop
  box.cleanup(() => successor.close().catch(() => undefined))
  const stopped = await c.stop({}, "mixed-1")
  assert.equal(stopped.body.data.outcome, "drain_failed")
  assert.equal(stopped.body.data.retry, "not_possible", "the terminal loss wins over the retryable one")
  assert.match(stopped.body.message, /do not retry/)
  unblockA()
  const again = await c.stop({}, "mixed-2")
  assert.equal(again.body.data.retry, "not_possible", "still a loss, while A's retryable cleanup can complete")
  assert.equal(existsSync(join(runtimeFolder(box.first), "runtime.lock")), false, "A was closed by the later stop")
  assert.ok(titlesOf(box.first).includes("unsaved-a"), "A's change was written by that later stop")
  assert.equal(c.stopped.length, 0)
})

// Controlled managed-owner retirements: the lifecycle `retire` seam wraps the REAL shutdown of a managed owner, at the switch AND
// at the stop's retry (it delays or rejects it, and never replaces what the owner does). Every attempt is observed per owner.
function managedOwners(delayMs: number, failFirst: number, failing: string | null = "owner-1") {
  const attempts = new Map<string, { calls: number; active: number; overlap: boolean }>()
  const retire = async (kind: "native" | "managed", run: () => Promise<unknown>, owner?: string) => {
    if (kind !== "managed" || !owner) return run()
    const seen = attempts.get(owner) ?? { calls: 0, active: 0, overlap: false }
    attempts.set(owner, seen)
    const mine = ++seen.calls
    seen.active++
    if (seen.active > 1) seen.overlap = true
    try {
      const result = await run()
      await sleep(delayMs)
      if (mine <= failFirst && (failing === null || owner === failing)) throw new Error("late managed shutdown failure")
      return result
    } finally {
      seen.active--
    }
  }
  return { attempts, retire }
}

test("CONTROLLED: a previous managed owner that rejects late is retried exactly once by the stop, never concurrently, and the stop is then clean", async (t) => {
  const box = sandbox(t)
  const { attempts, retire } = managedOwners(250, 1)
  const c = await openConsole(t, box, { retire, settleMs: 3000, stepMs: 3000 })
  await switchTo(c, box.second)
  const reply = await c.stop({}, "late-managed") // waits for the undecided retirement, then retries the failed owner
  assert.equal(reply.status, 200, JSON.stringify(reply.body))
  const previous = attempts.get("owner-1")!
  assert.equal(
    previous.calls,
    2,
    "the previous owner was attempted at the switch (failed late) and retried once by the stop",
  )
  assert.equal(previous.overlap, false, "and never concurrently")
  assert.equal(attempts.get("owner-2")?.calls, 1, "the current owner was shut down once")
  await until(() => c.stopped.length === 1, "close")
  assert.equal(c.stopped[0]!.clean, true)
})

test("CONTROLLED: a signal while a previous managed owner is still undecided is not a clean exit, and does not attempt it again", async (t) => {
  const box = sandbox(t)
  const { attempts, retire } = managedOwners(900, 1)
  const c = await openConsole(t, box, { retire, stepMs: 200, settleMs: 300 })
  await switchTo(c, box.second)
  const result = await c.handle.shutdown()
  assert.equal(result.clean, false, "an unconfirmed previous owner is never reported as a clean drain")
  const previous = attempts.get("owner-1")!
  assert.equal(previous.calls, 1, "no second attempt was made on that owner while its first was undecided")
  assert.equal(previous.overlap, false)
})

test("CONTROLLED: more than sixteen failed managed owners are reported as unknown, never as lost native changes", async (t) => {
  const box = sandbox(t)
  const { retire } = managedOwners(0, 1000, null)
  const c = await openConsole(t, box, { retire, stepMs: 3000 })
  for (let i = 0; i < 18; i++) await switchTo(c, i % 2 === 0 ? box.second : box.first)
  await untilAsync(async () => (await lossOf(c))?.managed_unknown === 2, "the overflow to be counted")
  assert.deepEqual(await lossOf(c), { unsaved_lost: 0, managed_shutdown_failed: 16, managed_unknown: 2 })
  const stopped = await c.stop({}, "overflow")
  assert.equal(stopped.body.data.outcome, "drain_failed")
  assert.deepEqual(
    stopped.body.data.steps.find((s: { name: string }) => s.name === "managed_runtimes"),
    { name: "managed_runtimes", state: "failed", retry: "not_possible" },
  )
  assert.deepEqual(
    stopped.body.data.steps.find((s: { name: string }) => s.name === "native_runtime"),
    { name: "native_runtime", state: "ok" },
    "the native runtime is not blamed",
  )
  assert.doesNotMatch(stopped.body.message, /unsaved/)
  const text = (await runRuntimeCommand(["status"], box.first)).output
  assert.match(text, /unknown outcome/)
  assert.doesNotMatch(text, /unsaved changes lost/)
})

test("a managed step that fails is retried by an explicit stop (injected step failure)", async (t) => {
  const box = sandbox(t)
  let failures = 1
  const c = await openConsole(t, box, {
    step: async (name, run) => {
      if (name === "managed_runtimes" && failures-- > 0) throw new Error("managed runtime did not shut down")
      await run()
    },
  })
  const first = await c.stop({}, "managed-1")
  assert.equal(first.body.data.outcome, "drain_failed")
  assert.equal(first.body.data.steps.find((s: { name: string }) => s.name === "managed_runtimes").state, "failed")
  assert.equal((await c.stop({}, "managed-2")).status, 200)
})

test("an owner signal while an admitted stop is unsettled lets its reply finish intact, and is not clean while a request is still unaccounted for", async (t) => {
  const box = sandbox(t)
  const c = await openConsole(t, box)
  const id = await c.identity()
  const held = c.hold("/api/workspace", { path: box.second }, { "X-OpenComms-Project": id.epoch })
  await sleep(100)
  const stopping = c.stop({}, "signal-unsettled")
  await sleep(50)
  const closing = c.handle.shutdown()
  const reply = await stopping
  assert.equal(reply.status, 409, "the admitted stop's reply was delivered, not cut off")
  assert.equal(reply.body.data.outcome, "unsettled")
  assert.equal(reply.body.data.pending.mutations, 1)
  const result = await closing
  assert.equal(result.clean, false, "a request that is still in flight is counted, so the shutdown is not clean")
  held.release()
  await held.reply.catch(() => undefined)
})
