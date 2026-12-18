/** Independent managed-runtime regression tests. Only Node protocol fixtures and injected I/O. */
import { test, type TestContext } from "node:test"
import { execFileSync } from "node:child_process"
import assert from "node:assert/strict"
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { setTimeout as pause } from "node:timers/promises"
import {
  createSessionAsOperator,
  joinChannel,
  sendOperatorMessage,
  drainQueue,
  markDeliveryUncertain,
} from "../../../src/core/engine.js"
import type { State } from "../../../src/core/types.js"
import { StateStore } from "../../../src/core/store.js"
import {
  OrchestratorStore,
  newAgentId,
  validateOrchestratorState,
  type AgentRecord,
} from "../../../src/orchestrator/state.js"
import { OrchestratorApi, type OrchestratorApiDeps } from "../../../src/orchestrator/api.js"
import { RuntimeClaim, type AgentRuntime, type AgentHandle } from "../../../src/orchestrator/runtime.js"
import { createAcpRuntime } from "../../../src/orchestrator/runtimes/acp.js"
import { createHttpTransport, createOpencodeRuntime } from "../../../src/orchestrator/runtimes/opencode.js"
import { createManagedDelivery } from "../../../src/orchestrator/managed-delivery.js"

function fixture(t: TestContext, host = "acp") {
  const root = mkdtempSync(join(tmpdir(), "oc-review-runtime-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const projectDir = join(root, "project")
  const other = join(root, "other")
  mkdirSync(projectDir)
  mkdirSync(other)
  const engine = new StateStore(projectDir)
  const orchestrator = new OrchestratorStore(projectDir, engine)
  const state = orchestrator.load()
  const id = newAgentId()
  const agent: AgentRecord = {
    id,
    role: "Worker",
    role_prompt: "Inspect a local fixture.",
    name: "Worker",
    runtime: host,
    host,
    node_id: state.local_node_id,
    worktree: projectDir,
    status: "idle",
    member_id: "managed_" + id,
    host_session_id: "native-id",
    model: null,
    channel_ids: [],
    designated: null,
    spawn_cmd_redacted: "fixture",
    created_at: Date.now(),
    last_heartbeat: Date.now(),
    restart_count: 0,
  }
  state.agents.push(agent)
  orchestrator.save(state)
  const decisions: string[] = []
  const handle: AgentHandle = {
    async status() {
      return { status: "idle" }
    },
    async deliver() {
      throw new Error("unexpected delivery")
    },
    async abort() {},
    async stop() {},
    async permissionsDrain() {
      return [{ permission_id: "pending", request: { type: "test" } }]
    },
    async permissionsRespond(id, decision) {
      decisions.push(id + ":" + decision)
      return { ok: true, message: "fixture" }
    },
  }
  const runtime: AgentRuntime = {
    host,
    runtime: host,
    detect: () => ({ available: true }),
    async create() {
      throw new Error("unexpected runtime creation")
    },
    async resume() {
      return { ok: true, handle }
    },
    async shutdownNode() {},
  }
  const deps: OrchestratorApiDeps = {
    projectDir,
    createRuntime: () => runtime,
    servePassword: () => "",
    servePort: () => 0,
    serveModel: () => undefined,
    withLock: (fn) => orchestrator.withLock(fn),
    projectId: () => projectDir,
    loadOrchestrator: () => orchestrator.load(),
    saveOrchestrator: (s) => orchestrator.save(s),
    loadChannelEngineState: () => engine.load(),
    saveChannelEngineState: () => {
      throw new Error("unexpected engine mutation")
    },
    engineSend: () => {
      throw new Error("unexpected dispatch")
    },
    feed: { emit() {} },
  }
  const api = new OrchestratorApi(deps)
  return { root, projectDir, other, engine, agent, orchestrator, runtime, handle, decisions, deps, api }
}

for (const change of ["engine stop", "recovery", "member replacement"]) {
  test("Runtime review rejects an operator permission if lookup races " + change, async (t) => {
    const { agent, api, runtime, engine, orchestrator, handle, decisions, deps } = fixture(t)
    runtime.resume = async (_record, options) => {
      assert.equal(options?.allowReconnect, false)
      if (change === "engine stop") {
        const current = engine.load()
        current.coordination_stopped = true
        engine.save(current)
      } else if (change === "recovery") {
        deps.loadChannelEngineState = () => ({ ...engine.load(), recovery_required: true })
      } else {
        const current = orchestrator.load()
        current.agents[0]!.member_id = "managed_" + agent.id + "_111111111111"
        orchestrator.save(current)
      }
      return { ok: true, handle }
    }
    const result = await api.respondPermission(agent.id, "pending", { response: "allow" })
    assert.deepEqual(decisions, [], "a changed session or halted project must receive no decision")
    assert.equal(result.ok, false)
  })
}

const reusedRequestPeer = String.raw`
const {createInterface}=require("node:readline")
let pending,turn=0
function send(data){ process.stdout.write(JSON.stringify({jsonrpc:"2.0",...data})+"\n") }
createInterface({input:process.stdin}).on("line",line=>{
 const req=JSON.parse(line)
 if(req.method==="initialize")return send({id:req.id,result:{protocolVersion:1}})
 if(req.method==="session/new")return send({id:req.id,result:{sessionId:"native-id"}})
 if(req.method==="session/prompt"){
   pending=req.id
   const title=++turn===1?"First independent request":"Different second request"
   return send({id:40,method:"session/request_permission",params:{
     sessionId:"native-id",toolCall:{title},options:[
       {kind:"allow_once",optionId:"allow"},{kind:"reject_once",optionId:"reject"}]}})
 }
 if(req.id===40 && pending){
   send({id:pending,result:{stopReason:"end_turn"}})
   pending=undefined
 }
})
`

async function pendingId(handle: AgentHandle) {
  for (let count = 0; count < 200; count++) {
    const [pending] = (await handle.permissionsDrain!()) ?? []
    if (pending) return pending.permission_id
    await pause(10)
  }
  throw new Error("fixture failed to report a permission")
}

test("Runtime review scopes ACP approval handles to one request across reused native RPC IDs", async (t) => {
  const { projectDir, agent } = fixture(t)
  const runtime = createAcpRuntime({
    projectDir,
    command: process.execPath,
    args: ["-e", reusedRequestPeer],
    turnTimeoutMs: 5000,
  })
  try {
    const created = await runtime.create({
      agent_id: agent.id,
      name: agent.name,
      role: agent.role,
      role_prompt: agent.role_prompt,
      worktree: projectDir,
    })
    assert.ok(created.ok, created.ok ? "" : created.message)
    const { handle } = created
    const first = handle.deliver("one")
    const stale = await pendingId(handle)
    assert.ok((await handle.permissionsRespond!(stale, "deny")).ok)
    assert.equal(await first, "delivered")
    const second = handle.deliver("two")
    const fresh = await pendingId(handle)
    const replay = await handle.permissionsRespond!(stale, "allow")
    const current = await handle.permissionsRespond!(fresh, "deny")
    assert.equal(await second, "delivered")
    assert.equal(replay.ok, false, "a delayed prior decision must not satisfy a different request")
    assert.notEqual(fresh, stale)
    assert.equal(current.ok, true)
  } finally {
    await runtime.shutdownNode()
  }
})

test("Runtime review rejects a matching OpenCode session ID from the wrong project", async (t) => {
  const { projectDir, other } = fixture(t, "opencode")
  t.mock.method(globalThis, "fetch", async (input: URL) => {
    assert.equal(input.searchParams.get("directory"), projectDir)
    if (input.pathname === "/global/health") return Response.json({ healthy: true, version: "1.18.25" })
    return Response.json({ id: "native-id", directory: other })
  })
  const api = createHttpTransport("http://127.0.0.1:65530", "fixture", "test", projectDir)
  await assert.rejects(() => api.getSession!("native-id"))
  await assert.rejects(() => api.createSession("Worker"))
  await assert.rejects(() => api.sessionStatus!("native-id"))
})

test("Runtime review rejects negative OpenCode acknowledgements even on HTTP 200", async (t) => {
  const { projectDir } = fixture(t, "opencode")
  t.mock.method(globalThis, "fetch", async (input: URL) =>
    input.pathname === "/global/health"
      ? Response.json({ healthy: true, version: "1.18.25" })
      : Response.json({ ok: false, error: "fixture" }),
  )
  const api = createHttpTransport("http://127.0.0.1:65530", "fixture", "test", projectDir)
  await assert.rejects(() => api.prompt("native-id", "fixture"))
  await assert.rejects(() => api.abort("native-id"))
})

test("Runtime review passive ACP observer does not mark another controller's fresh session stale", async (t) => {
  const { projectDir, agent, orchestrator, engine } = fixture(t)
  let now = Date.now()
  const owner = createAcpRuntime({
    projectDir,
    command: process.execPath,
    args: ["-e", reusedRequestPeer],
    currentAgent: () => orchestrator.load().agents[0],
  })
  const observer = createAcpRuntime({ projectDir, command: process.execPath, args: ["-e", "process.exit(1)"] })
  const poll = createManagedDelivery({
    store: engine,
    orchestrator,
    runtime: () => observer,
    changed: () => {},
    now: () => now,
  })
  try {
    const created = await owner.create({
      agent_id: agent.id,
      name: agent.name,
      role: agent.role,
      role_prompt: agent.role_prompt,
      worktree: projectDir,
    })
    assert.ok(created.ok, created.ok ? "" : created.message)
    assert.equal(created.result.host_session_id, agent.host_session_id)
    assert.equal((await created.handle.status()).status, "idle")
    await poll.tick()
    assert.equal((await created.handle.status()).status, "idle")
    const current = orchestrator.load().agents[0]!
    assert.equal(
      current.status,
      agent.status,
      "absence of a resident connection in this process is not proof that another controller disconnected",
    )
    assert.equal(current.last_heartbeat, agent.last_heartbeat)
    now += 180_000
    await poll.tick()
    assert.equal(
      orchestrator.load().agents[0]!.status,
      "idle",
      "an active owner remains authoritative after the heartbeat ages",
    )
    await owner.shutdownNode()
    await poll.tick()
    assert.equal(
      orchestrator.load().agents[0]!.status,
      "stale",
      "an expired heartbeat and a vacant runtime should be recoverable",
    )
  } finally {
    poll.close()
    await Promise.all([observer.shutdownNode(), owner.shutdownNode()])
  }
})

async function linkedFixture(t: TestContext) {
  const context = fixture(t, "opencode")
  const { projectDir, agent, engine, orchestrator, deps, runtime } = context
  const state = engine.load()
  const link = { channel: "work", project_id: "gui-local-project", worktree: projectDir }
  assert.ok(createSessionAsOperator(state, link).ok)
  assert.ok(
    joinChannel(state, {
      ...link,
      session_id: agent.member_id!,
      host_session_id: agent.host_session_id!,
      host: agent.host,
      role: agent.role,
      surface: "api",
      delivery_mode: "pull",
      role_prompt: agent.role_prompt,
    }).ok,
  )
  engine.save(state)
  await orchestrator.update((s) => {
    s.agents[0]!.channel_ids = ["work"]
  })
  deps.saveChannelEngineState = (s) => engine.save(s as State)
  runtime.resume = async () => ({ ok: false, message: "fixture disconnected" })
  return { ...context, link }
}

for (const status of ["pending", "in_flight", "uncertain"]) {
  test("Runtime review explicit replacement preserves mail while delivery is " + status, async (t) => {
    const { agent, engine, orchestrator, api, runtime } = await linkedFixture(t)
    const endpoint = agent.member_id!
    const state = engine.load()
    const sent = sendOperatorMessage(state, { channel: "work", to: endpoint, content: "test dispatch" })
    assert.ok(sent.ok, sent.message)
    const [message] = Object.values(state.messages)
    assert.ok(message)
    if (status !== "pending") assert.equal(drainQueue(state, endpoint).length, 1)
    if (status === "uncertain")
      markDeliveryUncertain(state, endpoint, [message.message_id], "test interrupted response")
    assert.equal(message.delivery_status, status)
    engine.save(state)
    let attempts = 0
    runtime.create = async () => {
      attempts++
      return { ok: false, message: "unexpected replacement" }
    }
    const outcome = await api.restartAgent({ agent_id: agent.id, allow_replacement: true })
    assert.equal(outcome.ok, false)
    assert.equal(attempts, 0)
    assert.equal(orchestrator.load().agents[0]!.member_id, endpoint)
    assert.equal(engine.load().messages[message.message_id]!.delivery_status, status)
  })
}

test("Runtime review failed replacement restores the prior route after holding it during launch", async (t) => {
  const { agent, engine, orchestrator, api, runtime } = await linkedFixture(t)
  const input = { channel: "work", to: agent.member_id!, content: "test dispatch" }
  let accepted: boolean | undefined
  runtime.create = async () => {
    accepted = sendOperatorMessage(engine.load(), input).ok
    return { ok: false, message: "fixture provider unavailable" }
  }
  const outcome = await api.restartAgent({ agent_id: agent.id, allow_replacement: true })
  assert.equal(outcome.ok, false)
  assert.equal(accepted, false)
  const current = orchestrator.load().agents[0]!
  assert.equal(current.member_id, agent.member_id)
  assert.equal(current.host_session_id, agent.host_session_id)
  assert.equal(current.lifecycle_operation, undefined)
  const restored = sendOperatorMessage(engine.load(), input)
  assert.ok(restored.ok, restored.message)
})

test("Runtime review replacement retires the actual previous member route without taking its identity", async (t) => {
  const { agent, engine, orchestrator, api, runtime, handle, link } = await linkedFixture(t)
  runtime.create = async (req) => {
    const result = { host_session_id: "new-native", spawn_cmd_redacted: "fixture" }
    await req.onSessionCreated?.(result)
    return { ok: true, handle, result }
  }
  const outcome = await api.restartAgent({ agent_id: agent.id, allow_replacement: true })
  assert.ok(outcome.ok, outcome.message)
  const current = orchestrator.load().agents[0]!
  assert.notEqual(current.member_id, agent.member_id)
  assert.deepEqual(current.channel_ids, [])
  const loaded = engine.load()
  const toOld = sendOperatorMessage(loaded, {
    channel: "work",
    to: agent.member_id!,
    content: "must not queue for a retired route",
  })
  assert.equal(toOld.ok, false, "retired routes must not keep accepting mail")
  const relink = joinChannel(loaded, {
    ...link,
    session_id: current.member_id!,
    host_session_id: current.host_session_id!,
    host: current.host,
    role: current.role,
    surface: "api",
    delivery_mode: "pull",
    role_prompt: current.role_prompt,
  })
  assert.ok(relink.ok, relink.message)
})

test("Runtime review interrupted restart in a stopped backup is cleared only by explicit recovery", async (t) => {
  const { orchestrator, agent } = fixture(t)
  await orchestrator.update((state) => {
    const worker = state.agents[0]!
    worker.status = "stopped"
    worker.lifecycle_operation = { id: "fixture_restart", kind: "restart", at: Date.now() }
  })
  assert.equal(orchestrator.load().agents[0]!.lifecycle_operation?.id, "fixture_restart")
  const backup = "orchestrator.backup.json"
  copyFileSync(orchestrator.file, join(dirname(orchestrator.file), backup))
  await orchestrator.restore(backup)
  const recovered = orchestrator.load()
  assert.equal(recovered.coordination?.stopped, true)
  assert.equal(recovered.agents[0]!.status, "stopped")
  assert.equal(recovered.agents[0]!.host_session_id, agent.host_session_id)
  assert.equal(recovered.agents[0]!.lifecycle_operation, undefined)
})

test("Runtime review rejects malformed durable agent records before model or generation information can be lost", (t) => {
  const { orchestrator } = fixture(t)
  const snapshot = orchestrator.load()
  const corrupt = [
    { model: { invalid: true } },
    { restart_count: -1 },
    { restart_count: 1.5 },
    { role_prompt: [] },
    { host_session_id: "bad\nidentity" },
    { last_heartbeat: "not-a-timestamp" },
    { created_at: null },
  ]
  const accepted = corrupt.filter(
    (fields) => validateOrchestratorState({ ...snapshot, agents: [{ ...snapshot.agents[0], ...fields }] }).ok,
  )
  assert.deepEqual(accepted, [])
})

test("Runtime review valid owner decision reaches only the current resident handle once", async (t) => {
  const { api, runtime, agent, handle, decisions } = fixture(t)
  let resumes = 0
  runtime.resume = async (current, options) => {
    assert.equal(options?.allowReconnect, false)
    assert.equal(current.id, agent.id)
    assert.equal(current.member_id, agent.member_id)
    resumes++
    return { ok: true, handle }
  }
  assert.equal((await api.respondPermission(agent.id, "pending", { response: "always" })).ok, false)
  assert.equal(resumes, 0)
  assert.ok((await api.listPermissions(agent.id)).ok)
  const response = await api.respondPermission(agent.id, "pending", { response: "deny" })
  assert.ok(response.ok, response.message)
  assert.deepEqual(decisions, ["pending:deny"])
})

test("Runtime review accepts matching OpenCode directory, identity and explicit handover status", async (t) => {
  const { projectDir } = fixture(t, "opencode")
  const called: string[] = []
  t.mock.method(globalThis, "fetch", async (input: URL) => {
    assert.equal(input.searchParams.get("directory"), projectDir)
    if (input.pathname === "/global/health") return Response.json({ healthy: true, version: "1.18.25" })
    called.push(input.pathname)
    if (input.pathname.endsWith("/prompt_async")) return new Response(null, { status: 204 })
    if (input.pathname.endsWith("/abort")) return Response.json(true)
    if (input.pathname === "/session/status") return Response.json({ "native-id": { type: "busy" } })
    return Response.json({ id: "native-id", directory: projectDir })
  })
  const api = createHttpTransport("http://127.0.0.1:65530", "fixture", "test", projectDir)
  assert.equal((await api.getSession!("native-id")).id, "native-id")
  assert.equal((await api.createSession("Worker")).id, "native-id")
  assert.equal((await api.sessionStatus!("native-id"))?.type, "busy")
  await api.prompt("native-id", "fixture")
  await api.abort("native-id")
  assert.equal(called.filter((p) => p.endsWith("/prompt_async")).length, 1)
})

test("Runtime review keeps an explicit OpenCode model pin across creation, delivery and resume", async (t) => {
  const { projectDir, agent } = fixture(t, "opencode")
  const models: unknown[] = []
  t.mock.method(globalThis, "fetch", async (input: URL, init: RequestInit) => {
    assert.equal(input.searchParams.get("directory"), projectDir)
    if (input.pathname === "/global/health") return Response.json({ healthy: true, version: "1.18.25" })
    if (input.pathname.endsWith("/prompt_async")) {
      models.push(JSON.parse(String(init.body)).model)
      return new Response(null, { status: 204 })
    }
    return Response.json({ id: agent.host_session_id, directory: projectDir })
  })
  const runtime = createOpencodeRuntime({
    projectDir,
    port: 65530,
    env: { OPENCOMMS_ORCH_SERVE_PASSWORD: "fixture", OPENCOMMS_ORCH_SERVE_MODEL: "fixture/fallback" },
  })
  try {
    const model = "fixture/pinned"
    const created = await runtime.create({
      agent_id: agent.id,
      name: agent.name,
      role: agent.role,
      role_prompt: agent.role_prompt,
      worktree: projectDir,
      model,
    })
    assert.ok(created.ok, created.ok ? "" : created.message)
    assert.equal(await created.handle.deliver("first"), "delivered")
    const resumed = await runtime.resume({ ...agent, model })
    assert.ok(resumed.ok, resumed.ok ? "" : resumed.message)
    assert.equal(await resumed.handle.deliver("second"), "delivered")
    assert.deepEqual(models, Array(3).fill({ providerID: "fixture", modelID: "pinned" }))
  } finally {
    await runtime.shutdownNode()
  }
})

test("Runtime review competing coordinators respect live owners, project boundaries and verified process exit", async (t) => {
  const { projectDir, other, agent } = fixture(t)
  const owner = new RuntimeClaim(projectDir, "acp", "agent", agent.id)
  const observer = new RuntimeClaim(projectDir, "acp", "agent", agent.id)
  const moduleUrl = new URL("../../../src/orchestrator/runtime.js", import.meta.url).href
  const peer = String.raw`
    const [moduleUrl, project, agent] = process.argv.slice(1)
    const { RuntimeClaim } = await import(moduleUrl)
    const claim = new RuntimeClaim(project, "acp", "agent", agent)
    const before = claim.ownership()
    let acquired = false
    try { claim.claim(); acquired = true } catch {}
    process.stdout.write(JSON.stringify({before, acquired, after:claim.ownership()}))
    // Deliberately exit without releasing. There is no provider child.
  `
  const contend = (project: string) =>
    JSON.parse(
      execFileSync(process.execPath, ["--input-type=module", "-e", peer, moduleUrl, project, agent.id], {
        cwd: project,
        env: process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {},
        encoding: "utf8",
        timeout: 5000,
        windowsHide: true,
      }),
    )
  owner.claim()
  try {
    assert.deepEqual(contend(projectDir), { before: "other", acquired: false, after: "other" })
    assert.deepEqual(contend(other), { before: "vacant", acquired: true, after: "local" })
    assert.equal(owner.ownership(), "local")
  } finally {
    await owner.release()
  }
  assert.deepEqual(contend(projectDir), { before: "vacant", acquired: true, after: "local" })
  assert.equal(observer.ownership(), "vacant")
  observer.claim()
  try {
    assert.equal(observer.ownership(), "local")
  } finally {
    await observer.release()
  }
})
