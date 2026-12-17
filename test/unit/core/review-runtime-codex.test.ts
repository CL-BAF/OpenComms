/** Independent App Server review with in-memory streams. No provider binary is launched. */
import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import { linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { emptyOrchestratorState, newAgentId, type AgentRecord } from "../../../src/orchestrator/state.js"
import {
  CODEX_APP_SERVER_BIN,
  createCodexRuntime,
  type CodexRuntimeEvent,
} from "../../../src/orchestrator/runtimes/codex.js"
import type { CodexProcess, Row } from "../../../src/orchestrator/runtimes/codex-transport.js"

async function withPeer(t: TestContext, turnStart?: (send: (message: Row) => void, id: unknown) => void) {
  const root = mkdtempSync(join(tmpdir(), "oc-runtime-peer-"))
  const projectDir = join(root, "work")
  mkdirSync(projectDir)
  const state = emptyOrchestratorState(projectDir)
  const id = newAgentId()
  const agent: AgentRecord = {
    id,
    name: "Worker",
    role: "Worker",
    role_prompt: "Report the fixture.",
    node_id: state.local_node_id,
    host: "codex",
    runtime: "codex",
    worktree: projectDir,
    model: null,
    status: "starting",
    member_id: "managed_" + id,
    host_session_id: null,
    designated: null,
    spawn_cmd_redacted: "fixture",
    last_heartbeat: null,
    channel_ids: [],
    created_at: Date.now(),
    restart_count: 0,
  }
  state.agents.push(agent)
  const events: CodexRuntimeEvent[] = []
  const commands: Row[] = []
  const stdout = new PassThrough()
  const stdin = new PassThrough()
  const send = (message: Row) => {
    stdout.write(JSON.stringify(message) + "\n")
  }
  const threadId = "thread"
  const turnId = "turn"
  const wire = (method: string, params: Row) => send({ method, params: { threadId, turnId, ...params } })
  const runtime = createCodexRuntime({
    projectDir,
    loadOrchestrator: () => state,
    env: { OPENCOMMS_CONFIG_DIR: join(root, "settings"), [CODEX_APP_SERVER_BIN]: process.execPath },
    requestTimeoutMs: 600,
    onEvent: (e) => events.push(e),
    spawn() {
      const emitter = new EventEmitter()
      const peer = Object.assign(emitter, {
        stdin,
        stdout,
        stderr: new PassThrough(),
        kill() {
          emitter.emit("close", 0)
          return true
        },
      })
      stdin.once("end", () => peer.kill())
      stdin.on("data", (chunk) => {
        const request = JSON.parse(chunk.toString("utf8")) as Row
        const { id, method } = request
        commands.push(request)
        if (method === "initialize") send({ id, result: { userAgent: "fixture" } })
        if (method === "account/read") send({ id, result: { requiresOpenaiAuth: true, account: { type: "chatgpt" } } })
        if (method === "thread/start")
          send({
            id,
            result: {
              thread: {
                id: threadId,
                sessionId: "native",
                source: "appServer",
                cwd: projectDir,
                ephemeral: false,
                status: { type: "idle" },
              },
              cwd: projectDir,
              approvalPolicy: "on-request",
              approvalsReviewer: "user",
              sandbox: { type: "readOnly", networkAccess: false },
            },
          })
        if (method === "turn/start") {
          if (turnStart) turnStart(send, id)
          else send({ id, result: { turn: { id: turnId, status: "inProgress" } } })
        }
      })
      return peer as unknown as CodexProcess
    },
  })
  t.after(async () => {
    try {
      await runtime.shutdownNode()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
  const started = await runtime.create({
    agent_id: agent.id,
    name: agent.name,
    role: agent.role,
    role_prompt: agent.role_prompt,
    worktree: projectDir,
    async onSessionCreated(r) {
      agent.host_session_id = r.host_session_id
    },
  })
  assert.ok(started.ok, started.ok ? "" : started.message)
  agent.status = "idle"
  const health = () => runtime.health(agent.id)
  return { send, wire, agent, state, projectDir, root, events, commands, handle: started.handle, health }
}

test("Runtime review requires the turn acknowledgement to agree with early Codex completion before claiming verification", async (t) => {
  const { handle, events, health } = await withPeer(t, (send, id) => {
    send({
      method: "turn/completed",
      params: {
        threadId: "thread",
        turn: { id: "other", status: "completed", items: [{ type: "agentMessage", text: "unrelated" }] },
      },
    })
    send({ id, result: { turn: { id: "turn", status: "inProgress" } } })
  })
  assert.equal(await handle.deliver("fixture"), "uncertain")
  assert.equal(health().model_communication_verified, false)
  assert.equal(health().authentication_verified, false)
  assert.ok(!events.some((e) => e.kind === "turn_completed"), "an unrelated turn must not be reported as completed")
})

test("Runtime review excludes hard-linked patch targets from one-time Codex approvals", async (t) => {
  const { root, projectDir, send, wire, commands, handle } = await withPeer(t)
  writeFileSync(join(root, "outside.txt"), "original")
  linkSync(join(root, "outside.txt"), join(projectDir, "shared.txt"))
  assert.equal(await handle.deliver("fixture"), "delivered")
  wire("item/started", {
    item: {
      id: "change",
      type: "fileChange",
      changes: [{ kind: { type: "update" }, path: "shared.txt", diff: "-original\n+after" }],
    },
  })
  send({
    id: 73,
    method: "item/fileChange/requestApproval",
    params: { threadId: "thread", turnId: "turn", itemId: "change" },
  })
  assert.deepEqual(await handle.permissionsDrain!(), [])
  assert.deepEqual(commands.find((m) => m.id === 73)?.result, { decision: "decline" })
})

test("Runtime review keeps host process evidence separate from individual Codex agent identity", async (t) => {
  const { handle, wire, health, state } = await withPeer(t)
  assert.equal(await handle.deliver("fixture"), "delivered")
  wire("turn/completed", {
    turn: { id: "turn", status: "completed", items: [{ type: "agentMessage", text: "reply" }] },
  })
  assert.equal(health().model_communication_verified, true)
  state.agents[0]!.member_id = "managed_" + state.agents[0]!.id + "_123456789012"
  assert.equal(await handle.deliver("different binding"), "failed")
  assert.equal(health().runtime_reachable, false)
  assert.equal(health().authentication_verified, false)
  assert.equal(health().model_communication_verified, false)
})

test("Runtime review rechecks Codex patch targets if a link appears after preview", async (t) => {
  const { root, projectDir, send, wire, commands, handle } = await withPeer(t)
  const file = join(projectDir, "local.txt")
  writeFileSync(file, "original")
  assert.equal(await handle.deliver("fixture"), "delivered")
  wire("item/started", {
    item: {
      id: "change",
      type: "fileChange",
      changes: [{ kind: { type: "update" }, path: "local.txt", diff: "-original\n+after" }],
    },
  })
  send({
    id: 74,
    method: "item/fileChange/requestApproval",
    params: { threadId: "thread", turnId: "turn", itemId: "change" },
  })
  const [preview] = (await handle.permissionsDrain!()) ?? []
  assert.ok(preview)
  linkSync(file, join(root, "other.txt"))
  const result = await handle.permissionsRespond!(preview.permission_id, "allow")
  assert.equal(result.ok, false)
  const response = commands.find((m) => m.id === 74)?.result as { decision?: string } | undefined
  assert.notEqual(response?.decision, "accept")
})

test("Runtime review matching early completion verifies only this managed turn", async (t) => {
  const { handle, events, health } = await withPeer(t, (send, id) => {
    const turn = { id: "turn", status: "completed", items: [{ type: "agentMessage", text: "fixture reply" }] }
    send({ method: "turn/completed", params: { threadId: "thread", turn } })
    send({ id, result: { turn: { id: "turn", status: "inProgress" } } })
  })
  assert.equal(await handle.deliver("fixture"), "delivered")
  assert.equal(health().model_communication_verified, true)
  assert.equal(health().authentication_verified, true)
  assert.equal(events.filter((e) => e.kind === "turn_completed").length, 1)
  assert.equal(JSON.stringify(events).includes("fixture reply"), false)
})

test("Runtime review Codex exposes no approval for an unacknowledged turn", async (t) => {
  let acknowledge: (() => void) | undefined
  const { handle, send, wire, projectDir, events } = await withPeer(t, (reply, id) => {
    acknowledge = () => reply({ id, result: { turn: { id: "turn", status: "inProgress" } } })
  })
  const delivery = handle.deliver("fixture")
  assert.ok(acknowledge)
  wire("turn/started", { turn: { id: "other", status: "inProgress" } })
  send({
    id: 76,
    method: "item/commandExecution/requestApproval",
    params: { threadId: "thread", turnId: "other", itemId: "command", cwd: projectDir, command: "fixture" },
  })
  const pending = await handle.permissionsDrain!()
  acknowledge()
  assert.equal(await delivery, "uncertain")
  assert.deepEqual(pending, [], "approval must wait for a matching acknowledgement")
  assert.equal(
    events.some((e) => e.kind === "permission_requested"),
    false,
  )
})
