/** Defensive browser and CLI transport checks. Every key is ephemeral and
 * every listener and workspace belongs to a disposable local fixture. */
import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { request } from "node:http"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { runInNewContext } from "node:vm"
import { StateStore } from "../../../src/core/store.js"
import { startGuiServer, type GuiServerHandle } from "../../../src/gui/server.js"
import { consoleLaunchUrl, consoleProof, exposeConsoleKey, newConsoleKey } from "../../../src/gui/access.js"
import { ACCESS_SCRIPT } from "../../../src/gui/transport.js"
import { consoleRequest } from "../../../src/cli/console-client.js"

function project(t: TestContext) {
  const temp = realpathSync.native(tmpdir())
  const root = mkdtempSync(join(temp, "oc-console review-"))
  const config = join(root, "private preferences")
  const first = join(root, "first project")
  const second = join(root, "second project")
  for (const path of [first, second, config]) mkdirSync(path, { mode: 0o700 })
  const variables = ["OPENCOMMS_CONFIG_DIR", "OPENCOMMS_ORCH_API_PORT", "OPENCOMMS_ORCH_SERVE_PASSWORD"] as const
  const original = variables.map((key) => [key, process.env[key]] as const)
  process.env.OPENCOMMS_CONFIG_DIR = config
  delete process.env.OPENCOMMS_ORCH_SERVE_PASSWORD
  let active: GuiServerHandle | undefined
  t.after(async () => {
    try {
      await active?.close()
    } finally {
      for (const [key, value] of original) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      const dir = realpathSync.native(root)
      assert.equal(dirname(dir), temp)
      assert.ok(basename(dir).startsWith("oc-console review-"))
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
    }
  })
  const open = async (listen = true) => {
    active = await startGuiServer({ hostname: "127.0.0.1", port: 0, projectDir: first, listen })
    process.env.OPENCOMMS_ORCH_API_PORT = String(active.port)
    return active
  }
  return { config, first, second, open }
}

async function consoleFixture(t: TestContext) {
  const paths = project(t)
  const handle = await paths.open()
  const base = "http://127.0.0.1:" + handle.port
  const send = (path: string, options?: Parameters<typeof fetch>[1]) =>
    fetch(base + path, { ...options, redirect: "error", signal: AbortSignal.timeout(5000) })
  const call = (path: string, epoch?: string, body?: object) =>
    send(path, {
      headers: {
        Authorization: "Bearer " + handle.token,
        ...(epoch !== undefined ? { "X-OpenComms-Project": epoch } : {}),
        "Content-Type": "application/json",
      },
      method: body ? "POST" : "GET",
      body: body ? JSON.stringify(body) : undefined,
    })
  const unlock = (value: string, origin = base) =>
    send("/api/unlock", { method: "POST", headers: { Authorization: "Bearer " + value, Origin: origin } })
  return { ...paths, handle, base, send, call, unlock }
}

test("bootstrap HTML and proof omit keys, launch tickets and project metadata", async (t) => {
  const { send, handle, first, config } = await consoleFixture(t)
  const ticket = handle.issueTicket()
  const response = await send("/")
  assert.equal(response.status, 200)
  const html = await response.text()
  const policy = response.headers.get("content-security-policy") ?? ""
  const nonce = policy.match(/script-src 'nonce-([a-zA-Z0-9-]+)'/)?.[1]
  assert.ok(nonce)
  assert.ok(html.includes('<script nonce="' + nonce + '">'))
  assert.match(policy, /frame-ancestors 'none'/)
  assert.equal(response.headers.get("referrer-policy"), "no-referrer")
  assert.equal(response.headers.get("cache-control"), "no-store")
  for (const value of [handle.token, ticket, first, config, basename(dirname(first))]) assert.ok(!html.includes(value))
  const challenge = "ab".repeat(32)
  const proof = await send("/", { headers: { "X-OpenComms-Challenge": challenge } })
  assert.equal(proof.status, 204)
  assert.ok(proof.headers.get("x-opencomms-proof") === consoleProof(handle.token, challenge))
  assert.equal(await proof.text(), "")
  const denied = await send("/api/workspace")
  assert.equal(denied.status, 401)
  assert.equal(denied.headers.get("x-opencomms-project"), null)
  assert.ok(!(await denied.text()).includes(first))
})

test("a launch ticket is single-use, origin scoped, revocable and distinct from operator access", async (t) => {
  const { unlock, send, handle } = await consoleFixture(t)
  const superseded = handle.issueTicket()
  const ticket = handle.issueTicket()
  assert.ok(superseded !== ticket && ticket !== handle.token)
  assert.equal((await unlock(superseded)).status, 401)
  assert.equal((await unlock(handle.token)).status, 401)
  assert.equal((await unlock(ticket, "http://127.0.0.1:0")).status, 403)
  const preview = await send("/api/workspace", { headers: { Authorization: "Bearer " + ticket } })
  assert.equal(preview.status, 401)
  const results = await Promise.all([unlock(ticket), unlock(ticket)])
  assert.deepEqual(results.map((response) => response.status).sort(), [200, 401])
  const accepted = results.find((reply) => reply.ok)!
  assert.equal(accepted.headers.get("cache-control"), "no-store")
  const data = (await accepted.json()) as { key: string }
  assert.deepEqual(Object.keys(data), ["key"])
  assert.ok(data.key === handle.token)
  assert.equal((await unlock(ticket)).status, 401)
})

test("expired and closed launch tickets fail without a live host or wall-clock wait", async (t) => {
  const { handle, unlock } = await consoleFixture(t)
  const ticket = handle.issueTicket()
  const future = Date.now() + 61_000
  const time = t.mock.method(Date, "now", () => future)
  try {
    assert.equal((await unlock(ticket)).status, 401)
  } finally {
    time.mock.restore()
  }
  await handle.close()
  assert.throws(() => handle.issueTicket())
})

test("native-only mode exposes neither a browser listener nor a launch ticket", async (t) => {
  const { open, config } = project(t)
  const handle = await open(false)
  assert.equal(handle.server.listening, false)
  assert.equal(handle.port, 0)
  assert.equal(handle.token, "")
  assert.throws(() => handle.issueTicket())
  assert.ok(!existsSync(join(config, "sessions")))
})

test("a launch URL is an exact loopback URL with only a short-lived fragment", () => {
  const ticket = newConsoleKey()
  const target = new URL(consoleLaunchUrl(4919, ticket))
  assert.equal(target.origin, "http://127.0.0.1:4919")
  assert.equal(target.pathname, "/")
  assert.equal(target.search, "")
  assert.ok(target.hash === "#ticket=" + ticket)
  for (const port of [-1, 0, 1.5, 65536, NaN]) assert.throws(() => consoleLaunchUrl(port, ticket))
  for (const invalid of ["", ticket.slice(1), ticket + "x", ticket.slice(1) + "#", ticket + "&x=1"])
    assert.throws(() => consoleLaunchUrl(4919, invalid))
})

test("the embedded transport removes the launch fragment before the real ticket exchange", async (t) => {
  const { handle, send } = await consoleFixture(t)
  const ticket = handle.issueTicket()
  const location = new URL(consoleLaunchUrl(handle.port, ticket))
  const log: string[] = []
  const cache = new Map<string, string>()
  let pageHide: (() => void) | undefined
  let bootstrap = 0
  // Only the embedded browser transport runs. The fixture supplies URL,
  // history and session storage and stops before routing or opening a stream.
  const browser = {
    location,
    URLSearchParams,
    invokeNative: null,
    setConnection() {},
    window: {
      addEventListener(name: string, callback: () => void) {
        if (name === "pagehide") pageHide = callback
      },
    },
    history: {
      replaceState(_state: unknown, _title: string, path: string) {
        log.push(path === "/" ? "scrubbed" : "unexpected URL")
        location.href = new URL(path, location).href
      },
    },
    sessionStorage: {
      setItem(name: string, value: string) {
        cache.set(name, value)
      },
      getItem(name: string) {
        return cache.get(name)
      },
      removeItem(name: string) {
        cache.delete(name)
      },
    },
    async fetch(path: string, options: { method?: string; headers: Record<string, string>; redirect?: "error" }) {
      if (!["/api/unlock", "/api/workspace"].includes(path)) throw new Error("Unexpected bootstrap request")
      const expected = path === "/api/unlock" ? ticket : handle.token
      const clean = !location.search && !location.hash && options.headers.Authorization === "Bearer " + expected
      log.push(clean ? path : "incorrect transport")
      return send(path, options)
    },
    loadWorkspace(initial: { ok: boolean; data: { project_epoch: string } }) {
      assert.ok(initial.ok)
      assert.equal(initial.data.project_epoch, handle.bridgeDeps()!.projectEpoch)
      bootstrap++
      pageHide?.()
    },
    loadCapabilities() {},
  }
  const transport = runInNewContext(ACCESS_SCRIPT + "\nconsoleLink", browser, { timeout: 1000 }) as {
    connect: () => Promise<void>
    request: (path: string, options: object) => Promise<unknown>
  }
  await transport.connect()
  assert.deepEqual(log, ["scrubbed", "/api/unlock", "/api/workspace"])
  assert.equal(bootstrap, 1)
  assert.equal(cache.size, 1)
  assert.ok(cache.get("opencomms.console") === handle.token)
  assert.ok(!location.href.includes(ticket) && !location.href.includes(handle.token))
  await assert.rejects(transport.request("/api/sessions", {}), /locked/)
})

test("a malformed or oversized mutation cannot change project state or echo key content", async (t) => {
  const { first, send, handle } = await consoleFixture(t)
  for (const [body, expected] of [
    ['{"name":"one","name":"two"}', 400],
    [JSON.stringify({ name: "private", detail: handle.token }), 400],
    [JSON.stringify({ name: "large", detail: "a".repeat(1_000_000) }), 413],
  ] as const) {
    const response = await send("/api/sessions", {
      method: "POST",
      headers: { Authorization: "Bearer " + handle.token, "Content-Type": "application/json" },
      body,
    })
    assert.equal(response.status, expected)
    assert.ok(!(await response.text()).includes(handle.token))
  }
  assert.deepEqual(new StateStore(first).load().channels, {})
})

test("project changes invalidate earlier reads and mutations including requests with no project header", async (t) => {
  const { call, first, second } = await consoleFixture(t)
  const initial = await call("/api/workspace")
  const epoch = initial.headers.get("x-opencomms-project")
  assert.ok(epoch)
  const changed = await call("/api/workspace", epoch, { path: second })
  assert.equal(changed.status, 200)
  const current = changed.headers.get("x-opencomms-project")
  assert.ok(current && current !== epoch)
  for (const reply of [
    await call("/api/sessions", epoch),
    await call("/api/sessions", epoch, { name: "old" }),
    await call("/api/sessions", undefined, { name: "unscoped" }),
    await call("/api/workspace", epoch, { path: first }),
  ]) {
    assert.equal(reply.status, 409)
    assert.equal(reply.headers.get("x-opencomms-project"), current)
    const text = await reply.text()
    assert.ok(!text.includes(first) && !text.includes(second))
  }
  assert.deepEqual(new StateStore(first).load().channels, {})
  assert.deepEqual(new StateStore(second).load().channels, {})
  const created = await call("/api/sessions", current, { name: "second-only" })
  assert.equal(created.status, 200)
  assert.deepEqual(Object.keys(new StateStore(second).load().channels), ["second-only"])
  const back = await call("/api/workspace", current, { path: first })
  assert.equal(back.status, 200)
  assert.notEqual(back.headers.get("x-opencomms-project"), epoch)
  assert.equal((await call("/api/sessions", epoch, { name: "stale-after-return" })).status, 409)
  assert.deepEqual(new StateStore(first).load().channels, {})
})

test("a workspace cannot change while an authenticated mutation is receiving its body", async (t) => {
  const { handle, call, first, second } = await consoleFixture(t)
  const epoch = (await call("/api/workspace")).headers.get("x-opencomms-project")
  assert.ok(epoch)
  const body = JSON.stringify({ name: "original-project" })
  const admitted = new Promise<void>((resolve) => handle.server.once("request", () => resolve()))
  const write = request({
    hostname: "127.0.0.1",
    port: handle.port,
    path: "/api/sessions",
    method: "POST",
    headers: {
      Authorization: "Bearer " + handle.token,
      "X-OpenComms-Project": epoch,
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(body),
    },
    signal: AbortSignal.timeout(5000),
  })
  const result = new Promise<number | undefined>((resolve, reject) => {
    write.once("error", reject)
    write.once("response", (response) => {
      response.resume()
      response.once("end", () => resolve(response.statusCode))
    })
  })
  write.flushHeaders()
  try {
    await Promise.race([admitted, result])
    const change = await call("/api/workspace", epoch, { path: second })
    assert.equal(change.ok, false)
    assert.equal(change.headers.get("x-opencomms-project"), epoch)
  } finally {
    write.end(body)
    assert.equal(await result, 200)
  }
  assert.deepEqual(Object.keys(new StateStore(first).load().channels), ["original-project"])
  assert.deepEqual(new StateStore(second).load().channels, {})
  assert.equal((await call("/api/workspace", epoch, { path: second })).status, 200)
})

test("private process key publication is exclusive and cleanup preserves a replacement", (t) => {
  const { config } = project(t)
  const token = newConsoleKey()
  const key = exposeConsoleKey(4919, token)
  assert.equal(dirname(key.path), join(config, "sessions"))
  assert.ok(readFileSync(key.path, "utf8") === token + "\n")
  if (process.platform !== "win32") assert.equal(statSync(key.path).mode & 0o077, 0)
  assert.throws(() => exposeConsoleKey(4919, newConsoleKey()))
  const replacement = "replacement"
  writeFileSync(key.path, replacement)
  key.close()
  assert.equal(readFileSync(key.path, "utf8"), replacement)
  const unchanged = exposeConsoleKey(4920, newConsoleKey())
  unchanged.close()
  unchanged.close()
  assert.ok(!existsSync(unchanged.path))
})

test("private key publication rejects a redirected sessions directory without writing through it", (t) => {
  const { first, config } = project(t)
  symlinkSync(first, join(config, "sessions"), process.platform === "win32" ? "junction" : "dir")
  assert.throws(() => exposeConsoleKey(4919, newConsoleKey()))
  assert.deepEqual(readdirSync(first), [])
})

test("CLI verifies the console proof and active project before a local write", async (t) => {
  const { first, second, handle } = await consoleFixture(t)
  const requests: { path: string | undefined; authorized: boolean }[] = []
  handle.server.on("request", (req) => requests.push({ path: req.url, authorized: !!req.headers.authorization }))
  const call = (target: string) =>
    consoleRequest("/api/sessions", { method: "POST", body: { name: "cli-created" } }, target)
  const wrong = exposeConsoleKey(handle.port, newConsoleKey())
  assert.equal((await call(first)).status, 403)
  assert.deepEqual(requests, [{ path: "/", authorized: false }])
  wrong.close()
  const key = exposeConsoleKey(handle.port, handle.token)
  try {
    requests.length = 0
    assert.equal((await call(second)).status, 409)
    assert.deepEqual(requests, [
      { path: "/", authorized: false },
      { path: "/api/workspace", authorized: true },
    ])
    assert.deepEqual(new StateStore(first).load().channels, {})
    requests.length = 0
    assert.equal((await call(first)).status, 200)
    assert.deepEqual(requests, [
      { path: "/", authorized: false },
      { path: "/api/workspace", authorized: true },
      { path: "/api/sessions", authorized: true },
    ])
    assert.deepEqual(Object.keys(new StateStore(first).load().channels), ["cli-created"])
    assert.deepEqual(new StateStore(second).load().channels, {})
  } finally {
    key.close()
  }
})

test("CLI declines a hardlinked key file and sends only its random proof challenge", async (t) => {
  const { first, handle } = await consoleFixture(t)
  const key = exposeConsoleKey(handle.port, handle.token)
  linkSync(key.path, join(first, "unexpected-copy"))
  const routes: string[] = []
  handle.server.on("request", (req) => routes.push(req.headers.authorization ? "authenticated" : req.url!))
  const result = await consoleRequest("/api/workspace", undefined, first)
  assert.equal(result.status, 403)
  assert.deepEqual(routes, ["/"])
})
