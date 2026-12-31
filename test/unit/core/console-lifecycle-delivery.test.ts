/**
 * A stop while managed delivery is genuinely pending (OC21-A22-S). A real listening console, a real persisted queue and an owned
 * injected host whose acknowledgement is held open: the stop must wait for the poll that is inside delivery, start nothing new and
 * never dispatch the same agent twice while fenced, and the final receipt must be committed by the time the stop drains.
 * No host, provider or service is involved; the "host" is a function in this test.
 */
import assert from "node:assert/strict"
import { spawn, type ChildProcess } from "node:child_process"
import { EventEmitter } from "node:events"
import { test } from "node:test"
import { StateStore } from "../../../src/core/store.js"
import { createSessionAsOperator, joinChannel, sendMessageAsOperator } from "../../../src/core/engine.js"
import { OrchestratorStore, newAgentId, type AgentRecord } from "../../../src/orchestrator/state.js"
import { openConsole, sandbox, sleep, until } from "./console-lifecycle-fixture.js"

function managedProject(dir: string) {
  const store = new StateStore(dir)
  const state = store.load()
  assert.equal(
    createSessionAsOperator(state, { channel: "work", project_id: "gui-local-project", worktree: dir }).ok,
    true,
  )
  assert.equal(
    joinChannel(state, {
      channel: "work",
      session_id: "managed-endpoint",
      host_session_id: "managed-endpoint",
      project_id: "gui-local-project",
      worktree: dir,
      role: "Worker",
      role_prompt: "Verify requested behavior.",
      host: "opencode",
      surface: "api",
      delivery_mode: "pull",
      stale_policy: { mode: "none", window_ms: null },
    }).ok,
    true,
  )
  store.save(state)
  const orchestrator = new OrchestratorStore(dir, store)
  const managed = orchestrator.load()
  const agent: AgentRecord = {
    id: newAgentId(),
    name: "worker",
    host: "acp",
    role: "Worker",
    role_prompt: "Verify requested behavior.",
    runtime: "acp",
    node_id: managed.local_node_id,
    worktree: dir,
    status: "idle",
    host_session_id: "managed-endpoint",
    spawn_cmd_redacted: "acp serve",
    designated: null,
    channel_ids: ["work"],
    last_heartbeat: Date.now(),
    created_at: Date.now(),
    restart_count: 0,
    model: null,
  }
  managed.agents.push(agent)
  for (const record of managed.agents) record.host = record.runtime = "acp"
  orchestrator.save(managed)
  const engine = store.load()
  for (const member of engine.channels.work!.members) member.host = "acp"
  engine.messages = {}
  engine.queues = {}
  assert.ok(
    sendMessageAsOperator(engine, {
      channel: "work",
      to: "managed-endpoint",
      content: "Wait for this prompt.",
      type: "review_request",
    }).ok,
  )
  store.save(engine)
  return { store, agent }
}

test("a stop while a delivery acknowledgement is held: unsettled, nothing new starts, no double dispatch; after it completes the receipt is committed and the stop drains", async (t) => {
  const box = sandbox(t)
  const { store } = managedProject(box.first)
  const c = await openConsole(t, box, { settleMs: 400, stepMs: 4000 })
  let release!: () => void
  const gate = new Promise<void>((resolve) => (release = resolve))
  const delivered: string[] = []
  const api = c.handle.bridgeDeps()!.api
  api.runtimeForAgent = () => ({
    runtime: "acp",
    host: "acp",
    detect: () => ({ available: true }),
    create: async () => {
      throw new Error("no replacement endpoint may be created")
    },
    resume: async () => ({
      ok: true,
      handle: {
        status: async () => ({ status: "idle" as const }),
        deliver: async (framed: string) => {
          delivered.push(framed)
          await gate
          return "delivered" as const
        },
        abort: async () => {},
        stop: async () => {},
      },
    }),
    shutdownNode: async () => {},
    ownership: () => "local",
  })
  await until(() => delivered.length === 1, "the first managed delivery to enter the held acknowledgement", 10_000)
  const first = await c.stop({}, "delivery-1")
  assert.equal(first.status, 409, JSON.stringify(first.body))
  assert.equal(first.body.data.outcome, "unsettled")
  assert.equal(first.body.data.pending.polling, true, "the poll that is inside delivery is pending, and said to be")
  // Fenced: further ticks start nothing, and the same endpoint is never dispatched twice while the first is held.
  await sleep(3500)
  assert.equal(delivered.length, 1, "no new or repeated dispatch while the console is fenced")
  assert.equal(c.stopped.length, 0)
  release()
  await until(
    () => Object.values(store.load().messages).every((m) => m.delivery_status === "delivered"),
    "the held acknowledgement's receipt to commit",
    10_000,
  )
  const drained = await c.stop({}, "delivery-2")
  assert.equal(drained.status, 200, JSON.stringify(drained.body))
  assert.equal(drained.body.data.pending.polling, false)
  assert.deepEqual(
    Object.values(new StateStore(box.first).load().messages).map((m) => m.delivery_status),
    ["delivered"],
    "the final receipt is committed on disk by the time the stop drains",
  )
  assert.equal(delivered.length, 1)
  await until(() => c.stopped.length === 1, "close")
  assert.equal(c.stopped[0]!.clean, true)
})

test("a stop admitted while a status observation is held starts no delivery when the host then reports idle, loses nothing and leaves the work recoverable", async (t) => {
  const box = sandbox(t)
  const { store } = managedProject(box.first)
  const before = Object.values(store.load().messages).map((m) => m.delivery_status)
  const c = await openConsole(t, box, { settleMs: 400, stepMs: 4000 })
  let releaseStatus!: () => void
  const statusGate = new Promise<void>((resolve) => (releaseStatus = resolve))
  let asked = 0
  const delivered: string[] = []
  const api = c.handle.bridgeDeps()!.api
  api.runtimeForAgent = () => ({
    runtime: "acp",
    host: "acp",
    detect: () => ({ available: true }),
    create: async () => {
      throw new Error("no replacement endpoint may be created")
    },
    resume: async () => ({
      ok: true,
      handle: {
        status: async () => {
          asked++
          await statusGate // the observation is held open
          return { status: "idle" as const }
        },
        deliver: async (framed: string) => {
          delivered.push(framed)
          return "delivered" as const
        },
        abort: async () => {},
        stop: async () => {},
      },
    }),
    shutdownNode: async () => {},
    ownership: () => "local",
  })
  await until(() => asked > 0, "a poll to be inside its held status observation", 10_000)
  const first = await c.stop({}, "predispatch-1")
  assert.equal(first.status, 409, JSON.stringify(first.body))
  assert.equal(first.body.data.outcome, "unsettled")
  assert.equal(first.body.data.pending.polling, true)
  releaseStatus() // the host now says idle, after the fence went up
  await sleep(3500)
  assert.deepEqual(delivered, [], "no delivery was started after the fence")
  assert.deepEqual(
    Object.values(store.load().messages).map((m) => m.delivery_status),
    before,
    "no receipt, no false delivered, no lost or leased message: the work is exactly as it was",
  )
  const drained = await c.stop({}, "predispatch-2")
  assert.equal(drained.status, 200, JSON.stringify(drained.body))
  assert.deepEqual(delivered, [])
  assert.deepEqual(
    Object.values(new StateStore(box.first).load().messages).map((m) => m.delivery_status),
    before,
    "still recoverable by the next console",
  )
})

function heldHost(status: () => Promise<void>, delivered: string[]) {
  return () => ({
    runtime: "acp" as const,
    host: "acp",
    detect: () => ({ available: true }),
    create: async () => {
      throw new Error("no replacement endpoint may be created")
    },
    resume: async () => ({
      ok: true as const,
      handle: {
        status: async () => {
          await status()
          return { status: "idle" as const }
        },
        deliver: async (framed: string) => {
          delivered.push(framed)
          return "delivered" as const
        },
        abort: async () => {},
        stop: async () => {},
      },
    }),
    shutdownNode: async () => {},
    ownership: () => "local" as const,
  })
}

test("the owner's signal while a poll awaits an idle observation starts no delivery, loses nothing, and is clean only once that poll has ended", async (t) => {
  const box = sandbox(t)
  const { store } = managedProject(box.first)
  const before = Object.values(store.load().messages).map((m) => m.delivery_status)
  const c = await openConsole(t, box, { stepMs: 4000 })
  let release!: () => void
  const gate = new Promise<void>((resolve) => (release = resolve))
  let asked = 0
  const delivered: string[] = []
  c.handle.bridgeDeps()!.api.runtimeForAgent = heldHost(async () => {
    asked++
    await gate
  }, delivered) as never
  await until(() => asked > 0, "a poll to be inside its held observation", 10_000)
  const closing = c.handle.shutdown() // no stop command at all: only the owner's signal path
  await sleep(300)
  release() // the host reports idle after shutdown began
  const result = await closing
  assert.deepEqual(delivered, [], "no delivery was started during or after the shutdown")
  assert.deepEqual(
    Object.values(new StateStore(box.first).load().messages).map((m) => m.delivery_status),
    before,
    "the queued work is exactly as it was, recoverable by the next console",
  )
  assert.equal(result.clean, true, "clean, because that poll really ended and nothing else was left")
})

test("the owner's signal is never clean while a poll is still stuck past its bound, and it still ends within that bound", async (t) => {
  const box = sandbox(t)
  managedProject(box.first)
  const c = await openConsole(t, box, { stepMs: 400 })
  let asked = 0
  const delivered: string[] = []
  c.handle.bridgeDeps()!.api.runtimeForAgent = heldHost(async () => {
    asked++
    await new Promise<void>(() => undefined) // never returns
  }, delivered) as never
  await until(() => asked > 0, "a poll to be inside its held observation", 10_000)
  const started = Date.now()
  const result = await c.handle.shutdown()
  assert.ok(Date.now() - started < 4000, "the shutdown did not wait for ever")
  assert.equal(result.clean, false, "a stuck poll is unaccounted for, so it is not clean")
  assert.deepEqual(delivered, [])
})

// ------------------------------------------------------------------------------------------------------------------
// A coordinator child launched too late. The launch is replaced by the test-only `serve` hook, which returns an INERT, disposable
// child (a node process that does nothing) or, for the stuck case, a controlled object that never reports an exit. No opencode,
// no host and no service is started.
// ------------------------------------------------------------------------------------------------------------------

type Starter = () => Promise<{ ok: boolean; message: string }>
function inertServe() {
  let launch!: () => void
  const gate = new Promise<void>((resolve) => (launch = resolve))
  const made: ChildProcess[] = []
  const serve = async () => {
    await gate
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true })
    made.push(child)
    return { ok: true, port: 4999, detail: "inert", child, authHeader: null }
  }
  return { serve, launch, made }
}
const exitedChild = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null

test("a coordinator launched after the stop's fence is never deployed, is waited for until it is seen to exit, and the stop then drains", async (t) => {
  const box = sandbox(t)
  const { serve, launch, made } = inertServe()
  box.cleanup(() => made.forEach((child) => child.kill()))
  let start!: Starter
  const c = await openConsole(t, box, { settleMs: 300, stepMs: 5000, serve, serveStarter: (s) => (start = s) })
  const startup = start() // the launch is in progress and held
  await sleep(100)
  const first = await c.stop({}, "late-1")
  assert.equal(first.status, 409, JSON.stringify(first.body))
  assert.equal(first.body.data.outcome, "unsettled")
  assert.equal(
    first.body.data.pending.serve_startup,
    true,
    "the startup in progress is part of what the stop waits for",
  )
  launch() // the launch completes after the fence
  const late = await startup
  assert.equal(late.ok, false, "a launch that finished after the fence is refused")
  assert.equal(made.length, 1)
  assert.equal(
    exitedChild(made[0]!),
    true,
    "its child was told to end and was SEEN to exit before the startup returned",
  )
  const after = new OrchestratorStore(box.first, new StateStore(box.first)).load()
  assert.equal(after.serve?.port ?? null, null, "nothing was deployed from it")
  const drained = await c.stop({}, "late-2")
  assert.equal(drained.status, 200, JSON.stringify(drained.body))
  await until(() => c.stopped.length === 1, "close")
  assert.equal(c.stopped[0]!.clean, true)
})

test("the owner's signal during a coordinator launch waits for the child's exit, deploys nothing, and is clean only with that evidence", async (t) => {
  const box = sandbox(t)
  const { serve, launch, made } = inertServe()
  box.cleanup(() => made.forEach((child) => child.kill()))
  let start!: Starter
  const c = await openConsole(t, box, { stepMs: 5000, serve, serveStarter: (s) => (start = s) })
  const startup = start()
  await sleep(100)
  const closing = c.handle.shutdown()
  await sleep(100)
  launch()
  const [late, result] = await Promise.all([startup, closing])
  assert.equal(late.ok, false)
  assert.equal(exitedChild(made[0]!), true)
  assert.equal(new OrchestratorStore(box.first, new StateStore(box.first)).load().serve?.port ?? null, null)
  assert.equal(result.clean, true, "clean because the late child was seen to exit")
})

test("a late child that is never seen to exit keeps the shutdown from being clean, within its bound", async (t) => {
  const box = sandbox(t)
  // A controlled stand-in that accepts the signal but never reports an exit (a real process cannot be made to ignore it on every OS).
  const stuck = Object.assign(new EventEmitter(), {
    exitCode: null,
    signalCode: null,
    kill: () => true,
  }) as unknown as ChildProcess
  let start!: Starter
  const c = await openConsole(t, box, {
    stepMs: 400,
    serve: async () => ({ ok: true, port: 4999, detail: "stuck", child: stuck, authHeader: null }),
    serveStarter: (s) => (start = s),
  })
  const started = Date.now()
  assert.equal((await start()).ok, true, "before any fence the launch is used as usual")
  const result = await c.handle.shutdown() // the child it owns now cannot be shown to exit
  assert.ok(Date.now() - started < 6000)
  assert.equal(result.clean, false, "an owned child that is not seen to exit is never a clean shutdown")
})

test("a late child that cannot be shown to exit stays on the books: the shutdown is bounded and not clean", async (t) => {
  const box = sandbox(t)
  const stuck = Object.assign(new EventEmitter(), {
    exitCode: null,
    signalCode: null,
    kill: () => true,
  }) as unknown as ChildProcess
  let launch!: () => void
  const gate = new Promise<void>((resolve) => (launch = resolve))
  let start!: Starter
  const c = await openConsole(t, box, {
    stepMs: 400,
    serve: async () => {
      await gate
      return { ok: true, port: 4999, detail: "stuck", child: stuck, authHeader: null }
    },
    serveStarter: (s) => (start = s),
  })
  const startup = start()
  await sleep(100)
  const closing = c.handle.shutdown()
  await sleep(100)
  launch() // finishes after the fence: it is told to end, and cannot be shown to have exited
  const [late, result] = await Promise.all([startup, closing])
  assert.equal(late.ok, false)
  assert.equal(result.clean, false, "an owned child without exit evidence is never a clean drain")
})

test("a late child that exits after its bound but before the next stop is counted as exited, and that stop is clean; one that never exits is not", async (t) => {
  const box = sandbox(t)
  const stuck = Object.assign(new EventEmitter(), {
    exitCode: null,
    signalCode: null,
    kill: () => true,
  }) as unknown as ChildProcess & {
    exitCode: number | null
  }
  let launch!: () => void
  const gate = new Promise<void>((resolve) => (launch = resolve))
  let start!: Starter
  const c = await openConsole(t, box, {
    settleMs: 300,
    stepMs: 400,
    serve: async () => {
      await gate
      return { ok: true, port: 4999, detail: "stuck", child: stuck, authHeader: null }
    },
    serveStarter: (s) => (start = s),
  })
  const startup = start()
  await sleep(100)
  assert.equal((await c.stop({}, "edge-1")).body.data.outcome, "unsettled", "fenced while the launch is held")
  launch()
  assert.equal(
    (await startup).ok,
    false,
    "the late launch is refused; its child cannot be shown to exit within the bound",
  )
  const waiting = await c.stop({}, "edge-2")
  assert.equal(waiting.status, 409, "with no exit evidence the stop does not drain")
  assert.equal(waiting.body.data.steps.find((s: { name: string }) => s.name === "serve_child").state, "timeout")
  stuck.exitCode = 0 // the child really exits, after the bound and before the next deliberate stop
  stuck.emit("exit", 0, null)
  const drained = await c.stop({}, "edge-3")
  assert.equal(drained.status, 200, JSON.stringify(drained.body))
  await until(() => c.stopped.length === 1, "close")
  assert.equal(c.stopped[0]!.clean, true, "the genuine exit evidence is honoured")
})

test("a late child that exits after the startup bound and BEFORE any later stop is issued: one deliberate stop is clean", async (t) => {
  const box = sandbox(t)
  const stuck = Object.assign(new EventEmitter(), {
    exitCode: null,
    signalCode: null,
    kill: () => true,
  }) as unknown as ChildProcess & {
    exitCode: number | null
  }
  let launch!: () => void
  const gate = new Promise<void>((resolve) => (launch = resolve))
  let start!: Starter
  const c = await openConsole(t, box, {
    settleMs: 300,
    stepMs: 400,
    serve: async () => {
      await gate
      return { ok: true, port: 4999, detail: "stuck", child: stuck, authHeader: null }
    },
    serveStarter: (s) => (start = s),
  })
  const startup = start()
  await sleep(100)
  assert.equal((await c.stop({}, "gap-1")).body.data.outcome, "unsettled", "fenced while the launch is held")
  launch()
  assert.equal((await startup).ok, false, "the late launch is refused and its child is still unconfirmed at the bound")
  // No stop has looked at this child since: its exit now happens in the gap before any drain step has watched it.
  stuck.exitCode = 0
  stuck.emit("exit", 0, null)
  const only = await c.stop({}, "gap-2")
  assert.equal(only.status, 200, JSON.stringify(only.body))
  await until(() => c.stopped.length === 1, "close")
  assert.equal(c.stopped[0]!.clean, true, "the exit that happened in the gap is the evidence, and it counts")
})
