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

type Send = (message: Row) => void
type TurnStart = (send: Send, id: unknown) => void
interface Options {
  turnTimeoutMs?: number
  requestTimeoutMs?: number
  duringJournal?: (send: Send) => void
  beforeThread?: (send: Send) => void
  duringAccountRead?: (send: Send) => void
}

async function startPeer(t: TestContext, turnStart?: TurnStart, options: Options = {}) {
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
    requestTimeoutMs: options.requestTimeoutMs ?? 600,
    turnTimeoutMs: options.turnTimeoutMs,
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
        if (method === "account/read") {
          options.duringAccountRead?.(send)
          send({ id, result: { requiresOpenaiAuth: true, account: { type: "chatgpt" } } })
        }
        if (method === "thread/start") {
          options.beforeThread?.(send)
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
        }
        if (method === "turn/interrupt") send({ id, result: {} })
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
      options.duringJournal?.(send)
    },
  })
  const health = () => runtime.health(agent.id)
  return { send, wire, agent, state, projectDir, root, events, commands, started, health, runtime }
}

async function withPeer(t: TestContext, turnStart?: TurnStart, options?: Options) {
  const { started, ...peer } = await startPeer(t, turnStart, options)
  assert.ok(started.ok, started.ok ? "" : started.message)
  peer.agent.status = "idle"
  return { ...peer, handle: started.handle }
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

type Peer = Awaited<ReturnType<typeof withPeer>>

function requestCommand(peer: Peer, id: number) {
  peer.send({
    id,
    method: "item/commandExecution/requestApproval",
    params: {
      threadId: "thread",
      turnId: "turn",
      itemId: "cmd" + id,
      startedAtMs: Date.now(),
      kind: "command",
      environmentId: null,
      cwd: peer.projectDir,
      command: "fixture",
    },
  })
}

const replies = (peer: Peer, id: number) => peer.commands.filter((m) => m.id === id).map((m) => m.result)
const patch = (value: string) => [
  { kind: { type: "update", move_path: null }, path: "local.txt", diff: "-before\n+" + value },
]

async function startPatch(t: TestContext) {
  const peer = await withPeer(t)
  writeFileSync(join(peer.projectDir, "local.txt"), "before")
  assert.equal(await peer.handle.deliver("fixture"), "delivered")
  peer.wire("item/started", {
    item: { type: "fileChange", id: "change", changes: patch("initial"), status: "inProgress" },
  })
  return peer
}

async function requestPatch(peer: Peer, id: number) {
  peer.send({
    id,
    method: "item/fileChange/requestApproval",
    params: { threadId: "thread", turnId: "turn", itemId: "change", startedAtMs: Date.now(), grantRoot: null },
  })
  return (await peer.handle.permissionsDrain!())?.[0]
}

test("A revised Codex patch replaces the preview before prompting and revokes an earlier one-shot grant", async (t) => {
  const peer = await startPatch(t)
  const update = (value: string) =>
    peer.wire("item/fileChange/patchUpdated", { itemId: "change", changes: patch(value) })
  update("first revision")
  const first = await requestPatch(peer, 84)
  assert.ok(first)
  assert.match(JSON.stringify(first.request), /first revision/)
  peer.wire("item/fileChange/patchUpdated", { itemId: "change", turnId: "elsewhere", changes: patch("foreign") })
  assert.deepEqual(await peer.handle.permissionsDrain!(), [first])
  update("second revision")
  assert.equal((await peer.handle.permissionsRespond!(first.permission_id, "allow")).ok, false)
  assert.deepEqual(replies(peer, 84), [{ decision: "decline" }])
  const second = await requestPatch(peer, 85)
  assert.ok(second)
  assert.match(JSON.stringify(second.request), /second revision/)
  assert.notEqual(second.permission_id, first.permission_id)
  assert.equal((await peer.handle.permissionsRespond!(second.permission_id, "allow")).ok, true)
  assert.deepEqual(replies(peer, 85), [{ decision: "accept" }])
})

test("Invalid Codex patch revisions cannot fall back to an older preview", async (t) => {
  const peer = await startPatch(t)
  const pending = await requestPatch(peer, 86)
  assert.ok(pending)
  peer.wire("item/fileChange/patchUpdated", { itemId: "change", changes: [] })
  assert.deepEqual(replies(peer, 86), [{ decision: "decline" }])
  assert.equal(await requestPatch(peer, 87), undefined)
  assert.deepEqual(replies(peer, 87), [{ decision: "decline" }])
  assert.equal((await peer.handle.permissionsRespond!(pending.permission_id, "allow")).ok, false)
})

test("An unidentified patch update invalidates file previews only in the active Codex turn", async (t) => {
  const peer = await startPatch(t)
  const pending = await requestPatch(peer, 88)
  assert.ok(pending)
  requestCommand(peer, 89)
  peer.wire("item/fileChange/patchUpdated", { changes: patch("revised") })
  assert.equal((await peer.handle.permissionsRespond!(pending.permission_id, "allow")).ok, false)
  assert.deepEqual(replies(peer, 88), [{ decision: "decline" }])
  assert.deepEqual(replies(peer, 89), [])
  assert.equal((await peer.handle.permissionsDrain!())?.length, 1)
})

test("Codex interrupt acknowledgement suspends grants until actual completion, including after a timeout", async (t) => {
  const peer = await withPeer(t, undefined, { requestTimeoutMs: 50 })
  const { handle } = peer
  assert.equal(await handle.deliver("fixture"), "delivered")
  requestCommand(peer, 90)
  const [pending] = (await handle.permissionsDrain!()) ?? []
  assert.ok(pending)
  const abort = assert.rejects(handle.abort(), /did not confirm/)
  assert.equal((await handle.permissionsRespond!(pending.permission_id, "allow")).ok, false)
  requestCommand(peer, 91)
  await abort
  requestCommand(peer, 92)
  for (const id of [90, 91, 92]) assert.deepEqual(replies(peer, id), [{ decision: "decline" }])
  assert.deepEqual(await handle.permissionsDrain!(), [])
  assert.equal((await handle.status()).status, "running")
  peer.wire("turn/completed", { turn: { id: "turn", status: "interrupted" } })
  assert.equal((await handle.status()).status, "idle")
})

test("The managed Codex deadline declines unresolved permissions once and preserves host-resolved requests", async (t) => {
  const peer = await withPeer(t, undefined, { turnTimeoutMs: 40 })
  assert.equal(await peer.handle.deliver("fixture"), "delivered")
  requestCommand(peer, 93)
  requestCommand(peer, 94)
  peer.send({ method: "serverRequest/resolved", params: { threadId: "thread", requestId: 93 } })
  assert.equal((await peer.handle.permissionsDrain!())?.length, 1)
  await new Promise((resolve) => setTimeout(resolve, 85))
  assert.equal((await peer.handle.status()).status, "stale")
  assert.deepEqual(await peer.handle.permissionsDrain!(), [])
  assert.deepEqual(replies(peer, 93), [])
  assert.deepEqual(replies(peer, 94), [{ decision: "decline" }])
  peer.wire("thread/closed", {})
  assert.equal(replies(peer, 94).length, 1)
})

const logout = (send: Send) => send({ method: "account/updated", params: { authMode: null, planType: null } })

test("Codex thread closure retires current health evidence without surrendering the owned cleanup handle", async (t) => {
  const peer = await withPeer(t)
  assert.equal(await peer.handle.deliver("fixture"), "delivered")
  peer.wire("turn/completed", {
    turn: { id: "turn", status: "completed", items: [{ type: "agentMessage", text: "reply" }] },
  })
  assert.equal(peer.health().authentication_verified, true)
  assert.equal(peer.runtime.health().runtime_reachable, true)
  peer.wire("thread/closed", {})
  assert.equal(peer.health().runtime_reachable, false)
  assert.equal(peer.runtime.health().runtime_reachable, false)
  assert.equal(peer.health().authentication_verified, false)
  assert.equal(peer.health().model_communication_verified, false)
  const cleanup = await peer.runtime.resume(peer.agent)
  assert.ok(cleanup.ok)
  assert.equal(cleanup.handle, peer.handle)
  assert.equal((await cleanup.handle.status()).status, "stale")
  assert.equal(peer.commands.filter((m) => m.method === "thread/resume").length, 0)
})

test("Codex logout retires authentication and model evidence, same-owner routing discovery preserves them", async (t) => {
  const peer = await withPeer(t)
  assert.equal(await peer.handle.deliver("fixture"), "delivered")
  peer.wire("turn/completed", {
    turn: { id: "turn", status: "completed", items: [{ type: "agentMessage", text: "reply" }] },
  })
  assert.equal(peer.health().authentication_verified, true)
  peer.send({
    method: "account/updated",
    params: { authMode: "chatgpt", planType: null, reason: "workspaceRoutingReady" },
  })
  assert.equal(peer.health().authentication_verified, true)
  logout(peer.send)
  assert.equal(peer.health().account_reported, false)
  assert.equal(peer.health().authentication_verified, false)
  assert.equal(peer.health().model_communication_verified, false)
  assert.equal((await peer.handle.status()).status, "stale")
  assert.equal(await peer.handle.deliver("no replay"), "failed")
  assert.equal(peer.commands.filter((m) => m.method === "turn/start").length, 1)
})

test("A later unauthorized Codex turn invalidates earlier authentication on either side of the acknowledgement", async (t) => {
  const refusal = {
    method: "turn/completed",
    params: {
      threadId: "thread",
      turn: {
        id: "second",
        status: "failed",
        error: { message: "private provider detail", codexErrorInfo: "unauthorized", additionalDetails: null },
      },
    },
  }
  for (const early of [true, false]) {
    let first = true
    const peer = await withPeer(t, (send, id) => {
      if (!first && early) send(refusal)
      send({ id, result: { turn: { id: first ? "turn" : "second", status: "inProgress" } } })
      first = false
    })
    assert.equal(await peer.handle.deliver("fixture"), "delivered")
    peer.wire("turn/completed", {
      turn: { id: "turn", status: "completed", items: [{ type: "agentMessage", text: "reply" }] },
    })
    assert.equal(peer.health().authentication_verified, true)
    assert.equal(await peer.handle.deliver("second"), "delivered")
    if (!early) peer.send(refusal)
    assert.equal(peer.health().authentication_verified, false)
    assert.equal(peer.health().model_communication_verified, false)
    assert.equal((await peer.handle.status()).status, "failed")
    assert.match(peer.health().detail, /sign-in/)
    assert.doesNotMatch(JSON.stringify([peer.events, peer.health()]), /private provider detail/)
  }
})

test("Codex account changes invalidate an in-flight account read before starting a thread", async (t) => {
  const peer = await startPeer(t, undefined, { duringAccountRead: logout })
  assert.equal(peer.started.ok, false)
  assert.equal(peer.agent.host_session_id, null)
  assert.equal(
    peer.commands.some((m) => m.method === "thread/start"),
    false,
  )
})

for (const frame of [
  { method: "thread/status/changed", params: { threadId: "thread", status: { type: "active", activeFlags: [] } } },
  { method: "thread/archived", params: { threadId: "thread" } },
  {
    method: "item/fileChange/requestApproval",
    id: 95,
    params: { threadId: "thread", turnId: "turn", itemId: "change" },
  },
]) {
  test("Overload after Codex " + frame.method + " cannot return a retryable idle thread", async (t) => {
    const peer = await withPeer(t, (send, id) => {
      send(frame)
      send({ id, error: { code: -32001, message: "busy" } })
    })
    assert.equal(await peer.handle.deliver("fixture"), "uncertain")
    assert.equal((await peer.handle.status()).status, "stale")
    assert.equal(await peer.handle.deliver("no replay"), "failed")
    assert.equal(peer.commands.filter((m) => m.method === "turn/start").length, 1)
    if (frame.id) assert.deepEqual(replies(peer, frame.id), [{ decision: "decline" }])
  })
}

test("A server request cannot supply Codex notification evidence before acknowledgement", async (t) => {
  const peer = await withPeer(t, (send, id) => {
    send({
      id: 97,
      method: "turn/completed",
      params: {
        threadId: "thread",
        turn: { id: "turn", status: "completed", items: [{ type: "agentMessage", text: "wrong frame" }] },
      },
    })
    send({ id, result: { turn: { id: "turn", status: "inProgress" } } })
  })
  assert.equal(await peer.handle.deliver("fixture"), "delivered")
  assert.ok(peer.commands.find((m) => m.id === 97)?.error)
  assert.equal(peer.health().model_communication_verified, false)
  assert.equal(peer.health().authentication_verified, false)
  assert.equal((await peer.handle.status()).status, "running")
})

test("Same-thread activity before a matching Codex acknowledgement does not grant early approval", async (t) => {
  const peer = await withPeer(t, (send, id) => {
    send({
      method: "thread/status/changed",
      params: { threadId: "thread", status: { type: "active", activeFlags: [] } },
    })
    send({
      id: 96,
      method: "item/fileChange/requestApproval",
      params: { threadId: "thread", turnId: "turn", itemId: "change" },
    })
    send({ id, result: { turn: { id: "turn", status: "inProgress" } } })
  })
  assert.equal(await peer.handle.deliver("fixture"), "delivered")
  assert.deepEqual(replies(peer, 96), [{ decision: "decline" }])
  assert.equal((await peer.handle.status()).status, "running")
})

test("Codex startup conflicts preserve the exact journaled ID but never publish an idle process", async (t) => {
  const closed = (send: Send) => send({ method: "thread/closed", params: { threadId: "thread" } })
  const active = (send: Send) =>
    send({ method: "turn/started", params: { threadId: "thread", turn: { id: "other", status: "inProgress" } } })
  for (const options of [
    { beforeThread: closed },
    { duringJournal: closed },
    { duringJournal: active },
    { duringJournal: logout },
  ]) {
    const peer = await startPeer(t, undefined, options)
    assert.ok(!peer.started.ok)
    assert.equal(peer.started.uncertain, true)
    assert.equal(peer.started.result?.host_session_id, "thread")
    assert.equal(peer.agent.host_session_id, "thread")
    assert.equal(
      peer.commands.some((m) => m.method === "turn/start"),
      false,
    )
    assert.equal(
      peer.events.some((e) => e.kind === "thread_started"),
      false,
    )
    assert.equal(peer.health().runtime_reachable, false)
  }
})

test("Codex startup tracks bounded thread IDs and disregards a different thread closing", async (t) => {
  const unrelated = (send: Send) => send({ method: "thread/closed", params: { threadId: "different" } })
  const peer = await withPeer(t, undefined, { duringJournal: unrelated })
  assert.equal((await peer.handle.status()).status, "idle")
  const bounded = await startPeer(t, undefined, {
    beforeThread(send) {
      for (let i = 0; i < 17; i++) send({ method: "thread/closed", params: { threadId: "thread" + i } })
    },
  })
  assert.ok(!bounded.started.ok)
  assert.equal(bounded.started.uncertain, true)
})
