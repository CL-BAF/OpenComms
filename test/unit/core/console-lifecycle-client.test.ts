/**
 * The stop command's client side (OC21-A22-S), against OWNED fake consoles on disposable loopback ports. A fake answers the real
 * challenge protocol with a real key record in a disposable configuration folder, then replies exactly as each case scripts it.
 * Every case that reaches the stop command asserts it was sent ONCE: no outcome is ever repeated or replayed by the client.
 */
import assert from "node:assert/strict"
import { existsSync, rmSync, writeFileSync } from "node:fs"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { stopConsole } from "../../../src/cli/console-client.js"
import { consoleProof, exposeConsoleKey, newConsoleKey } from "../../../src/gui/access.js"
import { sandbox } from "./console-lifecycle-fixture.js"

const STEPS = ["delivery", "managed_runtimes", "native_runtime", "serve_child"]
const LEAK = "REMOTE-SECRET-TEXT-" + "z".repeat(12)

interface Script {
  /** What the stop route does. Receives the parsed body and the request. */
  stop?: (body: any, req: IncomingMessage, res: ServerResponse) => void
  lifecycle?: boolean
  project?: string
  epoch?: string
  capsEpoch?: string
  instance?: string
  /** Keep answering after a good reply (the listener is not gone). */
  keepAnswering?: boolean
  /** Answer with another instance after the reply. */
  replaceInstance?: boolean
  /** Leave the discovery record in place after a good reply. */
  keepRecord?: boolean
  /** Write a different key into the record so the proof cannot match. */
  wrongRecord?: boolean
  bigCaps?: boolean
}

const goodReceipt = (
  op: string,
  instance: string,
  epoch: string,
  project: string,
  over: Record<string, unknown> = {},
) => ({
  outcome: "drained",
  pending: { mutations: 0, scheduling: false, delivery: false, serve_startup: false, polling: false, retirements: 0 },
  steps: STEPS.map((name) => ({ name, state: "ok" })),
  operation_id: op,
  instance_id: instance,
  project_epoch: epoch,
  project,
  retry: "not_needed",
  teardown: "after_reply",
  replayed: false,
  ...over,
})

async function fake(t: TestContext, box: ReturnType<typeof sandbox>, script: Script = {}) {
  const token = newConsoleKey()
  const state = { instance: script.instance ?? "instance-one", posts: 0, requests: 0 }
  const project = script.project ?? box.first
  const epoch = script.epoch ?? "epoch-one"
  const sockets = new Set<import("node:net").Socket>()
  const send = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { "Content-Type": "application/json", ...headers })
    res.end(typeof body === "string" ? body : JSON.stringify(body))
  }
  const server: Server = createServer((req, res) => {
    state.requests++
    if (req.method === "GET" && req.url === "/") {
      const challenge = String(req.headers["x-opencomms-challenge"] ?? "")
      res.writeHead(204, { "X-OpenComms-Proof": consoleProof(token, challenge) })
      res.end()
      return
    }
    if (req.headers.authorization !== "Bearer " + token) return send(res, 401, { ok: false })
    if (req.method === "GET" && req.url === "/api/workspace")
      return send(res, 200, { ok: true, data: { current_project: project, project_epoch: epoch } })
    if (req.method === "GET" && req.url === "/api/capabilities") {
      if (script.bigCaps) return send(res, 200, "x".repeat(300 * 1024))
      return send(res, 200, {
        ok: true,
        data: {
          instance_id: state.instance,
          project_epoch: script.capsEpoch ?? epoch,
          ...(script.lifecycle === false ? {} : { lifecycle: { stop: "supported", phase: "running" } }),
        },
      })
    }
    if (req.method === "POST" && req.url === "/api/console/stop") {
      state.posts++
      const chunks: Buffer[] = []
      req.on("data", (chunk: Buffer) => chunks.push(chunk))
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"))
        const respond =
          script.stop ??
          ((b, _req, r) =>
            send(
              r,
              200,
              {
                ok: true,
                request_id: b.operation_id,
                message: "ok",
                data: goodReceipt(b.operation_id, state.instance, epoch, project),
              },
              { "X-OpenComms-Request-Id": b.operation_id },
            ))
        respond(body, req, res)
        if (!script.keepAnswering && script.stop === undefined) {
          // The console really goes away after its reply: the listener closes and the record is retired.
          res.once("finish", () => {
            if (!script.keepRecord) rmSync(key.path, { force: true })
            server.close()
            for (const socket of sockets) socket.destroy()
          })
        }
        if (script.replaceInstance) res.once("finish", () => (state.instance = "a-different-instance"))
      })
      return
    }
    send(res, 404, { ok: false })
  })
  server.on("connection", (socket) => {
    sockets.add(socket)
    socket.on("close", () => sockets.delete(socket))
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const port = (server.address() as import("node:net").AddressInfo).port
  process.env.OPENCOMMS_ORCH_API_PORT = String(port)
  const key = exposeConsoleKey(port, script.wrongRecord ? newConsoleKey() : token)
  box.cleanup(async () => {
    key.close()
    for (const socket of sockets) socket.destroy()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  void t
  return { port, state, key, token, project, epoch, server }
}

const opts = { postMs: 800, absenceMs: 500 }

test("a complete matching receipt, an absent original listener and a retired record is a clean stop, sent exactly once", async (t) => {
  const box = sandbox(t)
  const c = await fake(t, box)
  const result = await stopConsole(box.first, opts)
  assert.equal(result.state, "stopped")
  assert.equal(result.ok, true)
  assert.equal(result.code, 0)
  assert.equal(result.listener, "gone")
  assert.equal(result.record, "retired")
  assert.equal(c.state.posts, 1)
  assert.ok(result.steps?.every((s) => s.state === "ok") && result.steps.length === 4)
  assert.doesNotMatch(result.message, /resume/i, "no promise that agents resume")
})

test("a stop whose record remains is not a clean success", async (t) => {
  const box = sandbox(t)
  const c = await fake(t, box, { keepRecord: true })
  const result = await stopConsole(box.first, opts)
  assert.equal(result.state, "stopped")
  assert.equal(result.record, "remains")
  assert.equal(result.ok, false)
  assert.equal(result.code, 1)
  assert.equal(existsSync(c.key.path), true, "the client never removes or edits a record itself")
})

test("a listener that keeps answering after the reply is not proven gone", async (t) => {
  const box = sandbox(t)
  const c = await fake(t, box, { keepAnswering: true })
  const result = await stopConsole(box.first, opts)
  assert.equal(result.state, "unknown")
  assert.equal(result.listener, "answering")
  assert.equal(result.code, 1)
  assert.equal(c.state.posts, 1)
})

test("a different console that answers afterwards is not accepted as the original being gone", async (t) => {
  const box = sandbox(t)
  const c = await fake(t, box, { keepAnswering: true, replaceInstance: true })
  const result = await stopConsole(box.first, opts)
  assert.equal(result.state, "unknown")
  assert.equal(result.listener, "replaced")
  assert.equal(result.ok, false)
  assert.equal(c.state.posts, 1)
})

const sendReply =
  (
    status: number,
    body: (op: string) => unknown,
    headers: (op: string) => Record<string, string> = (op) => ({ "X-OpenComms-Request-Id": op }),
  ) =>
  (b: any, _req: IncomingMessage, res: ServerResponse) => {
    const payload = body(b.operation_id)
    res.writeHead(status, { "Content-Type": "application/json", ...headers(b.operation_id) })
    res.end(typeof payload === "string" ? payload : JSON.stringify(payload))
  }
const envelope =
  (data: unknown, over: Record<string, unknown> = {}) =>
  (op: string) => ({
    ok: true,
    request_id: op,
    message: LEAK,
    data,
    ...over,
  })
const receiptFor = (over: Record<string, unknown> | ((r: any) => void)) => (op: string) => {
  const receipt: any = goodReceipt(op, "instance-one", "epoch-one", "")
  receipt.project = currentProject
  if (typeof over === "function") over(receipt)
  else Object.assign(receipt, over)
  return receipt
}
let currentProject = ""

test("anything but a fully valid, positively correlated reply is unknown, names the original operation, shows no remote text, and is never repeated", async (t) => {
  const box = sandbox(t)
  currentProject = box.first
  type Case =
    | [string, (op: string) => unknown, number]
    | [string, (op: string) => unknown, number, (op: string) => Record<string, string>]
  const cases: Case[] = []
  const ok = (name: string, mutate: Record<string, unknown> | ((r: any) => void)) =>
    cases.push([name, (op) => envelope(receiptFor(mutate)(op))(op), 200])
  ok("another instance", { instance_id: "someone-else" })
  ok("another operation", { operation_id: "someone-else" })
  ok("another generation", { project_epoch: "epoch-two" })
  ok("another project", { project: box.second })
  ok("an extra receipt field", { extra: 1 })
  ok("a missing receipt field", (r) => delete r.teardown)
  ok("a duplicated step", (r) => (r.steps[1] = { ...r.steps[0] }))
  ok("an unknown step", (r) => (r.steps[3] = { name: "launch_missiles", state: "ok" }))
  ok("only three steps", (r) => r.steps.pop())
  ok("a non-string step state", (r) => (r.steps[0].state = 7))
  ok("a step state that does not exist", (r) => (r.steps[0].state = "great"))
  ok("a step name that is not a string", (r) => (r.steps[0].name = { toString: 1 }))
  ok("a retry on a step that did not fail", (r) => (r.steps[0].retry = "possible"))
  ok(
    "a drained outcome with a failed step",
    (r) => (r.steps[2] = { name: "native_runtime", state: "failed", retry: "possible" }),
  )
  ok("a drained outcome with pending work", (r) => (r.pending.mutations = 1))
  ok("a drained outcome with a retry", { retry: "safe" })
  ok("a drained outcome that tears nothing down", { teardown: "none" })
  ok("a count that is a string", (r) => (r.pending.mutations = "0"))
  ok("a replayed flag that is not boolean", { replayed: "no" })
  ok("an unknown outcome", { outcome: "closed" })
  cases.push(["HTTP 500 with a valid-looking receipt", (op) => envelope(receiptFor({})(op))(op), 500])
  cases.push(["ok false with a drained receipt", (op) => envelope(receiptFor({})(op), { ok: false })(op), 200])
  cases.push(["a missing request id header", (op) => envelope(receiptFor({})(op))(op), 200, () => ({})])
  cases.push([
    "another request id header",
    (op) => envelope(receiptFor({})(op))(op),
    200,
    () => ({ "X-OpenComms-Request-Id": "other" }),
  ])
  cases.push(["another request id in the body", (op) => envelope(receiptFor({})(op), { request_id: "other" })(op), 200])
  cases.push(["a body that is not JSON", () => "<html>" + LEAK + "</html>", 200])
  cases.push(["an empty body", () => "", 200])
  cases.push(["an oversize body", () => "x".repeat(70 * 1024), 200])
  cases.push(["plain text HTTP 500", () => LEAK, 500])
  cases.push(["an unknown refusal code", (op) => ({ ok: false, request_id: op, code: "exotic", message: LEAK }), 409])
  cases.push([
    "a known refusal code with another status",
    (op) => ({ ok: false, request_id: op, code: "instance_changed", message: LEAK }),
    500,
  ])
  cases.push(["a refusal with no request id", () => ({ ok: false, code: "instance_changed", message: LEAK }), 409])
  cases.push(["an array", () => [1, 2, 3], 200])
  for (const [name, body, status, headers] of cases) {
    const c = await fake(t, sandbox(t), { project: box.first, stop: sendReply(status, body, headers) })
    const result = await stopConsole(box.first, opts)
    assert.equal(result.state, "unknown", name)
    assert.equal(result.ok, false, name)
    assert.equal(result.code, 1, name)
    assert.equal(c.state.posts, 1, name + ": sent exactly once, never replayed")
    assert.match(result.message, /not repeated/, name)
    assert.ok(
      result.operation_id && result.message.includes(result.operation_id),
      name + ": names the original operation",
    )
    assert.ok(!JSON.stringify(result).includes(LEAK), name + ": no remote text is shown")
    assert.ok(!JSON.stringify(result).includes(c.token), name + ": no secret")
  }
})

test("a lost reply, a reset, a redirect and a hung reply are unknown, and the command is not repeated", async (t) => {
  const box = sandbox(t)
  const variants: Array<[string, (body: any, req: IncomingMessage, res: ServerResponse) => void]> = [
    ["destroyed socket", (_b, req) => req.socket.destroy()],
    ["redirect", (_b, _req, res) => (res.writeHead(302, { Location: "http://127.0.0.1:9/" }), res.end())],
    ["a hung reply", () => undefined],
    [
      "a reply cut off mid-body",
      (b, _req, res) => {
        res.writeHead(200, {
          "Content-Type": "application/json",
          "X-OpenComms-Request-Id": b.operation_id,
          "Content-Length": 5000,
        })
        res.write("{")
        setTimeout(() => res.socket?.destroy(), 50)
      },
    ],
  ]
  for (const [name, stop] of variants) {
    const c = await fake(t, sandbox(t), { project: box.first, stop })
    const result = await stopConsole(box.first, { ...opts, postMs: 600 })
    assert.equal(result.state, "unknown", name)
    assert.equal(result.code, 1, name)
    assert.equal(c.state.posts, 1, name)
    assert.ok(result.operation_id, name)
  }
})

test("known pre-effect refusals are refused with fixed text and 'nothing was changed'", async (t) => {
  const box = sandbox(t)
  for (const [code, status] of [
    ["instance_changed", 409],
    ["project_changed", 409],
    ["conflict", 409],
    ["invalid_input", 400],
    ["stopping", 503],
    ["unsupported", 501],
  ] as const) {
    const c = await fake(t, sandbox(t), {
      project: box.first,
      stop: sendReply(status, (op) => ({ ok: false, request_id: op, code, message: LEAK })),
    })
    const result = await stopConsole(box.first, opts)
    assert.equal(result.state, "refused", code)
    assert.match(result.message, /Nothing was changed/, code)
    assert.ok(!result.message.includes(LEAK), code)
    assert.equal(c.state.posts, 1, code)
  }
})

test("an unsettled or failed drain is reported with the real pending work and a truthful next step", async (t) => {
  const box = sandbox(t)
  currentProject = box.first
  const unsettled = await fake(t, sandbox(t), {
    project: box.first,
    stop: sendReply(409, (op) => ({
      ok: false,
      request_id: op,
      code: "unsettled",
      message: LEAK,
      data: receiptFor({
        outcome: "unsettled",
        retry: "safe",
        teardown: "none",
        pending: {
          mutations: 2,
          scheduling: true,
          delivery: false,
          serve_startup: false,
          polling: false,
          retirements: 0,
        },
        steps: STEPS.map((name) => ({ name, state: "idle" })),
      })(op),
    })),
  })
  const first = await stopConsole(box.first, opts)
  assert.equal(first.state, "unsettled")
  assert.equal(first.code, 3)
  assert.match(first.message, /mutations=2/)
  assert.match(first.message, /scheduling/)
  assert.match(first.message, /Run opencomms runtime stop again/)
  assert.equal(unsettled.state.posts, 1)
  // A terminal loss: no retry is suggested.
  const terminal = await fake(t, sandbox(t), {
    project: box.first,
    stop: sendReply(409, (op) => ({
      ok: false,
      request_id: op,
      code: "drain_failed",
      message: LEAK,
      data: receiptFor((r) => {
        r.outcome = "drain_failed"
        r.retry = "not_possible"
        r.teardown = "none"
        r.steps[2] = { name: "native_runtime", state: "failed", retry: "not_possible" }
      })(op),
    })),
  })
  const lost = await stopConsole(box.first, opts)
  assert.equal(lost.state, "drain_failed")
  assert.match(lost.message, /Do not retry/)
  assert.doesNotMatch(lost.message, /stop again/)
  assert.doesNotMatch(lost.message, /resume/i)
  assert.equal(terminal.state.posts, 1)
  // A receipt whose retry contradicts its own steps is not believed.
  await fake(t, sandbox(t), {
    project: box.first,
    stop: sendReply(409, (op) => ({
      ok: false,
      request_id: op,
      code: "drain_failed",
      data: receiptFor((r) => {
        r.outcome = "drain_failed"
        r.retry = "safe"
        r.teardown = "none"
        r.steps[2] = { name: "native_runtime", state: "failed", retry: "not_possible" }
      })(op),
    })),
  })
  assert.equal((await stopConsole(box.first, opts)).state, "unknown")
})

test("an older, embedded or desktop console is unsupported and nothing is sent", async (t) => {
  const box = sandbox(t)
  const c = await fake(t, box, { lifecycle: false })
  const result = await stopConsole(box.first, opts)
  assert.equal(result.state, "unsupported")
  assert.equal(result.code, 5)
  assert.match(result.message, /Nothing was changed/)
  assert.equal(c.state.posts, 0)
})

test("another root, a changed generation, a stale key record and an oversize answer are refused before anything is sent", async (t) => {
  const other = sandbox(t)
  const elsewhere = await fake(t, other, { project: other.second })
  const wrongRoot = await stopConsole(other.first, opts)
  assert.equal(wrongRoot.state, "refused")
  assert.match(wrongRoot.message, /different project/)
  assert.equal(elsewhere.state.posts, 0)

  const moving = sandbox(t)
  const generation = await fake(t, moving, { capsEpoch: "epoch-two" })
  assert.equal((await stopConsole(moving.first, opts)).state, "refused")
  assert.equal(generation.state.posts, 0)

  const stale = sandbox(t)
  const foreign = await fake(t, stale, { wrongRecord: true })
  const proofless = await stopConsole(stale.first, opts)
  assert.equal(proofless.state, "refused", "a record whose key does not answer the challenge is never used")
  assert.equal(proofless.code, 4)
  assert.equal(foreign.state.posts, 0)
  assert.equal(existsSync(foreign.key.path), true, "and it is never removed or signalled")

  const huge = sandbox(t)
  const big = await fake(t, huge, { bigCaps: true })
  assert.equal((await stopConsole(huge.first, opts)).state, "refused")
  assert.equal(big.state.posts, 0)
})

test("a stale record of another process beside the real one is ignored, and stays", async (t) => {
  const box = sandbox(t)
  const c = await fake(t, box)
  const staleRecord = join(box.config, "sessions", "console-" + c.port + "-4194303.key")
  writeFileSync(staleRecord, newConsoleKey() + "\n", { mode: 0o600 })
  const result = await stopConsole(box.first, opts)
  assert.equal(result.state, "stopped")
  assert.equal(result.record, "retired")
  assert.equal(
    existsSync(staleRecord),
    true,
    "the stale record was not touched: nothing is signalled or removed by name",
  )
})

test("a blank or missing project never defaults a supplied target to the working folder", async (t) => {
  const box = sandbox(t)
  const c = await fake(t, box)
  for (const blank of ["", "   "]) {
    const result = await stopConsole(blank, opts)
    assert.equal(result.state, "refused")
    assert.equal(result.code, 2)
  }
  assert.equal(c.state.requests, 0, "not even a challenge was sent")
  assert.equal(c.state.posts, 0)
})

test("no console on the port is reported as not running (proven by a refused connection)", async (t) => {
  const box = sandbox(t)
  const c = await fake(t, box)
  await new Promise<void>((resolve) => c.server.close(() => resolve()))
  const result = await stopConsole(box.first, opts)
  assert.equal(result.state, "not_running")
  assert.equal(result.ok, false)
})
