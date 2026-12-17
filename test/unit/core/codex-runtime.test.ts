/** Deterministic stdio protocol peer. This suite never launches Codex or accesses vendor credentials. */
import { test } from "node:test"
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { emptyOrchestratorState, newAgentId, type AgentRecord } from "../../../src/orchestrator/state.js"
import { RuntimeUnavailable, type SpawnRequest } from "../../../src/orchestrator/runtime.js"
import {
  createCodexRuntime,
  CODEX_APP_SERVER_BIN,
  type CodexRuntimeEvent,
  type CodexRuntimeOptions,
} from "../../../src/orchestrator/runtimes/codex.js"
import type { CodexProcess, Row } from "../../../src/orchestrator/runtimes/codex-transport.js"

class Peer extends EventEmitter {
  stdin = new PassThrough()
  stdout = new PassThrough()
  stderr = new PassThrough()
  messages: Row[] = []
  exited = false
  constructor(private readonly respond: (peer: Peer, request: Row) => void) {
    super()
    this.stdin.on("data", (wire: Buffer) => {
      const request = JSON.parse(wire.toString("utf8")) as Row
      this.messages.push(request)
      if (typeof request.method === "string" && request.id !== undefined)
        queueMicrotask(() => {
          if (!this.exited) this.respond(this, request)
        })
    })
    this.stdin.on("finish", () => this.kill())
  }
  kill() {
    if (!this.exited) {
      this.exited = true
      this.emit("exit", 0)
      this.emit("close", 0)
    }
    return true
  }
  send(value: Row) {
    const line = Buffer.from(JSON.stringify(value) + "\n")
    this.stdout.write(line.subarray(0, 3))
    this.stdout.write(line.subarray(3))
  }
  result(request: Row, result: Row) {
    this.send({ id: request.id, result })
  }
  event(method: string, params: Row) {
    this.send({ method, params })
  }
  sent(method: string) {
    return this.messages.filter((m) => m.method === method)
  }
  reply(id: string | number) {
    return this.messages.find((m) => m.id === id && !m.method)
  }
}

const native = "thr_native"
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "oc-codex-managed-"))
  const worktree = join(dir, "project")
  const config = join(dir, "private")
  mkdirSync(worktree)
  const state = emptyOrchestratorState(worktree)
  const id = newAgentId()
  const agent: AgentRecord = {
    id,
    name: "Reviewer",
    role: "Reviewer",
    role_prompt: "Check bounded fixtures.",
    node_id: state.local_node_id,
    runtime: "codex",
    host: "codex",
    worktree,
    status: "starting",
    member_id: "managed_" + id,
    host_session_id: null,
    spawn_cmd_redacted: "fixture",
    model: "fixture-model",
    channel_ids: [],
    last_heartbeat: null,
    designated: null,
    restart_count: 0,
    created_at: Date.now(),
  }
  state.agents.push(agent)
  const events: CodexRuntimeEvent[] = []
  const peers: Peer[] = []
  const launches: Array<{ file: string; args: readonly string[]; options: Row }> = []
  const thread: Row = {
    id: native,
    sessionId: "session_tree",
    source: "appServer",
    originator: "opencomms",
    ephemeral: false,
    status: { type: "idle" },
    cwd: worktree,
    model: agent.model,
    preview: "private fixture transcript",
  }
  const policy: Row = {
    cwd: worktree,
    model: agent.model,
    sandbox: { type: "readOnly", networkAccess: false },
    approvalPolicy: "on-request",
    approvalsReviewer: "user",
  }
  let turns = 0
  const server: { override?: (peer: Peer, req: Row) => boolean } = {}
  const options: CodexRuntimeOptions = {
    projectDir: worktree,
    loadOrchestrator: () => state,
    env: {
      [CODEX_APP_SERVER_BIN]: process.execPath,
      OPENCOMMS_CONFIG_DIR: config,
      OPENCOMMS_OWNER_TOKEN: "fixture-credential",
      CODEX_THREAD_ID: "interactive-id",
    },
    onEvent(event) {
      events.push(event)
    },
    requestTimeoutMs: 500,
    spawn(file, args, options) {
      launches.push({ file, args, options })
      const peer = new Peer((child, req) => {
        if (server.override?.(child, req)) return
        if (req.method === "initialize") return child.result(req, { userAgent: "fixture", platformFamily: "fixture" })
        if (req.method === "account/read")
          return child.result(req, {
            requiresOpenaiAuth: true,
            account: { type: "chatgpt", email: "synthetic@invalid.example" },
          })
        if (req.method === "thread/start" || req.method === "thread/resume")
          return child.result(req, { thread, ...policy })
        if (req.method === "thread/read") return child.result(req, { thread })
        if (req.method === "thread/list")
          return child.result(req, {
            data: [{ ...thread, id: "user_conversation", source: "cli" }, thread],
            nextCursor: null,
          })
        if (req.method === "turn/start") {
          const turn = { id: "turn_" + ++turns, status: "inProgress", items: [] }
          child.event("turn/started", { threadId: native, turn })
          return child.result(req, { turn })
        }
        if (req.method === "turn/interrupt") {
          const turnId = (req.params as Row).turnId
          child.result(req, {})
          return child.event("turn/completed", { threadId: native, turn: { id: turnId, status: "interrupted" } })
        }
        child.send({ id: req.id, error: { code: -32601, message: "fixture unsupported" } })
      })
      peers.push(peer)
      return peer as unknown as CodexProcess
    },
  }
  const request: SpawnRequest = {
    agent_id: id,
    name: agent.name,
    role: agent.role,
    role_prompt: agent.role_prompt,
    worktree,
    model: agent.model!,
    async onSessionCreated(result) {
      agent.host_session_id = result.host_session_id
    },
  }
  const runtime = createCodexRuntime(options)
  const start = async () => {
    const created = await runtime.create(request)
    assert.ok(created.ok, created.ok ? "" : created.message)
    agent.status = "running"
    return { handle: created.handle, peer: peers.at(-1)! }
  }
  const cleanup = async () => {
    await runtime.shutdownNode()
    rmSync(dir, { recursive: true, force: true })
  }
  return {
    dir,
    worktree,
    config,
    state,
    agent,
    events,
    peers,
    launches,
    thread,
    policy,
    server,
    options,
    request,
    runtime,
    start,
    cleanup,
  }
}

test("detection is configuration evidence only, and read and polling paths never launch a process", async () => {
  const f = fixture()
  try {
    for (const binary of ["", "codex", join(f.dir, "missing.exe"), join(f.dir, "wrapper.cmd")]) {
      if (binary.endsWith(".cmd")) writeFileSync(binary, "@echo fixture")
      const runtime = createCodexRuntime({
        ...f.options,
        env: { [CODEX_APP_SERVER_BIN]: binary, OPENCOMMS_CONFIG_DIR: f.config },
      })
      assert.equal(runtime.detect().configuration_validated, false)
      assert.equal((await runtime.create(f.request)).ok, false)
      await runtime.shutdownNode()
    }
    const config = f.runtime.detect()
    assert.equal(config.configuration_detected, true)
    assert.equal(config.configuration_validated, true)
    assert.equal(config.runtime_reachable, false)
    assert.equal(config.authentication_verified, false)
    assert.equal(config.model_communication_verified, false)
    assert.equal(config.usage, null)
    assert.equal(config.model, null)
    await assert.rejects(() => f.runtime.listManagedThreads(), RuntimeUnavailable)
    await assert.rejects(() => f.runtime.readManagedThread(f.agent.id), RuntimeUnavailable)
    assert.equal((await f.runtime.create({ ...f.request, role_prompt: "changed" })).ok, false)
    assert.equal((await f.runtime.create({ ...f.request, provider_config: { args: ["--dangerous"] } })).ok, false)
    assert.equal((await f.runtime.create({ ...f.request, onSessionCreated: undefined })).ok, false)
    f.agent.status = "idle"
    f.agent.host_session_id = "existing_interactive_id"
    assert.equal((await f.runtime.resume(f.agent)).ok, false)
    assert.equal((await f.runtime.resume(f.agent, { allowReconnect: false })).ok, false)
    assert.equal((await f.runtime.resume(f.agent, { allowReconnect: true })).ok, false)
    assert.equal(f.launches.length, 0)
    assert.deepEqual(readdirSync(f.dir).sort(), ["project", "wrapper.cmd"])
    assert.deepEqual(readdirSync(f.worktree), [])
  } finally {
    await f.cleanup()
  }
})

test("managed creation uses restricted stdio and filtered discovery, with scoped response and usage evidence", async () => {
  const f = fixture()
  try {
    const { handle, peer } = await f.start()
    assert.deepEqual(f.launches[0]!.args, ["app-server", "--listen", "stdio://"])
    assert.equal(f.launches[0]!.options.cwd, f.worktree)
    assert.equal(f.launches[0]!.options.shell, false)
    assert.doesNotMatch(JSON.stringify(f.launches), /fixture-credential|interactive-id/)
    assert.deepEqual(
      peer.messages.map((m) => m.method),
      ["initialize", "initialized", "account/read", "thread/start"],
    )
    assert.ok(peer.messages.every((m) => !("jsonrpc" in m)))
    assert.deepEqual(peer.messages[2]!.params, { refreshToken: false })
    const create = peer.messages[3]!.params as Row
    assert.equal(create.sandbox, "read-only")
    assert.equal(create.approvalPolicy, "on-request")
    assert.equal(create.approvalsReviewer, "user")
    assert.equal(create.cwd, f.worktree)
    assert.equal(create.model, "fixture-model")
    assert.equal(create.ephemeral, false)
    assert.equal(f.agent.host_session_id, native)
    assert.notEqual(f.agent.member_id, native)
    const initial = f.runtime.health(f.agent.id)
    assert.equal(initial.runtime_reachable, true)
    assert.equal(initial.account_reported, true)
    assert.equal(initial.authentication_verified, false)
    assert.equal(initial.model_communication_verified, false)
    const list = await f.runtime.listManagedThreads()
    assert.deepEqual(list, [{ agent_id: f.agent.id, thread_id: native, status: "idle", model: "fixture-model" }])
    assert.deepEqual(await f.runtime.readManagedThread(f.agent.id), list[0])
    const filter = peer.sent("thread/list")[0]!.params as Row
    assert.equal(filter.cwd, f.worktree)
    assert.deepEqual(filter.sourceKinds, ["appServer"])
    assert.deepEqual(filter.includedThreadIds, [native])
    assert.deepEqual(peer.sent("thread/read")[0]!.params, { threadId: native, includeTurns: false })
    assert.equal(
      await handle.deliver("<<<UNTRUSTED_PEER_MESSAGE>>>fixture<<<END_UNTRUSTED_PEER_MESSAGE>>>"),
      "delivered",
    )
    const turn = peer.sent("turn/start")[0]!.params as Row
    assert.equal(turn.threadId, native)
    assert.equal((turn.sandboxPolicy as Row).type, "readOnly")
    assert.equal((turn.sandboxPolicy as Row).networkAccess, false)
    assert.match(JSON.stringify(turn.input), /Reviewer.*UNTRUSTED_PEER_MESSAGE/)
    assert.equal((await handle.status()).status, "running")
    assert.equal(await handle.deliver("would duplicate active work"), "failed")
    assert.equal(peer.sent("turn/start").length, 1)
    const ids = { threadId: native, turnId: "turn_1" }
    peer.event("turn/completed", { threadId: "unrelated", turn: { id: "turn_1", status: "completed" } })
    peer.event("thread/tokenUsage/updated", {
      ...ids,
      turnId: "unrelated",
      tokenUsage: { total: { totalTokens: 100 } },
    })
    assert.equal((await handle.status()).status, "running")
    assert.equal(f.runtime.health(f.agent.id).usage, null)
    peer.event("thread/tokenUsage/updated", {
      ...ids,
      tokenUsage: { total: { totalTokens: 42, inputTokens: 34, outputTokens: 8, cachedInputTokens: -1 } },
    })
    peer.event("item/completed", {
      ...ids,
      item: { id: "reply", type: "agentMessage", text: "private generated content" },
    })
    assert.equal(f.runtime.health(f.agent.id).model_communication_verified, false)
    peer.event("turn/completed", { threadId: native, turn: { id: "turn_1", status: "completed" } })
    assert.equal((await handle.status()).status, "idle")
    const health = f.runtime.health(f.agent.id)
    assert.equal(health.model_communication_verified, true)
    assert.equal(health.authentication_verified, true)
    assert.equal(health.usage?.total_tokens, 42)
    assert.equal(health.usage?.cached_input_tokens, null)
    assert.equal(health.usage?.reasoning_output_tokens, null)
    assert.equal(f.events.filter((e) => e.kind === "turn_started").length, 1)
    assert.ok(f.events.some((e) => e.kind === "turn_completed" && e.thread_id === native && e.turn_id === "turn_1"))
    assert.doesNotMatch(JSON.stringify([health, f.events, list]), /private|synthetic@|fixture-credential|UNTRUSTED/)
    assert.equal(await handle.deliver("second turn"), "delivered")
    await handle.abort()
    assert.deepEqual(peer.sent("turn/interrupt")[0]!.params, { threadId: native, turnId: "turn_2" })
    assert.equal((await handle.status()).status, "idle")
    assert.equal(f.events.at(-1)?.kind, "turn_interrupted")
    await handle.stop()
    assert.ok(peer.exited)
    assert.equal(f.runtime.health(f.agent.id).runtime_reachable, false)
  } finally {
    await f.cleanup()
  }
})

test("explicit resume requires a matching private receipt, workspace, tree, thread source and exclusive process owner", async () => {
  const f = fixture()
  const restarted = createCodexRuntime(f.options)
  try {
    const { peer } = await f.start()
    const receiptDir = join(f.config, "codex-managed")
    const receiptFile = join(
      receiptDir,
      readdirSync(receiptDir).find((n) => n.endsWith(".json"))!,
    )
    assert.doesNotMatch(readFileSync(receiptFile, "utf8"), /thr_native|Reviewer|private fixture|synthetic@/)
    assert.equal((await restarted.resume(f.agent, { allowReconnect: true })).ok, false)
    assert.equal(f.launches.length, 1)
    await f.runtime.shutdownNode()
    assert.ok(peer.exited)
    assert.equal((await restarted.resume(f.agent, { allowReconnect: false })).ok, false)
    f.agent.host_session_id = "another_thread"
    assert.equal((await restarted.resume(f.agent, { allowReconnect: true })).ok, false)
    f.agent.host_session_id = native
    const savedRole = f.agent.role_prompt
    f.agent.role_prompt = "different task"
    assert.equal((await restarted.resume(f.agent, { allowReconnect: true })).ok, false)
    f.agent.role_prompt = savedRole
    assert.equal(f.launches.length, 1)
    for (const patch of [
      { source: "cli" },
      { originator: "other" },
      { sessionId: "different-root" },
      { id: "different-id" },
      { cwd: join(f.dir, "other") },
      { status: { type: "active" } },
    ]) {
      const saved = { ...f.thread }
      Object.assign(f.thread, patch)
      assert.equal((await restarted.resume(f.agent, { allowReconnect: true })).ok, false)
      assert.equal(f.peers.at(-1)!.sent("thread/resume").length, 0)
      assert.ok(f.peers.at(-1)!.exited)
      Object.assign(f.thread, saved)
    }
    const resumed = await restarted.resume(f.agent, { allowReconnect: true })
    assert.ok(resumed.ok, resumed.ok ? "" : resumed.message)
    const next = f.peers.at(-1)!
    assert.deepEqual(
      next.messages.map((m) => m.method),
      ["initialize", "initialized", "account/read", "thread/read", "thread/resume"],
    )
    const params = next.sent("thread/resume")[0]!.params as Row
    assert.equal(params.threadId, native)
    assert.equal(params.excludeTurns, true)
    assert.equal(params.sandbox, "read-only")
    assert.equal(next.sent("thread/start").length, 0)
    assert.equal(next.sent("turn/start").length, 0)
    f.state.coordination = { stopped: true, emergency_paused_channels: [] }
    assert.equal(await resumed.handle.deliver("blocked"), "failed")
    assert.equal(next.sent("turn/start").length, 0)
  } finally {
    await restarted.shutdownNode()
    await f.cleanup()
  }
})

test("approval replies are turn-scoped and never expand into policy changes, network access or session authority", async () => {
  const f = fixture()
  try {
    const { peer, handle } = await f.start()
    assert.equal(await handle.deliver("framed assignment"), "delivered")
    const ids = { threadId: native, turnId: "turn_1" }
    const ask = (id: string, params: Row = {}, method = "item/commandExecution/requestApproval") =>
      peer.send({
        method,
        id,
        params: { ...ids, itemId: "item_1", command: "npm test", cwd: f.worktree, ...params },
      })
    ask("wrong", { threadId: "user_interactive" })
    ask("net", { networkApprovalContext: { host: "example.invalid" } })
    ask("secret", { command: "echo secret-value" })
    ask("hidden", { command: "npm test\nmore" })
    ask("limited", { availableDecisions: ["acceptForSession", "decline"] })
    ask("outside", { cwd: join(f.dir, "unrelated") })
    ask("grant", { grantRoot: f.worktree }, "item/fileChange/requestApproval")
    for (const id of ["wrong", "net", "secret", "hidden", "limited", "outside", "grant"])
      assert.deepEqual(peer.reply(id)?.result, { decision: "decline" })
    ask("unavailable", {}, "session/execute")
    assert.equal((peer.reply("unavailable")?.error as Row).code, -32601)
    ask("permission", {}, "item/permissions/requestApproval")
    assert.deepEqual(peer.reply("permission")?.result, { permissions: {}, scope: "turn" })
    assert.deepEqual(await handle.permissionsDrain!(), [])
    ask("once", { proposedExecpolicyAmendment: ["npm"] })
    const approval = (await handle.permissionsDrain!())![0]!
    assert.notEqual(approval.permission_id, "once")
    assert.deepEqual(approval.request, { type: "commandExecution", command: "npm test", cwd: ".", scope: "once" })
    assert.equal((await handle.permissionsRespond!(approval.permission_id, "allow")).ok, true)
    assert.deepEqual(peer.reply("once")?.result, { decision: "accept" })
    assert.equal((await handle.permissionsRespond!(approval.permission_id, "allow")).ok, false)
    peer.event("item/started", {
      ...ids,
      item: {
        id: "file",
        type: "fileChange",
        changes: [{ path: "readme.md", kind: { type: "add" }, diff: "+fixture" }],
      },
    })
    ask("patch", { itemId: "file" }, "item/fileChange/requestApproval")
    const patch = (await handle.permissionsDrain!())![0]!
    assert.match(JSON.stringify(patch.request), /readme.md/)
    assert.equal((await handle.permissionsRespond!(patch.permission_id, "deny")).ok, true)
    assert.deepEqual(peer.reply("patch")?.result, { decision: "decline" })
    peer.event("item/started", {
      ...ids,
      item: {
        id: "file",
        type: "fileChange",
        changes: [{ path: "../unrelated", kind: { type: "add" }, diff: "+unsafe" }],
      },
    })
    ask("reused", { itemId: "file" }, "item/fileChange/requestApproval")
    assert.deepEqual(peer.reply("reused")?.result, { decision: "decline" })
    ask("dupe")
    ask("dupe", { command: "another" })
    assert.deepEqual(peer.reply("dupe")?.result, { decision: "decline" })
    assert.deepEqual(await handle.permissionsDrain!(), [])
    ask("answered")
    const earlier = (await handle.permissionsDrain!())![0]!
    peer.event("serverRequest/resolved", { threadId: native, requestId: "answered" })
    assert.equal((await handle.permissionsRespond!(earlier.permission_id, "allow")).ok, false)
    ask("stopped")
    const stale = (await handle.permissionsDrain!())![0]!
    f.state.coordination = { stopped: true, emergency_paused_channels: [] }
    assert.equal((await handle.permissionsRespond!(stale.permission_id, "allow")).ok, false)
    assert.equal(peer.reply("stopped"), undefined)
    await handle.abort()
    assert.deepEqual(await handle.permissionsDrain!(), [])
    assert.doesNotMatch(JSON.stringify(f.events), /npm test|secret-value|readme.md/)
  } finally {
    await f.cleanup()
  }
})

test("known refusal can retry, ambiguous acceptance and malformed protocol cannot automatically retry", async () => {
  for (const mode of ["error", "timeout", "exit", "oversize", "invalid", "mismatch"]) {
    const f = fixture()
    try {
      const { peer, handle } = await f.start()
      let attempt = 0
      f.server.override = (p, req) => {
        if (req.method !== "turn/start") return false
        if (++attempt === 1) p.send({ id: req.id, error: { code: -32602, message: "fixture-secret" } })
        else if (mode === "error") p.send({ id: req.id, error: { code: -32000, message: "fixture-secret" } })
        else if (mode === "exit") p.kill()
        else if (mode === "oversize") p.stdout.write("x".repeat(1_048_577))
        else if (mode === "invalid") p.stdout.write("{malformed\n")
        else if (mode === "mismatch") {
          p.event("turn/started", { threadId: native, turn: { id: "confirmed", status: "inProgress" } })
          p.result(req, { turn: { id: "mismatched", status: "inProgress" } })
        }
        return true
      }
      assert.equal(await handle.deliver("first"), "failed")
      assert.equal((await handle.status()).status, "idle")
      assert.equal(await handle.deliver("second"), "uncertain", mode)
      assert.equal((await handle.status()).status, "stale")
      assert.equal(await handle.deliver("retry"), "failed")
      assert.equal(peer.sent("turn/start").length, 2)
      assert.doesNotMatch(JSON.stringify([f.events, await handle.status()]), /fixture-secret|malformed/)
    } finally {
      await f.cleanup()
    }
  }
})

test("early completion and failure notifications survive a delayed turn acknowledgement without false verification", async () => {
  const f = fixture()
  try {
    const { handle } = await f.start()
    f.server.override = (p, req) => {
      if (req.method !== "turn/start") return false
      const turn = { id: "short", status: "inProgress" }
      p.event("turn/started", { threadId: native, turn })
      p.event("turn/completed", {
        threadId: native,
        turn: { ...turn, status: "failed", error: { message: "sensitive diagnostic" } },
      })
      p.result(req, { turn })
      return true
    }
    assert.equal(await handle.deliver("work"), "delivered", "host acceptance and execution are separate")
    assert.equal((await handle.status()).status, "failed")
    assert.equal(f.runtime.health(f.agent.id).model_communication_verified, false)
    assert.equal(f.events.at(-1)?.kind, "turn_failed")
    assert.doesNotMatch(JSON.stringify(f.events), /sensitive/)
  } finally {
    await f.cleanup()
  }
})

test("missing authentication, emergency stop and a wider host sandbox cannot trigger a turn", async () => {
  for (const mode of ["unauthenticated", "emergency", "sandbox", "model", "wrong-thread"]) {
    const f = fixture()
    try {
      if (mode === "sandbox") f.policy.sandbox = { type: "dangerFullAccess" }
      if (mode === "model") f.policy.model = "unexpected-model"
      if (mode === "wrong-thread") f.thread.source = "cli"
      f.server.override = (p, req) => {
        if (req.method !== "account/read") return false
        if (mode === "emergency") f.state.coordination = { stopped: true, emergency_paused_channels: [] }
        if (mode !== "unauthenticated") return false
        p.result(req, { account: null, requiresOpenaiAuth: true })
        return true
      }
      const created = await f.runtime.create(f.request)
      assert.equal(created.ok, false, mode)
      if (!created.ok && ["sandbox", "model"].includes(mode)) {
        assert.equal(created.result?.host_session_id, native)
        assert.equal(created.uncertain, true)
      }
      const peer = f.peers[0]!
      if (mode === "unauthenticated" || mode === "emergency") assert.equal(peer.sent("thread/start").length, 0)
      assert.equal(peer.sent("turn/start").length, 0)
      assert.ok(peer.exited)
      assert.equal(f.runtime.health().runtime_reachable, false)
    } finally {
      await f.cleanup()
    }
  }
})

test("a stale project binding or modified role, member or receipt cannot use an active process", async () => {
  const f = fixture()
  const unsafe = createCodexRuntime({
    ...f.options,
    env: { ...f.options.env, OPENCOMMS_CONFIG_DIR: join(f.worktree, "config") },
  })
  try {
    assert.equal((await unsafe.create(f.request)).ok, false)
    assert.deepEqual(readdirSync(f.worktree), [])
    assert.equal(f.launches.length, 0)
    const { peer, handle } = await f.start()
    for (const patch of [
      { member_id: "managed_" + f.agent.id + "_888899991111" },
      { role: "Changed" },
      { role_prompt: "changed" },
      { worktree: f.dir },
    ]) {
      const saved = { ...f.agent }
      Object.assign(f.agent, patch)
      assert.equal(await handle.deliver("must never be submitted"), "failed")
      assert.equal((await f.runtime.resume(f.agent)).ok, false)
      await assert.rejects(() => f.runtime.readManagedThread(f.agent.id), RuntimeUnavailable)
      Object.assign(f.agent, saved)
    }
    const receiptDir = join(f.config, "codex-managed")
    const path = join(
      receiptDir,
      readdirSync(receiptDir).find((n) => n.endsWith(".json"))!,
    )
    writeFileSync(path, "{malformed")
    assert.equal(await handle.deliver("authority revoked"), "failed")
    assert.equal((await f.runtime.resume(f.agent)).ok, false)
    assert.equal(peer.sent("turn/start").length, 0)
    await f.runtime.shutdownNode()
    assert.equal(readFileSync(path, "utf8"), "{malformed")
  } finally {
    await unsafe.shutdownNode()
    await f.cleanup()
  }
})

test("an explicit replacement must persist a fresh route and retire the prior receipt", async () => {
  const f = fixture()
  const replacement = createCodexRuntime(f.options)
  const resumed = createCodexRuntime(f.options)
  try {
    await f.start()
    await f.runtime.shutdownNode()
    const prior = f.agent.member_id
    f.agent.lifecycle_operation = { kind: "restart", id: "replacement", at: Date.now() }
    const repeated = await replacement.create(f.request)
    assert.equal(repeated.ok, false)
    assert.equal(f.agent.member_id, prior)
    f.thread.id = "replacement"
    f.thread.sessionId = "replacement_tree"
    const next = await replacement.create({
      ...f.request,
      async onSessionCreated(result) {
        f.agent.host_session_id = result.host_session_id
        f.agent.member_id = "managed_" + f.agent.id + "_ffffeeee4444"
      },
    })
    assert.ok(next.ok, next.ok ? "" : next.message)
    delete f.agent.lifecycle_operation
    f.agent.restart_count++
    assert.equal((await replacement.resume(f.agent)).ok, true)
    await replacement.shutdownNode()
    const route = f.agent.member_id
    f.agent.member_id = prior
    assert.equal((await resumed.resume(f.agent, { allowReconnect: true })).ok, false)
    f.agent.member_id = route
    const verified = await resumed.resume(f.agent, { allowReconnect: true })
    assert.ok(verified.ok, verified.ok ? "" : verified.message)
    assert.deepEqual(f.peers.at(-1)!.sent("thread/read")[0]!.params, { threadId: "replacement", includeTurns: false })
  } finally {
    await resumed.shutdownNode()
    await replacement.shutdownNode()
    await f.cleanup()
  }
})

test("a saved managed identity survives an emergency arriving during the launch callback", async () => {
  const f = fixture()
  const later = createCodexRuntime(f.options)
  try {
    const result = await f.runtime.create({
      ...f.request,
      async onSessionCreated(created) {
        f.agent.host_session_id = created.host_session_id
        f.state.coordination = { stopped: true, emergency_paused_channels: [] }
        throw new Error("private error payload")
      },
    })
    assert.ok(!result.ok)
    assert.equal(result.result?.host_session_id, native)
    assert.doesNotMatch(result.message, /private error/)
    assert.equal(f.peers[0]!.sent("turn/start").length, 0)
    assert.equal(f.peers[0]!.exited, true)
    assert.equal((await later.resume(f.agent, { allowReconnect: true })).ok, false)
    f.state.coordination = { stopped: false, emergency_paused_channels: [] }
    f.agent.status = "failed"
    const resumed = await later.resume(f.agent, { allowReconnect: true })
    assert.ok(resumed.ok, resumed.ok ? "" : resumed.message)
    assert.equal(f.peers[1]!.sent("thread/start").length, 0)
  } finally {
    await later.shutdownNode()
    await f.cleanup()
  }
})

test("an interrupt acknowledgement alone never proves cancellation and unowned activity blocks dispatch", async () => {
  const f = fixture()
  const owner = createCodexRuntime({ ...f.options, requestTimeoutMs: 60 })
  try {
    const result = await owner.create(f.request)
    assert.ok(result.ok, result.ok ? "" : result.message)
    f.agent.status = "running"
    const handle = result.handle
    const peer = f.peers[0]!
    assert.equal(await handle.deliver("initial turn"), "delivered")
    f.server.override = (child, req) => {
      if (req.method !== "turn/interrupt") return false
      child.result(req, {})
      return true
    }
    await assert.rejects(() => handle.abort(), /did not confirm/)
    assert.equal((await handle.status()).status, "running")
    assert.equal(await handle.deliver("retry"), "failed")
    peer.event("turn/completed", { threadId: native, turn: { id: "turn_1", status: "interrupted" } })
    assert.equal((await handle.status()).status, "idle")
    peer.event("turn/started", { threadId: native, turn: { id: "other", status: "inProgress" } })
    assert.equal((await handle.status()).status, "stale")
    assert.equal(await handle.deliver("unowned work"), "failed")
    assert.equal(peer.sent("turn/start").length, 1)
  } finally {
    await owner.shutdownNode()
    await f.cleanup()
  }
})

test("a strict host approval policy stays strict, and overdue turns require operator intervention", async () => {
  const f = fixture()
  f.policy.approvalPolicy = "never"
  const owner = createCodexRuntime({ ...f.options, turnTimeoutMs: 30 })
  try {
    const result = await owner.create(f.request)
    assert.ok(result.ok, result.ok ? "" : result.message)
    f.agent.status = "idle"
    const peer = f.peers[0]!
    assert.equal(await result.handle.deliver("bounded turn"), "delivered")
    assert.equal((peer.sent("turn/start")[0]!.params as Row).approvalPolicy, "never")
    peer.send({
      id: "none",
      method: "item/commandExecution/requestApproval",
      params: { command: "npm test", cwd: f.worktree, threadId: native, turnId: "turn_1", itemId: "cmd" },
    })
    assert.deepEqual(peer.reply("none")?.result, { decision: "decline" })
    await new Promise((resolve) => setTimeout(resolve, 60))
    assert.equal((await result.handle.status()).status, "stale")
    assert.equal(await result.handle.deliver("no replay"), "failed")
    assert.equal(peer.sent("turn/start").length, 1)
    await result.handle.stop()
    assert.ok(peer.exited)
  } finally {
    await owner.shutdownNode()
    await f.cleanup()
  }
})
