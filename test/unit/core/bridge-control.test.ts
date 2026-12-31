/**
 * OC21-A10 (R08 transport, X04, S1 under G09): operator controls must not queue behind a runtime_events wait on the
 * serialized native bridge, while HTTP keeps its real long poll.
 *
 * Everything runs against a disposable project and config folder with a scripted local provider. The serial
 * harness is the real runBridge loop: handshake, bounded JSON frames, one request answered at a time.
 */
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { test, type TestContext } from "node:test"
import { createContext, runInContext } from "node:vm"
import { startGuiServer, type GuiServerHandle } from "../../../src/gui/server.js"
import {
  dispatchBridgeCommand,
  immediateSerialEvents,
  runBridge,
  type BridgeCoreDeps,
} from "../../../src/orchestrator/bridge.js"
import { RUNTIME } from "../../../src/gui/client/runtime.js"
import type { RuntimeHost } from "../../../src/runtime/host.js"
import { defaultSettings, saveSettings, validSettings } from "../../../src/runtime/settings.js"
import { FakeProvider, finishChunk, sse, textChunk } from "../runtime/fake-provider.js"

const MARKER = "A10-SAMPLE-TEXT"
const WORKER_PHRASE = "Report with report_task"
const isWorkerBody = (body: unknown) => JSON.stringify(body).includes(WORKER_PHRASE)
const workerRequests = (provider: FakeProvider) => provider.requests.filter((r) => isWorkerBody(r.body)).length
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(check: () => boolean | Promise<boolean>, what: string, ms = 8000) {
  const until = Date.now() + ms
  while (!(await check())) {
    if (Date.now() > until) throw new Error(`Timed out waiting for ${what}`)
    await pause(10)
  }
}

/** The worker reads sample.txt on its first call (a supervised read asks for approval), then finishes. */
function scriptProvider(provider: FakeProvider) {
  const readCall = sse([
    {
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id: "call_1",
                type: "function",
                function: { name: "read_file", arguments: JSON.stringify({ path: "sample.txt" }) },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    },
    finishChunk("tool_calls"),
  ])
  const text = (content: string) => sse([textChunk(content), finishChunk("stop")])
  const dynamic: Parameters<FakeProvider["queue"]>[0] = (req, res) => {
    if (!isWorkerBody(req.body)) return text("Noted.")(req, res)
    return workerRequests(provider) === 1 ? readCall(req, res) : text("Finished.")(req, res)
  }
  provider.queue(...Array.from({ length: 80 }, () => dynamic))
}

interface Reply {
  id?: string | null
  request_id?: string
  ok: boolean
  code?: string
  data?: Record<string, unknown> & { events?: Array<{ seq: number }>; seq?: number }
  message?: string
}

/** The real serialized loop over in-memory pipes. Replies are timestamped as they are written. */
class Serial {
  readonly input = new PassThrough()
  readonly replies: Array<{ reply: Reply; at: number }> = []
  private waiters: Array<() => void> = []
  private readonly done: Promise<void>

  constructor(core: BridgeCoreDeps) {
    let greeted: () => void = () => undefined
    this.greeting = new Promise<void>((resolve) => (greeted = resolve))
    let first = true
    this.done = runBridge(
      {
        ...core,
        handshakeTimeoutMs: 60_000,
        error: () => undefined,
        write: async (line: string) => {
          if (first) {
            first = false
            greeted()
            return
          }
          this.replies.push({ reply: JSON.parse(line) as Reply, at: performance.now() })
          for (const wake of this.waiters.splice(0)) wake()
        },
      },
      this.input,
    )
  }
  private readonly greeting: Promise<void>

  async open() {
    await this.greeting
    this.input.write(JSON.stringify({ hello_ok: true }) + "\n")
    await pause(5)
  }

  /** Send a request and return when ITS reply arrives, with the time it took. */
  send(cmd: string, args: Record<string, unknown> = {}, id = randomUUID()) {
    const started = performance.now()
    this.input.write(JSON.stringify({ id, cmd, args }) + "\n")
    return { id, started, reply: this.wait(id).then((found) => ({ ...found, ms: found.at - started })) }
  }

  raw(text: string) {
    this.input.write(text)
  }

  private async wait(id: string) {
    for (;;) {
      const found = this.replies.find(({ reply }) => reply.id === id)
      if (found) return found
      await new Promise<void>((resolve) => this.waiters.push(resolve))
    }
  }

  async waitForCount(count: number) {
    while (this.replies.length < count) await new Promise<void>((resolve) => this.waiters.push(resolve))
  }

  async close() {
    this.input.end()
    await this.done
  }
}

function settings(base: string) {
  const s = defaultSettings()
  s.providers = [
    {
      id: "fake",
      kind: "openai-compatible",
      base_url: base,
      credential: { source: "none" },
      default_model: "scripted-model",
    },
  ]
  s.master.provider = "fake"
  s.master.model = "scripted-model"
  return validSettings(s)
}

async function fixture(t: TestContext, first?: Parameters<FakeProvider["queue"]>[0], active = true) {
  const root = mkdtempSync(join(tmpdir(), "oc-a10-"))
  const dir = join(root, "project")
  mkdirSync(dir)
  writeFileSync(join(dir, "sample.txt"), MARKER)
  const previous = process.env["OPENCOMMS_CONFIG_DIR"]
  process.env["OPENCOMMS_CONFIG_DIR"] = join(root, "config")
  const provider = await new FakeProvider().start()
  saveSettings(settings(provider.base))
  if (first) provider.queue(first)
  scriptProvider(provider)
  let host!: RuntimeHost
  const handle: GuiServerHandle = await startGuiServer({
    projectDir: dir,
    port: 0,
    hostname: "127.0.0.1",
    lifecycle: {
      onStopped() {},
      runtimeHost(selected) {
        host = selected
      },
    },
  })
  const serials: Serial[] = []
  // Reading no longer opens the runtime, so the project's runtime is activated explicitly before it is exercised.
  if (active) {
    const activated = await dispatchBridgeCommand(handle.bridgeDeps()!, {
      id: randomUUID(),
      cmd: "runtime_control",
      args: { action: "activate" },
    })
    assert.equal(activated.ok, true, activated.message)
  }
  t.after(async () => {
    // Every step runs; a failure in any of them is reported once all of them have been tried.
    const failures: unknown[] = []
    const attempt = async (step: () => unknown) => {
      try {
        await step()
      } catch (error) {
        failures.push(error)
      }
    }
    for (const serial of serials) await attempt(() => serial.close())
    await attempt(() => handle.close())
    await attempt(() => provider.stop())
    if (previous === undefined) delete process.env["OPENCOMMS_CONFIG_DIR"]
    else process.env["OPENCOMMS_CONFIG_DIR"] = previous
    await attempt(() => rmSync(root, { recursive: true, force: true }))
    if (failures.length) throw new AggregateError(failures, "The fixture did not shut down cleanly.")
  })
  const core = () => {
    const deps = handle.bridgeDeps()
    assert.ok(deps)
    return deps
  }
  const serial = async () => {
    const opened = new Serial(core())
    serials.push(opened)
    await opened.open()
    return opened
  }
  /** The ordinary in-process dispatch, which HTTP and the TUI use: full waits. */
  const direct = (cmd: string, args: Record<string, unknown> = {}) =>
    dispatchBridgeCommand(core(), { id: randomUUID(), cmd, args })
  const deployWorker = async () => {
    const deployed = await direct("runtime_agent", {
      action: "deploy",
      name: "W",
      template: "general",
      execution_mode: "supervised",
    })
    assert.equal(deployed.ok, true, deployed.message)
    return (deployed.data as { agent: { id: string } }).agent.id
  }
  return { handle, provider, dir, serial, direct, deployWorker, host }
}

const stats = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b)
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)]!
  return { n: sorted.length, p50: at(0.5), p95: at(0.95), max: sorted.at(-1)! }
}

test("the serial read is immediate for runtime_events and changes nothing else", () => {
  const poll = { id: "a", cmd: "runtime_events", args: { since: 4, wait_ms: 20000, limit: 50 } }
  assert.deepEqual(immediateSerialEvents(poll), { ...poll, args: { since: 4, wait_ms: 0, limit: 50 } })
  assert.equal(poll.args.wait_ms, 20000, "the caller's request is not mutated")
  const without = { id: "b", cmd: "runtime_events", args: { since: 4 } }
  assert.equal(immediateSerialEvents(without), without)
  for (const valid of [0, 250, 30000, "5000", 1.5]) {
    const req = { id: "v", cmd: "runtime_events", args: { wait_ms: valid } }
    assert.equal(immediateSerialEvents(req).args["wait_ms"], 0, `${JSON.stringify(valid)} is a valid wait`)
  }
  for (const bad of ["soon", {}, "NaN", Number.NaN, Number.POSITIVE_INFINITY]) {
    const req = { id: "m", cmd: "runtime_events", args: { wait_ms: bad } }
    assert.equal(immediateSerialEvents(req), req, `${String(bad)} is left for the runtime to refuse`)
  }
  const other = { id: "c", cmd: "runtime_state", args: { wait_ms: 20000 } }
  assert.equal(immediateSerialEvents(other), other, "no other command is touched")
})

test("idle: a 20 second wait asked of the serial bridge comes straight back with the ordinary shape", async (t) => {
  const { serial, direct } = await fixture(t)
  const bridge = await serial()
  const sent = bridge.send("runtime_events", { since: 0, wait_ms: 20_000, limit: 200 })
  const { reply, ms } = await sent.reply
  assert.equal(reply.ok, true, reply.message)
  assert.ok(ms < 500, `answered in ${ms.toFixed(0)} ms`)
  const reference = await direct("runtime_events", { since: 0, wait_ms: 0, limit: 200 })
  assert.deepEqual(Object.keys(reply.data ?? {}).sort(), Object.keys(reference.data as object).sort(), "no new fields")
  assert.equal(reply.request_id, sent.id)
})

test("a malformed wait is still refused with its diagnostic, a zero wait is accepted, on the serial bridge", async (t) => {
  const { serial } = await fixture(t)
  const bridge = await serial()
  for (const bad of ["soon", {}, "NaN"]) {
    const { reply } = await bridge.send("runtime_events", { since: 0, limit: 200, wait_ms: bad }).reply
    assert.equal(reply.ok, false, `${JSON.stringify(bad)} must be refused`)
    assert.match(String(reply.message), /wait_ms/)
  }
  const zero = await bridge.send("runtime_events", { since: 0, limit: 200, wait_ms: 0 }).reply
  assert.equal(zero.reply.ok, true, zero.reply.message)
  const text = await bridge.send("runtime_events", { since: 0, limit: 200, wait_ms: "20000" }).reply
  assert.equal(text.reply.ok, true, "a numeric string is valid, as before")
  assert.ok(text.ms < 500)
})

for (const action of ["test", "models"]) {
  test("a held provider " + action + " leaves the serial bridge available for emergency stop", async (t) => {
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const { serial, direct, provider } = await fixture(t, async (_request, response) => {
      await held
      response.writeHead(200, { "content-type": "application/json" })
      response.end(JSON.stringify({ data: [{ id: "scripted-model" }] }))
    })
    const bridge = await serial()
    const request = bridge.send("runtime_provider", { action, provider_id: "fake", refresh: true })
    let check: unknown
    try {
      await waitFor(() => provider.requests.length === 1, "the provider request")
      const stop = bridge.send(
        action === "test" ? "runtime_control" : "emergency_stop",
        action === "test" ? { action: "emergency_stop" } : {},
      )
      await waitFor(() => bridge.replies.length === 2, "the stop before the provider answers", 1500)
      const first = await request.reply
      const second = await stop.reply
      assert.equal(first.reply.request_id, request.id)
      assert.equal(second.reply.request_id, stop.id)
      assert.equal(second.reply.ok, true, second.reply.message)
      assert.ok(first.at <= second.at)
      assert.equal(((await direct("runtime_state")).data as { emergency_stopped: boolean }).emergency_stopped, true)
      check = first.reply.data?.provider_check_pending
      assert.equal(typeof check, "string")
      const poll = { action: "check_result", check_id: check }
      assert.equal((await bridge.send("runtime_provider", poll).reply).reply.data?.provider_check_pending, check)
      assert.equal((await (await serial()).send("runtime_provider", poll).reply).reply.ok, false)
      assert.equal((await direct("runtime_provider", poll)).ok, false)
    } finally {
      release()
    }
    const poll = { action: "check_result", check_id: check }
    let result!: Reply
    await waitFor(async () => {
      result = (await bridge.send("runtime_provider", poll).reply).reply
      return !result.data?.provider_check_pending
    }, "the original provider check result")
    assert.equal(result.ok, true, result.message)
    assert.match(JSON.stringify(result.data), /scripted-model/)
    assert.equal((await bridge.send("runtime_provider", poll).reply).reply.ok, false)
    assert.equal(provider.requests.length, 1)
    assert.equal(bridge.replies.length, new Set(bridge.replies.map((r) => r.reply.id)).size)
  })
}

for (const active of [false, true]) {
  test("closing the serial bridge cancels its held provider request with active=" + active, async (t) => {
    let closed = false
    const { serial, host, provider } = await fixture(
      t,
      (_request, response) => {
        response.once("close", () => {
          closed = true
        })
      },
      active,
    )
    const bridge = await serial()
    const first = bridge.send("runtime_provider", { action: "test", provider_id: "fake" })
    await waitFor(() => provider.requests.length === 1, "the held request")
    assert.equal(typeof (await first.reply).reply.data?.provider_check_pending, "string")
    assert.equal(!!host.open, active)
    assert.equal(closed, false)
    await bridge.close()
    await waitFor(() => closed, "provider cancellation at bridge close", 1500)
    assert.equal(!!host.open, active)
  })
}

test("operator stop queued behind a 20 second poll is answered at once, in order, and takes effect", async (t) => {
  const { serial, direct } = await fixture(t)
  const bridge = await serial()
  const poll = bridge.send("runtime_events", { since: 0, wait_ms: 20_000 })
  const stop = bridge.send("runtime_control", { action: "emergency_stop" })
  const [first, second] = await Promise.all([poll.reply, stop.reply])
  assert.equal(second.reply.ok, true, second.reply.message)
  assert.ok(second.ms < 500, `the stop was answered in ${second.ms.toFixed(0)} ms`)
  assert.ok(first.at <= second.at, "replies keep request order and ids are never mixed")
  assert.equal(first.reply.request_id, poll.id)
  assert.equal(second.reply.request_id, stop.id)
  const state = (await direct("runtime_state")).data as { emergency_stopped: boolean }
  assert.equal(state.emergency_stopped, true)
})

for (const action of ["stop", "restart"] as const) {
  test(`serial ${action} reports pending and lets an emergency stop through before the worker settles`, async (t) => {
    const { serial, direct, deployWorker, host } = await fixture(t)
    const id = await deployWorker()
    const runtime = host.open!
    const runner = runtime.runner(id)!
    const stop = runner.stop.bind(runner)
    let release!: () => void
    const waiting = new Promise<void>((resolve) => {
      release = resolve
    })
    runner.stop = async () => {
      await stop()
      await waiting
    }
    const bridge = await serial()
    const worker = bridge.send("runtime_agent", { action, agent_id: id })
    const emergency = bridge.send("runtime_control", { action: "emergency_stop" })
    const status = async () => {
      const state = (await direct("runtime_state")).data as {
        emergency_stopped: boolean
        agents: Array<{ id: string; control_pending?: string; status: string }>
      }
      return { stopped: state.emergency_stopped, agent: state.agents.find((a) => a.id === id) }
    }
    try {
      await waitFor(() => bridge.replies.length === 2, "emergency acknowledgement while the worker is held", 1500)
      const [first, second] = await Promise.all([worker.reply, emergency.reply])
      assert.equal(first.reply.request_id, worker.id)
      assert.equal(first.reply.ok, true, first.reply.message)
      assert.deepEqual(first.reply.data, { agent_id: id, control_pending: action })
      assert.match(first.reply.message!, /still|pending/i)
      assert.equal(second.reply.request_id, emergency.id)
      assert.equal(second.reply.ok, true, second.reply.message)
      const seen = await status()
      assert.equal(seen.stopped, true)
      assert.equal(seen.agent?.control_pending, action)
    } finally {
      release()
    }
    await waitFor(async () => !(await status()).agent?.control_pending, "worker settlement")
    if (action === "stop") assert.equal(runtime.runner(id), undefined)
    else assert.equal((await status()).agent?.status, "paused")
    assert.equal(bridge.replies.length, 2)
  })
}

async function pendingWorkerStop(t: TestContext) {
  const f = await fixture(t)
  const id = await f.deployWorker()
  const runtime = f.host.open!
  const runner = runtime.runner(id)!
  const stop = runner.stop.bind(runner)
  let release!: () => void
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  runner.stop = async () => {
    runner.stop = stop
    await stop()
    await held
  }
  const bridge = await f.serial()
  const request = () => bridge.send("runtime_agent", { action: "stop", agent_id: id }).reply
  return { ...f, runtime, id, request, bridge, release }
}

for (const ending of ["close", "no final save", "switch"] as const)
  test("a pending serial Stop survives " + ending + " without waking the worker", async (t) => {
    const { host, dir, runtime, request, bridge, release, id, provider, deployWorker, direct } =
      await pendingWorkerStop(t)
    const other = await deployWorker()
    runtime.setPaused("user", other, true)
    if (ending === "no final save") {
      runtime.setPaused("user", id, true)
      const assigned = await direct("runtime_task", { action: "create", title: "Held work", assign_to: id })
      assert.ok(assigned.ok, assigned.message)
      const before = runtime.snapshot() as { messages: Array<{ to: string; status: string }> }
      assert.ok(before.messages.some((m) => m.to === id && m.status === "queued"))
    }
    runtime.flush()
    try {
      const { reply } = await request()
      assert.equal(reply.ok, true, reply.message)
      assert.equal(reply.data?.control_pending, "stop")
      assert.equal(bridge.replies.length, 1)
      if (ending === "switch") {
        const next = join(dir, "..", "next")
        mkdirSync(next)
        await host.select(next)
        assert.equal(host.open, null)
        await host.select(dir)
      } else {
        await bridge.close()
        // Model losing the coordinator immediately after the pending receipt.
        if (ending === "no final save") runtime.discard()
        await host.close()
      }
    } finally {
      release()
    }
    if (ending === "no final save") {
      const stored = (await direct("runtime_state")).data as { agents: Array<{ id: string; control_pending?: string }> }
      assert.equal(stored.agents.find((a) => a.id === id)?.control_pending, "stop")
      assert.equal(host.open, null, "reading a pending receipt never activates the project")
    }
    const reopened = host.get()
    assert.ok(!reopened.runner(id), "the requested worker is gone")
    assert.equal(reopened.runner(other)?.agent.status, "paused", "the other worker keeps its pause")
    const view = reopened.snapshot() as {
      terminated: Array<{ id: string }>
      messages: Array<{ to: string; status: string }>
    }
    assert.equal(view.terminated.filter((a) => a.id === id).length, 1)
    if (ending === "no final save") {
      assert.ok(view.messages.some((m) => m.to === id && m.status === "dropped"))
      assert.ok(!view.messages.some((m) => m.to === id && m.status === "queued"))
    }
    await host.close()
    assert.equal(host.get().runner(id), undefined, "recovery is stable on the next open")
    assert.equal(workerRequests(provider), 0)
    assert.equal(bridge.replies.length, 1)
  })

test("a pending serial Stop reports an unsaved request and still stops the worker in memory", async (t) => {
  const { id, dir, runtime, request, bridge, release } = await pendingWorkerStop(t)
  const lock = join(dir, ".opencomms", "runtime", ".state.lock")
  runtime.flush()
  writeFileSync(lock, String(process.pid) + "@" + Date.now() + "@" + "a".repeat(32), { flag: "wx" })
  try {
    const { reply } = await request()
    assert.equal(reply.ok, false)
    assert.equal(reply.data?.control, "stop")
    assert.equal(reply.data?.durable, false)
    assert.equal(reply.data?.active_only, true)
    assert.equal(runtime.runner(id)?.agent.status, "paused")
  } finally {
    rmSync(lock)
    release()
  }
  await waitFor(() => !runtime.runner(id), "worker after the deferred stop")
  assert.equal(bridge.replies.length, 1)
})

test("serial worker controls that settle immediately keep their final receipts and refusals", async (t) => {
  const { serial, deployWorker } = await fixture(t)
  const bridge = await serial()
  const id = await deployWorker()
  const send = async (action: string) => (await bridge.send("runtime_agent", { action, agent_id: id }).reply).reply
  assert.equal((await send("restart")).message, "Restarted.")
  assert.equal((await send("stop")).message, "Stopped.")
  assert.equal((await send("stop")).ok, false)
})

test("approval queued behind a 20 second poll is decided at once and the read happens", async (t) => {
  const { serial, direct, deployWorker, provider } = await fixture(t)
  const worker = await deployWorker()
  await direct("runtime_task", { action: "create", title: "read it", description: "Read", assign_to: worker })
  const bridge = await serial()
  let pending = ""
  await waitFor(async () => {
    const view = (await direct("runtime_state")).data as { permissions: { pending: Array<{ id: string }> } }
    pending = view.permissions.pending[0]?.id ?? ""
    return pending !== ""
  }, "the permission request")
  const poll = bridge.send("runtime_events", { since: 0, wait_ms: 20_000 })
  const decision = bridge.send("runtime_permission", { action: "decide", request_id: pending, decision: "once" })
  const { reply, ms } = await decision.reply
  await poll.reply
  assert.equal(reply.ok, true, reply.message)
  assert.ok(ms < 500, `the approval was answered in ${ms.toFixed(0)} ms`)
  await waitFor(() => workerRequests(provider) === 2, "the follow-up call")
  assert.ok(JSON.stringify((await direct("runtime_transcript", { agent_id: worker })).data).includes(MARKER))
})

test("busy: events come back in order from the cursor and page through without gaps or repeats", async (t) => {
  const { serial, direct, deployWorker } = await fixture(t)
  const worker = await deployWorker()
  await direct("runtime_task", { action: "create", title: "t", description: "Read", assign_to: worker })
  const bridge = await serial()
  await waitFor(async () => {
    const head = (await direct("runtime_events", { since: 0, wait_ms: 0, limit: 2000 })).data as { events: unknown[] }
    return head.events.length >= 4
  }, "some events")
  const all = (
    (await direct("runtime_events", { since: 0, wait_ms: 0, limit: 2000 })).data as {
      events: Array<{ seq: number }>
    }
  ).events.map((e) => e.seq)
  assert.ok(all.length >= 4)

  // Page through the serial bridge two at a time, each request still carrying the 20 s wait.
  const seen: number[] = []
  let since = 0
  for (let page = 0; page < 200; page++) {
    const { reply, ms } = await bridge.send("runtime_events", { since, wait_ms: 20_000, limit: 2 }).reply
    assert.equal(reply.ok, true)
    assert.ok(ms < 500, `page ${page} took ${ms.toFixed(0)} ms`)
    const events = reply.data?.events ?? []
    assert.ok(events.length <= 2, "the limit holds")
    if (!events.length) break
    for (const event of events) seen.push(event.seq)
    // The cursor is the last event delivered. The reply's own `seq` is the head, which is further on when a page
    // was cut short by the limit; resuming from it would skip events (last-delivered versus head is A17's S2/S3).
    since = events.at(-1)!.seq
    assert.ok((reply.data?.seq ?? 0) >= since)
    if (seen.length >= all.length) break
  }
  assert.deepEqual(seen.slice(0, all.length), all, "same events, same order, no gap, no repeat")
})

test("malformed input between a poll and a stop does not hold up or mix the replies", async (t) => {
  const { serial } = await fixture(t)
  const bridge = await serial()
  const poll = bridge.send("runtime_events", { since: 0, wait_ms: 20_000 })
  bridge.raw("{ this is not json\n")
  bridge.raw(JSON.stringify({ id: "x", cmd: "runtime_events", args: [] }) + "\n")
  const stop = bridge.send("runtime_control", { action: "emergency_stop" })
  const done = await stop.reply
  await poll.reply
  assert.ok(done.ms < 500, `the stop was answered in ${done.ms.toFixed(0)} ms`)
  assert.equal(done.reply.ok, true)
  const invalid = bridge.replies.filter(({ reply }) => reply.code === "invalid_request")
  assert.equal(invalid.length, 2, "each malformed line got its own refusal")
  assert.deepEqual(
    bridge.replies.map(({ reply }) => reply.request_id ?? null).filter((id) => id !== null),
    [poll.id, stop.id],
    "valid replies keep their ids and order",
  )
})

/** An accepted control with a real effect: the project stop, then the authorized resume. */
async function stopAndResume(
  bridge: Serial,
  direct: (cmd: string, args?: Record<string, unknown>) => Promise<{ ok: boolean; message: string; data?: unknown }>,
  polls: number,
) {
  const head = ((await direct("runtime_events", { since: 0, wait_ms: 0, limit: 1 })).data as { seq: number }).seq
  const waiting = Array.from({ length: polls }, () => bridge.send("runtime_events", { since: head, wait_ms: 20_000 }))
  const stop = bridge.send("emergency_stop", {})
  const [{ reply, ms, at }, ...answered] = await Promise.all([stop.reply, ...waiting.map((w) => w.reply)])
  assert.equal(reply.ok, true, reply.message)
  const state = (await direct("runtime_state")).data as { emergency_stopped: boolean; project_stop: boolean }
  assert.equal(state.emergency_stopped, true, "the stop took effect")
  assert.equal(state.project_stop, true)
  for (const poll of answered) {
    assert.equal(poll.reply.ok, true)
    assert.deepEqual(poll.reply.data?.events, [], "each wait was idle: nothing was missed or invented")
    assert.ok(poll.at <= at, "the waits were answered before the control, in request order")
  }
  const resumed = await bridge.send("emergency_stop", { resume: true }).reply
  assert.equal(resumed.reply.ok, true, resumed.reply.message)
  assert.equal(((await direct("runtime_state")).data as { emergency_stopped: boolean }).emergency_stopped, false)
  return ms
}

test("a burst of consecutive idle polls does not hold a successful stop", async (t) => {
  const { serial, direct } = await fixture(t)
  const bridge = await serial()
  const samples: number[] = []
  for (let round = 0; round < 20; round++) samples.push(await stopAndResume(bridge, direct, 5))
  const s = stats(samples)
  console.log(
    `# burst of 5 idle polls then an accepted stop, ${s.n} rounds: p50 ${s.p50.toFixed(1)} ms, p95 ${s.p95.toFixed(1)} ms, max ${s.max.toFixed(1)} ms`,
  )
  assert.ok(s.p95 <= 500, `p95 ${s.p95}`)
  assert.ok(s.max <= 2000, `max ${s.max}`)
})

for (const saved of [false, true])
  test("HTTP and serial whitespace-only chat leave the idle runtime untouched with saved=" + saved, async (t) => {
    const { handle, host, dir, serial, provider } = await fixture(t, undefined, saved)
    if (saved) await host.close()
    const root = join(dir, ".opencomms", "runtime")
    const state = join(root, "state.json")
    const before = existsSync(state) ? readFileSync(state) : null
    assert.equal(!!before, saved)
    const bridge = await serial()
    const args = { content: "  \t\n\u00a0" }
    const response = await fetch("http://127.0.0.1:" + handle.port + "/api/runtime/chat", {
      method: "POST",
      headers: { Authorization: "Bearer " + handle.token, "Content-Type": "application/json" },
      body: JSON.stringify(args),
      signal: AbortSignal.timeout(5000),
    })
    const http = (await response.json()) as Reply
    const pipe = (await bridge.send("runtime_chat", args).reply).reply
    for (const result of [http, pipe]) {
      assert.equal(result.ok, false)
      assert.equal(result.message, "The message is empty.")
      assert.equal(result.code, "execution_failed")
    }
    assert.ok(!host.open)
    assert.equal(existsSync(join(root, "runtime.lock")), false)
    assert.deepEqual(existsSync(state) ? readFileSync(state) : null, before)
    assert.equal(provider.requests.length, 0)
  })

test("HTTP still long polls for real: it holds for its wait, and an event releases it at once", async (t) => {
  const { handle, serial, direct } = await fixture(t)
  const call = (path: string) =>
    fetch("http://127.0.0.1:" + handle.port + path, {
      headers: { Authorization: "Bearer " + handle.token },
      signal: AbortSignal.timeout(15_000),
    })
  const head = ((await direct("runtime_events", { since: 0, wait_ms: 0 })).data as { seq: number }).seq

  // Idle: held for the requested wait.
  const began = performance.now()
  const idle = await call(`/api/runtime/events?since=${head}&wait_ms=1200&limit=100`)
  const held = performance.now() - began
  assert.equal(idle.status, 200)
  assert.ok(held >= 1000, `HTTP returned after ${held.toFixed(0)} ms, not the 1200 ms asked`)
  assert.ok(held < 3000)

  // The in-process dispatch HTTP and the TUI share also waits.
  const direct1 = performance.now()
  await direct("runtime_events", { since: head, wait_ms: 700 })
  assert.ok(performance.now() - direct1 >= 600, "the shared dispatch keeps its wait")

  // An event arriving mid-wait releases the poll promptly.
  const waiting = performance.now()
  const pending = call(`/api/runtime/events?since=${head}&wait_ms=15000&limit=100`)
  await pause(300)
  const bridge = await serial() // the serial path in the same process does not disturb the HTTP wait
  const deployed = await bridge.send("runtime_agent", { action: "deploy", name: "E", template: "general" }).reply
  assert.equal(deployed.reply.ok, true, deployed.reply.message)
  const response = await pending
  const released = performance.now() - waiting
  const body = (await response.json()) as { data?: { events?: unknown[] } }
  assert.ok((body.data?.events ?? []).length > 0, "the event was delivered")
  assert.ok(released < 3000, `released after ${released.toFixed(0)} ms, not the 15 s asked`)
})

test("G09: 100 paired samples of an accepted stop with a real effect, alone and behind a 20 second idle poll", async (t) => {
  const { serial, direct } = await fixture(t)
  const bridge = await serial()
  const alone: number[] = []
  const queued: number[] = []
  for (let i = 0; i < 100; i++) {
    alone.push(await stopAndResume(bridge, direct, 0))
    queued.push(await stopAndResume(bridge, direct, 1))
  }
  const a = stats(alone)
  const q = stats(queued)
  console.log(
    `# G09 accepted stop alone, ${a.n} samples: p50 ${a.p50.toFixed(1)} ms, p95 ${a.p95.toFixed(1)} ms, max ${a.max.toFixed(1)} ms`,
  )
  console.log(
    `# G09 accepted stop behind a 20 s idle poll, ${q.n} samples: p50 ${q.p50.toFixed(1)} ms, p95 ${q.p95.toFixed(1)} ms, max ${q.max.toFixed(1)} ms`,
  )
  assert.ok(q.p95 <= 500, `p95 ${q.p95}`)
  assert.ok(q.max <= 2000, `max ${q.max}`)
})

test("a refused control (an unknown permission request) behind a poll is also answered at once", async (t) => {
  const { serial } = await fixture(t)
  const bridge = await serial()
  const samples: number[] = []
  for (let i = 0; i < 100; i++) {
    bridge.send("runtime_events", { since: 0, wait_ms: 20_000 })
    const control = await bridge.send("runtime_permission", { action: "decide", request_id: "none", decision: "deny" })
      .reply
    assert.equal(control.reply.ok, false, "the unknown request is refused, not accepted")
    samples.push(control.ms)
  }
  const s = stats(samples)
  console.log(
    `# refusal control behind a poll, ${s.n} samples: p50 ${s.p50.toFixed(1)} ms, p95 ${s.p95.toFixed(1)} ms, max ${s.max.toFixed(1)} ms`,
  )
  assert.ok(s.p95 <= 500 && s.max <= 2000)
})

/** The shipped polling loop, run with a stub transport: only the loop and its pacing constants are taken from the client. */
function clientLoop(reply: (call: number) => Promise<{ ok: boolean; data?: unknown }>) {
  const start = RUNTIME.indexOf("// An empty reply faster than this")
  const end = RUNTIME.indexOf("// ---- chat view ----")
  assert.ok(start > 0 && end > start, "the loop and its pacing are found in the client source")
  const calls: Array<{ at: number; url: string }> = []
  const applied: unknown[] = []
  const context = createContext({
    runtimeLoop: 0,
    runtimeSeq: 0,
    viewToken: 1,
    projectEpoch: 1,
    app: { route: "chat" },
    rtSleep: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
    rtRefreshStream: async () => undefined,
    rtApplyEvents: (events: unknown[]) => applied.push(...events),
    api: async (url: string) => {
      calls.push({ at: performance.now(), url })
      return reply(calls.length)
    },
  })
  runInContext(RUNTIME.slice(start, end) + "\nstartRuntimeLoop(1, 1)", context)
  return {
    calls,
    applied,
    stop: () => {
      ;(context as { app: { route: string } }).app.route = "other"
    },
  }
}

test("client: an empty answer that comes straight back does not become a busy loop", async () => {
  const loop = clientLoop(async () => ({ ok: true, data: { events: [], seq: 5 } }))
  await pause(1100)
  loop.stop()
  assert.ok(loop.calls.length >= 3, `polled ${loop.calls.length} times`)
  assert.ok(loop.calls.length <= 7, `polled ${loop.calls.length} times in 1.1 s: that is a busy loop`)
  const gaps = loop.calls.slice(1).map((call, i) => call.at - loop.calls[i]!.at)
  assert.ok(Math.max(...gaps) < 500, "idle spacing stays under the 500 ms goal")
  assert.ok(
    loop.calls.every((call) => call.url.includes("wait_ms=20000")),
    "it still asks for the long poll",
  )
})

test("client: events are applied and the next poll follows at once; a held long poll is not slowed", async () => {
  const loop = clientLoop(async (call) => {
    if (call === 1) return { ok: true, data: { events: [{ seq: 1 }], seq: 1 } }
    if (call === 2) {
      await pause(1100) // a real long poll that held for its wait, then had nothing
      return { ok: true, data: { events: [], seq: 1 } }
    }
    return new Promise(() => undefined) // later polls stay pending
  })
  await pause(1500)
  loop.stop()
  assert.deepEqual(loop.applied, [{ seq: 1 }])
  assert.equal(loop.calls.length, 3)
  assert.ok(loop.calls[1]!.at - loop.calls[0]!.at < 100, "after events the next poll is immediate")
  assert.ok(loop.calls[2]!.at - loop.calls[1]!.at < 1400, "no extra pause after a held long poll")
  assert.ok(loop.calls[1]!.url.includes("since=1"), "the cursor advanced")
})
