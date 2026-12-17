import test, { type TestContext } from "node:test"
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import type { ChildProcess } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  checkOpenCodeV1,
  openCodeOrigin,
  OpenCodeHealthError,
} from "../../../src/orchestrator/runtimes/opencode-health.js"
import {
  basicAuthHeader,
  createHttpTransport,
  createOpencodeRuntime,
  ensureServe,
} from "../../../src/orchestrator/runtimes/opencode.js"
import type { AgentRecord } from "../../../src/orchestrator/state.js"

const port = 31742
const origin = "http://127.0.0.1:" + port
const auth = basicAuthHeader("fixture", "local-fixture")
const healthy = (version = "1.18.25") => Response.json({ healthy: true, version })
function project(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "opencode health "))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
function fixtureChild() {
  return Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    killed: false,
    exitCode: null,
    kill() {
      this.killed = true
      return true
    },
  })
}
function launch(t: TestContext, projectDir: string, healthFetch: typeof fetch) {
  const child = fixtureChild()
  let password = ""
  let closed = false
  child.once("close", () => (closed = true))
  t.after(() => {
    if (!closed) child.emit("close")
  })
  const started = ensureServe({
    projectDir,
    preferredPort: port,
    readyTimeoutMs: 1800,
    env: {},
    healthFetch,
    spawnFn(_file, _args, options) {
      password = options.env.OPENCODE_SERVER_PASSWORD!
      queueMicrotask(() => child.stdout.write("opencode server listening on " + origin + "\n"))
      return child as unknown as ChildProcess
    },
  })
  return {
    child,
    started,
    get password() {
      return password
    },
  }
}
test("OpenCode health checks require loopback, use the exact scoped credentials and reject unsupported releases", async () => {
  for (const url of [
    "http://example.invalid",
    "http://127.1",
    "http://127.0.0.1/path",
    "https://localhost",
    "http://127.0.0.1:0",
    "http://name@127.0.0.1",
    "http://127.0.0.1?port=5",
    "http://localhost#fragment",
  ]) {
    assert.throws(() => openCodeOrigin(url), OpenCodeHealthError)
  }
  const directory = "fixture worktree / ☃"
  for (const version of ["1.18.0", "1.18.25", "1.99.1+local-fixture"]) {
    const reported = await checkOpenCodeV1(origin, auth, {
      directory,
      send: async (url, init) => {
        assert.ok(url instanceof URL)
        assert.equal(url.origin, origin)
        assert.equal(url.pathname, "/global/health")
        assert.deepEqual(url.searchParams.getAll("directory"), [directory])
        assert.equal(new Headers(init?.headers).get("authorization"), auth)
        assert.equal(init?.method, "GET")
        assert.equal(init?.redirect, "error")
        assert.ok(init?.signal)
        return healthy(version)
      },
    })
    assert.equal(reported, version.split("+")[0])
  }
  for (const version of [
    "1.17.99",
    "2.0.0",
    "v1.18.1",
    "1.19",
    "1.19.0-rc.1",
    "1.18.0+",
    "1.018.0",
    "1.18.01",
    "1.18.2\n",
    "1.18.2+local-fixture/extra",
  ]) {
    await assert.rejects(() => checkOpenCodeV1(origin, auth, { send: async () => healthy(version) }), /V1/)
  }
})

test("OpenCode rejects ambiguous, unhealthy, redirected and oversize evidence without copying bodies or credentials", async () => {
  const redirected = Object.defineProperty(healthy(), "redirected", { value: true })
  const wrong = Object.defineProperty(healthy(), "url", { value: "http://localhost:5051/global/health" })
  for (const response of [
    redirected,
    wrong,
    Response.json({ version: "1.18.0" }),
    Response.json({ healthy: true, version: "1.18.1", ok: false }),
    Response.json({ healthy: true, version: "1.18.1", success: false }),
    Response.json({ healthy: true, version: "1.18.1", data: { version: "2.0.0" } }),
    Response.json({ healthy: false, version: "1.18.1" }),
    new Response('{"healthy":true,"version":"2.0.0","ver\\u0073ion":"1.18.0"}'),
    new Response(
      Buffer.concat([Buffer.from('{"healthy":true,"version":"1.18.0","x":"'), Buffer.from([0xff]), Buffer.from('"}')]),
    ),
    Response.json({ healthy: true, version: "1.18.1", other: " ".repeat(4096) }),
    new Response("local-fixture", { status: 401 }),
    new Response("local-fixture", { status: 302 }),
  ]) {
    await assert.rejects(
      () => checkOpenCodeV1(origin, auth, { send: async () => response }),
      (error) => {
        assert.ok(error instanceof OpenCodeHealthError)
        assert.doesNotMatch(error.message, /local-fixture|Basic|localhost/)
        return true
      },
    )
  }
})

test("Health cancellation covers unavailable headers, a stalled body and a caller already stopped", async () => {
  let cancelled = false
  const never = new Promise<Response>(() => {})
  await assert.rejects(() => checkOpenCodeV1(origin, auth, { timeoutMs: 15, send: () => never }), /timed out/)
  const body = new ReadableStream<Uint8Array>({
    cancel() {
      cancelled = true
    },
  })
  await assert.rejects(
    () => checkOpenCodeV1(origin, auth, { timeoutMs: 15, send: async () => new Response(body) }),
    /timed out/,
  )
  assert.equal(cancelled, true)
  let calls = 0
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    () =>
      checkOpenCodeV1(origin, auth, {
        signal: controller.signal,
        send: async () => {
          calls++
          return healthy()
        },
      }),
    OpenCodeHealthError,
  )
  assert.equal(calls, 0)
})

test("A loopback server changing to V2 blocks every managed operation before any host mutation", async (t) => {
  const dir = project(t)
  let version = "1.18.1"
  const paths: string[] = []
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    assert.equal(url.origin, origin)
    assert.equal(url.searchParams.get("directory"), dir)
    assert.equal(init.redirect, "error")
    assert.equal(new Headers(init.headers).get("authorization"), auth)
    paths.push(url.pathname)
    return url.pathname === "/global/health" ? healthy(version) : Response.json({ id: "owned", directory: dir })
  })
  const api = createHttpTransport(origin, "local-fixture", "fixture", dir)
  await api.getSession!("owned")
  assert.deepEqual(paths, ["/global/health", "/session/owned"])
  version = "2.0.0"
  paths.length = 0
  const requests = [
    () => api.getSession!("owned"),
    () => api.createSession("test"),
    () => api.prompt("owned", "test"),
    () => api.abort("owned"),
    () => api.messages("owned"),
    () => api.sessionStatus!("owned"),
    () => api.permissionsList("owned"),
    () => api.permissionsRespond("owned", "permission", "allow"),
  ]
  for (const request of requests) await assert.rejects(request, OpenCodeHealthError)
  assert.deepEqual(paths, Array(requests.length).fill("/global/health"))
})

test("Permission approval requires current authority after checks and never posts on a changed owner", async (t) => {
  const dir = project(t)
  let owner = true
  let authorized = true
  let polls = 0,
    posts = 0
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    if (url.pathname === "/global/health") {
      polls++
      if (polls === 2) authorized = false
      if (polls === 3) owner = false
      return healthy()
    }
    if (init.method === "POST") posts++
    return Response.json([{ id: "request", sessionID: "owned" }])
  })
  const api = createHttpTransport(origin, "local-fixture", "fixture", dir, {
    signal: new AbortController().signal,
    current: () => owner,
  })
  await assert.rejects(() => api.permissionsRespond("owned", "request", "allow", () => authorized), /scope changed/)
  await assert.rejects(() => api.prompt("owned", "test"), /ownership changed/)
  assert.equal(posts, 0)
})

test("A changed permission during the reply preflight cannot consume an earlier approval", async (t) => {
  const dir = project(t)
  let action = "inspect"
  let polls = 0
  let posts = 0
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    if (url.pathname === "/global/health") {
      if (++polls === 2) action = "changed while checking"
      return healthy()
    }
    if (init.method === "POST") {
      posts++
      return Response.json(true)
    }
    return Response.json([{ id: "request", sessionID: "owned", action }])
  })
  const transport = createHttpTransport(origin, "local-fixture", "fixture", dir)
  await assert.rejects(
    () =>
      transport.permissionsRespond(
        "owned",
        "request",
        "allow",
        (row) => typeof row === "object" && row !== null && "action" in row && row.action === "inspect",
      ),
    /scope changed/,
  )
  assert.equal(posts, 0)
})

test("OpenCode preflight refusals preserve a newly journaled identity and distinguish lost POST acknowledgements", async (t) => {
  const dir = project(t)
  let version = "1.18.25"
  let prompts = 0
  t.mock.method(globalThis, "fetch", async (url: URL) => {
    if (url.pathname === "/global/health") return healthy(version)
    if (url.pathname.endsWith("/prompt_async")) {
      prompts++
      throw new Error("response lost")
    }
    return Response.json({ id: "owned", directory: dir })
  })
  const api = createOpencodeRuntime({ projectDir: dir, port, env: { OPENCOMMS_ORCH_SERVE_PASSWORD: "local-fixture" } })
  const creation = await api.create({
    agent_id: "agent",
    name: "runner",
    role: "builder",
    role_prompt: "fixture role",
    worktree: dir,
    model: "fixture/model",
    async onSessionCreated(info) {
      assert.equal(info.host_session_id, "owned")
      version = "2.0.0"
    },
  })
  assert.equal(creation.ok, false)
  if (creation.ok) return
  assert.equal(creation.uncertain, false)
  assert.equal(creation.result?.host_session_id, "owned")
  assert.match(creation.message, /V1/)
  assert.equal(prompts, 0)
  version = "1.18.25"
  const restored = await api.resume({ host_session_id: "owned", worktree: dir, model: "fixture/model" } as AgentRecord)
  assert.ok(restored.ok)
  version = "2.0.0"
  assert.equal(await restored.handle.deliver("blocked"), "failed")
  assert.equal(prompts, 0)
  version = "1.18.25"
  assert.equal(await restored.handle.deliver("uncertain"), "uncertain")
  assert.equal(prompts, 1)
  await api.shutdownNode()
})

test("Managed startup refuses V2 and retires only the owned process, leaving an unrecognised live child alone", async (t) => {
  const dir = project(t)
  let started = 0,
    checked = 0
  const unrelated = fixtureChild()
  const rejected = await ensureServe({
    projectDir: dir,
    preferredPort: port,
    existing: unrelated as unknown as ChildProcess,
    spawnFn() {
      started++
      throw new Error("unexpected spawn")
    },
    healthFetch: async () => {
      checked++
      return healthy()
    },
  })
  assert.equal(rejected.ok, false)
  assert.equal(started, 0)
  assert.equal(checked, 0)
  assert.equal(unrelated.killed, false)
  const owned = launch(t, dir, async (url, opts) => {
    checked++
    assert.ok(url instanceof URL)
    assert.equal(url.origin, origin)
    assert.equal(url.searchParams.get("directory"), dir)
    assert.equal(new Headers(opts?.headers).get("authorization"), basicAuthHeader("orchestrator", owned.password))
    assert.equal(opts?.redirect, "error")
    return healthy("2.0.0")
  })
  const result = await owned.started
  assert.equal(result.ok, false)
  assert.equal(result.authHeader, null)
  assert.equal(result.child, null)
  assert.equal(result.version, undefined)
  assert.match(result.detail, /must report healthy V1/)
  assert.equal(owned.child.killed, true)
  assert.equal(unrelated.killed, false)
  assert.equal(checked, 1)
})

test("Managed readiness never accepts a port prefix or combines unrelated output streams", async (t) => {
  const dir = project(t)
  const child = fixtureChild()
  let probes = 0
  const pending = ensureServe({
    projectDir: dir,
    preferredPort: 3174,
    readyTimeoutMs: 1800,
    env: {},
    healthFetch: async () => {
      probes++
      return healthy()
    },
    spawnFn: () => child as unknown as ChildProcess,
  })
  const line = "opencode server listening on http://127.0.0.1:3174"
  child.stdout.write(line)
  child.stderr.write("\n")
  child.stdout.write("2\r\n")
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(probes, 0)
  child.stdout.write(line.slice(0, -2))
  child.stdout.write(line.slice(-2) + "\r\n")
  const result = await pending
  child.emit("close")
  assert.equal(result.ok, true, result.detail)
  assert.equal(probes, 1)
})

test("A closed serve cannot pass a pending health check or be stopped after a replacement starts", async (t) => {
  const dir = project(t)
  const old = launch(t, dir, async () => {
    old.child.emit("close")
    return healthy()
  })
  assert.equal((await old.started).ok, false)
  assert.equal(old.child.killed, false)
  await new Promise<void>((resolve) => setImmediate(resolve))
  const fresh = launch(t, dir, async () => healthy("1.18.25+fixture"))
  const result = await fresh.started
  assert.equal(result.ok, true, result.detail)
  assert.equal(result.version, "1.18.25")
  const rejected = await ensureServe({
    projectDir: dir,
    preferredPort: port,
    existingPort: port + 1,
    existing: fresh.child as unknown as ChildProcess,
    spawnFn() {
      throw new Error("unexpected spawn")
    },
    healthFetch: async () => assert.fail("unexpected check"),
  })
  assert.equal(rejected.ok, false)
  assert.equal(fresh.child.killed, false)
})

test("Passive detection does not contact a host and only reports version evidence for the exact current owner", async (t) => {
  const dir = project(t)
  let calls = 0
  t.mock.method(globalThis, "fetch", async () => {
    calls++
    return healthy()
  })
  const env = { OPENCOMMS_ORCH_SERVE_PASSWORD: "unrelated", OPENCOMMS_OPENCODE_BIN: process.execPath }
  const other = createOpencodeRuntime({ projectDir: dir, port, env })
  const before = await other.detect()
  assert.equal(before.version, undefined)
  assert.match(before.detail ?? "", /unverified/)
  const fresh = launch(t, dir, async () => healthy())
  assert.ok((await fresh.started).ok)
  const owner = createOpencodeRuntime({
    projectDir: dir,
    port,
    env: { ...env, OPENCOMMS_ORCH_SERVE_PASSWORD: fresh.password },
  })
  const verified = await owner.detect()
  assert.equal(verified.version, "1.18.25")
  assert.match(verified.detail ?? "", /startup/)
  assert.match(verified.detail ?? "", /unverified/)
  assert.equal((await other.detect()).version, undefined)
  fresh.child.emit("close")
  assert.equal((await owner.detect()).version, undefined)
  assert.equal(calls, 0)
  await owner.shutdownNode()
  await other.shutdownNode()
})

test("Runtime shutdown interrupts health checks without permitting a late session request", async (t) => {
  const dir = project(t)
  const runtime = createOpencodeRuntime({
    projectDir: dir,
    port,
    env: { OPENCOMMS_ORCH_SERVE_PASSWORD: "local-fixture" },
  })
  const paths: string[] = []
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    paths.push(url.pathname)
    await runtime.shutdownNode()
    assert.equal(init.signal?.aborted, true)
    return healthy()
  })
  const result = await runtime.resume({ host_session_id: "owned", worktree: dir } as AgentRecord)
  assert.equal(result.ok, false)
  assert.deepEqual(paths, ["/global/health"])
})
