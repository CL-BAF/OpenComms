/** Fixture-only managed runtime fault injection. No vendor binaries or credentials. */
import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createAcpRuntime } from "../../../src/orchestrator/runtimes/acp.js"
import { createHttpTransport, createOpencodeRuntime } from "../../../src/orchestrator/runtimes/opencode.js"
import type { AgentRecord } from "../../../src/orchestrator/state.js"

const fixture = resolve("test/fixtures/acp-agent.mjs")
const request = (worktree: string) => ({
  agent_id: "worker",
  worktree,
  role: "Worker",
  name: "worker",
  role_prompt: "Handle the bounded request.",
})
const record = (worktree: string, id: string): AgentRecord => ({
  ...request(worktree),
  id: "worker",
  host: "acp",
  runtime: "acp",
  node_id: "fixture",
  host_session_id: id,
  status: "idle",
  channel_ids: [],
  model: null,
  designated: null,
  spawn_cmd_redacted: "fixture",
  created_at: Date.now(),
  last_heartbeat: null,
  restart_count: 0,
})

test("ACP session collisions cannot replace an owned child and repeated concurrent resume loads once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "oc-safe-acp-"))
  const opts = { projectDir: dir, command: process.execPath, args: [fixture] }
  const first = createAcpRuntime(opts)
  const next = createAcpRuntime(opts)
  try {
    const created = await first.create(request(dir))
    assert.ok(created.ok, created.ok ? "" : created.message)
    const original = record(dir, created.result.host_session_id)
    const collision = await first.create({ ...request(dir), agent_id: "other" })
    assert.equal(collision.ok, false)
    if (!collision.ok) assert.match(collision.message, /collision/i)
    assert.equal((await first.resume({ ...original, id: "other" })).ok, false)
    assert.equal((await first.resume({ ...original, worktree: join(dir, "other") })).ok, false)
    assert.equal(await created.handle.deliver("original child still owns this turn"), "delivered")
    await first.shutdownNode()
    assert.equal((await next.resume(original, { allowReconnect: false })).ok, false)
    const [one, two] = await Promise.all([next.resume(original), next.resume(original)])
    assert.ok(one.ok && two.ok)
    assert.equal(one.handle, two.handle)
    const log = readFileSync(join(dir, "acp-requests.jsonl"), "utf8")
    assert.equal((log.match(/session\/load/g) ?? []).length, 1)
    assert.equal((log.match(/session\/new/g) ?? []).length, 2)
  } finally {
    await first.shutdownNode()
    await next.shutdownNode()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("failed ACP resume backs off and never calls session/new", async () => {
  const dir = mkdtempSync(join(tmpdir(), "oc-safe-acp-backoff-"))
  const runtime = createAcpRuntime({ projectDir: dir, command: process.execPath, args: [fixture, "--no-load"] })
  try {
    const previous = record(dir, "saved")
    assert.equal((await runtime.resume(previous)).ok, false)
    const retried = await runtime.resume(previous)
    assert.equal(retried.ok, false)
    if (!retried.ok) assert.match(retried.message, /cooling down/i)
    const log = readFileSync(join(dir, "acp-requests.jsonl"), "utf8")
    assert.equal((log.match(/"initialize"/g) ?? []).length, 1)
    assert.doesNotMatch(log, /session\/(load|new)/)
  } finally {
    await runtime.shutdownNode()
    rmSync(dir, { recursive: true, force: true })
  }
})

// This tiny local protocol peer deliberately returns two different JSON-RPC
// failures and ambiguous permission identifiers. It executes no model or tool.
const protocolPeer = `
const send=(value)=>process.stdout.write(JSON.stringify({jsonrpc:"2.0",...value})+"\\n")
let turns=0
require("node:readline").createInterface({input:process.stdin}).on("line",(line)=>{
  const req=JSON.parse(line)
  const id=req.id
  if(req.method==="initialize") return send({id,result:{protocolVersion:1}})
  if(req.method==="session/new") return send({id,result:{sessionId:process.env.OPENCOMMS_OWNER_TOKEN?"leaked":"isolated"}})
  if(req.method!=="session/prompt") return
  const text=req.params.prompt[0].text
  if(text.includes("duplicate")) {
    for(const ambiguous of [1,"1"]) send({id:ambiguous,method:"session/request_permission",
      params:{sessionId:"isolated",toolCall:{title:"fixture"},options:[{kind:"allow_once",optionId:"once"}]}})
    return
  }
  if(text.includes("rejection") && ++turns===1) return send({id,error:{code:-32602,message:"fixture"}})
  if(text.includes("ambiguous")) return send({id,error:{code:-32000,message:"fixture"}})
  return send({id,result:{stopReason:"end_turn"}})
})
`

test("ACP rejects ambiguous permission IDs and only retries definite protocol rejection", async () => {
  for (const mode of ["duplicate", "ambiguous", "rejection"]) {
    const dir = mkdtempSync(join(tmpdir(), "oc-safe-acp-permission-"))
    const runtime = createAcpRuntime({
      projectDir: dir,
      command: process.execPath,
      args: ["-e", protocolPeer],
      env: { ...process.env, OPENCOMMS_OWNER_TOKEN: "synthetic-fixture" },
      turnTimeoutMs: 2000,
    })
    try {
      const created = await runtime.create(request(dir))
      assert.ok(created.ok, created.ok ? "" : created.message)
      assert.equal(created.result.host_session_id, "isolated", "coordinator-only environment must not reach host")
      const handle = created.handle
      if (mode === "rejection") {
        assert.equal(await handle.deliver(mode), "failed")
        assert.equal((await handle.status()).status, "idle")
        assert.equal(await handle.deliver(mode), "delivered")
      } else {
        assert.equal(await handle.deliver(mode), "uncertain")
        assert.equal((await handle.status()).status, "stale")
        assert.deepEqual(await handle.permissionsDrain!(), [])
        assert.equal((await handle.permissionsRespond!("1", "allow")).ok, false)
        assert.equal(await handle.deliver("blocked while uncertain"), "failed")
      }
    } finally {
      await runtime.shutdownNode()
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test("OpenCode never follows off-loopback endpoints or adopts an unexpected session", async () => {
  assert.throws(() => createHttpTransport("https://remote.invalid", "fixture"), /loopback/)
  let prompts = 0
  const runtime = createOpencodeRuntime({
    projectDir: process.cwd(),
    port: 1,
    env: { OPENCOMMS_ORCH_SERVE_PASSWORD: "fixture" },
    transport: {
      async getSession() {
        return { id: "different" }
      },
      async createSession() {
        return { id: "original" }
      },
      async prompt() {
        prompts++
      },
      async abort() {},
      async messages() {
        return []
      },
      async permissionsList() {
        return null
      },
      async permissionsRespond() {},
    },
  })
  const previous = { ...record(process.cwd(), "original"), runtime: "opencode", host: "opencode" }
  const mismatch = await runtime.resume(previous)
  assert.equal(mismatch.ok, false)
  const invalid = await runtime.resume({ ...previous, host_session_id: ".." })
  assert.equal(invalid.ok, false)
  const invalidModel = await runtime.create({ ...request(process.cwd()), model: "provider/" })
  assert.equal(invalidModel.ok, false)
  assert.equal(prompts, 0)
})
