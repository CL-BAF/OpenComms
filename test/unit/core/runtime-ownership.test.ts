/** Runtime safety checks use disposable projects, synthetic PIDs and local protocol stubs only. */
import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import type { ChildProcess } from "node:child_process"
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { StateStore } from "../../../src/core/store.js"
import { OrchestratorStore, newAgentId, type AgentRecord } from "../../../src/orchestrator/state.js"
import { RuntimeClaim, type AgentRuntime } from "../../../src/orchestrator/runtime.js"
import { createManagedDelivery } from "../../../src/orchestrator/managed-delivery.js"
import { createHttpTransport, createOpencodeRuntime, ensureServe } from "../../../src/orchestrator/runtimes/opencode.js"

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "oc-ownership-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const projectDir = join(root, "project")
  mkdirSync(projectDir)
  const owners = join(projectDir, ".opencomms", "runtime-owners")
  const onlyClaim = () => {
    const files = readdirSync(owners).filter((path) => path.endsWith(".json"))
    assert.equal(files.length, 1)
    return join(owners, files[0]!)
  }
  return { root, projectDir, owners, onlyClaim }
}

test("Runtime claims never reap denied or reused PIDs, a live child, or a changed nonce", async (t) => {
  const { projectDir, onlyClaim } = fixture(t)
  const claim = () => new RuntimeClaim(projectDir, "acp", "session", "private-native-id")
  const owner = claim()
  const contender = claim()
  const child = process.pid + 20000
  const foreign = process.pid + 21000
  owner.claim(child)
  const file = onlyClaim()
  const raw = readFileSync(file, "utf8")
  assert.doesNotMatch(file + raw, /private-native-id/)
  const leased = JSON.parse(raw)
  const gone = new Set<number>()
  let denied = true
  const probes: number[] = []
  t.mock.method(process, "kill", (pid: number, signal: unknown) => {
    assert.equal(signal, 0, "recorded PIDs are only used for existence checks")
    probes.push(pid)
    if (denied || gone.has(pid)) throw Object.assign(new Error("fixture"), { code: denied ? "EPERM" : "ESRCH" })
    return true
  })
  writeFileSync(file, JSON.stringify({ ...leased, pid: foreign }))
  assert.equal(contender.ownership(), "other")
  assert.throws(() => contender.claim())
  denied = false
  assert.equal(contender.ownership(), "other")
  gone.add(foreign)
  assert.equal(contender.ownership(), "other")
  assert.ok(probes.includes(child))
  assert.throws(() => contender.claim())
  gone.add(child)
  assert.equal(contender.ownership(), "vacant")
  contender.claim()
  await assert.rejects(() => owner.release(), /ownership changed/)
  assert.equal(contender.ownership(), "local")
  await contender.release()
  assert.equal(claim().ownership(), "vacant")
})

test("Runtime claim reads refuse linked targets and preserve unrelated bytes", async (t) => {
  const { root, projectDir, onlyClaim } = fixture(t)
  const claim = () => new RuntimeClaim(projectDir, "acp", "agent", "private-agent")
  const owner = claim()
  owner.claim()
  const file = onlyClaim()
  const outside = join(root, "outside")
  linkSync(file, outside)
  const raw = readFileSync(outside, "utf8")
  assert.equal(owner.ownership(), "unknown")
  assert.equal(claim().ownership(), "unknown")
  assert.throws(() => claim().claim())
  await assert.rejects(() => owner.release())
  assert.equal(readFileSync(outside, "utf8"), raw)
  assert.equal(readFileSync(file, "utf8"), raw)
})

test("Runtime ownership refuses project directory aliases without creating files outside the project", (t) => {
  const { root, projectDir } = fixture(t)
  const outside = join(root, "other")
  mkdirSync(outside)
  symlinkSync(outside, join(projectDir, ".opencomms"), process.platform === "win32" ? "junction" : "dir")
  const claim = new RuntimeClaim(projectDir, "opencode", "serve")
  assert.equal(claim.ownership(), "unknown")
  assert.throws(() => claim.claim())
  assert.deepEqual(readdirSync(outside), [])
})

test("OpenCode serve remains exclusively held until close, with no credentials written into the claim", async (t) => {
  const { projectDir, onlyClaim } = fixture(t)
  const port = 31981
  let launched = 0
  let password = ""
  const children: EventEmitter[] = []
  const start = () =>
    ensureServe({
      projectDir,
      preferredPort: port,
      readyTimeoutMs: 250,
      healthFetch: async () => Response.json({ healthy: true, version: "1.18.25" }),
      env: {},
      spawnFn(_file, _args, options) {
        launched++
        password = options.env.OPENCODE_SERVER_PASSWORD!
        const child = Object.assign(new EventEmitter(), {
          exitCode: null,
          killed: false,
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          kill() {
            this.killed = true
            return true
          },
        })
        children.push(child)
        queueMicrotask(() => child.stdout.write("opencode server listening on http://127.0.0.1:" + port + "\n"))
        return child as unknown as ChildProcess
      },
    })
  const first = await start()
  assert.ok(first.ok, first.detail)
  assert.ok(password)
  assert.ok(!readFileSync(onlyClaim(), "utf8").includes(password))
  const other = createOpencodeRuntime({ projectDir, port, env: { OPENCOMMS_ORCH_SERVE_PASSWORD: "different" } })
  const record = { host_session_id: "native", worktree: projectDir } as AgentRecord
  t.mock.method(globalThis, "fetch", () => assert.fail("the unverified serve must never receive requests"))
  assert.equal(other.ownership!(record), "other")
  assert.equal((await other.resume(record)).ok, false)
  first.child!.kill()
  assert.equal((await start()).ok, false)
  assert.equal(launched, 1)
  children[0]!.emit("close")
  await new Promise<void>((done) => setImmediate(done))
  const second = await start()
  assert.ok(second.ok, second.detail)
  assert.equal(launched, 2)
  children[1]!.emit("close")
  await new Promise<void>((done) => setImmediate(done))
})

test("OpenCode permission answers recheck authority after polling and reject ambiguous or negative responses", async (t) => {
  const { projectDir } = fixture(t)
  const transport = createHttpTransport("http://127.0.0.1:31981", "fixture", "fixture", projectDir)
  let authorized = true
  let duplicate = false
  let posts = 0
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    assert.equal(url.searchParams.get("directory"), projectDir)
    if (url.pathname === "/global/health") return Response.json({ healthy: true, version: "1.18.25" })
    if (init.method === "POST") {
      posts++
      return Response.json({ ok: false })
    }
    authorized = false
    return Response.json([{ id: "p", sessionID: "native" }, ...(duplicate ? [{ id: "p", sessionID: "other" }] : [])])
  })
  await assert.rejects(() => transport.permissionsRespond("native", "p", "allow", () => authorized), /scope changed/i)
  duplicate = true
  await assert.rejects(() => transport.permissionsRespond("native", "p", "deny"), /conflicting/i)
  assert.equal(posts, 0)
  duplicate = false
  await assert.rejects(() => transport.permissionsRespond("native", "p", "deny"), /did not confirm/i)
  assert.equal(posts, 1)
})

test("OpenCode rejects unsupported acknowledgements, oversized JSON, malformed model pins and missing scoped metadata", async (t) => {
  const { projectDir } = fixture(t)
  const transport = createHttpTransport("http://127.0.0.1:31981", "fixture", "fixture", projectDir)
  let calls = 0
  let response = () => Response.json({ id: "native" })
  t.mock.method(globalThis, "fetch", async (url: URL) => {
    if (url.pathname === "/global/health") return Response.json({ healthy: true, version: "1.18.25" })
    calls++
    return response()
  })
  const runtime = createOpencodeRuntime({
    projectDir,
    port: 31981,
    env: { OPENCOMMS_ORCH_SERVE_PASSWORD: "fixture", OPENCOMMS_ORCH_SERVE_MODEL: "fixture/default" },
  })
  const record = { host_session_id: "native", worktree: projectDir, model: "fixture/" } as AgentRecord
  assert.equal((await runtime.resume(record)).ok, false)
  assert.equal(calls, 0)
  await assert.rejects(() => transport.getSession!("native"), /worktree/)
  response = () => Response.json({ id: "native", data: { id: "native", directory: projectDir }, directory: projectDir })
  await assert.rejects(() => transport.getSession!("native"), /invalid/)
  response = () => Response.json({ id: "native", directory: projectDir, transcript: "a".repeat(2_000_000) })
  await assert.rejects(() => transport.getSession!("native"), /oversized/)
  response = () => Response.json(true, { status: 201 })
  await assert.rejects(() => transport.abort("native"), /acknowledgement/)
  response = () => Response.json(true)
  await assert.rejects(() => transport.prompt("native", "hello"), /acceptance/)
})

test("A late passive lookup cannot overwrite newer controller heartbeat, role, or emergency state", async (t) => {
  const { projectDir } = fixture(t)
  const store = new StateStore(projectDir)
  const orchestrator = new OrchestratorStore(projectDir, store)
  const initial = orchestrator.load()
  const id = newAgentId()
  const now = Date.now()
  const agent: AgentRecord = {
    id,
    node_id: initial.local_node_id,
    host: "acp",
    runtime: "acp",
    role: "Worker",
    role_prompt: "Fixture.",
    name: "Worker",
    model: null,
    worktree: projectDir,
    host_session_id: "native",
    member_id: "managed_" + id,
    channel_ids: [],
    status: "idle",
    designated: null,
    spawn_cmd_redacted: "fixture",
    last_heartbeat: now - 180_000,
    created_at: now - 200_000,
    restart_count: 0,
  }
  initial.agents.push(agent)
  orchestrator.save(initial)
  for (const change of ["heartbeat", "role", "emergency"]) {
    await orchestrator.update((s) => {
      s.agents[0]!.last_heartbeat = now - 180_000
    })
    const runtime: AgentRuntime = {
      host: "acp",
      runtime: "acp",
      detect: () => ({ available: true }),
      async shutdownNode() {},
      async create() {
        throw new Error("unexpected launch")
      },
      async resume(_record, options) {
        assert.equal(options?.allowReconnect, false)
        if (change === "heartbeat")
          await orchestrator.update((s) => {
            s.agents[0]!.last_heartbeat = now
          })
        if (change === "role")
          await orchestrator.update((s) => {
            s.agents[0]!.role = "Reviewer"
          })
        if (change === "emergency") {
          const state = store.load()
          state.coordination_stopped = true
          store.save(state)
        }
        return { ok: false, message: "unavailable" }
      },
    }
    const controller = createManagedDelivery({
      store,
      orchestrator,
      now: () => now,
      runtime: () => runtime,
      changed: () => assert.fail("a stale passive observer emitted a status change"),
    })
    await controller.tick()
    controller.close()
    assert.equal(orchestrator.load().agents[0]!.status, "idle")
  }
})
